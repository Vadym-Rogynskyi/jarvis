import { DateTime } from "luxon";
import { all, one, parseJson, run, tx } from "@/lib/db";
import { newId, stableId } from "@/lib/ids";
import { log } from "@/lib/log";
import { nowIso, type Ctx } from "@/server/context";
import { isProviderError, type InboxMessage } from "@/server/providers/types";
import { logActivity } from "./core";

/**
 * Bill & deadline watcher.
 * Reads bill-like emails (read-only), extracts vendor / amount / due date with deterministic rules,
 * merges reminder emails for the same bill, and produces one short digest.
 * Privacy: only a 200-character snippet and the extracted fields are stored, never the full email,
 * and nothing is sent to a model. Jarvis never pays anything: "Paid" is a label the owner sets
 * (or that a payment-confirmation email sets automatically).
 */

export type BillKind = "bill" | "renewal" | "deadline";
export interface ExtractedBill {
  kind: BillKind | "receipt";
  vendor: string;
  amountCents: number | null;
  dueDate: string | null; // YYYY-MM-DD
  pastDue: boolean;
  reasons: string[];
}

/** Gmail search used to find candidates. Extraction below decides what really counts as a bill. */
export const BILL_QUERY =
  '(bill OR invoice OR statement OR "amount due" OR "payment due" OR "balance due" OR "past due" OR "due date" OR renew OR renewal OR "auto-renew" OR premium OR tuition OR deposit OR "payment received" OR "thank you for your payment") -category:promotions -category:social';
export const SCAN_WINDOW_DAYS = 45;
const SCAN_MAX_MESSAGES = 80;
/** Bills whose due date is this many days in the past are treated as old news (likely handled). */
const STALE_AFTER_DAYS = 21;

// ---------------- Extraction ----------------
const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const RE_RECEIPT = /payment (received|confirmation|successful|processed|posted)|thank you for your payment|we('ve| have)? received your payment|receipt for your payment|paid in full/i;
const RE_PROMO = /\b\d{1,2}% off\b|\bsale\b|\bcoupon\b|\bpromo(tion)? code\b|\bshop now\b|\blimited[- ]time offer\b|\bdeals?\b/i;
const RE_PAST_DUE = /past due|overdue|was due|has not been received|missed (your )?payment|payment failed|declined/i;
const RE_RENEWAL = /auto-?renew|\brenew(s|al|ed)?\b|membership (expires|will expire)|subscription (renews|will renew)|will be charged/i;
const RE_BILL = /amount due|total due|balance due|payment due|minimum payment|bill is ready|statement is ready|\binvoice\b|\bpremium\b|\btuition\b|\bdeposit\b|please pay|pay (now|today|by)/i;
const RE_DEADLINE = /\bdeadline\b|\bdue by\b|\bsubmit (it )?by\b|last day to|registration closes|\bexpires on\b/i;
const MONEY = String.raw`\$\s?((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{2})?)`;

export function vendorFrom(from: string): string {
  const m = from.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  const name = m?.[1]?.trim();
  if (name && !/^(no-?reply|billing|notifications?|support|info|account)$/i.test(name)) return name.slice(0, 80);
  const email = (m?.[2] ?? from).trim();
  const host = (email.split("@")[1] ?? email).toLowerCase().replace(/^(mail|email|billing|e|info|notify|notifications)\./, "");
  const parts = host.split(".");
  const core = parts.length >= 2 ? parts[parts.length - 2] : parts[0];
  return core ? core.charAt(0).toUpperCase() + core.slice(1) : "Unknown sender";
}

const toCents = (s: string) => Math.round(Number(s.replace(/,/g, "")) * 100);
function findAmount(text: string): number | null {
  const keyed = new RegExp(String.raw`(amount due|total due|balance(?: due)?(?: of)?|payment of|premium|minimum payment(?: due)?|deposit(?: of)?|total|charged|for)\s*:?\s*` + MONEY, "i").exec(text);
  if (keyed) return toCents(keyed[2]);
  const first = new RegExp(MONEY).exec(text);
  return first ? toCents(first[1]) : null;
}

interface DateHit {
  date: DateTime;
  index: number;
  hasYear: boolean;
}
function findDates(text: string, tz: string): DateHit[] {
  const hits: DateHit[] = [];
  const named = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b/gi;
  for (const m of text.matchAll(named)) {
    const d = DateTime.fromObject({ year: m[3] ? Number(m[3]) : 2000, month: MONTHS[m[1].slice(0, 3).toLowerCase()], day: Number(m[2]) }, { zone: tz });
    if (d.isValid) hits.push({ date: d, index: m.index!, hasYear: !!m[3] });
  }
  for (const m of text.matchAll(/\b(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})\b/g)) {
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    const d = DateTime.fromObject({ year: y, month: Number(m[1]), day: Number(m[2]) }, { zone: tz });
    if (d.isValid) hits.push({ date: d, index: m.index!, hasYear: true });
  }
  for (const m of text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) {
    const d = DateTime.fromObject({ year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) }, { zone: tz });
    if (d.isValid) hits.push({ date: d, index: m.index!, hasYear: true });
  }
  return hits.sort((a, b) => a.index - b.index);
}
/** Picks the date that follows "due / renews / by / on / deadline"; otherwise the only date present. */
function findDueDate(text: string, sentAt: DateTime, tz: string): string | null {
  const hits = findDates(text, tz).map((h) => {
    if (h.hasYear) return h;
    // No year written: assume the year the email was sent, or next year if that is well in the past.
    let d = h.date.set({ year: sentAt.year });
    if (d < sentAt.minus({ days: 30 })) d = d.plus({ years: 1 });
    return { ...h, date: d };
  });
  if (!hits.length) return null;
  const cue = (h: DateHit) => text.slice(Math.max(0, h.index - 45), h.index).toLowerCase();
  const strong = hits.find((h) => /(due|renews?|renewal|deadline|expires?|charged)[^.\n]{0,40}$/.test(cue(h)));
  const weak = hits.find((h) => /\b(by|on|before)\s*$/.test(cue(h)));
  const pick = strong ?? weak ?? (hits.length === 1 ? hits[0] : null);
  return pick ? pick.date.toISODate() : null;
}

