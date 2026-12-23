/**
 * Routines: user-defined automations ("when X, do Y"). Pure: decides what is due; I/O lives in the assistant.
 * Actions are local only (task, note, notification, review, briefing, agent write-up). Nothing external
 * (email, calendar, money) can be triggered by a routine; agents still need a typed "yes" for those.
 */
import type { DateTime } from "luxon";

export const TRIGGERS = ["daily", "weekdays", "weekly", "market_close", "rain_tomorrow", "overdue", "monthly"] as const;
export const ACTIONS = ["task", "note", "notify", "review", "briefing", "agent", "plan_day", "wrapped", "tidy", "rewind", "shutdown", "week_plan"] as const;
export type TriggerType = (typeof TRIGGERS)[number];
export type ActionType = (typeof ACTIONS)[number];

export type RoutineLike = {
  id: string;
  name: string;
  enabled: boolean;
  trigger: { type: TriggerType; time?: string; weekday?: number; threshold?: number; monthday?: number };
  action: { type: ActionType; text?: string; agent?: string };
  lastRunAt?: string;
};

export type RoutineCtx = {
  now: DateTime; // in the user's zone
  rainTomorrowPct?: number;
  overdueCount: number;
  marketClosedToday: boolean; // the recap ran today (weekday after the close)
};

const WD = ["", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const hm = (t?: string) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(t ?? "");
  return m ? Number(m[1]) * 60 + Number(m[2]) : undefined;
};
const fmtTime = (t?: string) => {
  const v = hm(t);
  if (v === undefined) return "";
  const h = Math.floor(v / 60), m = v % 60;
  return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`;
};

export function describeTrigger(t: RoutineLike["trigger"]): string {
  switch (t.type) {
    case "daily": return `Every day at ${fmtTime(t.time ?? "08:00")}`;
    case "weekdays": return `Weekdays at ${fmtTime(t.time ?? "08:00")}`;
    case "weekly": return `Every ${WD[t.weekday ?? 7]} at ${fmtTime(t.time ?? "18:00")}`;
    case "market_close": return "After the US market closes";
    case "rain_tomorrow": return `If rain tomorrow is ${t.threshold ?? 50}%+ (checked at ${fmtTime(t.time ?? "20:00")})`;
    case "overdue": return `If ${t.threshold ?? 1}+ tasks are overdue (checked at ${fmtTime(t.time ?? "09:00")})`;
    case "monthly": return `Every month on day ${t.monthday ?? 1} at ${fmtTime(t.time ?? "09:00")}`;
  }
}

export function describeAction(a: RoutineLike["action"]): string {
  const txt = a.text ? `"${a.text.length > 60 ? a.text.slice(0, 59) + "…" : a.text}"` : "";
  switch (a.type) {
    case "task": return `add task ${txt}`;
    case "note": return `write ${txt} on today's page`;
    case "notify": return `notify me ${txt}`;
    case "review": return "save the weekly review";
    case "briefing": return "save today's briefing";
    case "agent": return `ask ${a.agent ?? "Jarvis"} ${txt} and save the answer`;
    case "plan_day": return "plan my day around my events and save it";
    case "wrapped": return "make my Weekly Wrapped and save it";
    case "tidy": return "move overdue tasks to today";
    case "rewind": return "save my year-so-far Rewind";
    case "week_plan": return "plan my week ahead";
    case "shutdown": return "shut down the day: carry unfinished to tomorrow, pick tomorrow's top 3";
  }
}

/** Returns the reason a routine is due now, or undefined. Each routine runs at most once per day. */
export function routineDue(r: RoutineLike, c: RoutineCtx): string | undefined {
  if (!r.enabled) return undefined;
  const today = c.now.toISODate();
  if (r.lastRunAt && r.lastRunAt.slice(0, 10) === today) return undefined;
  const mins = c.now.hour * 60 + c.now.minute;
  const at = (dflt: string) => mins >= (hm(r.trigger.time) ?? hm(dflt)!);
  switch (r.trigger.type) {
    case "daily": return at("08:00") ? "scheduled" : undefined;
    case "weekdays": return c.now.weekday <= 5 && at("08:00") ? "scheduled" : undefined;
    case "weekly": return c.now.weekday === (r.trigger.weekday ?? 7) && at("18:00") ? "scheduled" : undefined;
    case "market_close": return c.marketClosedToday ? "market closed" : undefined;
    case "rain_tomorrow": return at("20:00") && (c.rainTomorrowPct ?? 0) >= (r.trigger.threshold ?? 50) ? `rain ${c.rainTomorrowPct}% tomorrow` : undefined;
    case "monthly": return c.now.day === (r.trigger.monthday ?? 1) && at("09:00") ? "scheduled" : undefined;
    case "overdue": return at("09:00") && c.overdueCount >= (r.trigger.threshold ?? 1) ? `${c.overdueCount} overdue` : undefined;
  }
}

/** Ready-made routines offered in the UI (one click to add). */
export const ROUTINE_TEMPLATES: { name: string; icon: string; trigger: RoutineLike["trigger"]; action: RoutineLike["action"] }[] = [
  { name: "Sunday weekly review", icon: "🗓", trigger: { type: "weekly", weekday: 7, time: "18:00" }, action: { type: "review" } },
  { name: "Umbrella check", icon: "☔", trigger: { type: "rain_tomorrow", threshold: 50, time: "20:00" }, action: { type: "notify", text: "Rain tomorrow: take an umbrella and plan indoor practice" } },
  { name: "Overdue nudge", icon: "⏰", trigger: { type: "overdue", threshold: 1, time: "09:00" }, action: { type: "notify", text: "You have overdue tasks: pick one and finish it first" } },
  { name: "Weekday shutdown", icon: "🌙", trigger: { type: "weekdays", time: "21:30" }, action: { type: "task", text: "Plan tomorrow's top 3 (5 min) today" } },
  { name: "Market close journal", icon: "📊", trigger: { type: "market_close" }, action: { type: "note", text: "Market closed: what did I learn from my watchlist today?" } },
  { name: "Friday portfolio coach", icon: "🤖", trigger: { type: "weekly", weekday: 5, time: "17:00" }, action: { type: "agent", agent: "research", text: "Review my practice portfolio and watchlist this week in 5 bullets: what moved, what I learned, one thing to study next. Educational only." } },
  { name: "Morning briefing saved", icon: "☀", trigger: { type: "weekdays", time: "07:30" }, action: { type: "briefing" } },
  { name: "Morning auto-plan", icon: "🧭", trigger: { type: "weekdays", time: "07:45" }, action: { type: "plan_day" } },
  { name: "Morning tidy-up", icon: "🧹", trigger: { type: "daily", time: "07:00" }, action: { type: "tidy" } },
  { name: "Sunday week plan", icon: "📅", trigger: { type: "weekly", weekday: 7, time: "19:00" }, action: { type: "week_plan" } },
  { name: "Evening shutdown", icon: "🌙", trigger: { type: "daily", time: "21:00" }, action: { type: "shutdown" } },
  { name: "Monthly Rewind", icon: "🎆", trigger: { type: "monthly", monthday: 1, time: "09:00" }, action: { type: "rewind" } },
  { name: "Sunday Wrapped", icon: "🎬", trigger: { type: "weekly", weekday: 7, time: "20:00" }, action: { type: "wrapped" } },
];
