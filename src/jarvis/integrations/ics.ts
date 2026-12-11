import { DateTime } from "luxon";
import type { Vault } from "../memory/vault";
import type { CalendarEvent } from "../memory/schemas";
import type { CalendarSource, SourceStatus } from "./types";

/**
 * Read-only calendar from a private iCal link (Google Calendar → Settings → your calendar →
 * "Secret address in iCal format"). No Google Cloud setup needed. Supports all-day and timed
 * events, time zones, and common repeats (daily / weekly with days / monthly / yearly, INTERVAL,
 * COUNT, UNTIL, EXDATE, moved occurrences).
 */
interface RawEvent {
  uid: string;
  summary: string;
  location?: string;
  start: DateTime;
  end: DateTime;
  allDay: boolean;
  rrule?: string;
  exdates: number[];
  recurrenceId?: number;
  cancelled: boolean;
}

const unescape = (s: string) => s.replace(/\\n/gi, " ").replace(/\\([,;\\])/g, "$1").trim();

function parseTime(value: string, params: string, zone: string): { dt: DateTime; allDay: boolean } | undefined {
  if (/VALUE=DATE(?!-)/i.test(params) || /^\d{8}$/.test(value)) {
    const dt = DateTime.fromFormat(value.slice(0, 8), "yyyyMMdd", { zone });
    return dt.isValid ? { dt, allDay: true } : undefined;
  }
  const tzid = params.match(/TZID=("?)([^;:"]+)\1/i)?.[2];
  const utc = value.endsWith("Z");
  const dt = DateTime.fromFormat(value.replace(/Z$/, ""), "yyyyMMdd'T'HHmmss", { zone: utc ? "utc" : tzid && DateTime.now().setZone(tzid).isValid ? tzid : zone });
  return dt.isValid ? { dt, allDay: false } : undefined;
}

export function parseIcs(text: string, zone: string): RawEvent[] {
  const lines = text.replace(/\r\n[ \t]/g, "").replace(/\n[ \t]/g, "").split(/\r?\n/);
  const out: RawEvent[] = [];
  let cur: Partial<RawEvent> & { exdates: number[] } | undefined;
  for (const line of lines) {
    if (line === "BEGIN:VEVENT") {
      cur = { exdates: [], cancelled: false };
      continue;
    }
    if (line === "END:VEVENT") {
      if (cur?.start && cur.uid !== undefined) {
        const end = cur.end ?? (cur.allDay ? cur.start.plus({ days: 1 }) : cur.start.plus({ hours: 1 }));
        out.push({ uid: cur.uid, summary: cur.summary ?? "(no title)", location: cur.location, start: cur.start, end, allDay: Boolean(cur.allDay), rrule: cur.rrule, exdates: cur.exdates, recurrenceId: cur.recurrenceId, cancelled: Boolean(cur.cancelled) });
      }
      cur = undefined;
      continue;
    }
    if (!cur) continue;
    const idx = line.indexOf(":");
    if (idx < 0) continue;
    const left = line.slice(0, idx);
    const value = line.slice(idx + 1);
    const [name, ...rest] = left.split(";");
    const params = rest.join(";");
    switch (name.toUpperCase()) {
      case "UID":
        cur.uid = value;
        break;
      case "SUMMARY":
        cur.summary = unescape(value);
        break;
      case "LOCATION":
        cur.location = unescape(value) || undefined;
        break;
      case "STATUS":
        cur.cancelled = value.toUpperCase() === "CANCELLED";
        break;
      case "RRULE":
        cur.rrule = value;
        break;
      case "DTSTART": {
        const t = parseTime(value, params, zone);
        if (t) {
          cur.start = t.dt;
          cur.allDay = t.allDay;
        }
        break;
      }
      case "DTEND": {
        const t = parseTime(value, params, zone);
        if (t) cur.end = t.dt;
        break;
      }
      case "EXDATE":
        for (const v of value.split(",")) {
          const t = parseTime(v, params, zone);
          if (t) cur.exdates.push(t.dt.toMillis());
        }
        break;
      case "RECURRENCE-ID": {
        const t = parseTime(value, params, zone);
        if (t) cur.recurrenceId = t.dt.toMillis();
        break;
      }
    }
  }
  return out;
}

const DAYS: Record<string, number> = { MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6, SU: 7 };