/** Returns null for anything that isn't a bill, renewal, deadline or payment receipt (e.g. marketing). */
export function extractBill(msg: Pick<InboxMessage, "from" | "subject" | "date" | "snippet" | "body">, tz: string): ExtractedBill | null {
  const text = `${msg.subject}\n${msg.body?.trim() ? msg.body : msg.snippet}`;
  const vendor = vendorFrom(msg.from);
  const sentAt = DateTime.fromISO(msg.date, { zone: "utc" }).setZone(tz);
  const amountCents = findAmount(text);
  const reasons: string[] = [];

  if (RE_RECEIPT.test(text)) return { kind: "receipt", vendor, amountCents, dueDate: null, pastDue: false, reasons: ["Payment confirmation"] };
  const billPhrase = text.match(RE_BILL)?.[0];
  const pastDue = RE_PAST_DUE.test(text);
  if (RE_PROMO.test(text) && !billPhrase && !pastDue) return null;

  let kind: BillKind | null = null;
  const renewPhrase = text.match(RE_RENEWAL)?.[0];
  if (renewPhrase && !pastDue) {
    kind = "renewal";
    reasons.push(`Mentions “${renewPhrase.toLowerCase()}”`);
  } else if (billPhrase || pastDue || (amountCents !== null && /\bdue\b/i.test(text))) {
    kind = "bill";
    reasons.push(pastDue ? "Says the payment is past due" : billPhrase ? `Mentions “${billPhrase.toLowerCase()}”` : "States an amount that is due");
  } else if (RE_DEADLINE.test(text)) {
    kind = "deadline";
    reasons.push(`Mentions “${text.match(RE_DEADLINE)![0].toLowerCase()}”`);
  }
  if (!kind) return null;
  const dueDate = findDueDate(text, sentAt, tz);
  if (amountCents !== null) reasons.push(`Amount found: $${(amountCents / 100).toFixed(2)}`);
  if (dueDate) reasons.push(`Date found: ${dueDate}`);
  // A "deadline" with neither a date nor an amount isn't actionable.
  if (kind === "deadline" && !dueDate) return null;
  return { kind, vendor, amountCents, dueDate, pastDue, reasons };
}

const norm = (s: string) => s.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, " ").trim();
export const billKey = (b: Pick<ExtractedBill, "vendor" | "dueDate" | "amountCents">, messageId: string) => stableId("bk", norm(b.vendor), b.dueDate ?? `msg:${messageId}`, b.amountCents ?? "");

