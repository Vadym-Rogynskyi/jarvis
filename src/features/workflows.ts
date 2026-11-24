import { DateTime } from "luxon";
import { all } from "@/lib/db";
import { utcIso } from "@/lib/time";
import type { Ctx } from "@/server/context";
import { getChunks, getDocument, parseCsv, searchLibrary, type ChunkRow } from "./library";
import { listTasks } from "./tasks";

/** All arithmetic for workflows lives here, in code, with explicit inputs, units and steps. */
export interface CalcLine {
  label: string;
  value: string;
  formula?: string;
}

// ---------------- Tennis clinic break-even ----------------
export function breakEven(i: { fee: number; variableCost: number; fixedCost: number; capacity?: number; attendance?: number }) {
  if (![i.fee, i.variableCost, i.fixedCost].every(Number.isFinite)) throw new Error("fee, variableCost and fixedCost are required numbers");
  const margin = i.fee - i.variableCost;
  const lines: CalcLine[] = [
    { label: "Contribution per player", value: usd(margin), formula: `fee ${usd(i.fee)} − variable cost ${usd(i.variableCost)}` },
  ];
  if (margin <= 0) return { breakEvenPlayers: null, lines: [...lines, { label: "Break-even", value: "Never", formula: "Each player loses money; raise the fee or cut per-player cost." }], warnings: ["Fee does not cover per-player cost."], profitAtAttendance: null };
  const exact = i.fixedCost / margin;
  const players = Math.ceil(exact);
  lines.push({ label: "Break-even players", value: `${players}`, formula: `fixed ${usd(i.fixedCost)} ÷ ${usd(margin)} = ${round(exact)} → round up to ${players}` });
  const warnings: string[] = [];
  if (i.capacity !== undefined && players > i.capacity) warnings.push(`Break-even (${players} players) is above court capacity (${i.capacity}). This clinic can't break even at these prices.`);
  let profitAtAttendance: number | null = null;
  if (i.attendance !== undefined) {
    profitAtAttendance = i.attendance * margin - i.fixedCost;
    lines.push({ label: `Profit at ${i.attendance} players`, value: usd(profitAtAttendance), formula: `${i.attendance} × ${usd(margin)} − ${usd(i.fixedCost)}` });
  }
  return { breakEvenPlayers: players, lines, warnings, profitAtAttendance };
}

// ---------------- Portfolio scenario ----------------
export interface Holding {
  ticker: string;
  shares: number;
  price: number;
  row: number;
}
export function parsePortfolio(rows: string[][]) {
  const [h, ...body] = rows;
  const idx = (re: RegExp) => h.findIndex((c) => re.test(c.trim()));
  const ti = idx(/^(ticker|symbol)$/i);
  const si = idx(/^(shares|quantity|qty)$/i);
  const pi = idx(/^(price|last price|market price)$/i);
  if (ti < 0 || si < 0 || pi < 0) throw new Error(`Portfolio CSV needs Ticker, Shares and Price columns (found: ${h.join(", ")})`);
  const holdings: Holding[] = [];
  let cash = 0;
  const issues: string[] = [];
  body.forEach((r, k) => {
    const row = k + 2;
    const t = (r[ti] ?? "").trim().toUpperCase();
    const num = (v: string | undefined) => Number(String(v ?? "").replace(/[$,%\s]/g, ""));
    if (t === "CASH") {
      cash += num(r[pi]) * (num(r[si]) || 1);
      return;
    }
    const sh = num(r[si]);
    const pr = num(r[pi]);
    if (!t || !Number.isFinite(sh) || !Number.isFinite(pr) || r[si]?.trim() === "" || r[pi]?.trim() === "") {
      issues.push(`Row ${row}: missing ${!t ? "ticker" : r[si]?.trim() === "" ? "shares" : "price"}; excluded.`);
      return;
    }
    if (holdings.some((x) => x.ticker === t)) {
      issues.push(`Row ${row}: duplicate ${t}; combined with the earlier row.`);
      holdings.find((x) => x.ticker === t)!.shares += sh;
      return;
    }
    holdings.push({ ticker: t, shares: sh, price: pr, row });
  });
  return { holdings, cash, issues };
}

