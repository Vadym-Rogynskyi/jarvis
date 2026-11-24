import { DateTime } from "luxon";
import { all, one, run, tx } from "@/lib/db";
import { newId } from "@/lib/ids";
import { utcIso } from "@/lib/time";
import { nowIso, type Ctx } from "@/server/context";
import { logActivity } from "./core";
import { createProposal, MemoryPayload, type ProposalRow } from "./proposals";

export interface MemoryRow {
  id: string;
  topic: string;
  value: string;
  scope: string | null;
  source: string;
  source_message_id: string | null;
  status: "proposed" | "active" | "superseded" | "forgotten";
  supersedes_id: string | null;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
}

const SECRET_PATTERNS = [
  /\bpass(word|code|phrase)\b/i,
  /\b(api[_ -]?key|secret|token|bearer)\b/i,
  /\bsk-[A-Za-z0-9_-]{12,}/,
  /\b[A-Za-z0-9_-]{32,}\b/,
  /\b\d{3}-\d{2}-\d{4}\b/, // SSN-like
  /\b(?:\d[ -]*?){13,19}\b/, // card-like
];
const THIRD_PARTY = /\b(my|his|her|their)\s+(friend|roommate|coworker|colleague|boss|mom|dad|mother|father|sister|brother|partner)\b.*\b(diagnos|health|medical|address|salary|password|phone)/i;

export function memoryGuard(text: string): { ok: true } | { ok: false; reason: string } {
  if (SECRET_PATTERNS.some((r) => r.test(text))) return { ok: false, reason: "That looks like a password, access token or account number. Jarvis never stores credentials in memory." };
  if (THIRD_PARTY.test(text)) return { ok: false, reason: "That looks like private information about someone else. Jarvis doesn't save third-party private details." };
  return { ok: true };
}

const TOPIC_KEYWORDS: [RegExp, string][] = [
  [/practi[cs]e|training|hit(ting)? session/i, "practice time"],
  [/meeting/i, "meetings"],
  [/answer|response|reply/i, "answer style"],
  [/email|message tone|writing/i, "writing tone"],
  [/stud(y|ying)|homework|deep work|memo/i, "focus work"],
  [/workout|gym|lift/i, "workouts"],
  [/call|phone/i, "calls"],
];
export function topicFor(text: string): string {
  for (const [re, t] of TOPIC_KEYWORDS) if (re.test(text)) return t;
  return text.toLowerCase().replace(/[^a-z0-9 ]/g, "").split(" ").filter((w) => w.length > 3 && !["prefer", "remember", "that", "actually", "better", "works"].includes(w)).slice(0, 3).join(" ") || "general";
}

/** "this semester" etc. -> expiration (end of the current academic term). */
export function expiryFromScope(text: string, now: Date, tz: string): { scope: string | null; expiresAt: string | null } {
  const d = DateTime.fromJSDate(now).setZone(tz);
  if (/this semester|this term/i.test(text)) {
    const end = d.month <= 5 ? d.set({ month: 5, day: 15 }) : d.month <= 8 ? d.set({ month: 8, day: 15 }) : d.set({ month: 12, day: 20 });
    return { scope: "this semester", expiresAt: utcIso(end.endOf("day")) };
  }
  if (/this week/i.test(text)) return { scope: "this week", expiresAt: utcIso(d.endOf("week")) };
  if (/this month/i.test(text)) return { scope: "this month", expiresAt: utcIso(d.endOf("month")) };
  const until = text.match(/until (\d{4}-\d{2}-\d{2})/i);
  if (until) return { scope: `until ${until[1]}`, expiresAt: utcIso(DateTime.fromISO(until[1], { zone: tz }).endOf("day")) };
  return { scope: null, expiresAt: null };
}

export function activeMemories(ctx: Ctx, opts: { scope?: string } = {}): MemoryRow[] {
  const now = nowIso(ctx);
  return all<MemoryRow>(
    ctx.db,
    `SELECT * FROM memories WHERE user_id = ? AND status = 'active' AND (expires_at IS NULL OR expires_at > ?) ${opts.scope ? "AND (scope IS NULL OR scope = ?)" : ""} ORDER BY updated_at DESC`,
    ...(opts.scope ? [ctx.userId, now, opts.scope] : [ctx.userId, now]),
  );
}
export const allMemories = (ctx: Ctx) => all<MemoryRow>(ctx.db, "SELECT * FROM memories WHERE user_id = ? AND status <> 'forgotten' ORDER BY topic, updated_at DESC", ctx.userId);
export const getMemory = (ctx: Ctx, id: string) => one<MemoryRow>(ctx.db, "SELECT * FROM memories WHERE id = ? AND user_id = ?", id, ctx.userId);

/** Retrieve memories relevant to a request (keyword/topic overlap). Expired ones never appear. */
export function relevantMemories(ctx: Ctx, request: string): MemoryRow[] {
  const t = topicFor(request);
  const words = new Set(request.toLowerCase().split(/\W+/).filter((w) => w.length > 3));
  return activeMemories(ctx).filter((m) => m.topic === t || m.value.toLowerCase().split(/\W+/).some((w) => w.length > 4 && words.has(w)));
}