// ---------------- Persistence ----------------
export interface BillItem {
  id: string;
  bill_key: string;
  kind: BillKind;
  vendor: string;
  subject: string;
  amount_cents: number | null;
  due_date: string | null;
  past_due: number;
  status: "open" | "paid" | "dismissed";
  status_note: string | null;
  message_ids: string[];
  source_from: string | null;
  source_date: string | null;
  snippet: string | null;
  link: string | null;
  reasons: string[];
  first_seen_at: string;
  updated_at: string;
}
const hydrate = (r: Record<string, unknown>): BillItem => ({ ...(r as unknown as BillItem), message_ids: parseJson<string[]>(r.message_ids, []), reasons: parseJson<string[]>(r.reasons, []) });

export const getBill = (ctx: Ctx, id: string) => {
  const r = one<Record<string, unknown>>(ctx.db, "SELECT * FROM bill_items WHERE id = ? AND user_id = ?", id, ctx.userId);
  return r ? hydrate(r) : undefined;
};
export function listBills(ctx: Ctx, opts: { status?: BillItem["status"] | "all" } = {}): BillItem[] {
  const status = opts.status ?? "open";
  return all<Record<string, unknown>>(
    ctx.db,
    `SELECT * FROM bill_items WHERE user_id = ? ${status === "all" ? "" : "AND status = ?"} ORDER BY due_date IS NULL, due_date, vendor`,
    ...(status === "all" ? [ctx.userId] : [ctx.userId, status]),
  ).map(hydrate);
}
export function lastBillScan(ctx: Ctx) {
  return one<{ id: string; trigger: string; started_at: string; finished_at: string | null; status: string; messages_checked: number; new_items: number; updated_items: number; auto_paid: number; error: string | null }>(
    ctx.db,
    "SELECT * FROM bill_scans WHERE user_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1",
    ctx.userId,
  );
}

export function setBillStatus(ctx: Ctx, id: string, status: BillItem["status"]) {
  const b = getBill(ctx, id);
  if (!b) throw new Error("Bill not found");
  const local = DateTime.fromJSDate(ctx.clock.now()).setZone(ctx.tz);
  const note = status === "open" ? "Reopened by you" : `Marked ${status} by you on ${local.toFormat("LLL d")}`;
  run(ctx.db, "UPDATE bill_items SET status = ?, status_note = ?, updated_at = ? WHERE id = ? AND user_id = ?", status, note, nowIso(ctx), id, ctx.userId);
  logActivity(ctx, { kind: "bill", summary: `${note}: ${b.vendor}${b.amount_cents !== null ? ` ($${(b.amount_cents / 100).toFixed(2)})` : ""}. Jarvis doesn't make payments.`, status: "completed", refKind: "bill", refId: id });
  return getBill(ctx, id)!;
}

// ---------------- Scan ----------------
export interface ScanOutcome {
  status: "succeeded" | "failed" | "not_connected";
  messagesChecked: number;
  newItems: number;
  updatedItems: number;
  autoPaid: number;
  summary: string;
}

