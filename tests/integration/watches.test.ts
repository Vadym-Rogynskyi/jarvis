import { describe, expect, it } from "vitest";
import { all, one, run } from "@/lib/db";
import { fixedClock } from "@/lib/clock";
import { personalCtx } from "../helpers/env";
import { makeCtx } from "@/server/context";
import { fixtureListingProvider } from "@/server/providers/fixtures";
import { saveWatch, runWatch, editWatch, WatchSpec, watchListings } from "@/features/watches";
import { inbox, deliverDue } from "@/features/notifications";
import { tick, schedulerStatus, claimJob } from "@/features/scheduler";
import { updatePrefs } from "@/features/core";

const spec = WatchSpec.parse({ query: "graduate assistant tennis roles", roleTerms: ["graduate assistant"], keywords: ["tennis"], geography: { label: "NC+", states: ["NC", "SC", "VA"] }, sources: ["board", "conf"] });
const RULE = "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=7;BYMINUTE=0";

function setup() {
  const env = personalCtx({ iso: "2026-04-16T11:00:00Z" });
  updatePrefs(env.ctx, { onboarded_at: "2026-04-01T00:00:00Z", quiet_start: "22:00", quiet_end: "07:00" });
  const w = saveWatch(env.ctx, { name: "GA tennis", spec, scheduleRule: RULE, enable: true });
  return { ...env, w };
}
const notifs = (db: ReturnType<typeof setup>["db"], userId: string) => all<{ title: string; body: string; dedupe_key: string }>(db, "SELECT title, body, dedupe_key FROM notifications WHERE user_id = ? ORDER BY created_at, rowid", userId);

describe("watch comparison", () => {
  it("baseline → change detection → unchanged → partial outage → removal after two misses → total failure", async () => {
    const { ctx, db, clock, w, userId } = setup();
    const r0 = await runWatch(ctx, w.id, { trigger: "baseline" });
    expect(r0.summary).toMatch(/Baseline: 3 matching listings recorded \(no alerts\)/); // golf filtered out; Piedmont deduped across 2 sources
    expect(notifs(db, userId)).toHaveLength(0);

    clock.advance(86400_000);
    const r1 = await runWatch(ctx, w.id, { trigger: "manual" });
    // Tidewater appears on BOTH sources and Piedmont reposts with tracking params: exactly 2 alerts.
    expect(r1.changes.map((c) => c.type).sort()).toEqual(["deadline_changed", "new"]);
    const n1 = notifs(db, userId);
    expect(n1).toHaveLength(2);
    const dl = n1.find((n) => n.title.startsWith("Deadline moved"))!;
    expect(dl.body).toMatch(/from 2026-04-24 to 2026-04-20/);
    expect(dl.body).toMatch(/https:\/\/jobs\.coastalstate\.example/);
    expect(n1.find((n) => n.title.startsWith("New match"))!.body).toMatch(/Mentions “graduate assistant”; Mentions “tennis”; Location Norfolk, VA is in Virginia/);

    clock.advance(86400_000);
    const r2 = await runWatch(ctx, w.id, { trigger: "manual" });
    expect(r2.status).toBe("partial");
    expect(r2.changes).toHaveLength(0); // unchanged → zero alerts, and the unreachable board removes nothing
    expect(r2.summary).toMatch(/1 source unreachable/);
    expect(notifs(db, userId)).toHaveLength(2);
    expect(watchListings(ctx, w.id).filter((l) => l.state === "active")).toHaveLength(4);

    clock.advance(86400_000);
    const r3 = await runWatch(ctx, w.id, { trigger: "manual" });
    expect(r3.changes).toHaveLength(0);
    expect(watchListings(ctx, w.id).find((l) => String(l.organization) === "Blue Ridge University")!.state).toBe("missing");

    clock.advance(86400_000);
    const r4 = await runWatch(ctx, w.id, { trigger: "manual" });
    expect(r4.changes.map((c) => c.type)).toEqual(["removed"]);

    clock.advance(86400_000);
    const r5 = await runWatch(ctx, w.id, { trigger: "manual" });
    expect(r5.status).toBe("failed");
    expect(r5.summary).toMatch(/Previous listings are unchanged/);
    expect(watchListings(ctx, w.id).filter((l) => l.state === "active")).toHaveLength(3);
    expect(notifs(db, userId)).toHaveLength(3);
  });

  it("re-running the same scheduled occurrence is idempotent, and a crashed run is redone without duplicates", async () => {
    const { ctx, db, w, userId } = setup();
    await runWatch(ctx, w.id, { trigger: "baseline" });
    const sched = "2026-04-17T11:00:00.000Z";
    // Simulate a worker that crashed mid-run: a 'running' row with a stray observation.
    const a = await runWatch(ctx, w.id, { trigger: "schedule", scheduledFor: sched });
    run(db, "UPDATE watch_runs SET status = 'running' WHERE id = ?", a.runId);
    const b = await runWatch(ctx, w.id, { trigger: "schedule", scheduledFor: sched });
    expect(b.runId).toBe(a.runId);
    const c = await runWatch(ctx, w.id, { trigger: "schedule", scheduledFor: sched });
    expect(c.alreadyRan).toBe(true);
    expect(notifs(db, userId)).toHaveLength(2);
  });

  it("broadening a watch re-baselines quietly instead of flooding alerts", async () => {
    const { ctx, db, w, userId, clock } = setup();
    const narrow = editWatch(ctx, w.id, { spec: { geography: { label: "NC", states: ["NC"] } } });
    await runWatch(ctx, narrow.id, { trigger: "baseline" });
    expect(watchListings(ctx, w.id)).toHaveLength(2); // NC only
    editWatch(ctx, w.id, { spec: { geography: { label: "NC+", states: ["NC", "SC", "VA"] } } });
    clock.advance(86400_000);
    const r = await runWatch(ctx, w.id, { trigger: "manual" });
    expect(r.summary).toMatch(/Re-baselined after edit/);
    // Only the genuine NC change (deadline moved) alerts; newly in-scope SC/VA listings are added quietly.
    expect(notifs(db, userId).map((n) => n.title)).toEqual([expect.stringMatching(/Deadline moved/)]);
  });
});

