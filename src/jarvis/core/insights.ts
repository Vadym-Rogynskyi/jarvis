import { DateTime } from "luxon";
import { habitStreak, isScheduled } from "./life";
import type { DayScore } from "./productivity";
import type { FocusSession, Goal, Habit, JournalEntry, Project, Task, Training } from "../memory/schemas";

/** Pure analytics for the Insights tab. No I/O; the caller passes data and "today". */

const days = (today: string, n: number) => Array.from({ length: n }, (_, i) => DateTime.fromISO(today).minus({ days: n - 1 - i }).toISODate() as string);

// ------------------------------------------------------------------ goals

export interface GoalProgress {
  pct: number; // 0..100
  how: "metric" | "milestones" | "project" | "habit" | "none";
  label: string;
  daysLeft?: number;
  onTrack?: boolean;
}

export function goalProgress(g: Goal, ctx: { today: string; tasks: Task[]; habits: Habit[]; projects: Project[] }): GoalProgress {
  const daysLeft = g.targetDay ? Math.round(DateTime.fromISO(g.targetDay).diff(DateTime.fromISO(ctx.today), "days").days) : undefined;
  const elapsedPct = g.targetDay
    ? Math.min(100, Math.max(0, (DateTime.fromISO(ctx.today).diff(DateTime.fromISO(g.createdAt.slice(0, 10)), "days").days / Math.max(1, DateTime.fromISO(g.targetDay).diff(DateTime.fromISO(g.createdAt.slice(0, 10)), "days").days)) * 100))
    : undefined;
  const done = (pct: number, how: GoalProgress["how"], label: string): GoalProgress => {
    const p = g.status === "done" ? 100 : Math.max(0, Math.min(100, Math.round(pct)));
    return { pct: p, how, label, daysLeft, onTrack: elapsedPct === undefined ? undefined : p + 10 >= elapsedPct };
  };
  if (g.metric && g.metric.target) {
    const unit = g.metric.unit ? ` ${g.metric.unit}` : "";
    return done((g.metric.current / g.metric.target) * 100, "metric", `${fmt(g.metric.current)} / ${fmt(g.metric.target)}${unit}`);
  }
  if (g.milestones.length) {
    const d = g.milestones.filter((m) => m.done).length;
    return done((d / g.milestones.length) * 100, "milestones", `${d} of ${g.milestones.length} milestones`);
  }
  if (g.project) {
    const mine = ctx.tasks.filter((t) => t.project === g.project && t.status !== "cancelled");
    const d = mine.filter((t) => t.status === "done").length;
    return done(mine.length ? (d / mine.length) * 100 : 0, "project", `${d} of ${mine.length} tasks in +${g.project}`);
  }
  if (g.habitId) {
    const h = ctx.habits.find((x) => x.id === g.habitId);
    if (h) {
      const last = days(ctx.today, 28).filter((d) => isScheduled(h, d) && d >= h.createdAt.slice(0, 10));
      const hit = last.filter((d) => h.log.includes(d)).length;
      return done(last.length ? (hit / last.length) * 100 : 0, "habit", `${h.name}: ${hit}/${last.length} days · ${habitStreak(h, ctx.today)}-day streak`);
    }
  }
  return done(0, "none", "Add milestones or a number to track");
}

const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));

// ------------------------------------------------------------------ training load

export interface TrainingSummary {
  weeks: { week: string; minutes: number; load: number }[];
  thisWeek: { minutes: number; load: number; sessions: number };
  /** Acute (7d) : chronic (28d avg weekly) load ratio. 0.8–1.3 is the sweet spot. */
  ratio?: number;
  status: "building" | "sweet spot" | "high" | "low" | "no data";
  byKind: { kind: string; minutes: number }[];
}

