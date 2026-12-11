import { DateTime } from "luxon";
import type { AuditEntry, Expense, Task } from "../memory/schemas";

/** Pure "deep detail" analytics: money history, task stats, time progress, activity timeline, month calendar. */

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const r2 = (n: number) => Math.round(n * 100) / 100;

// ------------------------------------------------------------------ money in depth

export interface MoneyDepth {
  months: { month: string; total: number }[]; // last 6, oldest first
  dailyAvg: number;
  leftPerDay?: number; // budget left ÷ days left (incl. today)
  daysLeft: number;
  vsLastMonth?: number; // % change in spend at the same day of month
  biggest: { day: string; amount: number; note: string; category: string }[];
  byWeekday: { day: string; total: number }[];
  count: number;
  avgTicket: number;
  topNotes: { note: string; total: number; count: number }[];
}

export function moneyDepth(expenses: Expense[], today: string, budget?: number): MoneyDepth {
  const t = DateTime.fromISO(today);
  const month = today.slice(0, 7);
  const mine = expenses.filter((e) => e.day.startsWith(month));
  const total = sum(mine.map((e) => e.amount));
  const months = Array.from({ length: 6 }, (_, i) => {
    const m = t.minus({ months: 5 - i }).toFormat("yyyy-LL");
    return { month: m, total: r2(sum(expenses.filter((e) => e.day.startsWith(m)).map((e) => e.amount))) };
  });
  const dom = t.day;
  const daysLeft = (t.daysInMonth ?? 30) - dom + 1;
  const lastMonth = t.minus({ months: 1 });
  const lastSameDay = sum(expenses.filter((e) => e.day.startsWith(lastMonth.toFormat("yyyy-LL")) && Number(e.day.slice(8, 10)) <= dom).map((e) => e.amount));
  const wd = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const since90 = t.minus({ days: 90 }).toISODate()!;
  const recent = expenses.filter((e) => e.day > since90);
  const notes = new Map<string, { total: number; count: number }>();
  for (const e of recent) {
    const k = e.note.trim().toLowerCase() || e.category;
    const cur = notes.get(k) ?? { total: 0, count: 0 };
    notes.set(k, { total: cur.total + e.amount, count: cur.count + 1 });
  }
  return {
    months,
    dailyAvg: r2(total / dom),
    leftPerDay: budget ? r2(Math.max(0, budget - total) / daysLeft) : undefined,
    daysLeft,
    vsLastMonth: lastSameDay > 0 ? Math.round(((total - lastSameDay) / lastSameDay) * 100) : undefined,
    biggest: [...mine].sort((a, b) => b.amount - a.amount).slice(0, 3).map((e) => ({ day: e.day, amount: e.amount, note: e.note, category: e.category })),
    byWeekday: wd.map((day, i) => ({ day, total: r2(sum(recent.filter((e) => DateTime.fromISO(e.day).weekday === i + 1).map((e) => e.amount))) })),
    count: mine.length,
    avgTicket: mine.length ? r2(total / mine.length) : 0,
    topNotes: [...notes].map(([note, v]) => ({ note, total: r2(v.total), count: v.count })).sort((a, b) => b.total - a.total).slice(0, 5),
  };
}

// ------------------------------------------------------------------ task stats

export interface TaskStats {
  open: number;
  overdue: number;
  dueThisWeek: number;
  noDate: number;
  byPriority: { priority: string; count: number }[];
  byProject: { project: string; open: number; done: number }[];
  avgAgeDays: number;
  oldest?: { id: string; title: string; ageDays: number };
  done7: number;
  done30: number;
  created30: number;
  completionRate: number; // done30 / created30, capped at 100
  estimatedOpenMin: number;
  subtasksOpen: number;
}

