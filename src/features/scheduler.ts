import { DateTime } from "luxon";
import { all, getDb, one, run, tx, type Db } from "@/lib/db";
import { stableId } from "@/lib/ids";
import { log } from "@/lib/log";
import { localDate, nextOccurrence } from "@/lib/time";
import { makeCtx, type CtxOverrides } from "@/server/context";
import type { Clock } from "@/lib/clock";
import { deliverDue, enqueueNotification } from "./notifications";
import { runWatch } from "./watches";

/**
 * Durable scheduler for PERSONAL mode only (the demo database is never scheduled).
 * - Due occurrences become rows in `jobs` with stable ids, so double-scheduling is a no-op.
 * - A worker claims a job with a lease; if it crashes, the lease expires and another tick resumes it.
 * - After downtime, only the most recent missed occurrence per watch runs (catch-up is coalesced).
 */
const LEASE_MS = 5 * 60_000;
export const WORKER_FRESH_MS = 2 * 60_000;
export const CRON_FRESH_MS = Number(process.env.CRON_INTERVAL_MINUTES ?? 15) * 60_000 * 1.5;

export function scheduleDue(db: Db, now: Date): number {
  let created = 0;
  const due = all<{ id: string; user_id: string; next_run_at: string; schedule_rule: string; timezone: string }>(db, "SELECT id, user_id, next_run_at, schedule_rule, timezone FROM watches WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ?", now.toISOString());
  for (const w of due) {
    tx(db, () => {
      // Coalesce: find the latest occurrence <= now (skipping any missed during downtime).
      let occ = w.next_run_at;
      for (let i = 0; i < 50; i++) {
        const n = nextOccurrence(w.schedule_rule, w.timezone, new Date(occ));
        if (new Date(n) > now) break;
        occ = n;
      }
      const jobId = stableId("job", "watch", w.id, occ);
      const r = run(db, "INSERT OR IGNORE INTO jobs (id, user_id, kind, subject_id, run_at, status, created_at, updated_at) VALUES (?,?,?,?,?, 'queued', ?, ?)", jobId, w.user_id, "watch_run", w.id, occ, now.toISOString(), now.toISOString());
      created += Number(r.changes);
      run(db, "UPDATE watches SET next_run_at = ? WHERE id = ?", nextOccurrence(w.schedule_rule, w.timezone, new Date(occ)), w.id);
    });
  }
  // Morning briefs
  const owners = all<{ user_id: string; timezone: string; briefing_time: string; briefing_days: string; onboarded_at: string | null }>(db, "SELECT p.user_id, p.timezone, p.briefing_time, p.briefing_days, p.onboarded_at FROM preferences p JOIN users u ON u.id = p.user_id WHERE u.kind = 'owner'");
  for (const o of owners) {
    if (!o.onboarded_at) continue;
    const local = DateTime.fromJSDate(now).setZone(o.timezone);
    const code = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"][local.weekday - 1];
    if (!o.briefing_days.split(",").includes(code)) continue;
    const [h, m] = o.briefing_time.split(":").map(Number);
    const at = local.set({ hour: h, minute: m, second: 0, millisecond: 0 });
    if (at > local || local.diff(at, "hours").hours > 3) continue; // only within 3h after the chosen time
    const jobId = stableId("job", "brief", o.user_id, local.toISODate());
    const r = run(db, "INSERT OR IGNORE INTO jobs (id, user_id, kind, subject_id, run_at, status, created_at, updated_at) VALUES (?,?,'morning_brief',?,?, 'queued', ?, ?)", jobId, o.user_id, localDate(now, o.timezone), at.toUTC().toISO()!, now.toISOString(), now.toISOString());
    created += Number(r.changes);
  }
  return created;
}

export function claimJob(db: Db, workerId: string, now: Date) {
  return tx(db, () => {
    const j = one<{ id: string; kind: string; user_id: string; subject_id: string; run_at: string; attempts: number; max_attempts: number }>(
      db,
      `SELECT * FROM jobs WHERE ((status = 'queued' AND run_at <= ?) OR (status = 'running' AND lease_until < ?)) AND attempts < max_attempts ORDER BY run_at LIMIT 1`,
      now.toISOString(),
      now.toISOString(),
    );
    if (!j) return null;
    run(db, "UPDATE jobs SET status = 'running', attempts = attempts + 1, lease_owner = ?, lease_until = ?, updated_at = ? WHERE id = ?", workerId, new Date(now.getTime() + LEASE_MS).toISOString(), now.toISOString(), j.id);
    return { ...j, attempts: j.attempts + 1 };
  });
}

