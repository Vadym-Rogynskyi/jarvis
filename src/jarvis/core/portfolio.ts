/**
 * Practice ("paper") portfolio math. Pure: no I/O, no real money, no broker.
 * Average-cost method: a buy raises the average cost; a sell realizes P&L against it.
 */

export const PAPER_START_CASH = 10_000;

export type PaperTradeLike = { id: string; symbol: string; side: "buy" | "sell"; qty: number; price: number; day: string };
export type Position = { symbol: string; qty: number; avgCost: number; cost: number; price?: number; value?: number; pnl?: number; pnlPct?: number; dayChangePct?: number; weightPct?: number; realized: number; trades: number };

const r2 = (v: number) => Math.round(v * 100) / 100;

/** Replays trades in date order. Throws if a trade would sell more than is held or spend cash that isn't there. */
export function replay(trades: PaperTradeLike[], startCash = PAPER_START_CASH) {
  // Stable sort by day only: same-day trades keep the order they were placed in (vault order).
  const sorted = [...trades].sort((a, b) => a.day.localeCompare(b.day));
  const pos = new Map<string, { qty: number; cost: number; realized: number; trades: number }>();
  let cash = startCash;
  let realized = 0;
  for (const t of sorted) {
    const p = pos.get(t.symbol) ?? { qty: 0, cost: 0, realized: 0, trades: 0 };
    const amount = t.qty * t.price;
    if (t.side === "buy") {
      if (amount > cash + 1e-6) throw new Error(`Not enough practice cash for ${t.qty} ${t.symbol} ($${r2(amount)} needed, $${r2(cash)} left).`);
      cash -= amount;
      p.qty += t.qty;
      p.cost += amount;
    } else {
      if (t.qty > p.qty + 1e-9) throw new Error(`You only hold ${r2(p.qty)} ${t.symbol} in the practice portfolio.`);
      const avg = p.qty ? p.cost / p.qty : 0;
      const gain = (t.price - avg) * t.qty;
      p.realized += gain;
      realized += gain;
      p.cost -= avg * t.qty;
      p.qty -= t.qty;
      cash += amount;
      if (p.qty < 1e-9) { p.qty = 0; p.cost = 0; }
    }
    p.trades++;
    pos.set(t.symbol, p);
  }
  return { cash: r2(cash), realized: r2(realized), positions: pos };
}

/** Positions valued at current quotes, with totals and allocation. */
export function portfolio(trades: PaperTradeLike[], quotes: { symbol: string; price: number; changePct?: number }[], startCash = PAPER_START_CASH) {
  const { cash, realized, positions } = replay(trades, startCash);
  const list: Position[] = [];
  for (const [symbol, p] of positions) {
    if (!p.qty && !p.realized) continue;
    const q = quotes.find((x) => x.symbol === symbol);
    const value = q ? r2(p.qty * q.price) : undefined;
    const pnl = value !== undefined ? r2(value - p.cost) : undefined;
    list.push({ symbol, qty: r2(p.qty), avgCost: p.qty ? r2(p.cost / p.qty) : 0, cost: r2(p.cost), price: q?.price, value, pnl, pnlPct: pnl !== undefined && p.cost ? Math.round((pnl / p.cost) * 1000) / 10 : undefined, dayChangePct: q?.changePct, realized: r2(p.realized), trades: p.trades });
  }
  const invested = r2(list.reduce((a, p) => a + (p.value ?? p.cost), 0));
  const total = r2(cash + invested);
  for (const p of list) p.weightPct = total ? Math.round(((p.value ?? p.cost) / total) * 1000) / 10 : 0;
  const unrealized = r2(list.reduce((a, p) => a + (p.pnl ?? 0), 0));
  const dayPnl = r2(list.reduce((a, p) => a + (p.value !== undefined && p.dayChangePct !== undefined ? p.value - p.value / (1 + p.dayChangePct / 100) : 0), 0));
  return {
    startCash, cash, invested, total, realized, unrealized, dayPnl,
    returnPct: Math.round(((total - startCash) / startCash) * 1000) / 10,
    cashPct: total ? Math.round((cash / total) * 1000) / 10 : 100,
    positions: list.filter((p) => p.qty > 0).sort((a, b) => (b.value ?? b.cost) - (a.value ?? a.cost)),
    closed: list.filter((p) => p.qty === 0),
  };
}

/** Each series rebased to 0% on its first day, for a performance-comparison chart. */
export function rebase(series: { symbol: string; points: { day: string; close: number }[] }[]) {
  return series
    .filter((s) => s.points.length > 1)
    .map((s) => {
      const base = s.points[0].close;
      return { symbol: s.symbol, points: s.points.map((p) => ({ day: p.day, pct: Math.round(((p.close - base) / base) * 1000) / 10 })) };
    });
}

/** Evenly thins a series to at most n points (keeps first and last). */
export function thin<T>(xs: T[], n: number): T[] {
  if (xs.length <= n) return xs;
  const out: T[] = [];
  for (let i = 0; i < n; i++) out.push(xs[Math.round((i * (xs.length - 1)) / (n - 1))]);
  return out;
}
