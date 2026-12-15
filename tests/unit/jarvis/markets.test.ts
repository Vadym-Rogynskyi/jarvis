import { DateTime } from "luxon";
import { describe, expect, it } from "vitest";
import { checkAlert, describeAlert, marketRecap, marketSession, trajectory, type AlertLike } from "../../../src/jarvis/core/markets";

const al = (kind: AlertLike["kind"], value: number, active = true): AlertLike => ({ id: "a", symbol: "AAPL", kind, value, active });
const ny = (iso: string) => DateTime.fromISO(iso, { zone: "America/New_York" });

describe("alerts", () => {
  it("fires each rule kind only when met", () => {
    expect(checkAlert(al("above", 200), { price: 201 })).toMatch(/above your \$200\.00 line/);
    expect(checkAlert(al("above", 200), { price: 199 })).toBeUndefined();
    expect(checkAlert(al("below", 200), { price: 150 })).toMatch(/below/);
    expect(checkAlert(al("move", 3), { changePct: -3.4 })).toMatch(/down 3\.40%/);
    expect(checkAlert(al("move", 3), { changePct: 2.9 })).toBeUndefined();
    expect(checkAlert(al("rsi_above", 70), { rsi: 72.5 })).toMatch(/RSI is 72\.5/);
    expect(checkAlert(al("rsi_below", 30), { rsi: 45 })).toBeUndefined();
    expect(checkAlert(al("above", 1, false), { price: 500 })).toBeUndefined();
    expect(checkAlert(al("above", 200), {})).toBeUndefined();
  });

  it("describes rules in plain words", () => {
    expect(describeAlert({ symbol: "NVDA", kind: "below", value: 170 })).toBe("NVDA below $170.00");
    expect(describeAlert({ symbol: "SPY", kind: "move", value: 2 })).toBe("SPY moves 2% or more in a day");
  });
});

describe("market session (New York time)", () => {
  it("knows pre-market, open, after-hours, closed and weekends", () => {
    expect(marketSession(ny("2026-12-10T08:00")).state).toBe("pre");
    const open = marketSession(ny("2026-12-10T10:00"));
    expect(open.state).toBe("open");
    expect(open.minutesToChange).toBe(360);
    expect(marketSession(ny("2026-12-10T16:30")).state).toBe("after");
    expect(marketSession(ny("2026-12-10T21:00")).state).toBe("closed");
    expect(marketSession(ny("2026-12-12T12:00")).label).toMatch(/Weekend/);
    // Friday night → opens Monday 9:30
    expect(marketSession(ny("2026-12-11T21:00")).nextChange).toMatch(/^2026-12-14T09:30/);
  });

  it("converts from other time zones", () => {
    expect(marketSession(DateTime.fromISO("2026-12-10T07:00", { zone: "America/Los_Angeles" })).state).toBe("open");
  });
});

describe("trajectory", () => {
  it("samples return, RSI and volatility over time", () => {
    const bars = Array.from({ length: 120 }, (_, i) => ({ day: `d${String(i).padStart(3, "0")}`, close: 100 + i * 0.5 + Math.sin(i) * 2 }));
    const t = trajectory(bars, 40);
    expect(t).toHaveLength(40);
    expect(t[0].pct).toBe(0);
    expect(t[0].day).toBe("d020"); // starts after the warm-up
    expect(t.at(-1)!.day).toBe("d119");
    expect(t.at(-1)!.pct).toBeGreaterThan(30); // measured from the first bar after warm-up
    expect(t.at(-1)!.vol).toBeGreaterThan(0);
    expect(t[0].vol).not.toBeNull();
    expect(t[0].rsi).not.toBeNull();
    const short = trajectory(Array.from({ length: 22 }, (_, i) => ({ day: `s${i}`, close: 10 + i })), 40);
    expect(short).toHaveLength(22);
    expect(short[0].day).toBe("s0");
    expect(trajectory([{ day: "x", close: 1 }])).toEqual([]);
  });
});

describe("recap", () => {
  it("summarizes the watchlist, portfolio and alerts", () => {
    const lines = marketRecap([{ symbol: "A", changePct: 2 }, { symbol: "B", changePct: -1 }, { symbol: "C" }], { total: 10512.3, returnPct: 5.1, dayPnl: -12.5 }, ["A above $1.00"]);
    expect(lines[0]).toBe("Watchlist up 0.50% on average · 1 of 2 rose");
    expect(lines[1]).toBe("Best: A +2.00% · Worst: B -1.00%");
    expect(lines.join("\n")).toMatch(/Practice portfolio \$10,512 \(\+5\.1% since start, -\$12\.50 today\)/);
    expect(lines.at(-1)).toBe("Alert: A above $1.00");
    expect(marketRecap([])).toEqual(["No quotes available for the recap."]);
  });
});