export function taskStats(tasks: Task[], today: string, zone: string): TaskStats {
  const t = DateTime.fromISO(today, { zone });
  const local = (iso: string) => DateTime.fromISO(iso).setZone(zone).toISODate()!;
  const open = tasks.filter((x) => x.status === "open");
  const age = (x: Task) => Math.max(0, Math.round(t.diff(DateTime.fromISO(local(x.createdAt), { zone }), "days").days));
  const weekEnd = t.plus({ days: 7 }).toISODate()!;
  const since = (n: number) => t.minus({ days: n }).toISODate()!;
  const done = tasks.filter((x) => x.completedAt);
  const projects = new Map<string, { open: number; done: number }>();
  for (const x of tasks.filter((x) => x.project && x.status !== "cancelled")) {
    const p = projects.get(x.project!) ?? { open: 0, done: 0 };
    p[x.status === "done" ? "done" : "open"]++;
    projects.set(x.project!, p);
  }
  const oldest = [...open].sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
  const done30 = done.filter((x) => local(x.completedAt!) > since(30)).length;
  const created30 = tasks.filter((x) => local(x.createdAt) > since(30)).length;
  return {
    open: open.length,
    overdue: open.filter((x) => x.due && x.due < today).length,
    dueThisWeek: open.filter((x) => x.due && x.due >= today && x.due <= weekEnd).length,
    noDate: open.filter((x) => !x.due).length,
    byPriority: ["urgent", "high", "normal", "low"].map((priority) => ({ priority, count: open.filter((x) => x.priority === priority).length })),
    byProject: [...projects].map(([project, v]) => ({ project, ...v })).sort((a, b) => b.open - a.open).slice(0, 8),
    avgAgeDays: open.length ? Math.round(sum(open.map(age)) / open.length) : 0,
    oldest: oldest ? { id: oldest.id, title: oldest.title, ageDays: age(oldest) } : undefined,
    done7: done.filter((x) => local(x.completedAt!) > since(7)).length,
    done30,
    created30,
    completionRate: created30 ? Math.min(100, Math.round((done30 / created30) * 100)) : 0,
    estimatedOpenMin: sum(open.map((x) => x.estimateMin ?? 0)),
    subtasksOpen: sum(open.map((x) => (x.subtasks ?? []).filter((s) => !s.done).length)),
  };
}

// ------------------------------------------------------------------ time progress

export interface TimeProgress {
  day: number; // % of waking day (7:00–23:00)
  week: number;
  month: number;
  year: number;
  dayOfYear: number;
  daysInYear: number;
  week_no: number;
  daysLeftYear: number;
  quarter: number;
}

export function timeProgress(now: DateTime): TimeProgress {
  const pct = (a: DateTime, b: DateTime) => Math.max(0, Math.min(100, Math.round((now.diff(a).as("milliseconds") / b.diff(a).as("milliseconds")) * 1000) / 10));
  const y0 = now.startOf("year");
  const daysInYear = now.isInLeapYear ? 366 : 365;
  return {
    day: pct(now.startOf("day").plus({ hours: 7 }), now.startOf("day").plus({ hours: 23 })),
    week: pct(now.startOf("week"), now.startOf("week").plus({ weeks: 1 })),
    month: pct(now.startOf("month"), now.startOf("month").plus({ months: 1 })),
    year: pct(y0, y0.plus({ years: 1 })),
    dayOfYear: now.ordinal,
    daysInYear,
    week_no: now.weekNumber,
    daysLeftYear: daysInYear - now.ordinal,
    quarter: now.quarter,
  };
}

// ------------------------------------------------------------------ activity timeline

export const ACTIVITY_GROUPS: Record<string, { icon: string; label: string }> = {
  task: { icon: "☐", label: "Tasks" },
  note: { icon: "📝", label: "Notes" },
  idea: { icon: "💡", label: "Notes" },
  capture: { icon: "✦", label: "Tasks" },
  commitment: { icon: "🤝", label: "Promises" },
  habit: { icon: "🔥", label: "Habits" },
  focus: { icon: "⏱", label: "Focus" },
  expense: { icon: "💸", label: "Money" },
  prefs: { icon: "⚙", label: "Settings" },
  goal: { icon: "🎯", label: "Goals" },
  journal: { icon: "📓", label: "Journal" },
  training: { icon: "💪", label: "Training" },
  coach: { icon: "🎾", label: "Coaching" },
  player: { icon: "🎾", label: "Coaching" },
  stock: { icon: "📈", label: "Money" },
  digest: { icon: "📈", label: "Money" },
  application: { icon: "💼", label: "Career" },
  reading: { icon: "📚", label: "Reading" },
  calendar: { icon: "📅", label: "Calendar" },
  briefing: { icon: "☀", label: "Briefings" },
  review: { icon: "📊", label: "Reviews" },
  undo: { icon: "↶", label: "Undo" },
  backup: { icon: "💾", label: "Backups" },
  memory: { icon: "🧠", label: "Memory" },
  notify: { icon: "✉", label: "Notifications" },
  email: { icon: "✉", label: "Messages" },
  outbox: { icon: "✉", label: "Messages" },
  project: { icon: "📁", label: "Projects" },
  countdown: { icon: "⏳", label: "Countdowns" },
  log: { icon: "📌", label: "Log" },
};

