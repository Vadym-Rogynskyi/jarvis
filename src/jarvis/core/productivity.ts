import { DateTime } from "luxon";
import { isScheduled } from "./life";
import { rankTasks } from "./priority";
import type { CalendarEvent, Commitment, FocusSession, Habit, Preferences, Project, Task } from "../memory/schemas";

/**
 * Daily productivity score (0–100), transparent and explainable:
 *   tasks    40 pts  completed today vs. what was due/planned (capped)
 *   focus    30 pts  focus minutes vs. the daily goal
 *   habits   20 pts  scheduled habits done
 *   promises 10 pts  no overdue promises
 * Days with nothing scheduled are scored on what you did, never penalized for empty plans.
 */
export interface DayScore {
  day: string;
  score: number;
  parts: { tasks: number; focus: number; habits: number; promises: number };
  doneTasks: number;
  focusMin: number;
  habitsDone: number;
  habitsScheduled: number;
  label: string;
}

export function dayScore(input: {
  day: string;
  zone: string;
  tasks: Task[];
  focus: FocusSession[];
  habits: Habit[];
  commitments: Commitment[];
  focusGoalMin: number;
}): DayScore {
  const local = (iso: string) => DateTime.fromISO(iso).setZone(input.zone).toISODate();
  const done = input.tasks.filter((t) => t.completedAt && local(t.completedAt) === input.day).length;
  const dueThatDay = input.tasks.filter((t) => t.due === input.day).length;
  const target = Math.max(3, dueThatDay);
  const focusMin = input.focus.filter((f) => local(f.at) === input.day).reduce((a, f) => a + f.minutes, 0);
  const sched = input.habits.filter((h) => !h.archived && isScheduled(h, input.day) && h.createdAt.slice(0, 10) <= input.day);
  const habitsDone = sched.filter((h) => h.log.includes(input.day)).length;
  const overduePromises = input.commitments.filter((c) => c.status === "open" && c.due && c.due < input.day).length;

  const tasks = Math.round(40 * Math.min(1, done / target));
  const focus = Math.round(30 * Math.min(1, input.focusGoalMin ? focusMin / input.focusGoalMin : 0));
  const habits = sched.length ? Math.round((20 * habitsDone) / sched.length) : done || focusMin ? 20 : 0;
  const promises = overduePromises ? 0 : 10;
  const score = Math.min(100, tasks + focus + habits + promises);
  const label = score >= 85 ? "Outstanding" : score >= 70 ? "Strong" : score >= 50 ? "Solid" : score >= 25 ? "Warming up" : "Fresh start";
  return { day: input.day, score, parts: { tasks, focus, habits, promises }, doneTasks: done, focusMin, habitsDone, habitsScheduled: sched.length, label };
}

export function scoreTrend(input: Omit<Parameters<typeof dayScore>[0], "day"> & { today: string; days?: number }): DayScore[] {
  const out: DayScore[] = [];
  for (let i = (input.days ?? 7) - 1; i >= 0; i--) {
    out.push(dayScore({ ...input, day: DateTime.fromISO(input.today).minus({ days: i }).toISODate() as string }));
  }
  return out;
}

/**
 * Plan my day: put the best tasks into today's free time.
 * - free time = workday minus calendar events (and minus the past, when planning today)
 * - blocks use each task's estimate (default 45m), get a 10-minute buffer, and fit into gaps of 25m+
 * - tasks with a due time are placed just before it when possible
 */
export interface PlanBlock {
  start: string; // ISO
  end: string;
  taskId: string;
  title: string;
  minutes: number;
  why: string;
}

export function planDay(input: {
  now: DateTime;
  day: string;
  prefs: Preferences;
  tasks: Task[];
  projects: Project[];
  events: CalendarEvent[];
  maxBlocks?: number;
}): { blocks: PlanBlock[]; unplanned: { id: string; title: string }[]; freeMin: number } {
  const zone = input.prefs.timezone;
  const at = (hhmm: string) => DateTime.fromISO(`${input.day}T${hhmm}`, { zone });
  let start = at(input.prefs.workday.start);
  const end = at(input.prefs.workday.end);
  if (input.now.setZone(zone).toISODate() === input.day && input.now > start) {
    const n = input.now.setZone(zone);
    start = n.startOf("hour").plus({ minutes: Math.ceil((n.minute + 5) / 15) * 15 });
  }
  const busy = input.events
    .filter((e) => !e.allDay)
    .map((e) => ({ s: DateTime.fromISO(e.start).setZone(zone), e: DateTime.fromISO(e.end).setZone(zone) }))
    .filter((b) => b.e > start && b.s < end)
    .sort((a, b) => a.s.toMillis() - b.s.toMillis());
  const gaps: { s: DateTime; e: DateTime }[] = [];
  let cur = start;
  for (const b of busy) {
    if (b.s > cur) gaps.push({ s: cur, e: b.s < end ? b.s : end });
    if (b.e > cur) cur = b.e;
  }
  if (cur < end) gaps.push({ s: cur, e: end });
  const freeMin = Math.round(gaps.reduce((a, g) => a + g.e.diff(g.s, "minutes").minutes, 0));

  const ranked = rankTasks(input.tasks, input.day, input.projects).filter((r) => !r.item.due || r.item.due <= DateTime.fromISO(input.day).plus({ days: 7 }).toISODate()!);
  const blocks: PlanBlock[] = [];
  const unplanned: { id: string; title: string }[] = [];
  for (const r of ranked) {
    if (blocks.length >= (input.maxBlocks ?? 6)) {
      unplanned.push({ id: r.item.id, title: r.item.title });
      continue;
    }
    const minutes = Math.min(180, Math.max(15, r.item.estimateMin ?? 45));
    const deadline = r.item.due === input.day && r.item.dueTime ? at(r.item.dueTime) : undefined;
    const fits = (g: { s: DateTime; e: DateTime }, need: number) => g.e.diff(g.s, "minutes").minutes >= need && (!deadline || g.s.plus({ minutes: need }) <= deadline);
    // Prefer a gap that holds the whole task; otherwise the first gap with room for a useful 25+ minutes.
    const gap = gaps.find((g) => fits(g, minutes)) ?? gaps.find((g) => fits(g, Math.min(minutes, 25)));
    if (!gap) {
      unplanned.push({ id: r.item.id, title: r.item.title });
      continue;
    }
    const len = Math.min(minutes, Math.floor(gap.e.diff(gap.s, "minutes").minutes));
    const s = gap.s;
    const e = s.plus({ minutes: len });
    blocks.push({ start: s.toISO()!, end: e.toISO()!, taskId: r.item.id, title: r.item.title, minutes: len, why: r.reasons.join(", ") || "next most important" });
    gap.s = e.plus({ minutes: 10 });
    if (gap.s >= gap.e) gaps.splice(gaps.indexOf(gap), 1);
  }
  blocks.sort((x, y) => Date.parse(x.start) - Date.parse(y.start));
  return { blocks, unplanned, freeMin };
}
