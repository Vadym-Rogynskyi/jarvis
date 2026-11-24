import { DateTime } from "luxon";
import { all, one, run, tx } from "@/lib/db";
import { newId } from "@/lib/ids";
import { utcIso } from "@/lib/time";
import { nowIso, type Ctx } from "@/server/context";
import { markConnection } from "@/server/providers/google";
import { isProviderError } from "@/server/providers/types";

export interface EventRow {
  id: string;
  calendar_id: string;
  calendar_label: string;
  provider_event_id: string;
  title: string;
  start_at: string;
  end_at: string;
  timezone: string;
  location: string | null;
  attendees: string | null;
  description: string | null;
  created_by_jarvis: number;
  previous_start_at: string | null;
}

export type CoverageState = "ok" | "empty" | "revoked" | "stale" | "not_connected" | "error";
export interface CalendarCoverage {
  source: string;
  label: string;
  state: CoverageState;
  lastSuccessAt: string | null;
  lastError: string | null;
  message: string;
  nextStep?: string;
}

export const STALE_AFTER_MS = 6 * 3600_000;

export function dayRange(ctx: Ctx, offsetDays = 0, days = 1) {
  const d = DateTime.fromJSDate(ctx.clock.now()).setZone(ctx.tz).startOf("day").plus({ days: offsetDays });
  return { start: utcIso(d), end: utcIso(d.plus({ days })) };
}

