import { DateTime } from "luxon";
import { all, one, run } from "@/lib/db";
import { newId } from "@/lib/ids";
import { fmtLocal, fmtRange, relativeDay, utcIso } from "@/lib/time";
import { nowIso, type Ctx } from "@/server/context";
import { billDigest, billLine, fmtMoney, lastBillScan } from "./bills";
import { calendarCoverage, dayRange, eventsBetween, syncCalendar, type CalendarCoverage, type EventRow } from "./calendar";
import { getPrefs } from "./core";
import { activeMemories } from "./memory";
import { freeIntervals } from "./planning";
import { listTasks, type TaskRow } from "./tasks";

export type BriefKind = "on_demand" | "morning" | "weekly";

export interface BriefRef {
  kind: "event" | "task" | "listing" | "source" | "passage" | "watch" | "bill";
  id: string;
  label: string;
}
export interface BriefItem {
  id: string;
  text: string;
  detail?: string;
  refs: BriefRef[];
}
export interface Priority extends BriefItem {
  rank: number;
  reasons: string[];
  taskId: string;
}
export interface Briefing {
  id: string;
  kind: BriefKind;
  generatedAt: string;
  localDate: string;
  dateLabel: string;
  timezone: string;
  tzLabel: string;
  headline: string;
  coverage: (CalendarCoverage | { source: string; label: string; state: string; message: string; lastSuccessAt: string | null })[];
  freshness: string;
  next: BriefItem | null;
  deadlines: BriefItem[];
  changes: BriefItem[];
  priorities: Priority[];
  canWait: BriefItem[];
  overload: { requiredMinutes: number; freeMinutes: number; shortByMinutes: number } | null;
  openings: { start: string; end: string; label: string }[];
  sinceLabel: string | null;
  successful: boolean;
}

interface Snapshot {
  events: Record<string, { title: string; start: string; end: string }>;
  tasks: Record<string, { title: string; due: string | null; status: string }>;
  listings: Record<string, { title: string; org: string; deadline: string | null; watchId: string }>;
}

function takeSnapshot(ctx: Ctx): Snapshot {
  const s: Snapshot = { events: {}, tasks: {}, listings: {} };
  // Look a week ahead so tomorrow's brief can tell "moved" from "new".
  const horizon = dayRange(ctx, 0, 8);
  for (const e of eventsBetween(ctx, horizon.start, horizon.end)) s.events[e.id] = { title: e.title, start: e.start_at, end: e.end_at };
  for (const t of all<TaskRow>(ctx.db, "SELECT * FROM tasks WHERE user_id = ?", ctx.userId)) s.tasks[t.id] = { title: t.title, due: t.due_at, status: t.status };
  for (const l of all<{ watch_id: string; listing_key: string; title: string; organization: string; deadline: string | null; state: string }>(ctx.db, "SELECT watch_id, listing_key, title, organization, deadline, state FROM watch_listings WHERE user_id = ? AND state <> 'removed'", ctx.userId))
    s.listings[l.listing_key] = { title: l.title, org: l.organization, deadline: l.deadline, watchId: l.watch_id };
  return s;
}

