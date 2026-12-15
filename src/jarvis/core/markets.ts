/**
 * Pure market helpers for v10: alert rules, US market session, galaxy trajectories, recap.
 * No I/O, clock injected. Nothing here trades or advises; it describes and reminds.
 */
import { DateTime } from "luxon";
import { rsi, type Bar } from "./indicators";

export const ALERT_KINDS = ["above", "below", "move", "rsi_above", "rsi_below"] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];
export type AlertLike = { id: string; symbol: string; kind: AlertKind; value: number; active: boolean };
export type AlertCtx = { price?: number; changePct?: number; rsi?: number };

const fmt = (v: number) => (Math.abs(v) >= 1000 ? Math.round(v).toLocaleString("en-US") : v.toFixed(2));

/** Plain description of a rule, e.g. "AAPL above $250". */
export function describeAlert(a: Pick<AlertLike, "symbol" | "kind" | "value">): string {
  switch (a.kind) {
    case "above": return `${a.symbol} above $${fmt(a.value)}`;
    case "below": return `${a.symbol} below $${fmt(a.value)}`;
    case "move": return `${a.symbol} moves ${a.value}% or more in a day`;
    case "rsi_above": return `${a.symbol} RSI above ${a.value}`;
    case "rsi_below": return `${a.symbol} RSI below ${a.value}`;
  }
}

/** Returns a message when the rule is met, otherwise undefined. Inactive rules never fire. */
export function checkAlert(a: AlertLike, c: AlertCtx): string | undefined {
  if (!a.active) return undefined;
  const p = c.price;
  switch (a.kind) {
    case "above": return p !== undefined && p >= a.value ? `${a.symbol} is at $${fmt(p)}, above your $${fmt(a.value)} line` : undefined;
    case "below": return p !== undefined && p <= a.value ? `${a.symbol} is at $${fmt(p)}, below your $${fmt(a.value)} line` : undefined;
    case "move": return c.changePct !== undefined && Math.abs(c.changePct) >= a.value ? `${a.symbol} is ${c.changePct > 0 ? "up" : "down"} ${Math.abs(c.changePct).toFixed(2)}% today` : undefined;
    case "rsi_above": return c.rsi !== undefined && c.rsi >= a.value ? `${a.symbol} RSI is ${c.rsi} (above ${a.value}: stretched to the upside)` : undefined;
    case "rsi_below": return c.rsi !== undefined && c.rsi <= a.value ? `${a.symbol} RSI is ${c.rsi} (below ${a.value}: stretched to the downside)` : undefined;
  }
}

export type Session = { state: "open" | "pre" | "after" | "closed"; label: string; nextChange?: string; minutesToChange?: number };

/** US equity session in New York time (regular hours 9:30–16:00 ET, pre 4:00, after until 20:00). Holidays are not modelled. */
export function marketSession(now: DateTime): Session {
  const ny = now.setZone("America/New_York");
  const day = ny.startOf("day");
  const t = (h: number, m = 0) => day.set({ hour: h, minute: m });
  const mins = (to: DateTime) => Math.max(0, Math.round(to.diff(ny, "minutes").minutes));
  if (ny.weekday > 5) {
    const monday = day.plus({ days: 8 - ny.weekday }).set({ hour: 9, minute: 30 });
    return { state: "closed", label: "Weekend · market closed", nextChange: monday.toISO()!, minutesToChange: mins(monday) };
  }
  if (ny < t(4)) return { state: "closed", label: "Market closed", nextChange: t(9, 30).toISO()!, minutesToChange: mins(t(9, 30)) };
  if (ny < t(9, 30)) return { state: "pre", label: "Pre-market", nextChange: t(9, 30).toISO()!, minutesToChange: mins(t(9, 30)) };
  if (ny < t(16)) return { state: "open", label: "Market open", nextChange: t(16).toISO()!, minutesToChange: mins(t(16)) };
  if (ny < t(20)) return { state: "after", label: "After hours", nextChange: t(20).toISO()!, minutesToChange: mins(t(20)) };
  const next = ny.weekday === 5 ? day.plus({ days: 3 }) : day.plus({ days: 1 });
  return { state: "closed", label: "Market closed", nextChange: next.set({ hour: 9, minute: 30 }).toISO()!, minutesToChange: mins(next.set({ hour: 9, minute: 30 })) };
}

export type Frame = { day: string; pct: number; rsi: number | null; vol: number | null; price: number };

/**
 * Per-ticker path through time for the 4D galaxy: return since the first bar, RSI(14) and
 * 20-bar annualized volatility, sampled to `frames` evenly spaced bars. With enough history the
 * path starts after the 20-bar warm-up so RSI/volatility exist from the first frame (no jumps).
 */
export function trajectory(bars: Bar[], frames = 40): Frame[] {
  if (bars.length < 2) return [];
  const closes = bars.map((b) => b.close);
  const r = rsi(closes);
  const start = bars.length >= 60 ? 20 : 0;
  const base = closes[start];
  const vol = closes.map((_, i) => {
    if (i < 20) return null;
    const rets = [];
    for (let k = i - 19; k <= i; k++) rets.push(Math.log(closes[k] / closes[k - 1]));
    const m = rets.reduce((a, b) => a + b, 0) / rets.length;
    const sd = Math.sqrt(rets.reduce((a, b) => a + (b - m) ** 2, 0) / (rets.length - 1));
    return Math.round(sd * Math.sqrt(252) * 1000) / 10;
  });
  const span = bars.length - start;
  const n = Math.min(frames, span);
  const out: Frame[] = [];
  for (let k = 0; k < n; k++) {
    const i = start + Math.round((k * (span - 1)) / (n - 1));
    out.push({ day: bars[i].day, pct: Math.round(((closes[i] - base) / base) * 1000) / 10, rsi: r[i], vol: vol[i], price: closes[i] });
  }
  return out;
}

export type RecapRow = { symbol: string; price?: number; changePct?: number };

/** Markdown lines for the end-of-day market recap saved to the daily page. */
export function marketRecap(rows: RecapRow[], pf?: { total: number; returnPct: number; dayPnl: number }, fired: string[] = []): string[] {
  const r = rows.filter((x) => x.changePct !== undefined).sort((a, b) => (b.changePct ?? 0) - (a.changePct ?? 0));
  if (!r.length) return ["No quotes available for the recap."];
  const up = r.filter((x) => (x.changePct ?? 0) > 0).length;
  const avg = r.reduce((a, x) => a + (x.changePct ?? 0), 0) / r.length;
  const pct = (v?: number) => (v === undefined ? "–" : `${v > 0 ? "+" : ""}${v.toFixed(2)}%`);
  const lines = [
    `Watchlist ${avg >= 0 ? "up" : "down"} ${Math.abs(avg).toFixed(2)}% on average · ${up} of ${r.length} rose`,
    `Best: ${r[0].symbol} ${pct(r[0].changePct)} · Worst: ${r[r.length - 1].symbol} ${pct(r[r.length - 1].changePct)}`,
    r.map((x) => `${x.symbol} ${pct(x.changePct)}`).join(" · "),
  ];
  if (pf) lines.push(`Practice portfolio $${Math.round(pf.total).toLocaleString("en-US")} (${pf.returnPct >= 0 ? "+" : ""}${pf.returnPct}% since start, ${pf.dayPnl >= 0 ? "+" : "-"}$${Math.abs(pf.dayPnl).toFixed(2)} today)`);
  for (const f of fired) lines.push(`Alert: ${f}`);
  return lines;
}
