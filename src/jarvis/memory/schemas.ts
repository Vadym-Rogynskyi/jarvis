import { z } from "zod";

/**
 * Every file in the vault has a schema here. Collections are stored as
 * `{ "schemaVersion": 1, "items": [...] }` so a future migration can tell
 * old files from new ones. Timestamps are ISO 8601 with offset; calendar
 * dates (due, deadline) are plain `YYYY-MM-DD` in the user's timezone.
 */
export const SCHEMA_VERSION = 1;

const ts = z.iso.datetime({ offset: true });
const day = z.iso.date();
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "expected HH:mm");
const slug = z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "lowercase letters, digits and dashes");

export const PrioritySchema = z.enum(["low", "normal", "high", "urgent"]);
export type Priority = z.infer<typeof PrioritySchema>;

const base = {
  id: z.string().min(3),
  createdAt: ts,
  updatedAt: ts,
  /** Where the record came from: "cli", "capture", "shell", or an adapter name such as "gmail". */
  source: z.string().min(1),
};

export const TaskSchema = z.object({
  ...base,
  title: z.string().min(1),
  status: z.enum(["open", "done", "cancelled"]),
  priority: PrioritySchema,
  project: slug.optional(),
  tags: z.array(z.string()).default([]),
  people: z.array(z.string()).default([]),
  due: day.optional(),
  dueTime: hhmm.optional(),
  estimateMin: z.number().int().positive().optional(),
  snoozedUntil: day.optional(),
  completedAt: ts.optional(),
  notes: z.string().optional(),
  /** Recurrence rule, e.g. "daily", "weekdays", "weekly:mon,thu", "monthly:1", "every:3d", "every:2w". */
  repeat: z.string().optional(),
  /** Checklist inside a task. */
  subtasks: z.array(z.object({ id: z.string(), text: z.string().min(1), done: z.boolean().default(false) })).optional(),
});
export type Task = z.infer<typeof TaskSchema>;

export const NoteSchema = z.object({
  ...base,
  kind: z.enum(["note", "idea"]),
  text: z.string().min(1),
  project: slug.optional(),
  tags: z.array(z.string()).default([]),
  people: z.array(z.string()).default([]),
});
export type Note = z.infer<typeof NoteSchema>;

/** Something you promised someone. Kept separate from tasks so the briefing can say "you owe". */
export const CommitmentSchema = z.object({
  ...base,
  text: z.string().min(1),
  to: z.string().optional(),
  due: day.optional(),
  status: z.enum(["open", "kept", "dropped"]),
  project: slug.optional(),
  tags: z.array(z.string()).default([]),
});
export type Commitment = z.infer<typeof CommitmentSchema>;

export const ProjectSchema = z.object({
  slug,
  name: z.string().min(1),
  status: z.enum(["active", "paused", "done"]),
  /** Free label used for grouping: school, club, coaching, work, personal, money... */
  area: z.string().optional(),
  deadline: day.optional(),
  description: z.string().optional(),
  createdAt: ts,
  updatedAt: ts,
  lastActivityAt: ts,
});
export type Project = z.infer<typeof ProjectSchema>;

export const BriefingSectionId = z.enum([
  "weather",
  "schedule",
  "priorities",
  "deadlines",
  "commitments",
  "inbox",
  "bills",
  "habits",
  "projects",
  "money",
  "countdowns",
  "markets",
  "news",
  "tech",
  "yesterday",
]);
export type BriefingSectionId = z.infer<typeof BriefingSectionId>;
export const DEFAULT_SECTIONS: BriefingSectionId[] = BriefingSectionId.options;
/** The section list Phase 1 wrote into preferences.json; such files get upgraded to the new default. */
/** The default list shipped before the AI & tech section existed; such files are upgraded too. */
export const PHASE2_SECTIONS = ["weather", "schedule", "priorities", "deadlines", "commitments", "inbox", "bills", "habits", "projects", "money", "countdowns", "markets", "news", "yesterday"];
export const PHASE1_SECTIONS = ["schedule", "priorities", "deadlines", "commitments", "inbox", "bills", "projects", "markets", "news", "yesterday"];