export async function scanBills(ctx: Ctx, opts: { trigger: "manual" | "schedule"; signal?: AbortSignal }): Promise<ScanOutcome> {
  const reader = ctx.providers.mailReader;
  if (!reader) {
    return { status: "not_connected", messagesChecked: 0, newItems: 0, updatedItems: 0, autoPaid: 0, summary: "Bill watching is off. In Settings → Integrations, choose “Connect + watch my bills (read-only)”." };
  }
  const scanId = newId("bsc");
  run(ctx.db, "INSERT INTO bill_scans (id, user_id, trigger, started_at, status) VALUES (?,?,?,?, 'running')", scanId, ctx.userId, opts.trigger, nowIso(ctx));
  let msgs: InboxMessage[];
  try {
    msgs = await reader.search({ query: BILL_QUERY, newerThanDays: SCAN_WINDOW_DAYS, max: SCAN_MAX_MESSAGES }, opts.signal);
  } catch (e) {
    const msg = isProviderError(e) && e.code === "revoked" ? "Gmail access was revoked or expired. Reconnect Google in Settings → Integrations." : `Couldn't read your inbox (${(e as Error).message}). Your saved bills are unchanged.`;
    run(ctx.db, "UPDATE bill_scans SET status = 'failed', finished_at = ?, error = ? WHERE id = ?", nowIso(ctx), msg, scanId);
    logActivity(ctx, { kind: "bill_scan", summary: `Bill check failed: ${msg}`, status: "failed" });
    return { status: "failed", messagesChecked: 0, newItems: 0, updatedItems: 0, autoPaid: 0, summary: msg };
  }

  const today = DateTime.fromJSDate(ctx.clock.now()).setZone(ctx.tz).startOf("day");
  const staleBefore = today.minus({ days: STALE_AFTER_DAYS }).toISODate()!;
  const now = nowIso(ctx);
  let newItems = 0;
  let updatedItems = 0;
  let autoPaid = 0;
  // Oldest first, so a payment confirmation is applied after the bill it confirms.
  const ordered = [...msgs].sort((a, b) => a.date.localeCompare(b.date));
  tx(ctx.db, () => {
    for (const m of ordered) {
      const ex = extractBill(m, ctx.tz);
      if (!ex) continue;
      if (ex.kind === "receipt") {
        // Close the matching open bill from the same sender, unless the owner set its status by hand.
        const candidates = all<{ id: string; amount_cents: number | null; status_note: string | null; vendor: string }>(ctx.db, "SELECT id, amount_cents, status_note, vendor FROM bill_items WHERE user_id = ? AND status = 'open' AND source_date <= ?", ctx.userId, m.date);
        const match = candidates.find((c) => norm(c.vendor) === norm(ex.vendor) && !/by you/.test(c.status_note ?? "") && (ex.amountCents === null || c.amount_cents === null || c.amount_cents === ex.amountCents));
        if (match) {
          const day = DateTime.fromISO(m.date).setZone(ctx.tz).toFormat("LLL d");
          run(ctx.db, "UPDATE bill_items SET status = 'paid', status_note = ?, updated_at = ? WHERE id = ?", `Payment confirmation email on ${day}`, now, match.id);
          autoPaid++;
        }
        continue;
      }
      if (ex.dueDate && ex.dueDate < staleBefore && !ex.pastDue) continue;
      const key = billKey(ex, m.id);
      const existing = one<{ id: string; message_ids: string; past_due: number; source_date: string | null }>(ctx.db, "SELECT id, message_ids, past_due, source_date FROM bill_items WHERE user_id = ? AND bill_key = ?", ctx.userId, key);
      const snippet = (m.snippet || m.body || "").replace(/\s+/g, " ").trim().slice(0, 200);
      if (!existing) {
        run(
          ctx.db,
          "INSERT INTO bill_items (id, user_id, bill_key, kind, vendor, subject, amount_cents, due_date, past_due, message_ids, source_from, source_date, snippet, link, reasons, first_seen_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
          newId("bil"), ctx.userId, key, ex.kind, ex.vendor, m.subject.slice(0, 200), ex.amountCents, ex.dueDate, ex.pastDue ? 1 : 0, JSON.stringify([m.id]), m.from.slice(0, 200), m.date, snippet, m.link ?? null, JSON.stringify(ex.reasons), now, now,
        );
        newItems++;
        continue;
      }
      const ids = parseJson<string[]>(existing.message_ids, []);
      if (ids.includes(m.id)) continue; // already seen: re-scans are no-ops
      const newer = !existing.source_date || m.date > existing.source_date;
      run(
        ctx.db,
        "UPDATE bill_items SET message_ids = ?, past_due = ?, subject = CASE WHEN ? THEN ? ELSE subject END, snippet = CASE WHEN ? THEN ? ELSE snippet END, link = CASE WHEN ? THEN COALESCE(?, link) ELSE link END, source_date = CASE WHEN ? THEN ? ELSE source_date END, updated_at = ? WHERE id = ?",
        JSON.stringify([...ids, m.id]), existing.past_due || ex.pastDue ? 1 : 0, newer ? 1 : 0, m.subject.slice(0, 200), newer ? 1 : 0, snippet, newer ? 1 : 0, m.link ?? null, newer ? 1 : 0, m.date, now, existing.id,
      );
      updatedItems++;
    }
  });
  const summary = `Checked ${msgs.length} email${msgs.length === 1 ? "" : "s"}: ${newItems} new bill${newItems === 1 ? "" : "s"}${updatedItems ? `, ${updatedItems} reminder${updatedItems === 1 ? "" : "s"} merged into existing bills` : ""}${autoPaid ? `, ${autoPaid} marked paid from a payment confirmation` : ""}.`;
  run(ctx.db, "UPDATE bill_scans SET status = 'succeeded', finished_at = ?, messages_checked = ?, new_items = ?, updated_items = ?, auto_paid = ? WHERE id = ?", nowIso(ctx), msgs.length, newItems, updatedItems, autoPaid, scanId);
  logActivity(ctx, { kind: "bill_scan", summary: `Bill check (${reader.label}): ${summary}`, status: "completed" });
  return { status: "succeeded", messagesChecked: msgs.length, newItems, updatedItems, autoPaid, summary };
}