export function portfolioScenario(p: { holdings: Holding[]; cash: number }, buy: { ticker: string; shares: number; price: number }) {
  const before = p.holdings.map((h) => ({ ...h, value: h.shares * h.price }));
  const totalBefore = before.reduce((a, h) => a + h.value, 0) + p.cash;
  const cost = buy.shares * buy.price;
  const after = before.map((h) => ({ ...h }));
  const tgt = after.find((h) => h.ticker === buy.ticker.toUpperCase());
  if (tgt) {
    tgt.shares += buy.shares;
    tgt.value = tgt.shares * tgt.price;
    if (tgt.price !== buy.price) tgt.value = (tgt.shares - buy.shares) * tgt.price + cost; // mark new shares at purchase price
  } else after.push({ ticker: buy.ticker.toUpperCase(), shares: buy.shares, price: buy.price, row: -1, value: cost });
  const cashAfter = p.cash - cost;
  const totalAfter = after.reduce((a, h) => a + h.value, 0) + cashAfter;
  const pct = (v: number, t: number) => `${((v / t) * 100).toFixed(1)}%`;
  const rows = after.map((h) => {
    const b = before.find((x) => x.ticker === h.ticker);
    return { ticker: h.ticker, weightBefore: b ? pct(b.value, totalBefore) : "0.0%", weightAfter: pct(h.value, totalAfter), valueAfter: usd(h.value) };
  });
  rows.push({ ticker: "CASH", weightBefore: pct(p.cash, totalBefore), weightAfter: pct(cashAfter, totalAfter), valueAfter: usd(cashAfter) });
  const lines: CalcLine[] = [
    { label: "Purchase cost", value: usd(cost), formula: `${buy.shares} shares × ${usd(buy.price)} (your stated price)` },
    { label: "Cash before → after", value: `${usd(p.cash)} → ${usd(cashAfter)}`, formula: `${usd(p.cash)} − ${usd(cost)}` },
    { label: "Total portfolio value", value: `${usd(totalBefore)} → ${usd(totalAfter)}`, formula: "Unchanged except rounding: cash converts to shares at the same price" },
  ];
  const warnings = cashAfter < 0 ? [`Not enough cash: the purchase is ${usd(-cashAfter)} more than available cash.`] : [];
  return { rows, lines, warnings, assumption: `Scenario only: assumes the purchase fills at exactly ${usd(buy.price)} with no fees, and other holdings are valued at the prices in your file.` };
}