function diffSnapshots(ctx: Ctx, prev: Snapshot, cur: Snapshot, events: EventRow[]): BriefItem[] {
  const out: BriefItem[] = [];
  const tz = ctx.tz;
  for (const e of events) {
    const p = prev.events[e.id];
    if (p && p.start !== e.start_at) {
      out.push({ id: `chg_ev_${e.id}`, text: `${e.title} moved to ${fmtLocal(e.start_at, tz, { date: false })} (was ${fmtLocal(p.start, tz, { date: false })}).`, refs: [{ kind: "event", id: e.id, label: e.title }] });
    } else if (!p && e.previous_start_at && prev.events && Object.keys(prev.events).length === 0) {
      // no earlier brief knowledge
    } else if (!p) {
      out.push({ id: `chg_newev_${e.id}`, text: `New on your calendar: ${e.title}, ${fmtRange(e.start_at, e.end_at, tz)}.`, refs: [{ kind: "event", id: e.id, label: e.title }] });
    }
  }
  for (const [id, p] of Object.entries(prev.events)) if (!cur.events[id] && new Date(p.start) > ctx.clock.now()) out.push({ id: `chg_rm_${id}`, text: `Removed from your calendar: ${p.title} (${fmtRange(p.start, p.end, tz)}).`, refs: [] });
  for (const [id, t] of Object.entries(cur.tasks)) {
    const p = prev.tasks[id];
    if (!p && t.status === "open") out.push({ id: `chg_t_${id}`, text: `New task: ${t.title}${t.due ? `, due ${relativeDay(t.due, ctx.clock.now(), tz)}` : ""}.`, refs: [{ kind: "task", id, label: t.title }] });
    else if (p && p.due !== t.due && t.due) out.push({ id: `chg_td_${id}`, text: `${t.title} is now due ${relativeDay(t.due, ctx.clock.now(), tz)} (was ${p.due ? relativeDay(p.due, ctx.clock.now(), tz) : "no due date"}).`, refs: [{ kind: "task", id, label: t.title }] });
  }
  for (const [key, l] of Object.entries(cur.listings)) {
    const p = prev.listings[key];
    if (p && p.deadline !== l.deadline && l.deadline) out.push({ id: `chg_l_${key}`, text: `${l.org}: deadline for “${l.title}” changed from ${fmtDay(p.deadline)} to ${fmtDay(l.deadline)}.`, refs: [{ kind: "listing", id: `${l.watchId}:${key}`, label: `${l.org} listing` }] });
    if (!p) out.push({ id: `chg_nl_${key}`, text: `New listing: ${l.org} — ${l.title}${l.deadline ? ` (deadline ${fmtDay(l.deadline)})` : ""}.`, refs: [{ kind: "listing", id: `${l.watchId}:${key}`, label: `${l.org} listing` }] });
  }
  return out;
}
const fmtDay = (d: string | null) => (d ? DateTime.fromISO(d).toFormat("ccc, LLL d") : "unlisted");

/** Deterministic priority scoring from deadlines, stated consequences, available time and saved preferences. */
function prioritize(ctx: Ctx, tasks: TaskRow[], freeMinutes: number, openings: { start: string; end: string }[]): { priorities: Priority[]; canWait: BriefItem[]; requiredToday: number } {
  const now = ctx.clock.now();
  const endOfDay = DateTime.fromJSDate(now).setZone(ctx.tz).endOf("day").toMillis();
  const mems = activeMemories(ctx);
  const scored = tasks.map((t) => {
    const reasons: string[] = [];
    let score = (4 - t.priority) * 10;
    if (t.due_at) {
      const hours = (new Date(t.due_at).getTime() - now.getTime()) / 3600_000;
      if (hours < 0) {
        score += 60;
        reasons.push(`Overdue since ${fmtLocal(t.due_at, ctx.tz)}.`);
      } else if (new Date(t.due_at).getTime() <= endOfDay) {
        score += 50;
        reasons.push(`Due ${relativeDay(t.due_at, now, ctx.tz)} at ${fmtLocal(t.due_at, ctx.tz, { date: false })}.`);
      } else if (hours < 72) {
        score += 25;
        reasons.push(`Due ${relativeDay(t.due_at, now, ctx.tz)}.`);
      } else score += Math.max(0, 15 - hours / 24);
    }
    if (t.priority === 1) reasons.push("You marked it high priority.");
    if (t.consequence) {
      score += 10;
      reasons.push(`Consequence you noted: ${t.consequence}`);
    }
    if (t.duration_minutes) {
      const fits = openings.find((o) => (new Date(o.end).getTime() - new Date(o.start).getTime()) / 60000 >= t.duration_minutes!);
      reasons.push(fits ? `Needs ${t.duration_minutes} min; fits in your opening at ${fmtLocal(fits.start, ctx.tz, { date: false, zone: false })}.` : `Needs ${t.duration_minutes} min; no single opening today is that long.`);
    }
    if (t.blocked_by?.length) {
      score -= 30;
      reasons.push(`Waiting on: ${t.blocked_by.join(", ")}.`);
    }
    const mem = mems.find((m) => t.title.toLowerCase().includes(m.topic.split(" ")[0]));
    if (mem) reasons.push(`Your saved preference: “${mem.value}” (saved ${mem.created_at.slice(0, 10)}).`);
    return { t, score, reasons };
  });
  scored.sort((a, b) => b.score - a.score);
  const dueToday = scored.filter((s) => s.t.due_at && new Date(s.t.due_at).getTime() <= endOfDay);
  const requiredToday = dueToday.reduce((a, s) => a + (s.t.duration_minutes ?? 30), 0);
  const top = scored.filter((s) => !s.t.blocked_by?.length).slice(0, 3);
  const priorities: Priority[] = top.map((s, i) => ({ id: `pri_${s.t.id}`, rank: i + 1, taskId: s.t.id, text: s.t.title, reasons: s.reasons, refs: [{ kind: "task", id: s.t.id, label: s.t.title }] }));
  const overloaded = requiredToday > freeMinutes;
  const canWait = scored
    .filter((s) => !top.includes(s) && (!s.t.due_at || new Date(s.t.due_at).getTime() > endOfDay))
    .slice(0, overloaded ? 5 : 3)
    .map((s) => ({ id: `wait_${s.t.id}`, text: s.t.title, detail: s.t.due_at ? `Due ${relativeDay(s.t.due_at, now, ctx.tz)}` : "No due date", refs: [{ kind: "task" as const, id: s.t.id, label: s.t.title }] }));
  return { priorities, canWait, requiredToday };
}