/**
 * Explicit "remember X" saves immediately (it is the owner's instruction); anything Jarvis infers
 * is only proposed for review. A same-topic save supersedes the earlier value (kept as history).
 */
export function saveMemory(ctx: Ctx, m: { topic?: string; value: string; source: string; sourceMessageId?: string; explicit: boolean; scopeText?: string }) {
  const guard = memoryGuard(m.value);
  if (!guard.ok) return { saved: false as const, reason: guard.reason };
  const topic = m.topic ?? topicFor(m.value);
  const { scope, expiresAt } = expiryFromScope(m.scopeText ?? m.value, ctx.clock.now(), ctx.tz);
  const prev = one<MemoryRow>(ctx.db, "SELECT * FROM memories WHERE user_id = ? AND topic = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 1", ctx.userId, topic);
  if (m.explicit && prev && prev.value.toLowerCase() === m.value.toLowerCase() && prev.expires_at === expiresAt) return { saved: true as const, memory: prev, previous: null, unchanged: true };
  const id = newId("mem");
  const now = nowIso(ctx);
  tx(ctx.db, () => {
    run(ctx.db, "INSERT INTO memories (id, user_id, topic, value, scope, source, source_message_id, status, supersedes_id, expires_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
      id, ctx.userId, topic, m.value, scope, m.source, m.sourceMessageId, m.explicit ? "active" : "proposed", prev?.id, expiresAt, now, now);
    if (m.explicit && prev) run(ctx.db, "UPDATE memories SET status = 'superseded', updated_at = ? WHERE id = ?", now, prev.id);
  });
  logActivity(ctx, { kind: "memory", summary: m.explicit ? (prev ? `Updated memory “${topic}”: ${m.value} (was: ${prev.value})` : `Saved memory “${topic}”: ${m.value}`) : `Proposed memory “${topic}”: ${m.value}`, status: m.explicit ? "completed" : "pending", refKind: "memory", refId: id });
  return { saved: true as const, memory: getMemory(ctx, id)!, previous: prev ?? null };
}

export function proposeMemory(ctx: Ctx, value: string, source: string, conversationId?: string) {
  const r = saveMemory(ctx, { value, source, explicit: false });
  if (!r.saved) return r;
  const proposal = createProposal(ctx, { kind: "memory_save", title: `Remember: ${value}`, payload: { memoryId: r.memory.id, topic: r.memory.topic, value }, target: "Jarvis memory", conversationId });
  return { ...r, proposal };
}

export async function commitMemory(ctx: Ctx, p: ProposalRow, receiptId: string) {
  const pl = MemoryPayload.parse(JSON.parse(p.payload));
  const m = getMemory(ctx, pl.memoryId);
  if (!m) return { status: "failed" as const, message: "Memory proposal no longer exists." };
  const prev = m.supersedes_id ? getMemory(ctx, m.supersedes_id) : undefined;
  tx(ctx.db, () => {
    run(ctx.db, "UPDATE memories SET status = 'active', updated_at = ? WHERE id = ?", nowIso(ctx), m.id);
    if (prev?.status === "active") run(ctx.db, "UPDATE memories SET status = 'superseded', updated_at = ? WHERE id = ?", nowIso(ctx), prev.id);
    run(ctx.db, "UPDATE action_receipts SET status = 'completed', message = ?, affected = ?, undo = ?, updated_at = ? WHERE id = ?",
      `Saved memory “${m.topic}”.`, JSON.stringify([{ kind: "memory", id: m.id, label: `${m.topic}: ${m.value}`, status: "completed" }]), JSON.stringify({ kind: "memory", memoryId: m.id, previousId: prev?.status === "active" ? prev.id : null }), nowIso(ctx), receiptId);
  });
  return { status: "completed" as const, message: `Saved memory “${m.topic}”.` };
}

export function correctMemory(ctx: Ctx, id: string, value: string) {
  const m = getMemory(ctx, id);
  if (!m) throw new Error("Memory not found");
  return saveMemory(ctx, { topic: m.topic, value, source: "Corrected in Settings → Memory", explicit: true });
}
export function setMemoryExpiry(ctx: Ctx, id: string, expiresAt: string | null, scope: string | null) {
  run(ctx.db, "UPDATE memories SET expires_at = ?, scope = ?, updated_at = ? WHERE id = ? AND user_id = ?", expiresAt, scope, nowIso(ctx), id, ctx.userId);
}
export function forgetMemory(ctx: Ctx, id: string) {
  const m = getMemory(ctx, id);
  if (!m) throw new Error("Memory not found");
  // Forget removes the value; history rows for the same topic are also cleared.
  run(ctx.db, "UPDATE memories SET status = 'forgotten', value = '[forgotten]', updated_at = ? WHERE user_id = ? AND topic = ?", nowIso(ctx), ctx.userId, m.topic);
  logActivity(ctx, { kind: "memory", summary: `Forgot memory “${m.topic}”`, status: "completed" });
}
export const exportMemories = (ctx: Ctx) => all<MemoryRow>(ctx.db, "SELECT topic, value, scope, source, status, expires_at, created_at, updated_at FROM memories WHERE user_id = ? AND status <> 'forgotten' ORDER BY topic", ctx.userId);
