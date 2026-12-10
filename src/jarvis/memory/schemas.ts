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
  "schedule",
  "priorities",
  "deadlines",
  "commitments",
  "inbox",
  "bills",
  "projects",
  "markets",
  "news",
  "yesterday",
]);
export type BriefingSectionId = z.infer<typeof BriefingSectionId>;
export const DEFAULT_SECTIONS: BriefingSectionId[] = BriefingSectionId.options;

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
  notify: z.object({ email: z.string().email().optional() }).default({}),
});
export type Preferences = z.infer<typeof PreferencesSchema>;

/** Raw, append-only record of everything typed into `jarvis capture`. Nothing is ever lost. */
export const CaptureSchema = z.object({
  id: z.string(),
  at: ts,
  raw: z.string(),
  classifiedAs: z.enum(["task", "note", "idea", "commitment", "log"]),
  refId: z.string().optional(),
});
export type Capture = z.infer<typeof CaptureSchema>;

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
});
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
