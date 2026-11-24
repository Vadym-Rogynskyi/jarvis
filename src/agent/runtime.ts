import fs from "node:fs";
import path from "node:path";
import { DateTime } from "luxon";
import { run } from "@/lib/db";
import { newId } from "@/lib/ids";
import { log } from "@/lib/log";
import { nowIso, type Ctx } from "@/server/context";
import type { ModelContent, ModelMessage } from "@/server/providers/types";
import { getPrefs, reserveBudget } from "@/features/core";
import { addMessage, createConversation, getConversation, getMessages, type MessageRow } from "@/features/conversations";
import { runScripted } from "./scripted";
import { callTool, modelToolDefs, type ToolContext } from "./tools";
import type { AnswerPayload, Citation } from "./types";

export const PROMPT_VERSION = "jarvis-system.v1";
const MAX_ITERATIONS = 6;

let promptCache: string | null = null;
export function systemPrompt(ctx: Ctx): string {
  promptCache ??= fs.readFileSync(path.join(process.cwd(), "prompts", `${PROMPT_VERSION}.md`), "utf8");
  const p = getPrefs(ctx);
  const now = DateTime.fromJSDate(ctx.clock.now()).setZone(ctx.tz);
  const fill: Record<string, string> = {
    answer_length: p.answer_length,
    language: p.language === "uk" ? "Ukrainian" : p.language === "ru" ? "Russian" : "English (or the owner's language)",
    display_name: p.display_name,
    timezone: ctx.tz,
    now_local: now.toFormat("cccc, LLLL d, yyyy h:mm a ZZZZ"),
    working_hours: `${p.working_start}–${p.working_end}`,
  };
  return promptCache.replace(/\{\{(\w+)\}\}/g, (_, k) => fill[k] ?? "");
}

export interface AgentRequest {
  conversationId?: string;
  message: string;
  signal?: AbortSignal;
  onProgress?: (line: string) => void;
}
export interface AgentResponse {
  conversationId: string;
  messageId: string;
  payload: AnswerPayload;
  status: "completed" | "cancelled" | "failed" | "budget_stopped";
  createdAt: string;
}

export async function runAgent(ctx: Ctx, req: AgentRequest): Promise<AgentResponse> {
  const message = req.message.trim().slice(0, 4000);
  const conv = (req.conversationId && getConversation(ctx, req.conversationId)) || createConversation(ctx, message.slice(0, 60) || "New conversation");
  const history = getMessages(ctx, conv.id);
  addMessage(ctx, conv.id, { role: "user", content: message });
  const runId = newId("run");
  const engine: AnswerPayload["engine"] = ctx.providers.model ? "anthropic" : ctx.mode === "demo" ? "scripted" : "local";
  run(ctx.db, "INSERT INTO agent_runs (id, user_id, conversation_id, prompt_version, engine, request, status, started_at) VALUES (?,?,?,?,?,?, 'running', ?)", runId, ctx.userId, conv.id, PROMPT_VERSION, engine, message.slice(0, 500), nowIso(ctx));
  const tc: ToolContext = { ctx, runId, conversationId: conv.id, userMessage: message, signal: req.signal };
  const progress = (l: string) => req.onProgress?.(l);
  let payload: AnswerPayload;
  let status: AgentResponse["status"] = "completed";
  try {
    if (engine === "anthropic") {
      const r = await modelLoop(ctx, tc, history, progress);
      payload = r.payload;
      if (r.budgetStopped) status = "budget_stopped";
    } else {
      payload = await runScripted(tc, history, progress, engine);
    }
  } catch (e) {
    if (req.signal?.aborted) {
      status = "cancelled";
      payload = { text: "Stopped. Nothing further was done.", citations: [], progress: [], engine };
    } else {
      status = "failed";
      log.error("agent run failed", { runId, error: (e as Error).message });
      payload = { text: `Something went wrong while answering (${(e as Error).message}). Your data is unchanged; try again.`, citations: [], progress: [], engine };
    }
  }
  if (ctx.mode === "demo") payload.notice = payload.notice ?? "Demo: scripted answer over fictional data.";
  run(ctx.db, "UPDATE agent_runs SET status = ?, finished_at = ? WHERE id = ?", status === "completed" ? "completed" : status === "cancelled" ? "cancelled" : status === "budget_stopped" ? "budget_stopped" : "failed", nowIso(ctx), runId);
  const messageId = addMessage(ctx, conv.id, { role: "assistant", content: payload.text, payload, status: status === "cancelled" ? "interrupted" : status === "failed" ? "failed" : "complete" });
  return { conversationId: conv.id, messageId, payload, status, createdAt: nowIso(ctx) };
}

