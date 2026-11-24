import { z } from "zod";
import { all, one, parseJson, run, tx } from "@/lib/db";
import { newId, payloadHash, sha256 } from "@/lib/ids";
import { fmtRange, type Block } from "@/lib/time";
import { nowIso, type Ctx } from "@/server/context";
import { isProviderError } from "@/server/providers/types";
import { eventsBetween, syncCalendar } from "./calendar";
import { getPrefs, logActivity } from "./core";
import { alternativesForShortfall, findSlots, type Alternative } from "./planning";
import { createTask } from "./tasks";

export type ProposalKind = "calendar_blocks" | "email_send" | "task_batch" | "memory_save";
export type ProposalStatus = "pending" | "approved" | "completed" | "failed" | "partial" | "unknown" | "dismissed" | "superseded";

export interface ProposalRow {
  id: string;
  kind: ProposalKind;
  title: string;
  revision: number;
  payload: string;
  payload_hash: string;
  target: string;
  status: ProposalStatus;
  conversation_id: string | null;
  expires_at: string;
  created_at: string;
  updated_at: string;
}

export const CalendarPayload = z.object({
  calendarId: z.string(),
  calendarLabel: z.string(),
  title: z.string(),
  tz: z.string(),
  requiredMinutes: z.number().int().positive(),
  window: z.object({ start: z.string(), end: z.string() }),
  keepFree: z.array(z.object({ start: z.string(), end: z.string() })).default([]),
  blocks: z.array(z.object({ start: z.string(), end: z.string() })),
  shortfallMinutes: z.number().int().default(0),
  alternatives: z.array(z.object({ label: z.string(), note: z.string(), slots: z.array(z.object({ start: z.string(), end: z.string() })) })).default([]),
  moveEvent: z.object({ eventId: z.string(), providerEventId: z.string(), title: z.string(), from: z.object({ start: z.string(), end: z.string() }) }).optional(),
});
export type CalendarPayload = z.infer<typeof CalendarPayload>;

export const TaskBatchPayload = z.object({
  tasks: z.array(z.object({ title: z.string().min(1).max(200), dueAt: z.string().nullable().optional(), durationMinutes: z.number().int().nullable().optional(), priority: z.number().int().min(1).max(3).default(2), sourceKind: z.string().optional(), sourceRef: z.string().optional(), notes: z.string().optional() })).min(1).max(30),
});
export const EmailPayload = z.object({ draftId: z.string(), draftRevision: z.number().int(), to: z.array(z.string()), subject: z.string(), bodyHash: z.string(), attachments: z.array(z.string()) });
export const MemoryPayload = z.object({ memoryId: z.string(), topic: z.string(), value: z.string() });

const PROPOSAL_TTL_MS = 24 * 3600_000;
const APPROVAL_TTL_MS = 15 * 60_000;

export function createProposal(ctx: Ctx, p: { kind: ProposalKind; title: string; payload: unknown; target: string; conversationId?: string }): ProposalRow {
  const id = newId("prp");
  const now = nowIso(ctx);
  const h = payloadHash(p.payload);
  const payload = JSON.stringify(p.payload);
  tx(ctx.db, () => {
    run(ctx.db, `INSERT INTO proposals (id, user_id, kind, title, revision, payload, payload_hash, target, status, conversation_id, expires_at, created_at, updated_at) VALUES (?,?,?,?,1,?,?,?,'pending',?,?,?,?)`,
      id, ctx.userId, p.kind, p.title, payload, h, p.target, p.conversationId, new Date(ctx.clock.now().getTime() + PROPOSAL_TTL_MS).toISOString(), now, now);
    run(ctx.db, "INSERT INTO proposal_revisions (proposal_id, revision, payload, payload_hash, reason, created_at) VALUES (?, 1, ?, ?, 'created', ?)", id, payload, h, now);
  });
  logActivity(ctx, { kind: "proposal", summary: `Proposed: ${p.title}`, status: "pending", refKind: "proposal", refId: id });
  return getProposal(ctx, id)!;
}

