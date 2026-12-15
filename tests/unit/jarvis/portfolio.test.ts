import { describe, expect, it } from "vitest";
import { portfolio, rebase, replay, thin, PAPER_START_CASH } from "../../../src/jarvis/core/portfolio";

const t = (id: string, symbol: string, side: "buy" | "sell", qty: number, price: number, day = "2026-12-01") => ({ id, symbol, side, qty, price, day });

describe("practice portfolio", () => {
  it("uses average cost and realizes P&L on sells", () => {
    const trades = [t("1", "AAPL", "buy", 10, 100), t("2", "AAPL", "buy", 10, 120, "2026-12-02"), t("3", "AAPL", "sell", 5, 130, "2026-12-03")];
    const p = portfolio(trades, [{ symbol: "AAPL", price: 140, changePct: 1 }]);
    const pos = p.positions[0];
    expect(pos.qty).toBe(15);
    expect(pos.avgCost).toBe(110);
    expect(p.realized).toBe(100); // (130-110)*5
    expect(pos.pnl).toBe(450); // 15*140 - 15*110
    expect(p.cash).toBe(PAPER_START_CASH - 2200 + 650);
    expect(p.total).toBe(p.cash + 2100);
    expect(p.returnPct).toBeCloseTo(((p.total - PAPER_START_CASH) / PAPER_START_CASH) * 100, 1);
    expect(pos.weightPct! + p.cashPct).toBeCloseTo(100, 0);
  });

  it("refuses to sell what you don't hold or spend cash you don't have", () => {
    expect(() => replay([t("1", "MSFT", "sell", 1, 10)])).toThrow(/only hold/);
    expect(() => replay([t("1", "MSFT", "buy", 1000, 50)])).toThrow(/Not enough practice cash/);
  });

  it("replays same-day trades in the order they were placed, whatever their ids", () => {
    const r = replay([t("zz", "AAPL", "buy", 5, 10), t("aa", "AAPL", "sell", 2, 12)]);
    expect(r.positions.get("AAPL")?.qty).toBe(3);
  });

  it("moves fully closed positions to closed", () => {
    const p = portfolio([t("1", "WMT", "buy", 2, 50), t("2", "WMT", "sell", 2, 60, "2026-12-05")], [{ symbol: "WMT", price: 70 }]);
    expect(p.positions).toHaveLength(0);
    expect(p.closed[0].realized).toBe(20);
    expect(p.cash).toBe(PAPER_START_CASH + 20);
  });

  it("rebases and thins series", () => {
    expect(rebase([{ symbol: "X", points: [{ day: "a", close: 50 }, { day: "b", close: 55 }] }])[0].points.map((p) => p.pct)).toEqual([0, 10]);
    const xs = Array.from({ length: 100 }, (_, i) => i);
    const th = thin(xs, 10);
    expect(th).toHaveLength(10);
    expect(th[0]).toBe(0);
    expect(th.at(-1)).toBe(99);
  });
});
