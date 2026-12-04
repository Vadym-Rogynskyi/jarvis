import { getDb, one, type Db, type DbKind } from "@/lib/db";
import { DEMO_REFERENCE_ISO, systemClock, type Clock } from "@/lib/clock";
import type { CalendarProvider, ListingProvider, MailReader, MailSender, ModelClient, ResearchProvider } from "./providers/types";
import { buildProviders } from "./providers";

/**
 * Every private read/write receives a Ctx. userId comes only from a verified session
 * (or the worker's job row), never from request input, so changing an id in a URL
 * cannot reach another user's rows: repositories always add `AND user_id = ctx.userId`.
 */
export interface Providers {
  model: ModelClient | null; // null => deterministic local engine
  research: ResearchProvider | null;
  listings: ListingProvider | null;
  calendar: CalendarProvider; // local calendar if nothing connected
  mail: MailSender | null;
  /** Read-only inbox access for the bill watcher; null unless the owner opted in (gmail.readonly). */
  mailReader: MailReader | null;
  emailNotifier: { send(to: string, subject: string, text: string, idempotencyKey: string): Promise<{ id: string }> } | null;
}

export interface Ctx {
  mode: DbKind; // "personal" | "demo"
  userId: string;
  db: Db;
  clock: Clock;
  tz: string;
  providers: Providers;
  lane: "interactive" | "scheduled";
}

export interface CtxOverrides {
  clock?: Clock;
  db?: Db;
  providers?: Partial<Providers>;
  lane?: Ctx["lane"];
}

/** Demo clock: fixed reference day; time-of-day advances with the visitor's real elapsed time (max 8h). */
export function demoClock(startedAtIso: string): Clock {
  const ref = new Date(DEMO_REFERENCE_ISO).getTime();
  const started = new Date(startedAtIso).getTime();
  return { now: () => new Date(ref + Math.min(Math.max(Date.now() - started, 0), 8 * 3600_000)) };
}

export function makeCtx(mode: DbKind, userId: string, o: CtxOverrides = {}, demoStartedAt?: string): Ctx {
  const db = o.db ?? getDb(mode);
  const pref = one<{ timezone: string }>(db, "SELECT timezone FROM preferences WHERE user_id = ?", userId);
  const clock = o.clock ?? (mode === "demo" ? demoClock(demoStartedAt ?? new Date().toISOString()) : systemClock);
  const base: Ctx = {
    mode,
    userId,
    db,
    clock,
    tz: pref?.timezone ?? "America/New_York",
    lane: o.lane ?? "interactive",
    providers: undefined as unknown as Providers,
  };
  base.providers = { ...buildProviders(base), ...(o.providers ?? {}) };
  return base;
}

export const nowIso = (ctx: Ctx) => ctx.clock.now().toISOString();
