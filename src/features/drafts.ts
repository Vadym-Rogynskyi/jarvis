import { z } from "zod";
import { all, one, parseJson, run, tx } from "@/lib/db";
import { newId, sha256 } from "@/lib/ids";
import { nowIso, type Ctx } from "@/server/context";
import { isProviderError } from "@/server/providers/types";
import { logActivity } from "./core";
import { createProposal, EmailPayload, type ProposalRow } from "./proposals";

export interface GroundingFact {
  fact: string;
  source: string; // "Email from Dana Lee, Apr 14" / "Task: …"
  ref?: string;
}
export interface DraftRow {
  id: string;
  kind: "email" | "post" | "notes";
  revision: number;
  recipients: string[];
  subject: string | null;
  body: string;
  attachments: string[];
  grounding: GroundingFact[];
  send_status: "draft" | "sending" | "sent" | "failed" | "unknown";
  provider_message_id: string | null;
  updated_at: string;
}

const hydrate = (r: Record<string, unknown>): DraftRow => ({
  ...(r as unknown as DraftRow),
  recipients: parseJson(r.recipients, []),
  attachments: parseJson(r.attachments, []),
  grounding: parseJson(r.grounding, []),
});

export function createDraft(ctx: Ctx, d: { kind: DraftRow["kind"]; recipients?: string[]; subject?: string; body: string; attachments?: string[]; grounding?: GroundingFact[] }) {
  const id = newId("drf");
  const now = nowIso(ctx);
  run(ctx.db, "INSERT INTO drafts (id, user_id, kind, recipients, subject, body, attachments, grounding, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
    id, ctx.userId, d.kind, JSON.stringify(d.recipients ?? []), d.subject ?? null, d.body, JSON.stringify(d.attachments ?? []), JSON.stringify(d.grounding ?? []), now, now);
  logActivity(ctx, { kind: "draft", summary: `Drafted ${d.kind}${d.subject ? ` “${d.subject}”` : ""}`, status: "completed", refKind: "draft", refId: id });
  return getDraft(ctx, id)!;
}

export function getDraft(ctx: Ctx, id: string) {
  const r = one<Record<string, unknown>>(ctx.db, "SELECT * FROM drafts WHERE id = ? AND user_id = ?", id, ctx.userId);
  return r ? hydrate(r) : undefined;
}
export const listDrafts = (ctx: Ctx) => all<Record<string, unknown>>(ctx.db, "SELECT * FROM drafts WHERE user_id = ? ORDER BY updated_at DESC LIMIT 30", ctx.userId).map(hydrate);

export const DraftEdit = z.object({
  recipients: z.array(z.string().email()).max(20).optional(),
  subject: z.string().max(300).optional(),
  body: z.string().min(1).max(20000).optional(),
  attachments: z.array(z.string().max(200)).max(10).optional(),
});

/** Any edit bumps the revision and invalidates pending send proposals for older revisions. */
export function editDraft(ctx: Ctx, id: string, patch: z.infer<typeof DraftEdit>, reason = "edited") {
  const d = getDraft(ctx, id);
  if (!d) throw new Error("Draft not found");
  if (d.send_status === "sent") throw new Error("Already sent; create a new draft instead");
  const next = { recipients: patch.recipients ?? d.recipients, subject: patch.subject ?? d.subject, body: patch.body ?? d.body, attachments: patch.attachments ?? d.attachments };
  tx(ctx.db, () => {
    run(ctx.db, "UPDATE drafts SET revision = revision + 1, recipients = ?, subject = ?, body = ?, attachments = ?, send_status = 'draft', updated_at = ? WHERE id = ? AND user_id = ?",
      JSON.stringify(next.recipients), next.subject, next.body, JSON.stringify(next.attachments), nowIso(ctx), id, ctx.userId);
    for (const p of all<{ id: string; payload: string }>(ctx.db, "SELECT id, payload FROM proposals WHERE user_id = ? AND kind = 'email_send' AND status = 'pending'", ctx.userId)) {
      if (JSON.parse(p.payload).draftId === id) run(ctx.db, "UPDATE proposals SET status = 'superseded', updated_at = ? WHERE id = ?", nowIso(ctx), p.id);
    }
  });
  logActivity(ctx, { kind: "draft", summary: `Revised draft (${reason})`, status: "completed", refKind: "draft", refId: id });
  return getDraft(ctx, id)!;
}

/** Creates the approval card showing exactly what will be sent, to whom. */
export function proposeSend(ctx: Ctx, draftId: string, conversationId?: string): ProposalRow {
  const d = getDraft(ctx, draftId);
  if (!d) throw new Error("Draft not found");
  if (!d.recipients.length) throw new Error("Add at least one recipient first");
  if (!d.subject) throw new Error("Add a subject first");
  const payload: z.infer<typeof EmailPayload> = { draftId: d.id, draftRevision: d.revision, to: d.recipients, subject: d.subject, bodyHash: sha256(d.body), attachments: d.attachments };
  return createProposal(ctx, { kind: "email_send", title: `Send “${d.subject}” to ${d.recipients.join(", ")}`, payload, target: ctx.providers.mail ? `${ctx.providers.mail.live ? "Gmail" : "Demo outbox (nothing is sent)"} → ${d.recipients.join(", ")}` : "Sending unavailable", conversationId });
}