// ---------------- Syllabus deliverables ----------------
export interface Deliverable {
  title: string;
  due: string | null; // ISO UTC
  dueText: string;
  weight?: string;
  chunkId: string;
  ref: string;
  filename: string;
  quote: string;
}
const MONTHS = "jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec";
export function extractDeliverables(ctx: Ctx, documentId: string): Deliverable[] {
  const doc = getDocument(ctx, documentId);
  if (!doc) return [];
  const chunks = getChunks(ctx, documentId);
  return deliverablesFromChunks(chunks, doc.filename, ctx.tz);
}
export function deliverablesFromChunks(chunks: ChunkRow[], filename: string, tz: string): Deliverable[] {
  const out: Deliverable[] = [];
  const re = new RegExp(`^\\s*[-*•]?\\s*(?:\\*\\*)?([^:\\n]{3,90}?)(?:\\*\\*)?\\s*(?:[—–:-]|\\(|,)\\s*.*?(?:due|deadline)\\s*:?\\s*((?:mon|tue|wed|thu|fri|sat|sun)[a-z]*,?\\s+)?((?:${MONTHS})[a-z]*\\.?\\s+\\d{1,2}(?:,\\s*\\d{4})?)(?:\\s*(?:at|by)\\s*(\\d{1,2}(?::\\d{2})?\\s*(?:am|pm|a\\.m\\.|p\\.m\\.)))?.*$`, "i");
  for (const c of chunks) {
    for (const line of c.text.split("\n")) {
      const m = line.match(re);
      if (!m) continue;
      const yearMatch = c.text.match(/\b(20\d{2})\b/);
      const dateStr = /\d{4}/.test(m[3]) ? m[3] : `${m[3]}, ${yearMatch?.[1] ?? "2026"}`;
      const dt = DateTime.fromFormat(dateStr.replace(/\./g, "").replace(/\s+/g, " "), "LLL d, yyyy", { zone: tz }).isValid
        ? DateTime.fromFormat(dateStr.replace(/\./g, "").replace(/\s+/g, " "), "LLL d, yyyy", { zone: tz })
        : DateTime.fromFormat(dateStr.replace(/\./g, "").replace(/\s+/g, " "), "LLLL d, yyyy", { zone: tz });
      let due: string | null = null;
      if (dt.isValid) {
        let d = dt.set({ hour: 23, minute: 59 });
        if (m[4]) {
          const t = m[4].toLowerCase().replace(/\./g, "");
          const [hh, mm] = t.replace(/am|pm/, "").trim().split(":").map(Number);
          d = dt.set({ hour: (hh % 12) + (t.includes("pm") ? 12 : 0), minute: mm || 0 });
        }
        due = utcIso(d);
      }
      const weight = line.match(/(\d{1,2})\s?%/)?.[0];
      out.push({ title: m[1].replace(/[*_`]/g, "").trim(), due, dueText: `${m[2] ?? ""}${m[3]}${m[4] ? ` at ${m[4]}` : ""}`.trim(), weight, chunkId: c.id, ref: c.ref_label, filename, quote: line.trim().replace(/^[-*•]\s*/, "") });
    }
  }
  return out;
}

/** Plan backward from a due date: milestones at fixed fractions of the available time. */
export function planBackward(ctx: Ctx, title: string, dueIso: string, totalMinutes: number) {
  const now = DateTime.fromJSDate(ctx.clock.now()).setZone(ctx.tz);
  const due = DateTime.fromISO(dueIso, { zone: "utc" }).setZone(ctx.tz);
  const daysLeft = Math.max(1, Math.floor(due.diff(now, "days").days));
  const steps = [
    { name: "Outline and gather sources", share: 0.2, at: 0.25 },
    { name: "First draft", share: 0.45, at: 0.6 },
    { name: "Revise and check requirements", share: 0.25, at: 0.85 },
    { name: "Final proofread and submit", share: 0.1, at: 1 },
  ];
  return steps.map((s) => {
    const target = s.at === 1 ? due.minus({ hours: 2 }) : now.plus({ days: Math.max(0, Math.round(daysLeft * s.at) - 1) }).set({ hour: 17, minute: 0 });
    return { title: `${title}: ${s.name}`, dueAt: utcIso(target < now ? now.plus({ hours: 1 }) : target), durationMinutes: Math.max(15, Math.round((totalMinutes * s.share) / 15) * 15) };
  });
}

// ---------------- Career comparison ----------------
export function compareOpportunities(ctx: Ctx, keys?: string[]) {
  const rows = all<Record<string, string | null>>(ctx.db, "SELECT * FROM watch_listings WHERE user_id = ? AND state <> 'removed' ORDER BY deadline", ctx.userId);
  const pick = keys?.length ? rows.filter((r) => keys.includes(String(r.listing_key))) : rows;
  const benefits = (d: string | null) => {
    if (!d) return "unlisted";
    const m = d.match(/(\$[\d,]+ stipend|tuition (waiver|remission)|full tuition)/gi);
    return m ? [...new Set(m.map((x) => x.toLowerCase()))].join(" + ") : "unlisted";
  };
  return pick.map((r) => ({
    key: String(r.listing_key),
    ref: `${r.watch_id}:${r.listing_key}`,
    title: String(r.title),
    organization: String(r.organization),
    location: r.location ?? "unlisted",
    deadline: r.deadline ?? "unlisted",
    benefits: benefits(r.description),
    duties: r.description?.match(/(?:Duties(?: include)?:?|Assist with|Duties:)\s*([^.]+)/i)?.[1]?.trim() ?? "unlisted",
    url: String(r.url),
    state: String(r.state),
  }));
}

// ---------------- Project update from real task records ----------------
export function projectUpdate(ctx: Ctx, opts: { sinceDays?: number; keyword?: string } = {}) {
  const since = new Date(ctx.clock.now().getTime() - (opts.sinceDays ?? 14) * 86400_000).toISOString();
  const done = listTasks(ctx, { status: "done" }).filter((t) => t.completed_at && t.completed_at >= since && (!opts.keyword || t.title.toLowerCase().includes(opts.keyword.toLowerCase())));
  const open = listTasks(ctx).filter((t) => !opts.keyword || t.title.toLowerCase().includes(opts.keyword.toLowerCase()));
  return { done, open, note: done.length ? null : "No tasks were marked complete in this period, so the update can't claim anything shipped." };
}

export function findDocByName(ctx: Ctx, hint: RegExp) {
  return all<{ id: string; filename: string; kind: string }>(ctx.db, "SELECT id, filename, kind FROM documents WHERE user_id = ? AND status = 'ready' ORDER BY created_at DESC", ctx.userId).find((d) => hint.test(d.filename));
}
export function portfolioFromDocument(ctx: Ctx, docId: string) {
  const chunks = getChunks(ctx, docId);
  // Rebuild rows from the indexed passages (Row N: col=value; ...).
  const header: string[] = getDocument(ctx, docId)?.columns ?? [];
  const rows: string[][] = [header];
  for (const c of chunks)
    for (const line of c.text.split("\n")) {
      const m = line.match(/^Row (\d+): (.*)$/);
      if (!m) continue;
      const vals = Object.fromEntries(m[2].split("; ").map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]));
      rows.push(header.map((h) => vals[h] ?? ""));
    }
  return { ...parsePortfolio(rows), rowsUsed: rows.length - 1, columns: header };
}
export { parseCsv, searchLibrary };

const usd = (n: number) => `${n < 0 ? "−" : ""}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
const round = (n: number) => Math.round(n * 100) / 100;