export const PreferencesSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION).default(SCHEMA_VERSION),
  name: z.string().default("there"),
  timezone: z.string().default("America/New_York"),
  workday: z.object({ start: hhmm, end: hhmm }).default({ start: "08:00", end: "18:00" }),
  briefing: z
    .object({
      sections: z.array(BriefingSectionId).default(DEFAULT_SECTIONS),
      topN: z.number().int().min(1).max(10).default(3),
      horizonDays: z.number().int().min(1).max(60).default(7),
      staleProjectDays: z.number().int().min(1).max(90).default(7),
      minFreeBlockMin: z.number().int().min(15).max(240).default(45),
    })
    .default({ sections: DEFAULT_SECTIONS, topN: 3, horizonDays: 7, staleProjectDays: 7, minFreeBlockMin: 45 }),
  watchlist: z
    .object({ tickers: z.array(z.string()).default([]), topics: z.array(z.string()).default([]) })
    .default({ tickers: [], topics: [] }),
  notify: z
    .object({
      email: z.string().email().optional(),
      /** Send the morning briefing to `email` at 7:00. */
      morningEmail: z.boolean().default(false),
      /** Windows notifications from the background Jarvis. */
      toasts: z.boolean().default(true),
      morningTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default("07:00"),
      wrapTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default("21:00"),
    })
    .default({ morningEmail: false, toasts: true, morningTime: "07:00", wrapTime: "21:00" }),
  /** Phone access over Wi-Fi, protected by a secret key. */
  phone: z.object({ enabled: z.boolean().default(false), key: z.string().optional(), port: z.number().int().default(4778) }).default({ enabled: false, port: 4778 }),
  theme: z.enum(["auto", "dark", "light"]).default("auto"),
  /** Where you are, for weather. Set with `jarvis location "Hickory, NC"`. */
  location: z.object({ name: z.string(), lat: z.number(), lon: z.number() }).optional(),
  money: z
    .object({ currency: z.string().default("USD"), monthlyBudget: z.number().positive().optional() })
    .default({ currency: "USD" }),
  focus: z.object({ defaultMinutes: z.number().int().min(5).max(180).default(25), dailyGoalMin: z.number().int().min(0).max(960).default(120) }).default({ defaultMinutes: 25, dailyGoalMin: 120 }),
});
export type Preferences = z.infer<typeof PreferencesSchema>;

/** Raw, append-only record of everything typed into `jarvis capture`. Nothing is ever lost. */
export const CaptureSchema = z.object({
  id: z.string(),
  at: ts,
  raw: z.string(),
  classifiedAs: z.enum(["task", "note", "idea", "commitment", "log", "expense"]),
  refId: z.string().optional(),
});
export type Capture = z.infer<typeof CaptureSchema>;

/** A habit you want to keep. `log` holds the days it was done (YYYY-MM-DD). */
export const HabitSchema = z.object({
  ...base,
  name: z.string().min(1),
  /** "daily", "weekdays", or "weekly:mon,wed,fri". */
  schedule: z.string().default("daily"),
  log: z.array(day).default([]),
  archived: z.boolean().default(false),
});
export type Habit = z.infer<typeof HabitSchema>;

export const ExpenseSchema = z.object({
  ...base,
  day,
  amount: z.number().positive(),
  currency: z.string().default("USD"),
  category: z.string().default("other"),
  note: z.string().default(""),
});
export type Expense = z.infer<typeof ExpenseSchema>;

export const CountdownSchema = z.object({
  ...base,
  title: z.string().min(1),
  day,
});
export type Countdown = z.infer<typeof CountdownSchema>;

/** One finished focus session (append-only log). */
export const FocusSessionSchema = z.object({
  id: z.string(),
  at: ts,
  minutes: z.number().positive().max(600),
  taskId: z.string().optional(),
  label: z.string().default(""),
});
export type FocusSession = z.infer<typeof FocusSessionSchema>;

export const WeatherSchema = z.object({
  place: z.string(),
  current: z.object({ temp: z.number(), code: z.number(), wind: z.number().optional(), feels: z.number().optional(), humidity: z.number().optional(), gusts: z.number().optional() }),
  days: z.array(
    z.object({ day, max: z.number(), min: z.number(), rainPct: z.number().optional(), code: z.number(), sunrise: z.string().optional(), sunset: z.string().optional(), uv: z.number().optional(), rainIn: z.number().optional(), windMax: z.number().optional() }),
  ),
  /** Next ~24 hours. */
  hours: z.array(z.object({ time: z.string(), temp: z.number(), code: z.number(), rainPct: z.number().optional(), wind: z.number().optional() })).optional(),
  unit: z.enum(["F", "C"]).default("F"),
  asOf: ts,
});
export type Weather = z.infer<typeof WeatherSchema>;

/** Tennis coaching: a player you coach. */
export const PlayerSchema = z.object({
  ...base,
  name: z.string().min(1),
  level: z.string().default(""),
  goals: z.string().default(""),
  notes: z.string().default(""),
  archived: z.boolean().default(false),
});
export type Player = z.infer<typeof PlayerSchema>;