export async function executeJob(job: NonNullable<ReturnType<typeof claimJob>>, o: CtxOverrides & { clock: Clock }) {
  const ctx = makeCtx("personal", job.user_id, { ...o, lane: "scheduled" });
  if (job.kind === "watch_run") {
    const r = await runWatch(ctx, job.subject_id, { trigger: "schedule", scheduledFor: job.run_at });
    if (r.status === "failed") throw new Error(r.summary);
    return r.summary;
  }
  if (job.kind === "morning_brief") {
    const { generateBriefing } = await import("./briefing");
    const { morningBillCheck } = await import("./bills");
    // Check bills first so the brief's deadlines include anything that arrived overnight.
    const bills = await morningBillCheck(ctx, job.subject_id, (n) => enqueueNotification(ctx, n));
    const b = await generateBriefing(ctx, "morning");
    enqueueNotification(ctx, { dedupeKey: `brief:${job.subject_id}`, kind: "briefing", title: `Morning brief · ${b.dateLabel}`, body: b.headline, link: `/?briefing=${b.id}`, payload: { briefingId: b.id } });
    return `briefing created${bills ? `; bills: ${bills.digest.headline}` : ""}`;
  }
  return "noop";
}

export async function tick(opts: { workerId: string; kind: "worker" | "cron"; clock: Clock; db?: Db; maxJobs?: number; overrides?: CtxOverrides }) {
  const db = opts.db ?? getDb("personal");
  const now = opts.clock.now();
  run(db, "INSERT INTO worker_heartbeats (worker_id, kind, last_beat_at, info) VALUES (?,?,?,?) ON CONFLICT(worker_id) DO UPDATE SET last_beat_at = excluded.last_beat_at, info = excluded.info", opts.workerId, opts.kind, now.toISOString(), JSON.stringify({ pid: process.pid }));
  const scheduled = scheduleDue(db, now);
  const results: { id: string; kind: string; ok: boolean; detail: string }[] = [];
  for (let i = 0; i < (opts.maxJobs ?? 5); i++) {
    const job = claimJob(db, opts.workerId, opts.clock.now());
    if (!job) break;
    try {
      const detail = await executeJob(job, { ...(opts.overrides ?? {}), db, clock: opts.clock });
      run(db, "UPDATE jobs SET status = 'succeeded', lease_until = NULL, last_error = NULL, updated_at = ? WHERE id = ?", opts.clock.now().toISOString(), job.id);
      results.push({ id: job.id, kind: job.kind, ok: true, detail });
    } catch (e) {
      const msg = (e as Error).message;
      const dead = job.attempts >= job.max_attempts;
      const retryAt = new Date(opts.clock.now().getTime() + 60_000 * 2 ** job.attempts).toISOString();
      run(db, "UPDATE jobs SET status = ?, run_at = CASE WHEN ? THEN run_at ELSE ? END, lease_until = NULL, last_error = ?, updated_at = ? WHERE id = ?", dead ? "dead" : "queued", dead ? 1 : 0, retryAt, msg, opts.clock.now().toISOString(), job.id);
      results.push({ id: job.id, kind: job.kind, ok: false, detail: msg });
      log.warn("job failed", { id: job.id, kind: job.kind, attempt: job.attempts, dead });
    }
  }
  // Deliver anything due (quiet hours lifted, batch windows reached) for every owner.
  let delivered = 0;
  for (const u of all<{ id: string }>(db, "SELECT id FROM users WHERE kind = 'owner'")) {
    const ctx = makeCtx("personal", u.id, { ...(opts.overrides ?? {}), db, clock: opts.clock, lane: "scheduled" });
    delivered += (await deliverDue(ctx)).delivered;
  }
  return { scheduled, jobs: results, delivered };
}

export function schedulerStatus(db: Db, now: Date) {
  const beats = all<{ worker_id: string; kind: string; last_beat_at: string }>(db, "SELECT * FROM worker_heartbeats ORDER BY last_beat_at DESC");
  const worker = beats.find((b) => b.kind === "worker" && now.getTime() - new Date(b.last_beat_at).getTime() < WORKER_FRESH_MS);
  const cron = beats.find((b) => b.kind === "cron" && now.getTime() - new Date(b.last_beat_at).getTime() < CRON_FRESH_MS);
  const last = beats[0];
  const queued = Number(one<{ c: number }>(db, "SELECT COUNT(*) c FROM jobs WHERE status IN ('queued','running')")?.c ?? 0);
  const dead = Number(one<{ c: number }>(db, "SELECT COUNT(*) c FROM jobs WHERE status = 'dead'")?.c ?? 0);
  if (worker) return { operating: true, mode: "worker" as const, label: `Scheduler running (worker heartbeat ${Math.round((now.getTime() - new Date(worker.last_beat_at).getTime()) / 1000)}s ago)`, lastBeat: worker.last_beat_at, queued, dead };
  if (cron) return { operating: true, mode: "cron" as const, label: `Scheduler running via cron (last tick ${new Date(cron.last_beat_at).toISOString()})`, lastBeat: cron.last_beat_at, queued, dead };
  return { operating: false, mode: "manual" as const, label: last ? `Manual runs only — scheduler last seen ${last.last_beat_at}` : "Manual runs only — no worker or cron has run yet", lastBeat: last?.last_beat_at ?? null, queued, dead };
}