/** Bounded model ⇄ tool loop. Only the needed context is sent: last turns as text, tool results as compact JSON. */
async function modelLoop(ctx: Ctx, tc: ToolContext, history: MessageRow[], progress: (l: string) => void): Promise<{ payload: AnswerPayload; budgetStopped: boolean }> {
  const model = ctx.providers.model!;
  const messages: ModelMessage[] = history.slice(-10).map((h) => ({ role: h.role, content: h.content.slice(0, 3000) }));
  messages.push({ role: "user", content: tc.userMessage });
  const citations = new Map<string, Citation>();
  const proposals = new Set<string>();
  const lines: string[] = [];
  let draftId: string | undefined;
  let reportId: string | undefined;
  let reportRevisionId: string | undefined;
  let watchPreview: AnswerPayload["watchPreview"];
  let memorySaved: AnswerPayload["memorySaved"];
  for (let i = 0; i < MAX_ITERATIONS; i++) {
    if (reserveBudget(ctx, "model", 1) === 0) {
      // Keep the product usable: fall back to the deterministic engine.
      const p = await runScripted(tc, history, progress, "local");
      return { payload: { ...p, notice: "Today's model budget is used up, so this answer came from Jarvis's local engine. It resets at midnight." }, budgetStopped: true };
    }
    run(ctx.db, "UPDATE agent_runs SET iterations = ? WHERE id = ?", i + 1, tc.runId);
    const turn = await model.turn({ system: systemPrompt(ctx), messages, tools: modelToolDefs(), maxTokens: 1500, signal: tc.signal });
    const text = turn.content.filter((c): c is Extract<ModelContent, { type: "text" }> => c.type === "text").map((c) => c.text).join("\n").trim();
    const uses = turn.content.filter((c): c is Extract<ModelContent, { type: "tool_use" }> => c.type === "tool_use");
    if (turn.stopReason !== "tool_use" || !uses.length) {
      return {
        payload: { text: text || "Done.", citations: [...citations.values()], proposals: [...proposals], draftId, reportId, reportRevisionId, watchPreview, memorySaved, progress: lines, engine: "anthropic" },
        budgetStopped: false,
      };
    }
    messages.push({ role: "assistant", content: turn.content });
    const results: ModelContent[] = [];
    for (const u of uses) {
      const r = await callTool(tc, u.name, u.input);
      progress(r.summary);
      lines.push(r.summary);
      for (const c of r.citations ?? []) citations.set(c.id, c);
      for (const p of r.proposals ?? []) proposals.add(p);
      draftId = r.draftId ?? draftId;
      reportId = r.reportId ?? reportId;
      reportRevisionId = r.reportRevisionId ?? reportRevisionId;
      if (r.extra?.watchPreview) watchPreview = r.extra.watchPreview as AnswerPayload["watchPreview"];
      if (r.extra?.memory) {
        const m = r.extra.memory as { id: string; topic: string; value: string; source: string; created_at: string };
        memorySaved = { ...m, previous: (r.extra.previous as { value?: string } | null)?.value ?? null };
      }
      const body = JSON.stringify(r.ok ? { result: r.data, citationIds: (r.citations ?? []).map((c) => c.id) } : { error: r.error });
      results.push({ type: "tool_result", tool_use_id: u.id, content: body.length > 8000 ? `${body.slice(0, 8000)}…[truncated]` : body, is_error: !r.ok });
    }
    messages.push({ role: "user", content: results });
  }
  return { payload: { text: "I stopped after the maximum number of steps. Here's what I gathered so far.", citations: [...citations.values()], proposals: [...proposals], draftId, progress: lines, engine: "anthropic" }, budgetStopped: false };
}
