/**
 * Pure technical-analysis helpers for the trading charts. No I/O.
 * Every series function returns an array the same length as its input, with `null`
 * where there is not enough history yet, so charts can line values up with bars.
 */

export type Bar = { day: string; open?: number; high?: number; low?: number; close: number; volume?: number };
export type Line = (number | null)[];

const r = (v: number, d = 2) => Math.round(v * 10 ** d) / 10 ** d;

/** Simple moving average. */
export function sma(values: number[], n: number): Line {
  const out: Line = [];
  let sum = 0;
  values.forEach((v, i) => {
    sum += v;
    if (i >= n) sum -= values[i - n];
    out.push(i >= n - 1 ? r(sum / n) : null);
  });
  return out;
}

/** Exponential moving average, seeded with the SMA of the first n values. */
export function ema(values: number[], n: number): Line {
  const out: Line = [];
  const k = 2 / (n + 1);
  let prev: number | undefined;
  values.forEach((v, i) => {
    if (i < n - 1) return out.push(null);
    if (prev === undefined) prev = values.slice(0, n).reduce((a, b) => a + b, 0) / n;
    else prev = v * k + prev * (1 - k);
    out.push(r(prev, 4));
  });
  return out;
}

/** Relative Strength Index with Wilder smoothing (0–100). */
export function rsi(values: number[], n = 14): Line {
  const out: Line = values.map(() => null);
  if (values.length <= n) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= n; i++) {
    const d = values[i] - values[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  gain /= n;
  loss /= n;
  const val = () => (loss === 0 ? (gain === 0 ? 50 : 100) : r(100 - 100 / (1 + gain / loss), 1));
  out[n] = val();
  for (let i = n + 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    gain = (gain * (n - 1) + Math.max(d, 0)) / n;
    loss = (loss * (n - 1) + Math.max(-d, 0)) / n;
    out[i] = val();
  }
  return out;
}

/** MACD line (fast EMA − slow EMA), its signal EMA, and the histogram. */
export function macd(values: number[], fast = 12, slow = 26, signal = 9): { macd: Line; signal: Line; hist: Line } {
  const f = ema(values, fast);
  const s = ema(values, slow);
  const line: Line = values.map((_, i) => (f[i] !== null && s[i] !== null ? r((f[i] as number) - (s[i] as number), 4) : null));
  const start = line.findIndex((v) => v !== null);
  const sig: Line = values.map(() => null);
  if (start >= 0) {
    const tail = ema(line.slice(start) as number[], signal);
    tail.forEach((v, j) => (sig[start + j] = v));
  }
  const hist: Line = line.map((v, i) => (v !== null && sig[i] !== null ? r(v - (sig[i] as number), 4) : null));
  return { macd: line, signal: sig, hist };
}

/** Bollinger bands: SMA(n) ± k standard deviations. */
export function bollinger(values: number[], n = 20, k = 2): { mid: Line; upper: Line; lower: Line } {
  const mid = sma(values, n);
  const upper: Line = [];
  const lower: Line = [];
  values.forEach((_, i) => {
    if (mid[i] === null) return upper.push(null), lower.push(null);
    const win = values.slice(i - n + 1, i + 1);
    const m = win.reduce((a, b) => a + b, 0) / n;
    const sd = Math.sqrt(win.reduce((a, b) => a + (b - m) ** 2, 0) / n);
    upper.push(r(m + k * sd));
    lower.push(r(m - k * sd));
  });
  return { mid, upper, lower };
}

/** Average True Range (Wilder). Falls back to close-to-close moves when bars have no high/low. */
export function atr(bars: Bar[], n = 14): Line {
  const tr = bars.map((b, i) => {
    const hi = b.high ?? b.close;
    const lo = b.low ?? b.close;
    if (!i) return hi - lo;
    const pc = bars[i - 1].close;
    return Math.max(hi - lo, Math.abs(hi - pc), Math.abs(lo - pc));
  });
  const out: Line = bars.map(() => null);
  if (bars.length < n) return out;
  let prev = tr.slice(0, n).reduce((a, b) => a + b, 0) / n;
  out[n - 1] = r(prev);
  for (let i = n; i < bars.length; i++) out[i] = r((prev = (prev * (n - 1) + tr[i]) / n));
  return out;
}

/** Nearby support/resistance: the lowest low and highest high of the last `lookback` bars. */
export function levels(bars: Bar[], lookback = 20) {
  const win = bars.slice(-lookback);
  if (!win.length) return {};
  return { support: Math.min(...win.map((b) => b.low ?? b.close)), resistance: Math.max(...win.map((b) => b.high ?? b.close)) };
}

const last = (l: Line) => {
  for (let i = l.length - 1; i >= 0; i--) if (l[i] !== null) return l[i] as number;
  return undefined;
};

export type Signal = { label: string; value: string; tone: "up" | "down" | "flat"; note: string };

/**
 * Plain-English read of the indicators for the latest bar. Descriptive only:
 * it says what the numbers show, never what to buy or sell.
 */
export function technicals(bars: Bar[]) {
  const closes = bars.map((b) => b.close);
  const price = closes[closes.length - 1];
  const s20 = last(sma(closes, 20));
  const s50 = last(sma(closes, 50));
  const s200 = last(sma(closes, 200));
  const rs = last(rsi(closes));
  const m = macd(closes);
  const mLast = last(m.macd);
  const sLast = last(m.signal);
  const h = m.hist.filter((v): v is number => v !== null);
  const cross = h.length >= 2 ? (h[h.length - 2] <= 0 && h[h.length - 1] > 0 ? "up" : h[h.length - 2] >= 0 && h[h.length - 1] < 0 ? "down" : undefined) : undefined;
  const bb = bollinger(closes);
  const up = last(bb.upper);
  const lo = last(bb.lower);
  const a = last(atr(bars));
  const vols = bars.map((b) => b.volume).filter((v): v is number => typeof v === "number");
  const avgVol = vols.length >= 5 ? vols.slice(-21, -1).reduce((x, y) => x + y, 0) / Math.min(20, vols.length - 1) : undefined;
  const lastVol = vols[vols.length - 1];
  const lv = levels(bars.slice(0, -1).length ? bars.slice(0, -1) : bars);
  const signals: Signal[] = [];
  if (price === undefined) return { signals, score: 0 };

  if (s20 !== undefined && s50 !== undefined) {
    const t = price > s20 && s20 > s50 ? "up" : price < s20 && s20 < s50 ? "down" : "flat";
    signals.push({ label: "Trend", value: t === "up" ? "Uptrend" : t === "down" ? "Downtrend" : "Mixed", tone: t, note: `Price $${price} vs 20-bar avg $${s20} and 50-bar avg $${s50}.` });
  } else if (s20 !== undefined) {
    const t = price >= s20 ? "up" : "down";
    signals.push({ label: "Trend", value: t === "up" ? "Above 20-bar avg" : "Below 20-bar avg", tone: t, note: `20-bar average $${s20}. Pick a longer range for the 50-bar average.` });
  }
  if (s50 !== undefined && s200 !== undefined) {
    const g = s50 > s200;
    signals.push({ label: "50 vs 200", value: g ? "50 above 200" : "50 below 200", tone: g ? "up" : "down", note: g ? "The longer-term trend is up (a 'golden cross' setup)." : "The longer-term trend is down (a 'death cross' setup)." });
  }
  if (rs !== undefined) {
    const t = rs >= 70 ? "down" : rs <= 30 ? "up" : "flat";
    signals.push({ label: "RSI (14)", value: String(rs), tone: t, note: rs >= 70 ? "Overbought zone: it has risen fast; pullbacks are common from here." : rs <= 30 ? "Oversold zone: it has fallen fast; bounces are common from here." : rs >= 50 ? "Neutral, leaning strong (above 50)." : "Neutral, leaning weak (below 50)." });
  }
  if (mLast !== undefined && sLast !== undefined) {
    const t = mLast > sLast ? "up" : "down";
    signals.push({ label: "MACD", value: cross === "up" ? "Bullish cross" : cross === "down" ? "Bearish cross" : t === "up" ? "Above signal" : "Below signal", tone: t, note: cross ? "The MACD line just crossed its signal line on the latest bar." : t === "up" ? "Momentum is improving." : "Momentum is fading." });
  }
  if (up !== undefined && lo !== undefined) {
    const pctB = up > lo ? Math.round(((price - lo) / (up - lo)) * 100) : 50;
    signals.push({ label: "Bollinger", value: `${pctB}% of band`, tone: pctB > 100 ? "down" : pctB < 0 ? "up" : "flat", note: pctB > 100 ? "Closed above the upper band: stretched." : pctB < 0 ? "Closed below the lower band: stretched to the downside." : `Inside the bands ($${lo}–$${up}).` });
  }
  if (lastVol !== undefined && avgVol) {
    const x = Math.round((lastVol / avgVol) * 10) / 10;
    signals.push({ label: "Volume", value: `${x}× average`, tone: x >= 1.5 ? (price >= (bars[bars.length - 2]?.close ?? price) ? "up" : "down") : "flat", note: x >= 1.5 ? "Heavy volume on the latest bar: the move had conviction." : x <= 0.6 ? "Light volume: few traders took part." : "Normal volume." });
  }
  if (a !== undefined) signals.push({ label: "ATR (14)", value: `$${a}`, tone: "flat", note: `A typical bar moves about $${a} (${Math.round((a / price) * 1000) / 10}% of price).` });
  const score = signals.reduce((s, x) => s + (x.label === "RSI (14)" || x.label === "Bollinger" || x.label === "ATR (14)" ? 0 : x.tone === "up" ? 1 : x.tone === "down" ? -1 : 0), 0);
  return { signals, score, support: lv.support, resistance: lv.resistance, sma20: s20, sma50: s50, sma200: s200, rsi: rs, atr: a };
}

/** All overlay/indicator lines a trading chart draws, aligned bar-for-bar with `bars`. */
export function chartSeries(bars: Bar[]) {
  const closes = bars.map((b) => b.close);
  const bb = bollinger(closes);
  const m = macd(closes);
  return { sma20: sma(closes, 20), sma50: sma(closes, 50), sma200: sma(closes, 200), bbUpper: bb.upper, bbLower: bb.lower, rsi: rsi(closes), macd: m.macd, signal: m.signal, hist: m.hist };
}