export function trainingSummary(sessions: Training[], today: string): TrainingSummary {
  const t = DateTime.fromISO(today);
  const weeks = Array.from({ length: 8 }, (_, i) => {
    const start = t.startOf("week").minus({ weeks: 7 - i });
    const end = start.plus({ days: 7 });
    const mine = sessions.filter((s) => s.day >= start.toISODate()! && s.day < end.toISODate()!);
    return { week: start.toISODate()!, minutes: sum(mine.map((s) => s.minutes)), load: sum(mine.map((s) => s.minutes * s.rpe)) };
  });
  const inLast = (n: number) => sessions.filter((s) => s.day > t.minus({ days: n }).toISODate()! && s.day <= today);
  const acute = sum(inLast(7).map((s) => s.minutes * s.rpe));
  const chronic = sum(inLast(28).map((s) => s.minutes * s.rpe)) / 4;
  // The ratio only means something once there are ~3 weeks of history.
  const first = sessions.map((s) => s.day).sort()[0];
  const enoughHistory = Boolean(first && first <= t.minus({ days: 21 }).toISODate()!);
  const ratio = chronic > 0 && enoughHistory ? Math.round((acute / chronic) * 100) / 100 : undefined;
  const status = !sessions.length ? "no data" : ratio === undefined ? "building" : ratio > 1.5 ? "high" : ratio < 0.8 ? "low" : ratio <= 1.3 ? "sweet spot" : "building";
  const week = sessions.filter((s) => s.day >= t.startOf("week").toISODate()! && s.day <= today);
  const kinds = new Map<string, number>();
  for (const s of inLast(28)) kinds.set(s.kind, (kinds.get(s.kind) ?? 0) + s.minutes);
  return {
    weeks,
    thisWeek: { minutes: sum(week.map((s) => s.minutes)), load: sum(week.map((s) => s.minutes * s.rpe)), sessions: week.length },
    ratio,
    status,
    byKind: [...kinds].map(([kind, minutes]) => ({ kind, minutes })).sort((a, b) => b.minutes - a.minutes),
  };
}

// ------------------------------------------------------------------ journal

export interface JournalSummary {
  last30: { day: string; mood?: number; energy?: number }[];
  avgMood?: number;
  streak: number;
  wroteToday: boolean;
  bestDay?: string;
}

export function journalSummary(entries: JournalEntry[], today: string): JournalSummary {
  const byDay = new Map(entries.map((e) => [e.day, e]));
  const last30 = days(today, 30).map((d) => ({ day: d, mood: byDay.get(d)?.mood, energy: byDay.get(d)?.energy }));
  const moods = last30.filter((d) => d.mood !== undefined).map((d) => d.mood!);
  let streak = 0;
  let d = DateTime.fromISO(today);
  if (!byDay.has(today)) d = d.minus({ days: 1 });
  while (byDay.has(d.toISODate()!)) {
    streak++;
    d = d.minus({ days: 1 });
  }
  const best = [...entries].filter((e) => e.day > DateTime.fromISO(today).minus({ days: 30 }).toISODate()!).sort((a, b) => b.mood - a.mood || b.day.localeCompare(a.day))[0];
  return { last30, avgMood: moods.length ? Math.round((sum(moods) / moods.length) * 10) / 10 : undefined, streak, wroteToday: byDay.has(today), bestDay: best?.day };
}

// ------------------------------------------------------------------ heatmaps & charts

export interface Insights {
  heatmap: { day: string; score: number }[]; // last 12 weeks, oldest first; -1 = before you started
  focusByDay: { day: string; minutes: number }[]; // last 14 days
  tasksByDay: { day: string; done: number }[]; // last 14 days
  habitGrid: { name: string; days: { day: string; state: "done" | "missed" | "off" }[]; streak: number; rate: number }[];
  bestHour?: number; // hour of day with the most completed tasks (last 30 days)
  totals: { tasksDone30: number; focus30: number; avgScore30: number; bestStreak: number };
  highlights: string[];
}

