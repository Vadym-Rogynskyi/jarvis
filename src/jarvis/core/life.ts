import { DateTime } from "luxon";
import { daysBetween } from "./dates";
import type { Commitment, Countdown, Expense, FocusSession, Habit, Project, Task } from "../memory/schemas";

// ---------------------------------------------------------------- recurrence

const WD: Record<string, number> = { mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 7 };
const WD_NAMES = ["", "mon", "tue", "wed", "thu", "fri", "sat", "sun"];

/**
 * Normalize a human repeat phrase to a rule string, or null.
 * "every day"/"daily" → daily · "every weekday"/"weekdays" → weekdays · "every mon and thu" → weekly:mon,thu
 * "weekly"/"every week" → weekly:<today> · "monthly"/"every month" → monthly:<today's date> · "every month on the 1st" → monthly:1
 * "every 3 days" → every:3d · "every 2 weeks" → every:2w
 */
export function parseRepeat(phrase: string, today: DateTime): string | null {
  const s = phrase.toLowerCase().trim().replace(/\s+/g, " ");
  if (/^(every ?day|daily)$/.test(s)) return "daily";
  if (/^(every weekday|weekdays|every workday)$/.test(s)) return "weekdays";
  if (/^(weekly|every week)$/.test(s)) return `weekly:${WD_NAMES[today.weekday]}`;
  if (/^(monthly|every month)$/.test(s)) return `monthly:${today.day}`;
  let m = s.match(/^every month on the (\d{1,2})(?:st|nd|rd|th)?$/) ?? s.match(/^monthly on the (\d{1,2})(?:st|nd|rd|th)?$/);
  if (m && +m[1] >= 1 && +m[1] <= 31) return `monthly:${+m[1]}`;
  m = s.match(/^every (\d{1,2}) ?(days?|d|weeks?|w)$/);
  if (m && +m[1] > 0) return `every:${+m[1]}${m[2].startsWith("w") ? "w" : "d"}`;
  m = s.match(/^every ((?:mon|tue|wed|thu|fri|sat|sun)[a-z]*(?:(?:,| and |, and | ) ?(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*)*)$/);
  if (m) {
    const days = [...new Set(m[1].split(/,| and | /).filter(Boolean).map((d) => d.slice(0, 3)))].filter((d) => d in WD);
    days.sort((a, b) => WD[a] - WD[b]);
    return days.length ? `weekly:${days.join(",")}` : null;
  }
  return null;
}

/** The first due day strictly after `from` (YYYY-MM-DD) for a rule. */
export function nextOccurrence(rule: string, from: string): string | null {
  const d = DateTime.fromISO(from);
  const iso = (x: DateTime) => x.toISODate() as string;
  if (rule === "daily") return iso(d.plus({ days: 1 }));
  if (rule === "weekdays") {
    let n = d.plus({ days: 1 });
    while (n.weekday > 5) n = n.plus({ days: 1 });
    return iso(n);
  }
  let m = rule.match(/^weekly:([a-z,]+)$/);
  if (m) {
    const set = new Set(m[1].split(",").map((x) => WD[x]).filter(Boolean));
    for (let i = 1; i <= 7; i++) if (set.has(d.plus({ days: i }).weekday)) return iso(d.plus({ days: i }));
    return null;
  }
  m = rule.match(/^monthly:(\d{1,2})$/);
  if (m) {
    const want = +m[1];
    let candidate = d.set({ day: Math.min(want, d.daysInMonth ?? 28) });
    if (candidate <= d) {
      const next = d.plus({ months: 1 }).startOf("month");
      candidate = next.set({ day: Math.min(want, next.daysInMonth ?? 28) });
    }
    return iso(candidate);
  }
  m = rule.match(/^every:(\d+)([dw])$/);
  if (m) return iso(d.plus(m[2] === "w" ? { weeks: +m[1] } : { days: +m[1] }));
  return null;
}

export function describeRepeat(rule: string): string {
  if (rule === "daily") return "every day";
  if (rule === "weekdays") return "every weekday";
  let m = rule.match(/^weekly:(.+)$/);
  if (m) return `every ${m[1].split(",").map((x) => x[0].toUpperCase() + x.slice(1)).join(", ")}`;
  m = rule.match(/^monthly:(\d+)$/);
  if (m) return `monthly on the ${ordinal(+m[1])}`;
  m = rule.match(/^every:(\d+)([dw])$/);
  if (m) return `every ${m[1]} ${m[2] === "w" ? "weeks" : "days"}`;
  return rule;
}

function ordinal(n: number): string {
  const s = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

// ---------------------------------------------------------------- habits

export function isScheduled(h: Pick<Habit, "schedule">, day: string): boolean {
  const wd = DateTime.fromISO(day).weekday;
  if (h.schedule === "daily") return true;
  if (h.schedule === "weekdays") return wd <= 5;
  const m = h.schedule.match(/^weekly:([a-z,]+)$/);
  if (m) return m[1].split(",").some((x) => WD[x] === wd);
  return true;
}

/**
 * Current streak: consecutive scheduled days done, counting back from today.
 * Today only breaks the streak once it's over, so an unchecked today doesn't reset it.
 */
export function habitStreak(h: Habit, today: string): number {
  const done = new Set(h.log);
  let streak = 0;
  let d = DateTime.fromISO(today);
  for (let i = 0; i < 1000; i++, d = d.minus({ days: 1 })) {
    const day = d.toISODate() as string;
    if (!isScheduled(h, day)) continue;
    if (done.has(day)) streak++;
    else if (day === today) continue;
    else break;
  }
  return streak;
}

/** First day a habit counts from: the day it was created, or its earliest check-in if older. */
export function habitStart(h: Habit): string {
  const created = h.createdAt.slice(0, 10);
  return h.log.length && h.log[0] < created ? h.log[0] : created;
}

export function habitRate(h: Habit, today: string, days = 7): { done: number; scheduled: number } {
  const done = new Set(h.log);
  const start = habitStart(h);
  let s = 0;
  let c = 0;
  for (let i = 0; i < days; i++) {
    const day = DateTime.fromISO(today).minus({ days: i }).toISODate() as string;
    if (day < start) break;
    if (!isScheduled(h, day)) continue;
    s++;
    if (done.has(day)) c++;
  }
  return { done: c, scheduled: s };
}

export function parseHabitSchedule(input: string | undefined, today: DateTime): string {
  if (!input) return "daily";
  const r = parseRepeat(input.startsWith("every") || input === "daily" || input === "weekdays" ? input : `every ${input}`, today);
  if (r === "daily" || r === "weekdays" || r?.startsWith("weekly:")) return r;
  throw new Error(`Habit schedule "${input}" not understood. Try: daily, weekdays, "mon wed fri".`);
}

// ---------------------------------------------------------------- money

const CATEGORY_WORDS: Record<string, string[]> = {
  food: ["lunch", "dinner", "breakfast", "coffee", "groceries", "grocery", "food", "restaurant", "pizza", "snack", "starbucks", "chipotle", "meal"],
  transport: ["gas", "fuel", "uber", "lyft", "parking", "bus", "train", "toll", "car wash"],
  bills: ["rent", "phone", "internet", "electric", "water", "insurance", "utilities", "subscription", "netflix", "spotify"],
  school: ["books", "textbook", "tuition", "course", "printing", "supplies"],
  health: ["pharmacy", "doctor", "medicine", "gym", "copay"],
  sport: ["tennis", "strings", "racket", "balls", "shoes"],
  shopping: ["amazon", "clothes", "target", "walmart"],
  fun: ["movie", "game", "concert", "bar", "tickets"],
};

export function guessCategory(text: string, tags: string[] = []): string {
  if (tags.length) return tags[0];
  const t = text.toLowerCase();
  for (const [cat, words] of Object.entries(CATEGORY_WORDS)) if (words.some((w) => new RegExp(`\\b${w}\\b`).test(t))) return cat;
  return "other";
}

/** "$12.50 lunch", "spent 30 on gas", "12 coffee" (with prefix $:) → amount + note. */
export function parseExpense(text: string): { amount: number; note: string } | null {
  const s = text.trim();
  let m = s.match(/^\$\s?(\d+(?:[.,]\d{1,2})?)\s*(?:on |for )?(.*)$/i) ?? s.match(/^(?:spent|paid)\s+\$?(\d+(?:[.,]\d{1,2})?)\s*(?:on |for )?(.*)$/i);
  if (!m) m = s.match(/^(\d+(?:[.,]\d{1,2})?)\s*(?:usd|dollars|bucks)\s*(?:on |for )?(.*)$/i);
  if (!m) return null;
  const amount = Number(m[1].replace(",", "."));
  if (!(amount > 0)) return null;
  return { amount, note: m[2].trim() };
}

export interface MoneySummary {
  month: string;
  total: number;
  budget?: number;
  byCategory: { category: string; total: number }[];
  today: number;
  recent: Expense[];
  /** Spending pace: at this rate, where the month lands. */
  projected: number;
}

export function moneySummary(expenses: Expense[], today: string, budget?: number): MoneySummary {
  const month = today.slice(0, 7);
  const mine = expenses.filter((e) => e.day.startsWith(month));
  const total = round(mine.reduce((a, e) => a + e.amount, 0));
  const cats = new Map<string, number>();
  for (const e of mine) cats.set(e.category, (cats.get(e.category) ?? 0) + e.amount);
  const dayOfMonth = Number(today.slice(8, 10));
  const daysInMonth = DateTime.fromISO(today).daysInMonth ?? 30;
  return {
    month,
    total,
    budget,
    byCategory: [...cats].map(([category, t]) => ({ category, total: round(t) })).sort((a, b) => b.total - a.total),
    today: round(mine.filter((e) => e.day === today).reduce((a, e) => a + e.amount, 0)),
    recent: [...expenses].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 8),
    projected: round((total / Math.max(1, dayOfMonth)) * daysInMonth),
  };
}
const round = (n: number) => Math.round(n * 100) / 100;

// ---------------------------------------------------------------- focus

export function focusMinutes(sessions: FocusSession[], day: string, zone: string): number {
  return sessions.filter((s) => DateTime.fromISO(s.at).setZone(zone).toISODate() === day).reduce((a, s) => a + s.minutes, 0);
}

// ---------------------------------------------------------------- countdowns

export function countdownLines(items: Countdown[], today: string): { id: string; title: string; day: string; days: number }[] {
  return items
    .map((c) => ({ id: c.id, title: c.title, day: c.day, days: daysBetween(today, c.day) }))
    .filter((c) => c.days >= 0)
    .sort((a, b) => a.days - b.days);
}

// ---------------------------------------------------------------- weekly review

export interface WeeklyReview {
  weekStart: string;
  weekEnd: string;
  completed: { title: string; project?: string; day: string }[];
  slipped: { id: string; title: string; due: string }[];
  created: number;
  promisesOpen: { text: string; to?: string; due?: string }[];
  promisesClosed: number;
  habits: { name: string; done: number; scheduled: number; streak: number }[];
  focusMinutes: number;
  spent: number;
  spentByCategory: { category: string; total: number }[];
  projects: { name: string; slug: string; doneThisWeek: number; open: number; deadline?: string; quiet: boolean }[];
  nextWeek: { title: string; due: string }[];
  wins: string[];
  suggestions: string[];
}

export function weeklyReview(input: {
  today: string;
  zone: string;
  tasks: Task[];
  commitments: Commitment[];
  habits: Habit[];
  focus: FocusSession[];
  expenses: Expense[];
  projects: Project[];
  /** 0 = this week (Mon–Sun containing today), 1 = last week. */
  weeksAgo?: number;
}): WeeklyReview {
  const start = DateTime.fromISO(input.today).startOf("week").minus({ weeks: input.weeksAgo ?? 0 });
  const end = start.plus({ days: 6 });
  const s = start.toISODate() as string;
  const e = end.toISODate() as string;
  const local = (iso: string) => DateTime.fromISO(iso).setZone(input.zone).toISODate() as string;
  const inWeek = (day: string) => day >= s && day <= e;
  const refDay = e < input.today ? e : input.today;

  const completed = input.tasks
    .filter((t) => t.completedAt && inWeek(local(t.completedAt)))
    .map((t) => ({ title: t.title, project: t.project, day: local(t.completedAt!) }))
    .sort((a, b) => a.day.localeCompare(b.day));
  const slipped = input.tasks.filter((t) => t.status === "open" && t.due && t.due < refDay).map((t) => ({ id: t.id, title: t.title, due: t.due! }));
  const created = input.tasks.filter((t) => inWeek(local(t.createdAt))).length;
  const habits = input.habits
    .filter((h) => !h.archived)
    .map((h) => {
      let done = 0;
      let scheduled = 0;
      const since = habitStart(h);
      for (let d = start; d <= end && (d.toISODate() as string) <= input.today; d = d.plus({ days: 1 })) {
        const day = d.toISODate() as string;
        if (day < since || !isScheduled(h, day)) continue;
        scheduled++;
        if (h.log.includes(day)) done++;
      }
      return { name: h.name, done, scheduled, streak: habitStreak(h, input.today) };
    });
  const focus = input.focus.filter((f) => inWeek(local(f.at))).reduce((a, f) => a + f.minutes, 0);
  const exp = input.expenses.filter((x) => inWeek(x.day));
  const cats = new Map<string, number>();
  for (const x of exp) cats.set(x.category, (cats.get(x.category) ?? 0) + x.amount);
  const projects = input.projects
    .filter((p) => p.status === "active")
    .map((p) => {
      const doneThisWeek = completed.filter((c) => c.project === p.slug).length;
      return {
        name: p.name,
        slug: p.slug,
        doneThisWeek,
        open: input.tasks.filter((t) => t.project === p.slug && t.status === "open").length,
        deadline: p.deadline,
        quiet: doneThisWeek === 0 && !inWeek(local(p.lastActivityAt)),
      };
    });
  const nextStart = end.plus({ days: 1 }).toISODate() as string;
  const nextEnd = end.plus({ days: 7 }).toISODate() as string;
  const nextWeek = input.tasks
    .filter((t) => t.status === "open" && t.due && t.due >= nextStart && t.due <= nextEnd)
    .map((t) => ({ title: t.title, due: t.due! }))
    .sort((a, b) => a.due.localeCompare(b.due));
  const promisesOpen = input.commitments.filter((c) => c.status === "open").map((c) => ({ text: c.text, to: c.to, due: c.due }));
  const promisesClosed = input.commitments.filter((c) => c.status !== "open" && inWeek(local(c.updatedAt))).length;

  const wins: string[] = [];
  if (completed.length) wins.push(`Finished ${completed.length} task${completed.length === 1 ? "" : "s"}`);
  if (focus >= 60) wins.push(`${Math.round((focus / 60) * 10) / 10}h of focused work`);
  for (const h of habits) if (h.scheduled && h.done === h.scheduled) wins.push(`Perfect week on "${h.name}"`);
  if (promisesClosed) wins.push(`Closed ${promisesClosed} promise${promisesClosed === 1 ? "" : "s"}`);

  const suggestions: string[] = [];
  if (slipped.length) suggestions.push(`${slipped.length} overdue: reschedule or drop them (jarvis snooze <id> mon)`);
  for (const p of projects) if (p.quiet) suggestions.push(`${p.name} had no progress: pick one next step`);
  for (const p of projects) if (p.open === 0 && !p.quiet) suggestions.push(`${p.name} has no open task: what's next?`);
  for (const h of habits) if (h.scheduled >= 3 && h.done / h.scheduled < 0.5) suggestions.push(`"${h.name}" at ${h.done}/${h.scheduled}: make it smaller or move its time`);
  if (promisesOpen.some((p) => p.due && p.due < input.today)) suggestions.push("You have overdue promises: message those people today");

  return {
    weekStart: s,
    weekEnd: e,
    completed,
    slipped,
    created,
    promisesOpen,
    promisesClosed,
    habits,
    focusMinutes: focus,
    spent: round(exp.reduce((a, x) => a + x.amount, 0)),
    spentByCategory: [...cats].map(([category, total]) => ({ category, total: round(total) })).sort((a, b) => b.total - a.total),
    projects,
    nextWeek,
    wins,
    suggestions,
  };
}

export function renderReviewMarkdown(r: WeeklyReview, currency = "$"): string {
  const out: string[] = [`# Week ${r.weekStart} → ${r.weekEnd}`, ""];
  out.push("## Wins", ...(r.wins.length ? r.wins.map((w) => `- ${w}`) : ["- (a quiet week; that's allowed)"]), "");
  out.push(`## Done (${r.completed.length})`, ...(r.completed.length ? r.completed.map((c) => `- ${c.day.slice(5)} ${c.title}${c.project ? ` +${c.project}` : ""}`) : ["- nothing marked done"]), "");
  if (r.slipped.length) out.push("## Slipped", ...r.slipped.map((x) => `- ${x.title} (was due ${x.due}) \`${x.id}\``), "");
  if (r.habits.length) out.push("## Habits", ...r.habits.map((h) => `- ${h.name}: ${h.done}/${h.scheduled} · streak ${h.streak}`), "");
  out.push("## Numbers", `- Focus: ${Math.round(r.focusMinutes)} min`, `- New tasks: ${r.created}`, `- Spent: ${currency}${r.spent.toFixed(2)}${r.spentByCategory.length ? ` (${r.spentByCategory.map((c) => `${c.category} ${currency}${c.total.toFixed(0)}`).join(", ")})` : ""}`, "");
  if (r.projects.length) out.push("## Projects", ...r.projects.map((p) => `- ${p.name}: ${p.doneThisWeek} done, ${p.open} open${p.deadline ? `, deadline ${p.deadline}` : ""}${p.quiet ? " · quiet" : ""}`), "");
  if (r.promisesOpen.length) out.push("## Open promises", ...r.promisesOpen.map((p) => `- ${p.to ? `To ${p.to}: ` : ""}${p.text}${p.due ? ` (due ${p.due})` : ""}`), "");
  out.push("## Next week", ...(r.nextWeek.length ? r.nextWeek.map((n) => `- ${n.due} ${n.title}`) : ["- nothing dated yet"]), "");
  if (r.suggestions.length) out.push("## Suggestions", ...r.suggestions.map((s) => `- ${s}`), "");
  return out.join("\n");
}