export function getProposal(ctx: Ctx, id: string) {
  return one<ProposalRow>(ctx.db, "SELECT * FROM proposals WHERE id = ? AND user_id = ?", id, ctx.userId);
}
export function listProposals(ctx: Ctx, statuses: ProposalStatus[] = ["pending", "partial", "unknown"]) {
  return all<ProposalRow>(ctx.db, `SELECT * FROM proposals WHERE user_id = ? AND status IN (${statuses.map(() => "?").join(",")}) ORDER BY created_at DESC`, ctx.userId, ...statuses);
}

/** A revision replaces the payload; any approval for the old revision is no longer valid. */
export function reviseProposal(ctx: Ctx, id: string, payload: unknown, reason: string): ProposalRow {
  const p = getProposal(ctx, id);
  if (!p) throw new Error("Proposal not found");
  if (!["pending", "partial"].includes(p.status)) throw new Error(`Cannot revise a ${p.status} proposal`);
  const rev = p.revision + 1;
  const h = payloadHash(payload);
  const now = nowIso(ctx);
  tx(ctx.db, () => {
    run(ctx.db, "UPDATE proposals SET revision = ?, payload = ?, payload_hash = ?, status = 'pending', updated_at = ?, expires_at = ? WHERE id = ? AND user_id = ?", rev, JSON.stringify(payload), h, now, new Date(ctx.clock.now().getTime() + PROPOSAL_TTL_MS).toISOString(), id, ctx.userId);
    run(ctx.db, "INSERT INTO proposal_revisions (proposal_id, revision, payload, payload_hash, reason, created_at) VALUES (?,?,?,?,?,?)", id, rev, JSON.stringify(payload), h, reason, now);
  });
  logActivity(ctx, { kind: "proposal", summary: `Revised “${p.title}” (revision ${rev}): ${reason}`, status: "pending", refKind: "proposal", refId: id });
  return getProposal(ctx, id)!;
}

export function dismissProposal(ctx: Ctx, id: string) {
  const p = getProposal(ctx, id);
  if (!p) throw new Error("Proposal not found");
  run(ctx.db, "UPDATE proposals SET status = 'dismissed', updated_at = ? WHERE id = ? AND user_id = ? AND status IN ('pending','partial')", nowIso(ctx), id, ctx.userId);
  logActivity(ctx, { kind: "proposal", summary: `Dismissed “${p.title}”`, status: "dismissed", refKind: "proposal", refId: id });
}

// ---------------- Approval + commit ----------------
export interface Receipt {
  id: string;
  proposal_id: string | null;
  idempotency_key: string;
  action: string;
  status: "pending" | "approved" | "completed" | "failed" | "partial" | "unknown";
  affected: { kind: string; id?: string; label: string; status: string }[];
  provider_receipt: string | null;
  undo: unknown;
  undone_at: string | null;
  message: string;
  created_at: string;
}
export type ApproveOutcome =
  | { outcome: "completed" | "partial" | "failed" | "unknown"; receipt: Receipt; proposal: ProposalRow }
  | { outcome: "duplicate"; receipt: Receipt; proposal: ProposalRow }
  | { outcome: "conflict"; proposal: ProposalRow; message: string }
  | { outcome: "rejected"; reason: string };

export function getReceipt(ctx: Ctx, id: string): Receipt | undefined {
  const r = one<Record<string, unknown>>(ctx.db, "SELECT * FROM action_receipts WHERE id = ? AND user_id = ?", id, ctx.userId);
  return r ? hydrateReceipt(r) : undefined;
}
function receiptByKey(ctx: Ctx, key: string) {
  const r = one<Record<string, unknown>>(ctx.db, "SELECT * FROM action_receipts WHERE user_id = ? AND idempotency_key = ?", ctx.userId, key);
  return r ? hydrateReceipt(r) : undefined;
}
function hydrateReceipt(r: Record<string, unknown>): Receipt {
  return { ...(r as unknown as Receipt), affected: parseJson(r.affected, []), undo: parseJson(r.undo, null) };
}
export const listReceipts = (ctx: Ctx, limit = 30) =>
  all<Record<string, unknown>>(ctx.db, "SELECT * FROM action_receipts WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?", ctx.userId, limit).map(hydrateReceipt);

