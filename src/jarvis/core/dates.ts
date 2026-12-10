import { DateTime } from "luxon";

/** A clock you can pin in tests (`--now` / `JARVIS_NOW`). */
export interface Clock {
  now(): DateTime;
}

export function makeClock(timezone: string, fixed?: string): Clock {
  if (fixed) {
    const dt = DateTime.fromISO(fixed, { zone: timezone });
    if (!dt.isValid) throw new Error(`Invalid --now value "${fixed}" (use ISO, e.g. 2026-12-10T07:30)`);
    return { now: () => dt };
  }
  return { now: () => DateTime.now().setZone(timezone) };
}

export function isValidZone(zone: string): boolean {
  return DateTime.now().setZone(zone).isValid;
}

export const isoDay = (dt: DateTime): string => dt.toISODate() as string;

const WEEKDAYS: Record<string, number> = {
  mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, weds: 3, wednesday: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6, sun: 7, sunday: 7,
};
const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6,
  jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10,
  nov: 11, november: 11, dec: 12, december: 12,
};

/**
 * Turn a human date phrase into `YYYY-MM-DD`, or null if it isn't one.
 * Understands: today, tonight, tomorrow/tmr, weekday names (the next one after today),
 * "next fri" (the one in the following week), "in 3 days", "3d", "2w", "next week",
 * "eow" (Friday), "eom", "dec 15", "15 dec", "12/15", "12/15/2027", "2026-12-15".
 */
export function parseDay(phrase: string, now: DateTime): string | null {
  const s = phrase.trim().toLowerCase().replace(/[.,]$/, "");
  if (!s) return null;
  const today = now.startOf("day");
  if (s === "today" || s === "tod" || s === "tonight" || s === "eod") return isoDay(today);
  if (s === "tomorrow" || s === "tmr" || s === "tmrw" || s === "tom") return isoDay(today.plus({ days: 1 }));
  if (s === "eow" || s === "end of week") return isoDay(nextWeekday(today, 5)); // today counts on a Friday
  if (s === "eom" || s === "end of month") return isoDay(today.endOf("month").startOf("day"));
  if (s === "next week") return isoDay(today.plus({ weeks: 1 }).startOf("week"));

  if (s in WEEKDAYS) return isoDay(nextWeekday(today.plus({ days: 1 }), WEEKDAYS[s]));
  const next = s.match(/^next\s+([a-z]+)$/);
  if (next && next[1] in WEEKDAYS) {
    return isoDay(today.plus({ weeks: 1 }).startOf("week").plus({ days: WEEKDAYS[next[1]] - 1 }));
  }

  const rel = s.match(/^(?:in\s+)?(\d{1,3})\s*(d|day|days|w|wk|week|weeks|m|mo|month|months)$/);
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2].startsWith("d") ? "days" : rel[2].startsWith("w") ? "weeks" : "months";
    return isoDay(today.plus({ [unit]: n }));
  }

  const iso = DateTime.fromISO(s, { zone: now.zone });
  if (/^\d{4}-\d{2}-\d{2}$/.test(s) && iso.isValid) return isoDay(iso);

  const us = s.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?$/);
  if (us) return fromParts(now, Number(us[1]), Number(us[2]), us[3]);

  const md = s.match(/^([a-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s+(\d{4}))?$/);
  if (md && md[1] in MONTHS) return fromParts(now, MONTHS[md[1]], Number(md[2]), md[3]);
  const dm = s.match(/^(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)(?:\s+(\d{4}))?$/);
  if (dm && dm[2] in MONTHS) return fromParts(now, MONTHS[dm[2]], Number(dm[1]), dm[3]);

  return null;
}

/** Month/day without a year means the next such date (Jan 5 typed in December is next year). */
function fromParts(now: DateTime, month: number, dayOfMonth: number, year?: string): string | null {
  let y = year ? Number(year.length === 2 ? `20${year}` : year) : now.year;
  let dt = DateTime.fromObject({ year: y, month, day: dayOfMonth }, { zone: now.zone });
  if (!dt.isValid) return null;
  if (!year && dt < now.startOf("day")) {
    y += 1;
    dt = DateTime.fromObject({ year: y, month, day: dayOfMonth }, { zone: now.zone });
  }
  return dt.isValid ? isoDay(dt) : null;
}

function nextWeekday(today: DateTime, weekday: number): DateTime {
  const delta = (weekday - today.weekday + 7) % 7;
  return today.plus({ days: delta });
}

/** "3pm", "3:30pm", "15:30", "noon" → "15:00" style, else null. */
export function parseTime(phrase: string): string | null {
  const s = phrase.trim().toLowerCase();
  if (s === "noon") return "12:00";
  if (s === "midnight") return "00:00";
  const m = s.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/);
  if (!m) return null;
  let h = Number(m[1]);
  const min = m[2] ? Number(m[2]) : 0;
  if (!m[3] && !m[2]) return null; // a bare "3" is too ambiguous
  if (m[3] === "pm" && h < 12) h += 12;
  if (m[3] === "am" && h === 12) h = 0;
  if (h > 23 || min > 59) return null;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

export function daysBetween(fromDay: string, toDay: string): number {
  const a = DateTime.fromISO(fromDay);
  const b = DateTime.fromISO(toDay);
  return Math.round(b.diff(a, "days").days);
}

/** "overdue 2d", "today", "tomorrow", "Fri", "Dec 22". */
export function relativeDay(day: string, today: string): string {
  const d = daysBetween(today, day);
  if (d < 0) return `overdue ${-d}d`;
  if (d === 0) return "today";
  if (d === 1) return "tomorrow";
  const dt = DateTime.fromISO(day);
  if (d < 7) return dt.toFormat("ccc");
  return dt.toFormat("LLL d");
}