export function insights(input: { today: string; zone: string; since?: string; scores: DayScore[]; tasks: Task[]; focus: FocusSession[]; habits: Habit[]; training: TrainingSummary; journal: JournalSummary }): Insights {
  const local = (iso: string) => DateTime.fromISO(iso).setZone(input.zone);
  const last14 = days(input.today, 14);
  const since30 = DateTime.fromISO(input.today).minus({ days: 29 }).toISODate()!;
  const focusByDay = last14.map((d) => ({ day: d, minutes: Math.round(sum(input.focus.filter((f) => local(f.at).toISODate() === d).map((f) => f.minutes))) }));
  const doneTasks = input.tasks.filter((t) => t.completedAt);
  const tasksByDay = last14.map((d) => ({ day: d, done: doneTasks.filter((t) => local(t.completedAt!).toISODate() === d).length }));
  const hours = new Map<number, number>();
  for (const t of doneTasks.filter((t) => local(t.completedAt!).toISODate()! >= since30)) hours.set(local(t.completedAt!).hour, (hours.get(local(t.completedAt!).hour) ?? 0) + 1);
  const bestHour = [...hours].sort((a, b) => b[1] - a[1])[0]?.[0];
  const grid = days(input.today, 28);
  const habitGrid = input.habits
    .filter((h) => !h.archived)
    .map((h) => {
      const cells = grid.map((d) => ({ day: d, state: (d < h.createdAt.slice(0, 10) || !isScheduled(h, d) ? "off" : h.log.includes(d) ? "done" : "missed") as "done" | "missed" | "off" }));
      const sched = cells.filter((c) => c.state !== "off" && c.day < input.today);
      return { name: h.name, days: cells, streak: habitStreak(h, input.today), rate: sched.length ? Math.round((sched.filter((c) => c.state === "done").length / sched.length) * 100) : 0 };
    });
  const s30 = input.scores.filter((s) => s.day >= since30 && (!input.since || s.day >= input.since));
  const totals = {
    tasksDone30: doneTasks.filter((t) => local(t.completedAt!).toISODate()! >= since30).length,
    focus30: Math.round(sum(input.focus.filter((f) => local(f.at).toISODate()! >= since30).map((f) => f.minutes))),
    avgScore30: s30.length ? Math.round(sum(s30.map((s) => s.score)) / s30.length) : 0,
    bestStreak: Math.max(0, ...habitGrid.map((h) => h.streak), input.journal.streak),
  };
  const highlights: string[] = [];
  const best = [...input.scores].filter((s) => !input.since || s.day >= input.since).sort((a, b) => b.score - a.score)[0];
  if (best && best.score > 0) highlights.push(`Best day in 12 weeks: ${DateTime.fromISO(best.day).toFormat("ccc LLL d")} (${best.score}, ${best.label.toLowerCase()})`);
  if (bestHour !== undefined) highlights.push(`You finish the most tasks around ${DateTime.fromObject({ hour: bestHour }).toFormat("h a")} — protect that hour`);
  const thisWk = sum(focusByDay.slice(7).map((d) => d.minutes));
  const lastWk = sum(focusByDay.slice(0, 7).map((d) => d.minutes));
  if (thisWk || lastWk) highlights.push(`Focus: ${thisWk} min in the last 7 days ${thisWk >= lastWk ? "▲" : "▼"} vs ${lastWk} the week before`);
  const topHabit = [...habitGrid].sort((a, b) => b.rate - a.rate)[0];
  if (topHabit && topHabit.rate) highlights.push(`Most consistent habit: ${topHabit.name} (${topHabit.rate}% of scheduled days)`);
  if (input.training.ratio !== undefined) highlights.push(`Training load ${input.training.ratio} (${input.training.status}) — 0.8–1.3 keeps you fresh and improving`);
  if (input.journal.avgMood !== undefined) highlights.push(`Average mood ${input.journal.avgMood}/5 over 30 days${input.journal.streak > 1 ? ` · ${input.journal.streak}-day journal streak` : ""}`);
  return { heatmap: input.scores.map((s) => ({ day: s.day, score: input.since && s.day < input.since ? -1 : s.score })), focusByDay, tasksByDay, habitGrid, bestHour, totals, highlights };
}