function finishReceipt(ctx: Ctx, id: string, status: Receipt["status"], affected: Receipt["affected"], message: string, extra: { providerReceipt?: string; undo?: unknown } = {}) {
  run(ctx.db, "UPDATE action_receipts SET status = ?, affected = ?, message = ?, provider_receipt = COALESCE(?, provider_receipt), undo = ?, updated_at = ? WHERE id = ? AND user_id = ?",
    status, JSON.stringify(affected), message, extra.providerReceipt, extra.undo ? JSON.stringify(extra.undo) : null, nowIso(ctx), id, ctx.userId);
}

/**
 * Owner approval. Binds to (owner, proposal, revision, normalized payload hash, expiry).
 * Only the HTTP approve route (a human click) calls this; no model tool can.
 */
export async function approveAndCommit(ctx: Ctx, args: { proposalId: string; revision: number; payloadHash: string; via?: "ui_click" | "keyboard" }): Promise<ApproveOutcome> {
  const p = getProposal(ctx, args.proposalId);
  if (!p) return { outcome: "rejected", reason: "Proposal not found" };
  const key = `proposal:${p.id}:r${args.revision}`;
  const existing = receiptByKey(ctx, key);
  if (existing && !["partial", "failed"].includes(existing.status)) return { outcome: "duplicate", receipt: existing, proposal: p };
  if (p.revision !== args.revision || p.payload_hash !== args.payloadHash) return { outcome: "rejected", reason: "This approval was for an earlier version. Review the current version and approve again." };
  if (!["pending", "partial"].includes(p.status)) return { outcome: "rejected", reason: `Proposal is ${p.status}` };
  if (new Date(p.expires_at).getTime() < ctx.clock.now().getTime()) return { outcome: "rejected", reason: "Proposal expired. Ask Jarvis to recompute it." };
  if (p.kind === "email_send") {
    const ep = EmailPayload.parse(JSON.parse(p.payload));
    const d = one<{ revision: number; recipients: string; subject: string; body: string; attachments: string }>(ctx.db, "SELECT revision, recipients, subject, body, attachments FROM drafts WHERE id = ? AND user_id = ?", ep.draftId, ctx.userId);
    if (!d || d.revision !== ep.draftRevision || sha256(d.body) !== ep.bodyHash || d.subject !== ep.subject || d.recipients !== JSON.stringify(ep.to) || d.attachments !== JSON.stringify(ep.attachments)) {
      run(ctx.db, "UPDATE proposals SET status = 'superseded', updated_at = ? WHERE id = ?", nowIso(ctx), p.id);
      return { outcome: "rejected", reason: "The draft changed after this send was proposed. Review the final version and request a new send approval." };
    }
  }

  // Claim: record approval + pending receipt atomically before any provider call.
  let receiptId = existing?.id;
  const now = nowIso(ctx);
  try {
    tx(ctx.db, () => {
      run(ctx.db, "INSERT OR IGNORE INTO approvals (id, proposal_id, user_id, revision, payload_hash, approved_via, expires_at, created_at) VALUES (?,?,?,?,?,?,?,?)",
        newId("apv"), p.id, ctx.userId, p.revision, p.payload_hash, args.via ?? "ui_click", new Date(ctx.clock.now().getTime() + APPROVAL_TTL_MS).toISOString(), now);
      if (!receiptId) {
        receiptId = newId("rcp");
        run(ctx.db, "INSERT INTO action_receipts (id, user_id, proposal_id, idempotency_key, action, status, message, created_at, updated_at) VALUES (?,?,?,?,?,'approved',?,?,?)",
          receiptId, ctx.userId, p.id, key, p.kind, `Approved: ${p.title}`, now, now);
      }
      run(ctx.db, "UPDATE proposals SET status = 'approved', updated_at = ? WHERE id = ?", now, p.id);
    });
  } catch (e) {
    const again = receiptByKey(ctx, key);
    if (again) return { outcome: "duplicate", receipt: again, proposal: getProposal(ctx, p.id)! };
    throw e;
  }
  logActivity(ctx, { kind: "approval", summary: `You approved “${p.title}” (revision ${p.revision})`, status: "approved", refKind: "proposal", refId: p.id });

  const handler = HANDLERS[p.kind];
  const result = await handler(ctx, p, receiptId!);
  if (result.conflict) {
    return { outcome: "conflict", proposal: result.conflict, message: result.message };
  }
  const finalStatus = result.status;
  run(ctx.db, "UPDATE proposals SET status = ?, updated_at = ? WHERE id = ?", finalStatus === "completed" ? "completed" : finalStatus, nowIso(ctx), p.id);
  logActivity(ctx, { kind: "action", summary: result.message, status: finalStatus, refKind: "receipt", refId: receiptId });
  return { outcome: finalStatus, receipt: getReceipt(ctx, receiptId!)!, proposal: getProposal(ctx, p.id)! };
}