/** Occurrence starts of one event inside [from, to). */
export function occurrences(ev: RawEvent, from: DateTime, to: DateTime, zone: string): DateTime[] {
  const dur = ev.end.diff(ev.start);
  if (!ev.rrule) return ev.start < to && ev.start.plus(dur) > from ? [ev.start] : [];
  const rule = Object.fromEntries(ev.rrule.split(";").map((p) => p.split("=") as [string, string]));
  const freq = rule.FREQ;
  const interval = Math.max(1, Number(rule.INTERVAL ?? 1));
  const count = rule.COUNT ? Number(rule.COUNT) : Infinity;
  const until = rule.UNTIL ? parseTime(rule.UNTIL, "", zone)?.dt : undefined;
  const byday = rule.BYDAY ? rule.BYDAY.split(",") : [];
  const ex = new Set(ev.exdates);
  const local = ev.start.setZone(ev.allDay ? zone : ev.start.zoneName ?? zone);
  const out: DateTime[] = [];
  let n = 0;
  const consider = (d: DateTime) => {
    if (d < local) return true;
    if (until && d > until) return false;
    if (n >= count) return false;
    n++;
    if (!ex.has(d.toMillis()) && d < to && d.plus(dur) > from) out.push(d);
    return d < to;
  };
  const withTime = (day: DateTime) => day.set({ hour: local.hour, minute: local.minute, second: local.second });
  for (let i = 0, guard = 0; guard < 3000; i++, guard++) {
    if (freq === "DAILY") {
      if (!consider(local.plus({ days: i * interval }))) break;
    } else if (freq === "WEEKLY") {
      const weekStart = local.startOf("week").plus({ weeks: i * interval });
      const days = byday.length ? byday.map((d) => DAYS[d.slice(-2)]).filter(Boolean).sort((a, b) => a - b) : [local.weekday];
      let cont = true;
      for (const wd of days) if (!(cont = consider(withTime(weekStart.plus({ days: wd - 1 }))))) break;
      if (!cont) break;
    } else if (freq === "MONTHLY") {
      const month = local.startOf("month").plus({ months: i * interval });
      let day: DateTime | undefined;
      const nth = byday[0]?.match(/^(-?\d)?(MO|TU|WE|TH|FR|SA|SU)$/);
      if (nth && nth[1]) {
        const k = Number(nth[1]);
        const wd = DAYS[nth[2]];
        if (k > 0) {
          const first = month.plus({ days: (wd - month.weekday + 7) % 7 });
          day = first.plus({ weeks: k - 1 });
        } else {
          const last = month.endOf("month").startOf("day");
          day = last.minus({ days: (last.weekday - wd + 7) % 7 }).minus({ weeks: -k - 1 });
        }
        if (day.month !== month.month) day = undefined;
      } else {
        const md = Number(rule.BYMONTHDAY ?? local.day);
        if (md <= (month.daysInMonth ?? 28)) day = month.set({ day: md });
      }
      if (day && !consider(withTime(day))) break;
      if (month > to) break;
    } else if (freq === "YEARLY") {
      if (!consider(local.plus({ years: i * interval }))) break;
    } else break;
  }
  return out;
}

export function expandIcs(text: string, fromIso: string, toIso: string, zone: string): CalendarEvent[] {
  const events = parseIcs(text, zone);
  const from = DateTime.fromISO(fromIso);
  const to = DateTime.fromISO(toIso);
  const moved = new Map<string, Set<number>>();
  for (const e of events) if (e.recurrenceId !== undefined) (moved.get(e.uid) ?? moved.set(e.uid, new Set()).get(e.uid)!).add(e.recurrenceId);
  const out: CalendarEvent[] = [];
  for (const e of events) {
    if (e.cancelled && e.recurrenceId === undefined) continue;
    const dur = e.end.diff(e.start);
    const starts = e.recurrenceId !== undefined ? (e.cancelled ? [] : occurrences({ ...e, rrule: undefined }, from, to, zone)) : occurrences(e, from, to, zone);
    for (const s of starts) {
      if (e.recurrenceId === undefined && moved.get(e.uid)?.has(s.toMillis())) continue;
      out.push({ id: `ics_${e.uid}_${s.toMillis()}`, title: e.summary, start: s.toISO()!, end: s.plus(dur).toISO()!, allDay: e.allDay, location: e.location, calendar: "Google (link)", source: "ics" });
    }
  }
  return out.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
}

export class IcsCalendar implements CalendarSource {
  private lastError?: string;
  constructor(private vault: Vault, private urls: string[], private zone: string, private env: NodeJS.ProcessEnv, private fetchImpl: typeof fetch = fetch) {}
  status(): SourceStatus {
    if (this.lastError) return { name: "Calendar (private link)", provides: "calendar", state: "error", detail: this.lastError };
    return { name: `Calendar (private link${this.urls.length > 1 ? `s ×${this.urls.length}` : ""})`, provides: "calendar", state: "connected" };
  }
  async listEvents(fromIso: string, toIso: string): Promise<CalendarEvent[]> {
    const all: CalendarEvent[] = [];
    await Promise.all(
      this.urls.map(async (url, i) => {
        const key = `ics-${i}-${url.length}`;
        let text = this.vault.readCache<{ text: string }>(key, 10 * 60 * 1000)?.text;
        if (!text && this.env.JARVIS_OFFLINE !== "1") {
          try {
            const res = await this.fetchImpl(url.replace(/^webcal:/i, "https:"), { signal: AbortSignal.timeout(10000) });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            text = await res.text();
            if (!text.includes("BEGIN:VCALENDAR")) throw new Error("that link isn't an iCal calendar");
            this.vault.writeCache(key, { text });
          } catch (e) {
            this.lastError = `couldn't load your calendar link (${(e as Error).message})`;
          }
        }
        text ??= this.vault.readCache<{ text: string }>(key, 30 * 864e5)?.text;
        if (text) all.push(...expandIcs(text, fromIso, toIso, this.zone));
      }),
    );
    return all;
  }
}