export async function generateBriefing(ctx: Ctx, kind: BriefKind = "on_demand", signal?: AbortSignal): Promise<Briefing> {
  const prefs = getPrefs(ctx);
  const now = ctx.clock.now();
  const days = kind === "weekly" ? 7 : 1;
  const range = dayRange(ctx, 0, days);
  const sync = await syncCalendar(ctx, range, signal);
  const events = eventsBetween(ctx, range.start, range.end);
  const coverage = calendarCoverage(ctx, events.length, sync);
  const calendarUsable = coverage.state !== "revoked" && coverage.state !== "not_connected";
  const tasks = listTasks(ctx);
  const local = DateTime.fromJSDate(now).setZone(ctx.tz);
  const today = { start: utcIso(local.startOf("day")), end: utcIso(local.endOf("day")) };
  const todaysEvents = events.filter((e) => e.start_at < today.end);
  const openingsRaw = calendarUsable
    ? freeIntervals({ windowStart: now.toISOString() > today.start ? now.toISOString() : today.start, windowEnd: today.end, busy: todaysEvents.map((e) => ({ start: e.start_at, end: e.end_at })), tz: ctx.tz, workingStart: prefs.working_start, workingEnd: prefs.working_end, bufferMinutes: prefs.buffer_minutes })
    : [];
  const openings = openingsRaw.filter((o) => (new Date(o.end).getTime() - new Date(o.start).getTime()) / 60000 >= 30).map((o) => ({ ...o, label: fmtRange(o.start, o.end, ctx.tz) }));
  const freeMinutes = openings.reduce((a, o) => a + (new Date(o.end).getTime() - new Date(o.start).getTime()) / 60000, 0);

  const upcoming = todaysEvents.find((e) => new Date(e.end_at) > now);
  const next: BriefItem | null = upcoming
    ? { id: `next_${upcoming.id}`, text: `${upcoming.title}, ${fmtRange(upcoming.start_at, upcoming.end_at, ctx.tz)}${upcoming.location ? ` · ${upcoming.location}` : ""}`, refs: [{ kind: "event", id: upcoming.id, label: upcoming.title }] }
    : null;

  // Conflicts between events today (e.g. a moved clinic overlapping a work block).
  const conflicts: BriefItem[] = [];
  for (let i = 0; i < todaysEvents.length; i++)
    for (let j = i + 1; j < todaysEvents.length; j++) {
      const a = todaysEvents[i];
      const b = todaysEvents[j];
      const ov = Math.min(+new Date(a.end_at), +new Date(b.end_at)) - Math.max(+new Date(a.start_at), +new Date(b.start_at));
      const [moved, other] = b.previous_start_at && b.previous_start_at !== b.start_at ? [b, a] : a.previous_start_at && a.previous_start_at !== a.start_at ? [a, b] : [b, a];
      if (ov > 0) conflicts.push({ id: `cf_${a.id}_${b.id}`, text: `${moved.title} (${fmtRange(moved.start_at, moved.end_at, ctx.tz).split(" · ")[1]}) overlaps ${other.title} by ${Math.round(ov / 60000)} minutes.`, refs: [{ kind: "event", id: a.id, label: a.title }, { kind: "event", id: b.id, label: b.title }] });
    }

  const horizon = DateTime.fromJSDate(now).setZone(ctx.tz).plus({ days: kind === "weekly" ? 7 : 3 }).endOf("day").toMillis();
  const deadlines: BriefItem[] = tasks
    .filter((t) => t.due_at && new Date(t.due_at).getTime() <= horizon)
    .map((t) => ({ id: `dl_${t.id}`, text: t.title, detail: `Due ${relativeDay(t.due_at!, now, ctx.tz)} at ${fmtLocal(t.due_at!, ctx.tz, { date: false })}`, refs: [{ kind: "task" as const, id: t.id, label: t.title }] }));
  const listingDeadlines = all<{ watch_id: string; listing_key: string; title: string; organization: string; deadline: string }>(ctx.db, "SELECT watch_id, listing_key, title, organization, deadline FROM watch_listings WHERE user_id = ? AND state = 'active' AND deadline IS NOT NULL AND deadline >= ? AND deadline <= ? ORDER BY deadline", ctx.userId, local.toISODate()!, DateTime.fromMillis(horizon).toISODate()!);
  for (const l of listingDeadlines) deadlines.push({ id: `dl_l_${l.listing_key}`, text: `${l.organization}: ${l.title}`, detail: `Application deadline ${fmtDay(l.deadline)} (from your watch)`, refs: [{ kind: "listing", id: `${l.watch_id}:${l.listing_key}`, label: `${l.organization} listing` }] });
  // Bills from the bill watcher: overdue first, then anything due inside the brief's horizon.
  const bills = billDigest(ctx);
  const horizonDate = DateTime.fromMillis(horizon).setZone(ctx.tz).toISODate()!;
  for (const bl of [...bills.overdue, ...bills.dueSoon.filter((x) => x.due_date! <= horizonDate)])
    deadlines.push({ id: `dl_b_${bl.id}`, text: billLine(bl, bills.today), detail: bills.overdue.includes(bl) ? "Overdue bill (from your email)" : `${bl.kind === "renewal" ? "Renewal" : "Bill"} from your email${bl.amount_cents !== null ? ` · ${fmtMoney(bl.amount_cents)}` : ""}`, refs: [{ kind: "bill", id: bl.id, label: `${bl.vendor} email` }] });

  const snapshot = takeSnapshot(ctx);
  // Morning/weekly briefs compare with the previous successful brief. On-demand briefs compare with the
  // last successful brief from before today, so refreshing during the day keeps "since yesterday" stable.
  const startOfToday = utcIso(local.startOf("day"));
  const prev =
    (kind === "on_demand" ? one<{ snapshot: string; generated_at: string }>(ctx.db, "SELECT snapshot, generated_at FROM briefings WHERE user_id = ? AND successful = 1 AND generated_at < ? ORDER BY generated_at DESC LIMIT 1", ctx.userId, startOfToday) : undefined) ??
    one<{ snapshot: string; generated_at: string }>(ctx.db, "SELECT snapshot, generated_at FROM briefings WHERE user_id = ? AND successful = 1 ORDER BY generated_at DESC LIMIT 1", ctx.userId);
  const changes = prev ? diffSnapshots(ctx, JSON.parse(prev.snapshot), snapshot, events) : [];
  changes.unshift(...conflicts);
  const { priorities, canWait, requiredToday } = prioritize(ctx, tasks, freeMinutes, openings);
  const overload = requiredToday > freeMinutes ? { requiredMinutes: requiredToday, freeMinutes: Math.round(freeMinutes), shortByMinutes: Math.round(requiredToday - freeMinutes) } : null;

  const watchCoverage = all<{ name: string; last_success_at: string | null; last_error: string | null; status: string }>(ctx.db, "SELECT name, last_success_at, last_error, status FROM watches WHERE user_id = ? AND status = 'active'", ctx.userId).map((w) => ({
    source: "watch",
    label: `Watch: ${w.name}`,
    state: w.last_error ? "partial" : w.last_success_at ? "ok" : "pending",
    message: w.last_success_at ? `Last checked ${fmtLocal(w.last_success_at, ctx.tz)}${w.last_error ? ` (${w.last_error.slice(0, 80)})` : ""}` : "Not checked yet",
    lastSuccessAt: w.last_success_at,
  }));
  const scan = lastBillScan(ctx);
  const billCoverage = ctx.providers.mailReader
    ? [{ source: "bills", label: "Bills (email)", state: !scan ? "pending" : scan.status === "failed" ? "error" : "ok", message: !scan ? "Not checked yet" : scan.status === "failed" ? (scan.error ?? "Last check failed") : `Last checked ${fmtLocal(scan.finished_at ?? scan.started_at, ctx.tz)} · ${bills.headline}`, lastSuccessAt: scan?.status === "succeeded" ? scan.finished_at : null }]
    : [];
  const coverageAll = [coverage, { source: "tasks", label: "Tasks", state: "ok", message: `${tasks.length} open task${tasks.length === 1 ? "" : "s"} in Jarvis.`, lastSuccessAt: nowIso(ctx) }, ...watchCoverage, ...billCoverage];

  const headline =
    coverage.state === "revoked"
      ? "Calendar access was revoked — this brief can't see your schedule."
      : coverage.state === "stale"
        ? "Calendar sync is overdue — schedule details may be out of date."
        : coverage.state === "empty" && !priorities.length
          ? "Nothing scheduled and no open priorities today."
          : [changes.length ? `${changes.length} change${changes.length === 1 ? "" : "s"} since your last brief` : null, priorities[0] ? `top priority: ${priorities[0].text}` : null].filter(Boolean).join("; ") || "Here's your day.";

  const b: Briefing = {
    id: newId("brf"),
    kind,
    generatedAt: nowIso(ctx),
    localDate: local.toISODate()!,
    dateLabel: local.toFormat("cccc, LLLL d, yyyy"),
    timezone: ctx.tz,
    tzLabel: `${local.offsetNameShort} (${ctx.tz})`,
    headline: headline.charAt(0).toUpperCase() + headline.slice(1),
    coverage: coverageAll,
    freshness: `Generated ${local.toFormat("h:mm a")} ${local.offsetNameShort}. Calendar: ${coverage.lastSuccessAt ? `synced ${fmtLocal(coverage.lastSuccessAt, ctx.tz)}` : "never synced"}.`,
    next,
    deadlines,
    changes,
    priorities,
    canWait,
    overload,
    openings,
    sinceLabel: prev ? `Changes since your last brief (${fmtLocal(prev.generated_at, ctx.tz)})` : null,
    successful: coverage.state === "ok" || coverage.state === "empty",
  };
  // Only a successful brief becomes the new comparison point for "changes since".
  run(ctx.db, "INSERT INTO briefings (id, user_id, kind, local_date, timezone, generated_at, successful, snapshot, payload) VALUES (?,?,?,?,?,?,?,?,?)", b.id, ctx.userId, kind, b.localDate, ctx.tz, b.generatedAt, b.successful ? 1 : 0, JSON.stringify(snapshot), JSON.stringify(b));
  return b;
}