describe("scheduler and delivery (closed browser)", () => {
  it("worker tick runs a due watch, delivers to the inbox, and a retry doesn't duplicate", async () => {
    const { db, w, userId } = setup();
    const clock = fixedClock("2026-04-16T11:00:30Z"); // Thu 7:00:30 EDT — first occurrence due
    run(db, "UPDATE watches SET next_run_at = '2026-04-16T11:00:00.000Z' WHERE id = ?", w.id);
    const overrides = { providers: { listings: fixtureListingProvider(), model: null, research: null } };
    expect(schedulerStatus(db, clock.now()).mode).toBe("manual");
    const t1 = await tick({ workerId: "w1", kind: "worker", clock, db, overrides });
    expect(t1.jobs).toEqual([expect.objectContaining({ kind: "watch_run", ok: true })]);
    expect(schedulerStatus(db, clock.now()).operating).toBe(true);
    // Next day, the scheduled run finds changes and they land in the inbox with no browser involved.
    clock.set("2026-04-17T11:00:10Z");
    const t2 = await tick({ workerId: "w1", kind: "worker", clock, db, overrides });
    expect(t2.jobs).toHaveLength(1);
    const ctx = makeCtx("personal", userId, { db, clock, ...overrides });
    const ib = inbox(ctx);
    expect(ib.items).toHaveLength(2);
    // Retrying the same job (e.g. after a crash) creates no duplicate inbox entries.
    // Simulate a crash during Friday's run: its job and run row are left "running".
    run(db, "UPDATE jobs SET status = 'running', lease_until = '2026-04-17T11:00:00.000Z' WHERE run_at = '2026-04-17T11:00:00.000Z'");
    run(db, "UPDATE watch_runs SET status = 'running' WHERE scheduled_for = '2026-04-17T11:00:00.000Z'");
    clock.set("2026-04-17T11:10:00Z");
    await tick({ workerId: "w2", kind: "worker", clock, db, overrides });
    expect(inbox(ctx).items).toHaveLength(2);
    expect(one<{ c: number }>(db, "SELECT COUNT(*) c FROM notifications")!.c).toBe(2);
  });

  it("a crashed worker's lease expires and another worker finishes the job", async () => {
    const { db, w } = setup();
    const clock = fixedClock("2026-04-16T11:00:30Z");
    run(db, "UPDATE watches SET next_run_at = '2026-04-16T11:00:00.000Z' WHERE id = ?", w.id);
    const { scheduleDue } = await import("@/features/scheduler");
    scheduleDue(db, clock.now());
    const job = claimJob(db, "dead-worker", clock.now())!;
    expect(job).toBeTruthy();
    expect(claimJob(db, "w2", clock.now())).toBeNull(); // leased
    clock.advance(6 * 60_000);
    const again = claimJob(db, "w2", clock.now());
    expect(again?.id).toBe(job.id);
  });

  it("after downtime only the latest missed occurrence runs once", async () => {
    const { db, w } = setup();
    run(db, "UPDATE watches SET next_run_at = '2026-04-13T11:00:00.000Z' WHERE id = ?", w.id); // Monday
    const { scheduleDue } = await import("@/features/scheduler");
    expect(scheduleDue(db, new Date("2026-04-17T15:00:00Z"))).toBe(1);
    const jobs = all<{ run_at: string }>(db, "SELECT run_at FROM jobs WHERE kind = 'watch_run'");
    expect(jobs.map((j) => j.run_at)).toEqual(["2026-04-17T11:00:00.000Z"]);
    expect(one<{ next_run_at: string }>(db, "SELECT next_run_at FROM watches WHERE id = ?", w.id)!.next_run_at).toBe("2026-04-20T11:00:00.000Z");
  });

  it("quiet hours hold a change until they end; DST keeps the chosen local hour", async () => {
    const { ctx, w, clock } = setup();
    await runWatch(ctx, w.id, { trigger: "baseline" });
    clock.set("2026-04-17T03:30:00Z"); // 11:30 PM EDT, inside quiet hours
    await runWatch(ctx, w.id, { trigger: "manual" });
    expect((await deliverDue(ctx)).delivered).toBe(0);
    expect(inbox(ctx).pending[0].deliver_after).toBe("2026-04-17T11:00:00.000Z");
    clock.set("2026-04-17T11:00:01Z");
    expect((await deliverDue(ctx)).delivered).toBe(2);
    // DST: a 7:00 watch scheduled across Nov 1, 2026 stays at 7:00 local.
    const { nextOccurrence } = await import("@/lib/time");
    expect(nextOccurrence(RULE, "America/New_York", new Date("2026-10-30T11:30:00Z"))).toBe("2026-11-02T12:00:00.000Z");
  });

  it("muted notifications are held; demo users are never scheduled", async () => {
    const { ctx, w, clock, db } = setup();
    updatePrefs(ctx, { muted_until: "2026-04-20T00:00:00.000Z" });
    await runWatch(ctx, w.id, { trigger: "baseline" });
    clock.advance(86400_000);
    await runWatch(ctx, w.id, { trigger: "manual" });
    expect((await deliverDue(ctx)).delivered).toBe(0);
    run(db, "INSERT INTO users (id, kind, display_name, created_at) VALUES ('vis_x', 'demo_visitor', 'v', '2026-01-01')");
    run(db, "INSERT INTO preferences (user_id, updated_at, onboarded_at) VALUES ('vis_x', '2026-01-01', '2026-01-01')");
    const { scheduleDue } = await import("@/features/scheduler");
    scheduleDue(db, new Date("2026-04-17T11:30:00Z"));
    expect(all(db, "SELECT * FROM jobs WHERE user_id = 'vis_x'")).toHaveLength(0);
  });
});
