import { DateTime, Interval } from "luxon";

/**
 * All scheduling math lives here and is pure: the model never does arithmetic on times.
 * Storage is UTC; recurrence is expressed in local wall time + IANA zone so DST is handled.
 */
export const toLocal = (isoUtc: string, tz: string) => DateTime.fromISO(isoUtc, { zone: "utc" }).setZone(tz);
export const utcIso = (dt: DateTime) => dt.toUTC().toISO({ suppressMilliseconds: false })!;

export function localDate(isoUtc: string | Date, tz: string): string {
  const d = typeof isoUtc === "string" ? isoUtc : isoUtc.toISOString();
  return toLocal(d, tz).toISODate()!;
}

/** "Fri, Apr 17 · 2:00 PM EDT" */
export function fmtLocal(isoUtc: string, tz: string, opts: { date?: boolean; zone?: boolean } = {}) {
  const dt = toLocal(isoUtc, tz);
  const t = dt.toFormat("h:mm a");
  const parts = [] as string[];
  if (opts.date !== false) parts.push(dt.toFormat("ccc, LLL d"));
  parts.push(opts.zone === false ? t : `${t} ${dt.offsetNameShort}`);
  return parts.join(" · ");
}
export function fmtRange(startIso: string, endIso: string, tz: string) {
  const s = toLocal(startIso, tz);
  const e = toLocal(endIso, tz);
  return `${s.toFormat("ccc, LLL d")} · ${s.toFormat("h:mm")}–${e.toFormat("h:mm a")} ${e.offsetNameShort}`;
}

/** Relative wording plus absolute date: "today (Fri, Apr 17)". */
export function relativeDay(isoUtc: string, nowUtc: Date, tz: string): string {
  const d = toLocal(isoUtc, tz).startOf("day");
  const n = DateTime.fromJSDate(nowUtc).setZone(tz).startOf("day");
  const diff = Math.round(d.diff(n, "days").days);
  const abs = d.toFormat("ccc, LLL d");
  if (diff === 0) return `today (${abs})`;
  if (diff === 1) return `tomorrow (${abs})`;
  if (diff === -1) return `yesterday (${abs})`;
  if (diff > 1 && diff < 7) return `in ${diff} days (${abs})`;
  if (diff < 0) return `${-diff} days ago (${abs})`;
  return abs;
}

/** Local "HH:mm" on a local date -> UTC ISO. Handles DST gaps by luxon's forward shift. */
export function localTimeToUtc(localDateStr: string, hhmm: string, tz: string): string {
  const [h, m] = hhmm.split(":").map(Number);
  return utcIso(DateTime.fromISO(localDateStr, { zone: tz }).set({ hour: h, minute: m, second: 0, millisecond: 0 }));
}

export function minutesBetween(aIso: string, bIso: string) {
  return Math.round((new Date(bIso).getTime() - new Date(aIso).getTime()) / 60000);
}

// ---------------- Recurrence ----------------
export interface WeeklyRule {
  days: number[]; // 1=Mon..7=Sun (luxon weekday)
  hour: number;
  minute: number;
}
const DAY_CODES = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];
export function parseWeeklyRule(rule: string): WeeklyRule {
  const parts = Object.fromEntries(rule.split(";").map((p) => p.split("=") as [string, string]));
  if (parts.FREQ !== "WEEKLY" && parts.FREQ !== "DAILY") throw new Error(`Unsupported recurrence: ${rule}`);
  const days =
    parts.FREQ === "DAILY" || !parts.BYDAY
      ? [1, 2, 3, 4, 5, 6, 7]
      : parts.BYDAY.split(",").map((c) => {
          const i = DAY_CODES.indexOf(c);
          if (i < 0) throw new Error(`Bad day ${c}`);
          return i + 1;
        });
  return { days, hour: Number(parts.BYHOUR ?? 7), minute: Number(parts.BYMINUTE ?? 0) };
}
export function weeklyRuleToString(r: WeeklyRule) {
  return `FREQ=WEEKLY;BYDAY=${r.days.map((d) => DAY_CODES[d - 1]).join(",")};BYHOUR=${r.hour};BYMINUTE=${r.minute}`;
}
export function describeRule(rule: string, tz: string) {
  const r = parseWeeklyRule(rule);
  const t = DateTime.fromObject({ hour: r.hour, minute: r.minute }).toFormat("h:mm a");
  const days =
    r.days.length === 7 ? "Every day" : r.days.join() === "1,2,3,4,5" ? "Every weekday" : r.days.map((d) => DAY_CODES[d - 1]).join(", ");
  return `${days} at ${t} (${tz})`;
}

/**
 * Next occurrence strictly after `afterUtc`, computed in local wall time so a 7:00 a.m.
 * watch stays at 7:00 a.m. local across DST transitions.
 */
export function nextOccurrence(rule: string, tz: string, afterUtc: Date): string {
  const r = parseWeeklyRule(rule);
  const start = DateTime.fromJSDate(afterUtc).setZone(tz);
  for (let i = 0; i < 15; i++) {
    const day = start.plus({ days: i }).startOf("day");
    if (!r.days.includes(day.weekday)) continue;
    const cand = day.set({ hour: r.hour, minute: r.minute });
    if (cand.toMillis() > afterUtc.getTime()) return utcIso(cand);
  }
  throw new Error("No occurrence within 15 days");
}

// ---------------- Intervals ----------------
export interface Block {
  start: string; // UTC ISO
  end: string;
  label?: string;
}
export function overlapMinutes(a: Block, b: Block): number {
  const i = Interval.fromDateTimes(DateTime.fromISO(a.start), DateTime.fromISO(a.end)).intersection(
    Interval.fromDateTimes(DateTime.fromISO(b.start), DateTime.fromISO(b.end)),
  );
  return i ? Math.round(i.length("minutes")) : 0;
}