type HandlerResult = { status: "completed" | "partial" | "failed" | "unknown"; message: string; conflict?: undefined } | { conflict: ProposalRow; message: string; status?: undefined };
const HANDLERS: Record<ProposalKind, (ctx: Ctx, p: ProposalRow, receiptId: string) => Promise<HandlerResult>> = {
  calendar_blocks: commitCalendar,
  task_batch: commitTasks,
  email_send: async (ctx, p, rid) => (await import("./drafts")).commitEmailSend(ctx, p, rid),
  memory_save: async (ctx, p, rid) => (await import("./memory")).commitMemory(ctx, p, rid),
};

async function commitCalendar(ctx: Ctx, p: ProposalRow, receiptId: string): Promise<HandlerResult> {
  const pl = CalendarPayload.parse(JSON.parse(p.payload));
  // Recheck availability immediately before writing.
  const sync = await syncCalendar(ctx, pl.window);
  if (!sync.ok && sync.code === "revoked") {
    finishReceipt(ctx, receiptId, "failed", [], "Calendar access was revoked before writing. Nothing was changed.");
    run(ctx.db, "UPDATE proposals SET status = 'pending', updated_at = ? WHERE id = ?", nowIso(ctx), p.id);
    return { status: "failed", message: "Calendar access was revoked before writing. Nothing was changed." };
  }
  const prior = getReceipt(ctx, receiptId)!;
  const ownKeys = new Set(pl.blocks.map((_, i) => `local_${blockKey(p, i)}`));
  const busy = eventsBetween(ctx, pl.window.start, pl.window.end)
    .filter((e) => e.id !== pl.moveEvent?.eventId && !ownKeys.has(e.provider_event_id) && !prior.affected.some((a) => a.id === e.provider_event_id))
    .map((e) => ({ start: e.start_at, end: e.end_at, label: e.title }));
  const clash = pl.blocks.find((b) => busy.some((x) => new Date(x.start) < new Date(b.end) && new Date(x.end) > new Date(b.start)));
  if (clash) {
    const conflictWith = busy.find((x) => new Date(x.start) < new Date(clash.end) && new Date(x.end) > new Date(clash.start))!;
    const next = computeCalendarPayload(ctx, { ...pl, busy });
    const msg = `“${conflictWith.label}” (${fmtRange(conflictWith.start, conflictWith.end, pl.tz)}) appeared before approval. Nothing was written; I recomputed what fits.`;
    finishReceipt(ctx, receiptId, "failed", [], `Not applied: ${msg}`);
    run(ctx.db, "UPDATE proposals SET status = 'pending' WHERE id = ?", p.id);
    const revised = reviseProposal(ctx, p.id, next, `Conflict with ${conflictWith.label}`);
    return { conflict: revised, message: msg };
  }
  const affected: Receipt["affected"] = [...prior.affected.filter((a) => a.status === "completed")];
  const created: string[] = [];
  let failed = 0;
  for (let i = 0; i < pl.blocks.length; i++) {
    const b = pl.blocks[i];
    const label = `${pl.title}: ${fmtRange(b.start, b.end, pl.tz)}`;
    if (affected.some((a) => a.label === label)) continue;
    try {
      const r = await ctx.providers.calendar.createEvent({ calendarId: pl.calendarId, calendarLabel: pl.calendarLabel, title: pl.title, start: b.start, end: b.end, timezone: pl.tz, createdByJarvis: true, description: "Scheduled by Jarvis after your approval." }, blockKey(p, i));
      affected.push({ kind: "event", id: r.providerEventId, label, status: "completed" });
      created.push(r.providerEventId);
    } catch (e) {
      failed++;
      affected.push({ kind: "event", label, status: `failed: ${(e as Error).message}` });
    }
  }
  if (pl.moveEvent && !affected.some((a) => a.kind === "event_removed")) {
    try {
      await ctx.providers.calendar.deleteEvent(pl.moveEvent.providerEventId);
      affected.push({ kind: "event_removed", id: pl.moveEvent.providerEventId, label: `Removed original “${pl.moveEvent.title}” (${fmtRange(pl.moveEvent.from.start, pl.moveEvent.from.end, pl.tz)})`, status: "completed" });
    } catch (e) {
      failed++;
      affected.push({ kind: "event_removed", label: `Original “${pl.moveEvent.title}” was not removed`, status: `failed: ${(e as Error).message}` });
    }
  }
  const okCount = affected.filter((a) => a.status === "completed").length;
  const status = failed === 0 ? "completed" : okCount === 0 ? "failed" : "partial";
  const local = ctx.providers.calendar.id === "local";
  const undo = local && status !== "failed" ? { kind: "calendar_local", deleteProviderIds: affected.filter((a) => a.kind === "event" && a.status === "completed").map((a) => a.id), restore: pl.moveEvent ? { providerEventId: pl.moveEvent.providerEventId } : null } : null;
  const message =
    status === "completed"
      ? `Added ${pl.blocks.length} block${pl.blocks.length === 1 ? "" : "s"} to ${pl.calendarLabel}${pl.moveEvent ? ` and removed the original “${pl.moveEvent.title}”` : ""}.`
      : status === "partial"
        ? `Partly applied to ${pl.calendarLabel}: ${okCount} change(s) succeeded, ${failed} failed. Use “Retry remaining” to finish.`
        : `No changes were made to ${pl.calendarLabel}.`;
  finishReceipt(ctx, receiptId, status, affected, message, { undo });
  return { status, message };
}
const blockKey = (p: ProposalRow, i: number) => sha256(`${p.id}:r${p.revision}:b${i}`).slice(0, 24);