/** Tennis coaching: one practice / lesson you ran. */
export const CoachSessionSchema = z.object({
  ...base,
  day,
  minutes: z.number().int().positive().max(600).default(90),
  focus: z.string().default(""),
  players: z.array(z.string()).default([]),
  notes: z.string().default(""),
});
export type CoachSession = z.infer<typeof CoachSessionSchema>;

/** Investment Club: a stock you follow, with your thesis. */
export const StockNoteSchema = z.object({
  ...base,
  symbol: z.string().min(1),
  thesis: z.string().default(""),
  stance: z.enum(["watch", "bull", "bear", "hold"]).default("watch"),
  target: z.number().positive().optional(),
});
export type StockNote = z.infer<typeof StockNoteSchema>;

/** A goal (semester, year, life) with milestones, an optional number to hit, and links to a project or habit. */
export const GoalSchema = z.object({
  ...base,
  title: z.string().min(1),
  why: z.string().default(""),
  area: z.string().default("personal"),
  targetDay: day.optional(),
  milestones: z.array(z.object({ id: z.string(), text: z.string().min(1), done: z.boolean().default(false) })).default([]),
  metric: z.object({ current: z.number(), target: z.number(), unit: z.string().default("") }).optional(),
  project: slug.optional(),
  habitId: z.string().optional(),
  status: z.enum(["active", "done", "dropped"]).default("active"),
});
export type Goal = z.infer<typeof GoalSchema>;

/** One journal entry per day: mood, energy, a win, gratitude. */
export const JournalSchema = z.object({
  ...base,
  day,
  mood: z.number().int().min(1).max(5),
  energy: z.number().int().min(1).max(5).optional(),
  win: z.string().default(""),
  gratitude: z.string().default(""),
  note: z.string().default(""),
});
export type JournalEntry = z.infer<typeof JournalSchema>;

/** A training session for yourself (tennis, gym, run…). Load = minutes × RPE. */
export const TrainingSchema = z.object({
  ...base,
  day,
  kind: z.enum(["tennis", "gym", "run", "mobility", "match", "other"]).default("tennis"),
  minutes: z.number().int().positive().max(600),
  rpe: z.number().int().min(1).max(10).default(6),
  note: z.string().default(""),
});
export type Training = z.infer<typeof TrainingSchema>;

/** Read-later / learning queue. */
export const ReadingSchema = z.object({
  ...base,
  title: z.string().min(1),
  url: z.string().optional(),
  kind: z.enum(["article", "video", "book", "paper", "podcast", "course"]).default("article"),
  status: z.enum(["queue", "done"]).default("queue"),
  doneAt: ts.optional(),
  tags: z.array(z.string()).default([]),
});
export type Reading = z.infer<typeof ReadingSchema>;

/** Practice portfolio trade: simulated, no real money or broker involved. */
export const PaperTradeSchema = z.object({
  ...base,
  symbol: z.string().regex(/^[A-Z.^=-]{1,10}$/),
  side: z.enum(["buy", "sell"]),
  qty: z.number().positive(),
  price: z.number().positive(),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  note: z.string().optional(),
});
export type PaperTrade = z.infer<typeof PaperTradeSchema>;

/** Price / move / RSI alert, checked by the scheduler while markets are open. Reminds only; never trades. */
export const PriceAlertSchema = z.object({
  ...base,
  symbol: z.string().regex(/^[A-Z.^=-]{1,10}$/),
  kind: z.enum(["above", "below", "move", "rsi_above", "rsi_below"]),
  value: z.number().positive(),
  note: z.string().optional(),
  active: z.boolean().default(true),
  lastFiredAt: z.string().optional(),
  firedCount: z.number().int().nonnegative().default(0),
});
export type PriceAlert = z.infer<typeof PriceAlertSchema>;

/** End-of-day value of the practice portfolio (one per trading day). */
export const EquitySnapshotSchema = z.object({ ...base, day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), total: z.number(), cash: z.number(), invested: z.number(), returnPct: z.number() });
export type EquitySnapshot = z.infer<typeof EquitySnapshotSchema>;

/** User-defined automation: when <trigger>, do <action>. Local actions only. */
export const RoutineSchema = z.object({
  ...base,
  name: z.string().min(1).max(80),
  icon: z.string().max(8).optional(), // emoji can be several UTF-16 units (ZWJ, variation selectors)
  enabled: z.boolean().default(true),
  trigger: z.object({ type: z.enum(["daily", "weekdays", "weekly", "market_close", "rain_tomorrow", "overdue", "monthly"]), time: z.string().regex(/^\d{1,2}:\d{2}$/).optional(), weekday: z.number().int().min(1).max(7).optional(), threshold: z.number().min(0).max(100).optional(), monthday: z.number().int().min(1).max(28).optional() }),
  action: z.object({ type: z.enum(["task", "note", "notify", "review", "briefing", "agent", "plan_day", "wrapped", "tidy", "rewind", "shutdown", "week_plan"]), text: z.string().max(1000).optional(), agent: z.string().optional() }),
  lastRunAt: z.string().optional(),
  runCount: z.number().int().nonnegative().default(0),
  lastResult: z.string().optional(),
});
export type Routine = z.infer<typeof RoutineSchema>;