export async function commitEmailSend(ctx: Ctx, p: ProposalRow, receiptId: string) {
  const pl = EmailPayload.parse(JSON.parse(p.payload));
  const d = getDraft(ctx, pl.draftId)!;
  const finish = (status: string, message: string, provider?: string) => {
    run(ctx.db, "UPDATE action_receipts SET status = ?, message = ?, provider_receipt = ?, affected = ?, updated_at = ? WHERE id = ?", status, message, provider ?? null, JSON.stringify([{ kind: "email", id: d.id, label: `“${d.subject}” → ${d.recipients.join(", ")}`, status }]), nowIso(ctx), receiptId);
  };
  if (!ctx.providers.mail) {
    finish("failed", "Sending isn't configured. Copy the draft and send it from your mail app.");
    return { status: "failed" as const, message: "Sending isn't configured. Copy the draft instead." };
  }
  const key = `draft:${d.id}:r${d.revision}`;
  run(ctx.db, "UPDATE drafts SET send_status = 'sending', updated_at = ? WHERE id = ?", nowIso(ctx), d.id);
  try {
    const r = await ctx.providers.mail.send({ to: d.recipients, subject: d.subject!, body: d.body, idempotencyKey: key });
    run(ctx.db, "UPDATE drafts SET send_status = 'sent', provider_message_id = ?, updated_at = ? WHERE id = ?", r.providerMessageId, nowIso(ctx), d.id);
    const msg = ctx.providers.mail.live ? `Sent via Gmail (message ${r.providerMessageId}).` : `Demo: recorded in the scripted outbox (${r.providerMessageId}). No email was sent.`;
    finish("completed", msg, r.providerMessageId);
    return { status: "completed" as const, message: msg };
  } catch (e) {
    if (isProviderError(e) && e.code === "timeout") {
      run(ctx.db, "UPDATE drafts SET send_status = 'unknown', updated_at = ? WHERE id = ?", nowIso(ctx), d.id);
      const msg = "The send timed out, so it may or may not have gone out. Check before resending.";
      finish("unknown", msg);
      return { status: "unknown" as const, message: msg };
    }
    run(ctx.db, "UPDATE drafts SET send_status = 'failed', updated_at = ? WHERE id = ?", nowIso(ctx), d.id);
    finish("failed", `Send failed: ${(e as Error).message}`);
    return { status: "failed" as const, message: `Send failed: ${(e as Error).message}` };
  }
}

/**
 * After an ambiguous timeout: ask the provider whether the message exists before any resend.
 * If the provider can't confirm, the owner must check Sent mail and choose explicitly.
 */
export async function reconcileSend(ctx: Ctx, draftId: string, ownerDecision?: "confirm_sent" | "allow_resend") {
  const d = getDraft(ctx, draftId);
  if (!d) throw new Error("Draft not found");
  if (d.send_status !== "unknown") return { status: d.send_status, message: "Nothing to reconcile." };
  const found = await ctx.providers.mail?.findSent(`draft:${d.id}:r${d.revision}`);
  if (found || ownerDecision === "confirm_sent") {
    run(ctx.db, "UPDATE drafts SET send_status = 'sent', provider_message_id = ?, updated_at = ? WHERE id = ?", found?.providerMessageId ?? "owner-confirmed", nowIso(ctx), d.id);
    run(ctx.db, "UPDATE proposals SET status = 'completed' WHERE user_id = ? AND kind = 'email_send' AND status = 'unknown' AND json_extract(payload, '$.draftId') = ?", ctx.userId, d.id);
    logActivity(ctx, { kind: "action", summary: found ? "Confirmed with provider: the email was sent." : "You confirmed the email was sent.", status: "completed", refKind: "draft", refId: d.id });
    return { status: "sent", message: found ? "The provider confirms it was sent." : "Marked as sent." };
  }
  if (ownerDecision === "allow_resend") {
    // Return to draft; a fresh send requires a new approval of the final version.
    run(ctx.db, "UPDATE drafts SET send_status = 'draft', revision = revision + 1, updated_at = ? WHERE id = ?", nowIso(ctx), d.id);
    run(ctx.db, "UPDATE proposals SET status = 'failed' WHERE user_id = ? AND kind = 'email_send' AND status = 'unknown' AND json_extract(payload, '$.draftId') = ?", ctx.userId, d.id);
    return { status: "draft", message: "Returned to draft. Review it and approve a new send." };
  }
  return { status: "unknown", message: "The provider can't confirm. Check your Sent folder, then choose “It was sent” or “Allow resend”." };
}