async function commitTasks(ctx: Ctx, p: ProposalRow, receiptId: string): Promise<HandlerResult> {
  const pl = TaskBatchPayload.parse(JSON.parse(p.payload));
  const affected: Receipt["affected"] = [];
  tx(ctx.db, () => {
    pl.tasks.forEach((t, i) => {
      const { task } = createTask(ctx, { ...t, idempotencyKey: `${p.id}:r${p.revision}:${i}` });
      affected.push({ kind: "task", id: task.id, label: task.title, status: "completed" });
    });
  });
  const message = `Created ${affected.length} task${affected.length === 1 ? "" : "s"}.`;
  finishReceipt(ctx, receiptId, "completed", affected, message, { undo: { kind: "delete_tasks", ids: affected.map((a) => a.id) } });
  return { status: "completed", message };
}

/** Undo reverses only local changes recorded in the receipt. */
export function undoReceipt(ctx: Ctx, receiptId: string): { ok: boolean; message: string } {
  const r = getReceipt(ctx, receiptId);
  if (!r) return { ok: false, message: "Receipt not found" };
  if (r.undone_at) return { ok: false, message: "Already undone" };
  const u = r.undo as { kind: string; ids?: string[]; deleteProviderIds?: string[]; restore?: { providerEventId: string } | null; memoryId?: string; previousId?: string | null } | null;
  if (!u) return { ok: false, message: "This action can't be undone from Jarvis." };
  let message = "";
  tx(ctx.db, () => {
    if (u.kind === "delete_tasks") {
      for (const id of u.ids ?? []) run(ctx.db, "DELETE FROM tasks WHERE id = ? AND user_id = ?", id, ctx.userId);
      message = `Removed ${u.ids?.length ?? 0} task(s) created by this action.`;
    } else if (u.kind === "calendar_local") {
      for (const pid of u.deleteProviderIds ?? []) run(ctx.db, "UPDATE events SET status = 'cancelled' WHERE user_id = ? AND calendar_id = 'local' AND provider_event_id = ?", ctx.userId, pid);
      if (u.restore) run(ctx.db, "UPDATE events SET status = 'confirmed' WHERE user_id = ? AND calendar_id = 'local' AND provider_event_id = ?", ctx.userId, u.restore.providerEventId);
      message = `Removed the ${u.deleteProviderIds?.length ?? 0} block(s) Jarvis added${u.restore ? " and restored the original event" : ""}.`;
    } else if (u.kind === "memory") {
      run(ctx.db, "UPDATE memories SET status = 'forgotten', updated_at = ? WHERE id = ? AND user_id = ?", nowIso(ctx), u.memoryId!, ctx.userId);
      if (u.previousId) run(ctx.db, "UPDATE memories SET status = 'active', updated_at = ? WHERE id = ? AND user_id = ?", nowIso(ctx), u.previousId, ctx.userId);
      message = u.previousId ? "Restored the previous memory value." : "Removed the saved memory.";
    }
    run(ctx.db, "UPDATE action_receipts SET undone_at = ?, updated_at = ? WHERE id = ? AND user_id = ?", nowIso(ctx), nowIso(ctx), receiptId, ctx.userId);
  });
  logActivity(ctx, { kind: "undo", summary: `Undid: ${r.message} — ${message}`, status: "completed", refKind: "receipt", refId: receiptId });
  return { ok: true, message };
}

