import { describe, expect, it } from "vitest";
import { atr, bollinger, ema, levels, macd, rsi, sma, technicals, type Bar } from "../../../src/jarvis/core/indicators";

const bars = (closes: number[]): Bar[] => closes.map((c, i) => ({ day: `2026-01-${String(i + 1).padStart(2, "0")}`, open: c - 0.5, high: c + 1, low: c - 1, close: c, volume: 1000 + i }));

describe("indicators", () => {
  it("sma lines up with input and fills nulls before n", () => {
    expect(sma([1, 2, 3, 4, 5], 3)).toEqual([null, null, 2, 3, 4]);
  });

  it("ema seeds with the sma and reacts to new values", () => {
    const e = ema([1, 2, 3, 4, 5, 6], 3);
    expect(e.slice(0, 2)).toEqual([null, null]);
    expect(e[2]).toBe(2);
    expect(e[3]).toBe(3); // 4*0.5 + 2*0.5
    expect(e[5]).toBe(5);
  });

  it("rsi is 100 for a straight climb, 0 for a straight fall, ~50 for flat zig-zag", () => {
    const up = Array.from({ length: 30 }, (_, i) => 10 + i);
    expect(rsi(up).at(-1)).toBe(100);
    expect(rsi(up.slice().reverse()).at(-1)).toBe(0);
    const zig = Array.from({ length: 40 }, (_, i) => (i % 2 ? 11 : 10));
    expect(Math.abs((rsi(zig).at(-1) as number) - 50)).toBeLessThan(5);
    expect(rsi([1, 2, 3]).every((v) => v === null)).toBe(true);
  });

  it("macd histogram is macd minus signal and turns positive in an uptrend", () => {
    const up = Array.from({ length: 60 }, (_, i) => 100 + i * 0.5 + Math.sin(i) * 0.2);
    const m = macd(up);
    expect(m.macd.length).toBe(60);
    const i = 59;
    expect(m.hist[i]).toBeCloseTo((m.macd[i] as number) - (m.signal[i] as number), 3);
    expect(m.macd[i] as number).toBeGreaterThan(0);
    expect(m.signal[30]).toBeNull();
  });

  it("bollinger bands collapse on a flat series and widen with volatility", () => {
    const flat = bollinger(Array(25).fill(50));
    expect(flat.upper.at(-1)).toBe(50);
    expect(flat.lower.at(-1)).toBe(50);
    const noisy = bollinger(Array.from({ length: 25 }, (_, i) => (i % 2 ? 60 : 40)));
    expect((noisy.upper.at(-1) as number) - (noisy.lower.at(-1) as number)).toBeGreaterThan(30);
  });

  it("atr uses true range and falls back to closes without high/low", () => {
    expect(atr(bars(Array(20).fill(10))).at(-1)).toBe(2);
    const closeOnly = Array.from({ length: 80 }, (_, i) => ({ day: String(i), close: i % 2 ? 11 : 10 }));
    expect(atr(closeOnly).at(-1) as number).toBeCloseTo(1, 1);
  });

  it("levels gives the recent low and high", () => {
    expect(levels(bars([10, 12, 9, 15, 11]), 5)).toEqual({ support: 8, resistance: 16 });
  });

  it("technicals describe an uptrend without giving buy/sell advice", () => {
    const up = bars(Array.from({ length: 120 }, (_, i) => 50 + i * 0.4 + Math.sin(i / 3)));
    const t = technicals(up);
    expect(t.signals.find((s) => s.label === "Trend")?.value).toBe("Uptrend");
    expect(t.score).toBeGreaterThan(0);
    expect(t.sma50).toBeDefined();
    expect(t.sma200).toBeUndefined();
    const text = JSON.stringify(t.signals).toLowerCase();
    expect(text).not.toMatch(/\b(buy|sell)\b/);
  });

  it("technicals cope with very short or empty history", () => {
    expect(technicals([]).signals).toEqual([]);
    expect(technicals(bars([1, 2, 3])).signals.length).toBe(0);
  });
});

describe("chartSeries", () => {
  it("returns every line aligned with the bars", async () => {
    const { chartSeries } = await import("../../../src/jarvis/core/indicators");
    const s = chartSeries(bars(Array.from({ length: 60 }, (_, i) => 20 + i)));
    for (const line of Object.values(s)) expect(line.length).toBe(60);
    expect(s.sma200.every((v) => v === null)).toBe(true);
    expect(s.sma50.at(-1)).not.toBeNull();
  });
});