/** Career: a job / internship application. */
export const ApplicationSchema = z.object({
  ...base,
  company: z.string().min(1),
  role: z.string().default(""),
  status: z.enum(["idea", "applied", "interview", "offer", "rejected"]).default("idea"),
  deadline: day.optional(),
  link: z.string().optional(),
  notes: z.string().default(""),
});
export type Application = z.infer<typeof ApplicationSchema>;

export const CalendarEventSchema = z.object({
  id: z.string(),
  title: z.string(),
  start: ts,
  end: ts,
  allDay: z.boolean().default(false),
  location: z.string().optional(),
  calendar: z.string().optional(),
  source: z.string().default("vault"),
});
export type CalendarEvent = z.infer<typeof CalendarEventSchema>;

export const BillSchema = z.object({
  id: z.string(),
  payee: z.string(),
  amount: z.number().nonnegative(),
  currency: z.string().default("USD"),
  due: day,
  status: z.enum(["due", "paid"]),
  source: z.string(),
});
export type Bill = z.infer<typeof BillSchema>;

export const MailItemSchema = z.object({
  id: z.string(),
  from: z.string(),
  subject: z.string(),
  receivedAt: ts,
  needsReply: z.boolean(),
  snippet: z.string().optional(),
  source: z.string(),
});
export type MailItem = z.infer<typeof MailItemSchema>;

export const NewsItemSchema = z.object({
  title: z.string(),
  outlet: z.string(),
  points: z.number().optional(),
  comments: z.number().optional(),
  url: z.string().url().optional(),
  publishedAt: ts.optional(),
  topic: z.string().optional(),
});
export type NewsItem = z.infer<typeof NewsItemSchema>;

export const MarketQuoteSchema = z.object({
  symbol: z.string(),
  price: z.number(),
  changePct: z.number(),
  asOf: ts,
  name: z.string().optional(),
  currency: z.string().optional(),
  dayHigh: z.number().optional(),
  dayLow: z.number().optional(),
  high52: z.number().optional(),
  low52: z.number().optional(),
  volume: z.number().optional(),
  prevClose: z.number().optional(),
  exchange: z.string().optional(),
});
/** Daily closes for a symbol (1 month by default). */
export const HIST_RANGES = ["1mo", "3mo", "6mo", "ytd", "1y", "2y", "5y"] as const;
export type HistRange = (typeof HIST_RANGES)[number];
/** Daily bars up to 1y, weekly bars for 2y/5y. open/high/low/volume are optional (older caches have close only). */
export const PriceHistorySchema = z.object({ symbol: z.string(), range: z.string(), interval: z.string().optional(), points: z.array(z.object({ day: z.string(), open: z.number().optional(), high: z.number().optional(), low: z.number().optional(), close: z.number(), volume: z.number().optional() })), asOf: ts });
export type PriceHistory = z.infer<typeof PriceHistorySchema>;
export type MarketQuote = z.infer<typeof MarketQuoteSchema>;

export const RiskSchema = z.enum(["read", "local_write", "external"]);
export type Risk = z.infer<typeof RiskSchema>;

export const AuditEntrySchema = z.object({
  id: z.string(),
  at: ts,
  kind: z.string(),
  risk: RiskSchema,
  mode: z.enum(["live", "dry-run"]),
  outcome: z.enum(["applied", "simulated", "declined", "queued", "failed"]),
  summary: z.string(),
  payload: z.unknown().optional(),
  error: z.string().optional(),
});
export type AuditEntry = z.infer<typeof AuditEntrySchema>;

export const PendingActionSchema = z.object({
  id: z.string(),
  createdAt: ts,
  updatedAt: ts,
  kind: z.string(),
  risk: RiskSchema,
  irreversible: z.boolean().default(false),
  summary: z.string(),
  preview: z.string().optional(),
  payload: z.unknown(),
  status: z.enum(["pending", "approved", "rejected", "executed", "failed"]),
  error: z.string().optional(),
});
export type PendingAction = z.infer<typeof PendingActionSchema>;

/** Wraps an item schema in the on-disk collection envelope. */
export function collectionSchema<T extends z.ZodTypeAny>(item: T) {
  return z.object({ schemaVersion: z.literal(SCHEMA_VERSION), items: z.array(item) });
}