// ---------------- Calendar proposal construction (used by the agent tools) ----------------
export function computeCalendarPayload(ctx: Ctx, input: { title: string; requiredMinutes: number; window: { start: string; end: string }; keepFree?: Block[]; busy?: Block[]; moveEvent?: CalendarPayload["moveEvent"]; calendarId?: string; calendarLabel?: string; tz?: string }): CalendarPayload {
  const prefs = getPrefs(ctx);
  const tz = input.tz ?? ctx.tz;
  const busy =
    input.busy ??
    eventsBetween(ctx, input.window.start, input.window.end)
      .filter((e) => e.id !== input.moveEvent?.eventId)
      .map((e) => ({ start: e.start_at, end: e.end_at, label: e.title }));
  const req = { windowStart: input.window.start, windowEnd: input.window.end, requiredMinutes: input.requiredMinutes, busy, keepFree: input.keepFree ?? [], tz, workingStart: prefs.working_start, workingEnd: prefs.working_end, bufferMinutes: prefs.buffer_minutes };
  const res = findSlots(req);
  let alternatives: Alternative[] = [];
  if (res.shortfallMinutes > 0) {
    const allBusy = eventsBetween(ctx, input.window.start, new Date(new Date(input.window.start).getTime() + 86400_000).toISOString()).filter((e) => e.id !== input.moveEvent?.eventId).map((e) => ({ start: e.start_at, end: e.end_at }));
    alternatives = alternativesForShortfall({ ...req, busy: allBusy }, res);
  }
  return {
    calendarId: input.calendarId ?? (ctx.providers.calendar.id === "local" ? "local" : "primary"),
    calendarLabel: input.calendarLabel ?? ctx.providers.calendar.label,
    title: input.title,
    tz,
    requiredMinutes: input.requiredMinutes,
    window: input.window,
    keepFree: input.keepFree ?? [],
    blocks: res.slots,
    shortfallMinutes: res.shortfallMinutes,
    alternatives,
    moveEvent: input.moveEvent,
  };
}

export function describeProposal(p: ProposalRow) {
  const payload = JSON.parse(p.payload);
  return { ...p, payload };
}

export { isProviderError };
