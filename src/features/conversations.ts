import { all, one, parseJson, run, tx } from "@/lib/db";
import { newId } from "@/lib/ids";
import { nowIso, type Ctx } from "@/server/context";
import type { AnswerPayload } from "@/agent/types";

export interface ConversationRow {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
}
export interface MessageRow {
  id: string;
  role: "user" | "assistant";
  content: string;
  payload: AnswerPayload | null;
  status: "complete" | "interrupted" | "failed";
  created_at: string;
}

export function createConversation(ctx: Ctx, title = "New conversation") {
  const id = newId("cnv");
  run(ctx.db, "INSERT INTO conversations (id, user_id, title, created_at, updated_at) VALUES (?,?,?,?,?)", id, ctx.userId, title.slice(0, 120), nowIso(ctx), nowIso(ctx));
  return getConversation(ctx, id)!;
}
export const getConversation = (ctx: Ctx, id: string) =>
  one<ConversationRow>(ctx.db, "SELECT id, title, created_at, updated_at FROM conversations WHERE id = ? AND user_id = ? AND deleted_at IS NULL", id, ctx.userId);
export const listConversations = (ctx: Ctx) =>
  all<ConversationRow>(ctx.db, "SELECT id, title, created_at, updated_at FROM conversations WHERE user_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 100", ctx.userId);
export function renameConversation(ctx: Ctx, id: string, title: string) {
  run(ctx.db, "UPDATE conversations SET title = ?, updated_at = ? WHERE id = ? AND user_id = ?", title.trim().slice(0, 120) || "Untitled", nowIso(ctx), id, ctx.userId);
}
/** Deleting a conversation removes its messages (including any quoted document text). */
export function deleteConversation(ctx: Ctx, id: string) {
  tx(ctx.db, () => {
    run(ctx.db, "DELETE FROM messages WHERE conversation_id = ? AND user_id = ?", id, ctx.userId);
    run(ctx.db, "UPDATE conversations SET deleted_at = ?, title = '[deleted]' WHERE id = ? AND user_id = ?", nowIso(ctx), id, ctx.userId);
  });
}
export function addMessage(ctx: Ctx, conversationId: string, m: { role: "user" | "assistant"; content: string; payload?: AnswerPayload | null; status?: MessageRow["status"] }) {
  const id = newId("msg");
  run(ctx.db, "INSERT INTO messages (id, conversation_id, user_id, role, content, payload, status, created_at) VALUES (?,?,?,?,?,?,?,?)",
    id, conversationId, ctx.userId, m.role, m.content, m.payload ? JSON.stringify(m.payload) : null, m.status ?? "complete", nowIso(ctx));
  run(ctx.db, "UPDATE conversations SET updated_at = ? WHERE id = ? AND user_id = ?", nowIso(ctx), conversationId, ctx.userId);
  return id;
}
export function getMessages(ctx: Ctx, conversationId: string): MessageRow[] {
  return all<Record<string, unknown>>(ctx.db, "SELECT * FROM messages WHERE conversation_id = ? AND user_id = ? ORDER BY created_at, rowid", conversationId, ctx.userId).map((r) => ({
    ...(r as unknown as MessageRow),
    payload: parseJson<AnswerPayload | null>(r.payload, null),
  }));
}
