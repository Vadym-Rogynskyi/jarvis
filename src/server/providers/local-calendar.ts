import { all, one, run, type Db } from "@/lib/db";
import { newId } from "@/lib/ids";
import type { CalendarProvider, ProviderEvent } from "./types";

/** The always-available local calendar stored in Jarvis's own database. */
export function localCalendar(db: Db, userId: string, now: () => Date): CalendarProvider {
  return {
    id: "local",
    live: true,
    label: "Jarvis calendar (local)",
    async listEvents({ start, end }) {
      const rows = all<Record<string, string>>(
        db,
        "SELECT * FROM events WHERE user_id = ? AND calendar_id = 'local' AND status = 'confirmed' AND end_at > ? AND start_at < ? ORDER BY start_at",
        userId,
        start,
        end,
      );
      return rows.map(
        (r): ProviderEvent => ({
          providerEventId: r.provider_event_id,
          calendarId: "local",
          calendarLabel: r.calendar_label,
          title: r.title,
          start: r.start_at,
          end: r.end_at,
          timezone: r.timezone,
          location: r.location ?? undefined,
          description: r.description ?? undefined,
          attendees: r.attendees ? JSON.parse(r.attendees) : undefined,
          createdByJarvis: String(r.created_by_jarvis) === "1",
        }),
      );
    },
    async createEvent(ev, idempotencyKey) {
      const pid = `local_${idempotencyKey}`;
      const existing = one(db, "SELECT provider_event_id FROM events WHERE user_id = ? AND calendar_id = 'local' AND provider_event_id = ?", userId, pid);
      if (!existing) {
        run(
          db,
          `INSERT INTO events (id, user_id, calendar_id, calendar_label, provider_event_id, title, start_at, end_at, timezone, location, description, created_by_jarvis, updated_at)
           VALUES (?, ?, 'local', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          newId("evt"),
          userId,
          "Jarvis calendar (local)",
          pid,
          ev.title,
          ev.start,
          ev.end,
          ev.timezone,
          ev.location,
          ev.description,
          ev.createdByJarvis ? 1 : 0,
          now().toISOString(),
        );
      }
      return { providerEventId: pid };
    },
    async updateEvent(providerEventId, patch) {
      const r = run(
        db,
        "UPDATE events SET previous_start_at = start_at, start_at = ?, end_at = ?, updated_at = ? WHERE user_id = ? AND calendar_id = 'local' AND provider_event_id = ?",
        patch.start,
        patch.end,
        now().toISOString(),
        userId,
        providerEventId,
      );
      if (Number(r.changes) === 0) throw new Error("Event not found");
      return { providerEventId };
    },
    async deleteEvent(providerEventId) {
      run(db, "UPDATE events SET status = 'cancelled', updated_at = ? WHERE user_id = ? AND calendar_id = 'local' AND provider_event_id = ?", now().toISOString(), userId, providerEventId);
    },
  };
}