/** Pulls from the active calendar provider into the local cache. Never throws: failures become coverage state. */
export async function syncCalendar(ctx: Ctx, range: { start: string; end: string }, signal?: AbortSignal): Promise<{ ok: boolean; error?: string; code?: string }> {
  const p = ctx.providers.calendar;
  if (p.id === "local") return { ok: true };
  try {
    const evs = await p.listEvents(range, signal);
    tx(ctx.db, () => {
      const seen = new Set<string>();
      for (const e of evs) {
        seen.add(e.providerEventId);
        const ex = one<EventRow>(ctx.db, "SELECT * FROM events WHERE user_id = ? AND calendar_id = ? AND provider_event_id = ?", ctx.userId, e.calendarId, e.providerEventId);
        if (ex) {
          run(
            ctx.db,
            `UPDATE events SET title = ?, previous_start_at = CASE WHEN start_at <> ? THEN start_at ELSE previous_start_at END, start_at = ?, end_at = ?, timezone = ?, location = ?, attendees = ?, description = ?, status = 'confirmed', updated_at = ? WHERE id = ?`,
            e.title, e.start, e.start, e.end, e.timezone, e.location, JSON.stringify(e.attendees ?? []), e.description, nowIso(ctx), ex.id,
          );
        } else {
          run(
            ctx.db,
            `INSERT INTO events (id, user_id, calendar_id, calendar_label, provider_event_id, title, start_at, end_at, timezone, location, attendees, description, created_by_jarvis, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            newId("evt"), ctx.userId, e.calendarId, e.calendarLabel, e.providerEventId, e.title, e.start, e.end, e.timezone, e.location, JSON.stringify(e.attendees ?? []), e.description, e.createdByJarvis ? 1 : 0, nowIso(ctx),
          );
        }
      }
      // Events in range that the provider no longer returns were deleted upstream.
      const cached = all<EventRow>(ctx.db, "SELECT * FROM events WHERE user_id = ? AND calendar_id <> 'local' AND status = 'confirmed' AND start_at < ? AND end_at > ?", ctx.userId, range.end, range.start);
      for (const c of cached) if (!seen.has(c.provider_event_id)) run(ctx.db, "UPDATE events SET status = 'cancelled', updated_at = ? WHERE id = ?", nowIso(ctx), c.id);
    });
    markConnection(ctx.db, ctx.userId, p.id, { status: "connected", success: true, error: null, now: nowIso(ctx) });
    return { ok: true };
  } catch (e) {
    const code = isProviderError(e) ? e.code : "unavailable";
    markConnection(ctx.db, ctx.userId, p.id, { status: code === "revoked" ? "revoked" : undefined, error: (e as Error).message, now: nowIso(ctx) });
    return { ok: false, error: (e as Error).message, code };
  }
}

export function eventsBetween(ctx: Ctx, start: string, end: string): EventRow[] {
  const src = ctx.providers.calendar.id === "local" ? "local" : null;
  return all<EventRow>(
    ctx.db,
    `SELECT * FROM events WHERE user_id = ? AND status = 'confirmed' AND end_at > ? AND start_at < ? ${src ? "AND calendar_id = 'local'" : ""} ORDER BY start_at`,
    ctx.userId,
    start,
    end,
  );
}

export function getEvent(ctx: Ctx, id: string) {
  return one<EventRow>(ctx.db, "SELECT * FROM events WHERE id = ? AND user_id = ?", id, ctx.userId);
}

/** Distinguishes: synced-and-empty, revoked, overdue sync, never connected. */
export function calendarCoverage(ctx: Ctx, eventCount: number, sync: { ok: boolean; error?: string; code?: string }): CalendarCoverage {
  const p = ctx.providers.calendar;
  if (p.id === "local") {
    const external = one<{ status: string; last_error: string | null; last_success_at: string | null }>(ctx.db, "SELECT status, last_error, last_success_at FROM connections WHERE user_id = ? AND provider = 'google_calendar'", ctx.userId);
    if (external?.status === "revoked") {
      return { source: "google_calendar", label: "Google Calendar", state: "revoked", lastSuccessAt: external.last_success_at, lastError: external.last_error, message: "Google Calendar access was revoked. Only events in your local Jarvis calendar are included.", nextStep: "Settings → Integrations → Reconnect Google Calendar" };
    }
    return { source: "local", label: p.label, state: eventCount ? "ok" : "empty", lastSuccessAt: nowIso(ctx), lastError: null, message: eventCount ? `${eventCount} event${eventCount === 1 ? "" : "s"} from your local calendar.` : "Your local calendar has no events today." };
  }
  const c = one<{ status: string; last_success_at: string | null; last_error: string | null }>(ctx.db, "SELECT status, last_success_at, last_error FROM connections WHERE user_id = ? AND provider = ?", ctx.userId, p.id);
  if (!c) return { source: p.id, label: p.label, state: "not_connected", lastSuccessAt: null, lastError: null, message: `${p.label} is not connected.`, nextStep: "Settings → Integrations → Connect Google Calendar" };
  if (c.status === "revoked" || sync.code === "revoked") {
    return { source: p.id, label: p.label, state: "revoked", lastSuccessAt: c.last_success_at, lastError: c.last_error, message: `${p.label} access was revoked, so today's events could not be read. Nothing below reflects your calendar.`, nextStep: "Settings → Integrations → Reconnect Google Calendar" };
  }
  const last = c.last_success_at ? new Date(c.last_success_at).getTime() : 0;
  if (!sync.ok && ctx.clock.now().getTime() - last > STALE_AFTER_MS) {
    return { source: p.id, label: p.label, state: "stale", lastSuccessAt: c.last_success_at, lastError: sync.error ?? c.last_error, message: c.last_success_at ? `Calendar sync is overdue (last success ${c.last_success_at}). Showing ${eventCount} cached event${eventCount === 1 ? "" : "s"} that may be out of date.` : "Calendar has never synced successfully.", nextStep: "Retry sync, or check Settings → Integrations" };
  }
  if (!sync.ok) {
    return { source: p.id, label: p.label, state: "error", lastSuccessAt: c.last_success_at, lastError: sync.error ?? null, message: `This refresh failed (${sync.error}); showing events from the sync at ${c.last_success_at}.`, nextStep: "Retry sync" };
  }
  return { source: p.id, label: p.label, state: eventCount ? "ok" : "empty", lastSuccessAt: c.last_success_at, lastError: null, message: eventCount ? `${eventCount} event${eventCount === 1 ? "" : "s"} synced.` : "Calendar synced successfully: no events today." };
}

export function addLocalEvent(ctx: Ctx, e: { title: string; start: string; end: string; location?: string; description?: string }) {
  const id = newId("evt");
  run(
    ctx.db,
    `INSERT INTO events (id, user_id, calendar_id, calendar_label, provider_event_id, title, start_at, end_at, timezone, location, description, updated_at) VALUES (?, ?, 'local', 'Jarvis calendar (local)', ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, ctx.userId, `local_${id}`, e.title, e.start, e.end, ctx.tz, e.location, e.description, nowIso(ctx),
  );
  return getEvent(ctx, id)!;
}
