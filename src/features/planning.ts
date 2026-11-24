import { DateTime } from "luxon";
import { utcIso, type Block } from "@/lib/time";

/**
 * Pure availability math. Inputs and outputs are UTC ISO; working hours are local wall time.
 * The model never computes times; it calls this through the find_availability tool.
 */
export interface SlotRequest {
  windowStart: string;
  windowEnd: string;
  requiredMinutes: number;
  busy: Block[];
  keepFree?: Block[];
  tz: string;
  workingStart?: string; // "09:00"
  workingEnd?: string; // "18:00"
  bufferMinutes?: number;
  minChunkMinutes?: number;
}
export interface SlotResult {
  slots: Block[];
  free: Block[];
  foundMinutes: number;
  shortfallMinutes: number;
  conflicts: Block[]; // busy blocks inside the window (for explanation)
}

const ms = (iso: string) => new Date(iso).getTime();
const toIso = (t: number) => new Date(t).toISOString();

function subtract(free: [number, number][], cut: [number, number]): [number, number][] {
  const out: [number, number][] = [];
  for (const [s, e] of free) {
    if (cut[1] <= s || cut[0] >= e) out.push([s, e]);
    else {
      if (cut[0] > s) out.push([s, cut[0]]);
      if (cut[1] < e) out.push([cut[1], e]);
    }
  }
  return out;
}

export function freeIntervals(req: Omit<SlotRequest, "requiredMinutes">): Block[] {
  let start = ms(req.windowStart);
  let end = ms(req.windowEnd);
  if (req.workingStart && req.workingEnd) {
    const day = DateTime.fromISO(req.windowStart, { zone: "utc" }).setZone(req.tz);
    const [ws, wsm] = req.workingStart.split(":").map(Number);
    const [we, wem] = req.workingEnd.split(":").map(Number);
    start = Math.max(start, day.set({ hour: ws, minute: wsm, second: 0, millisecond: 0 }).toMillis());
    end = Math.min(end, day.set({ hour: we, minute: wem, second: 0, millisecond: 0 }).toMillis());
  }
  if (end <= start) return [];
  const buf = (req.bufferMinutes ?? 0) * 60_000;
  let free: [number, number][] = [[start, end]];
  for (const b of req.busy) free = subtract(free, [ms(b.start) - buf, ms(b.end) + buf]);
  for (const k of req.keepFree ?? []) free = subtract(free, [ms(k.start), ms(k.end)]);
  return free.filter(([s, e]) => e > s).map(([s, e]) => ({ start: toIso(s), end: toIso(e) }));
}

export function findSlots(req: SlotRequest): SlotResult {
  const minChunk = (req.minChunkMinutes ?? 30) * 60_000;
  const free = freeIntervals(req);
  let remaining = req.requiredMinutes * 60_000;
  const slots: Block[] = [];
  for (const f of free) {
    if (remaining <= 0) break;
    const len = ms(f.end) - ms(f.start);
    if (len < Math.min(minChunk, remaining)) continue;
    const take = Math.min(len, remaining);
    slots.push({ start: f.start, end: toIso(ms(f.start) + take) });
    remaining -= take;
  }
  const found = req.requiredMinutes - Math.round(remaining / 60_000);
  const conflicts = req.busy.filter((b) => ms(b.end) > ms(req.windowStart) && ms(b.start) < ms(req.windowEnd));
  return { slots, free, foundMinutes: found, shortfallMinutes: Math.max(0, req.requiredMinutes - found), conflicts };
}

export interface Alternative {
  label: string;
  slots: Block[];
  note: string;
}

/** Concrete options when the window is too small. */
export function alternativesForShortfall(req: SlotRequest, result: SlotResult, nextDayFree?: Block[]): Alternative[] {
  const alts: Alternative[] = [];
  if (result.shortfallMinutes <= 0) return alts;
  // 1) Extend past the window end within working hours.
  const ext = findSlots({ ...req, windowStart: req.windowEnd, windowEnd: dayEnd(req), requiredMinutes: result.shortfallMinutes, keepFree: [] });
  if (ext.shortfallMinutes === 0 && ext.slots.length) {
    alts.push({ label: `Extend past ${local(req.windowEnd, req.tz)}`, slots: [...result.slots, ...ext.slots], note: `Adds ${result.shortfallMinutes} min after your window.` });
  }
  // 2) Do what fits now.
  if (result.foundMinutes > 0) alts.push({ label: `Shorten to ${result.foundMinutes} min`, slots: result.slots, note: `Leaves ${result.shortfallMinutes} min unscheduled.` });
  // 3) Next working day.
  if (nextDayFree?.length) {
    const nd = findSlots({ ...req, windowStart: nextDayFree[0].start, windowEnd: nextDayFree[nextDayFree.length - 1].end, busy: [], keepFree: [], requiredMinutes: req.requiredMinutes });
    if (nd.slots.length && nd.shortfallMinutes === 0) alts.push({ label: "Move all of it to the next working day", slots: nd.slots, note: "Keeps today's window untouched." });
  }
  return alts;
}

function dayEnd(req: SlotRequest) {
  const d = DateTime.fromISO(req.windowStart, { zone: "utc" }).setZone(req.tz);
  const [h, m] = (req.workingEnd ?? "18:00").split(":").map(Number);
  return utcIso(d.set({ hour: h, minute: m, second: 0, millisecond: 0 }));
}
const local = (iso: string, tz: string) => DateTime.fromISO(iso, { zone: "utc" }).setZone(tz).toFormat("h:mm a");