export function getBriefing(ctx: Ctx, id: string): Briefing | undefined {
  const r = one<{ payload: string }>(ctx.db, "SELECT payload FROM briefings WHERE id = ? AND user_id = ?", id, ctx.userId);
  return r ? JSON.parse(r.payload) : undefined;
}
export function latestBriefing(ctx: Ctx, kind?: BriefKind, maxAgeMs?: number): Briefing | undefined {
  const r = one<{ payload: string; generated_at: string }>(ctx.db, `SELECT payload, generated_at FROM briefings WHERE user_id = ? ${kind ? "AND kind = ?" : ""} ORDER BY generated_at DESC LIMIT 1`, ...(kind ? [ctx.userId, kind] : [ctx.userId]));
  if (r && maxAgeMs !== undefined && ctx.clock.now().getTime() - new Date(r.generated_at).getTime() > maxAgeMs) return undefined;
  return r ? JSON.parse(r.payload) : undefined;
}
export const briefingHistory = (ctx: Ctx) =>
  all<{ id: string; kind: string; local_date: string; generated_at: string; successful: number }>(ctx.db, "SELECT id, kind, local_date, generated_at, successful FROM briefings WHERE user_id = ? ORDER BY generated_at DESC LIMIT 30", ctx.userId);

/** "Why is this first?" — grounded in the stored reasons only. */
export function explainPriority(b: Briefing, rank = 1) {
  const p = b.priorities.find((x) => x.rank === rank);
  if (!p) return null;
  const others = b.priorities.filter((x) => x.rank !== rank).map((x) => x.text);
  return { title: p.text, reasons: p.reasons, comparedWith: others };
}