// ---------------- Digest ----------------
export interface BillDigest {
  today: string;
  overdue: BillItem[];
  dueSoon: BillItem[]; // today … +7 days
  later: BillItem[];
  noDate: BillItem[];
  soonTotalCents: number;
  headline: string;
  lines: string[];
}
export const fmtMoney = (c: number | null) => (c === null ? "amount not stated" : `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const fmtDue = (d: string) => DateTime.fromISO(d).toFormat("ccc, LLL d");

export function billLine(b: BillItem, today: string): string {
  const what = b.kind === "renewal" ? "renews" : b.kind === "deadline" ? "deadline" : "due";
  const when = !b.due_date ? "no date stated" : b.due_date < today ? `was due ${fmtDue(b.due_date)}` : b.due_date === today ? `${what} today` : `${what} ${fmtDue(b.due_date)}`;
  return `${b.vendor} — ${fmtMoney(b.amount_cents)}, ${when}`;
}

export function billDigest(ctx: Ctx): BillDigest {
  const local = DateTime.fromJSDate(ctx.clock.now()).setZone(ctx.tz);
  const today = local.toISODate()!;
  const week = local.plus({ days: 7 }).toISODate()!;
  const open = listBills(ctx, { status: "open" });
  const overdue = open.filter((b) => (b.due_date && b.due_date < today) || (b.past_due && (!b.due_date || b.due_date <= today)));
  const rest = open.filter((b) => !overdue.includes(b));
  const dueSoon = rest.filter((b) => b.due_date && b.due_date <= week);
  const later = rest.filter((b) => b.due_date && b.due_date > week);
  const noDate = rest.filter((b) => !b.due_date);
  const soonTotalCents = [...overdue, ...dueSoon].reduce((a, b) => a + (b.amount_cents ?? 0), 0);
  const parts = [overdue.length ? `${overdue.length} overdue` : null, dueSoon.length ? `${dueSoon.length} due in the next 7 days` : null].filter(Boolean);
  const headline = parts.length ? `${parts.join(", ")} (${fmtMoney(soonTotalCents)} total)` : open.length ? "Nothing due in the next 7 days" : "No open bills";
  const lines = [...overdue.map((b) => `⚠ ${billLine(b, today)}`), ...dueSoon.map((b) => `• ${billLine(b, today)}`)];
  if (later.length) lines.push(`Later: ${later.map((b) => billLine(b, today)).join("; ")}`);
  return { today, overdue, dueSoon, later, noDate, soonTotalCents, headline, lines };
}

/** Morning routine: scan (if connected), then one digest notification when something needs attention. */
export async function morningBillCheck(ctx: Ctx, localDate: string, enqueue: (n: { dedupeKey: string; kind: string; title: string; body: string; link?: string; payload?: unknown }) => unknown) {
  if (!ctx.providers.mailReader) return null;
  const scan = await scanBills(ctx, { trigger: "schedule" }).catch((e) => {
    log.warn("bill scan failed", { error: (e as Error).message });
    return null;
  });
  const d = billDigest(ctx);
  if (!d.overdue.length && !d.dueSoon.length) return { scan, digest: d, notified: false };
  enqueue({ dedupeKey: `bills:${localDate}`, kind: "bills", title: `Bills: ${d.headline}`, body: `${d.lines.join("\n")}\n\nJarvis never pays bills for you. Mark them paid in Today → Bills.`, link: "/?panel=bills", payload: { overdue: d.overdue.map((b) => b.id), dueSoon: d.dueSoon.map((b) => b.id) } });
  return { scan, digest: d, notified: true };
}