export interface ActivityItem {
  id: string;
  at: string;
  kind: string;
  group: string;
  icon: string;
  summary: string;
  outcome: AuditEntry["outcome"];
  risk: AuditEntry["risk"];
}

export function activity(entries: AuditEntry[], opts: { group?: string; q?: string; limit?: number } = {}) {
  const items: ActivityItem[] = entries
    .filter((e) => e.mode === "live")
    .map((e) => {
      const g = ACTIVITY_GROUPS[e.kind.split(".")[0]] ?? { icon: "•", label: "Other" };
      return { id: e.id, at: e.at, kind: e.kind, group: g.label, icon: g.icon, summary: e.summary, outcome: e.outcome, risk: e.risk };
    })
    .reverse();
  const counts = new Map<string, number>();
  for (const i of items) counts.set(i.group, (counts.get(i.group) ?? 0) + 1);
  const q = opts.q?.toLowerCase().trim();
  const filtered = items.filter((i) => (!opts.group || i.group === opts.group) && (!q || i.summary.toLowerCase().includes(q)));
  const perDay = new Map<string, number>();
  for (const i of items) perDay.set(i.at.slice(0, 10), (perDay.get(i.at.slice(0, 10)) ?? 0) + 1);
  return {
    items: filtered.slice(0, opts.limit ?? 200),
    total: filtered.length,
    groups: [...counts].map(([group, count]) => ({ group, count, icon: Object.values(ACTIVITY_GROUPS).find((g) => g.label === group)?.icon ?? "•" })).sort((a, b) => b.count - a.count),
    perDay: [...perDay].map(([day, count]) => ({ day, count })).sort((a, b) => a.day.localeCompare(b.day)).slice(-30),
    external: items.filter((i) => i.risk === "external").length,
  };
}

/** Audit entries that mention a record (by id in the payload, or its title in the summary). */
export function historyFor(entries: AuditEntry[], id: string, title?: string, limit = 25): ActivityItem[] {
  const t = title?.toLowerCase().slice(0, 40);
  return activity(
    entries.filter((e) => {
      const p = JSON.stringify(e.payload ?? "");
      return p.includes(`"${id}"`) || (t && t.length > 3 && e.summary.toLowerCase().includes(t));
    }),
    { limit },
  ).items;
}

// ------------------------------------------------------------------ month calendar

export interface MonthCell {
  day: string;
  inMonth: boolean;
  items: { kind: "event" | "task" | "school" | "deadline" | "countdown" | "goal" | "bill"; title: string; time?: string }[];
}

export function monthGrid(input: {
  month: string; // yyyy-LL
  zone: string;
  events: { title: string; start: string; allDay?: boolean; source?: string }[];
  tasks: Task[];
  extra: { day: string; kind: MonthCell["items"][number]["kind"]; title: string }[];
}): MonthCell[] {
  const first = DateTime.fromISO(`${input.month}-01`, { zone: input.zone });
  const start = first.startOf("week");
  const cells: MonthCell[] = [];
  for (let i = 0; i < 42; i++) {
    const d = start.plus({ days: i });
    const key = d.toISODate()!;
    const items: MonthCell["items"] = [];
    for (const e of input.events) {
      const s = DateTime.fromISO(e.start).setZone(input.zone);
      if (s.toISODate() === key) items.push({ kind: e.source === "canvas" ? "school" : "event", title: e.title, time: e.allDay ? undefined : s.toFormat("HH:mm") });
    }
    for (const t of input.tasks) if (t.status === "open" && t.due === key) items.push({ kind: "task", title: t.title, time: t.dueTime });
    for (const x of input.extra) if (x.day === key) items.push({ kind: x.kind, title: x.title });
    items.sort((a, b) => (a.time ?? "99").localeCompare(b.time ?? "99"));
    cells.push({ day: key, inMonth: d.month === first.month, items });
    if (i >= 34 && d.month !== first.month && d.weekday === 7) break;
  }
  return cells;
}