// ------------------------------------------------------------------ week planner

export interface WeekDay {
  day: string;
  events: { id: string; title: string; start: string; end: string; allDay?: boolean; location?: string }[];
  tasks: { id: string; title: string; priority: string; project?: string; dueTime?: string; overdue?: boolean }[];
  busyMin: number;
}

export function weekPlan(input: { today: string; zone: string; tasks: Task[]; events: { id: string; title: string; start: string; end: string; allDay?: boolean; location?: string }[]; days?: number }): WeekDay[] {
  const out: WeekDay[] = [];
  const open = input.tasks.filter((t) => t.status === "open");
  for (let i = 0; i < (input.days ?? 7); i++) {
    const d = DateTime.fromISO(input.today).plus({ days: i }).toISODate()!;
    const ev = input.events.filter((e) => DateTime.fromISO(e.start).setZone(input.zone).toISODate() === d).sort((a, b) => a.start.localeCompare(b.start));
    const ts = open
      .filter((t) => (i === 0 ? (t.due ?? "9999") <= d || t.snoozedUntil === d : t.due === d || (t.snoozedUntil === d && !t.due)))
      .map((t) => ({ id: t.id, title: t.title, priority: t.priority, project: t.project, dueTime: t.dueTime, overdue: Boolean(t.due && t.due < input.today) }));
    const busyMin = Math.round(sum(ev.filter((e) => !e.allDay).map((e) => DateTime.fromISO(e.end).diff(DateTime.fromISO(e.start), "minutes").minutes)));
    out.push({ day: d, events: ev, tasks: ts, busyMin });
  }
  return out;
}

// ------------------------------------------------------------------ search

export interface SearchHit {
  type: "task" | "note" | "project" | "goal" | "application" | "stock" | "reading" | "player" | "commitment";
  id: string;
  title: string;
  detail?: string;
  score: number;
}

/** Simple ranked search: every word must appear; prefix and title matches rank higher. */
export function search(q: string, items: Omit<SearchHit, "score">[], limit = 12): SearchHit[] {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const hits: SearchHit[] = [];
  for (const it of items) {
    const title = it.title.toLowerCase();
    const hay = `${title} ${(it.detail ?? "").toLowerCase()}`;
    if (!words.every((w) => hay.includes(w))) continue;
    let score = 0;
    for (const w of words) score += title.startsWith(w) ? 6 : new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(title) ? 4 : title.includes(w) ? 2 : 1;
    hits.push({ ...it, score });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

/** Week plan as page lines: one line per day plus the heaviest and lightest day. Pure. */
export function weekPlanLines(days: WeekDay[]): string[] {
  const label = (d: string) => DateTime.fromISO(d).toFormat("ccc LLL d");
  const hrs = (m: number) => (m >= 60 ? `${Math.round((m / 60) * 10) / 10}h` : `${m}m`);
  const load = (d: WeekDay) => d.tasks.length * 30 + d.busyMin;
  const lines = days.map((d) => {
    const top = [...d.tasks].sort((a, b) => ["urgent", "high", "normal", "low"].indexOf(a.priority) - ["urgent", "high", "normal", "low"].indexOf(b.priority))[0];
    const parts = [d.tasks.length ? `${d.tasks.length} task${d.tasks.length === 1 ? "" : "s"}${top ? ` (top: ${top.title})` : ""}` : "no tasks", d.events.length ? `${d.events.length} event${d.events.length === 1 ? "" : "s"}, busy ${hrs(d.busyMin)}` : "no events"];
    return `${label(d.day)}: ${parts.join(" · ")}`;
  });
  if (days.length > 1) {
    const sorted = [...days].sort((a, b) => load(b) - load(a));
    lines.unshift(`🗓 Week ahead: heaviest ${label(sorted[0].day)}, lightest ${label(sorted[sorted.length - 1].day)}: put deep work there`);
  }
  return lines;
}
