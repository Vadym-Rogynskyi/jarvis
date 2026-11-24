import { describe, expect, it } from "vitest";
import { DateTime } from "luxon";
import { all, one, run } from "@/lib/db";
import { localTimeToUtc } from "@/lib/time";
import { demoCtx, personalCtx } from "../helpers/env";
import { runAgent } from "@/agent/runtime";
import { approveAndCommit, getProposal, CalendarPayload, undoReceipt, getReceipt } from "@/features/proposals";
import { addLocalEvent, syncCalendar } from "@/features/calendar";
import { createDraft, editDraft, proposeSend, reconcileSend, getDraft } from "@/features/drafts";
import { generateBriefing } from "@/features/briefing";
import { markConnection } from "@/server/providers/google";
import { providerError, type CalendarProvider, type MailSender } from "@/server/providers/types";
import { makeCtx } from "@/server/context";

const TZ = "America/New_York";
const hm = (iso: string) => DateTime.fromISO(iso).setZone(TZ).toFormat("h:mm");

/** Personal workspace with only the Friday clinic, like the spec's required scenario. */
function fridayCtx() {
  const env = personalCtx({ iso: "2026-04-17T12:00:00Z" });
  addLocalEvent(env.ctx, { title: "Tennis clinic", start: localTimeToUtc("2026-04-17", "14:00", TZ), end: localTimeToUtc("2026-04-17", "15:00", TZ) });
  return env;
}
const blocks = (ctx: ReturnType<typeof fridayCtx>["ctx"], id: string) => CalendarPayload.parse(JSON.parse(getProposal(ctx, id)!.payload)).blocks.map((b) => `${hm(b.start)}-${hm(b.end)}`);

describe("the required Friday scheduling scenario", () => {
  it("proposal → revision → old approval rejected → conflict at approval recomputes → double click writes once", async () => {
    const { ctx, db, userId } = fridayCtx();
    const r1 = await runAgent(ctx, { message: "I need 90 minutes of memo work between 1 and 4 on Friday" });
    const pid = r1.payload.proposals![0];
    expect(blocks(ctx, pid)).toEqual(["1:00-2:00", "3:00-3:30"]);
    expect(all(db, "SELECT * FROM events WHERE user_id = ? AND created_by_jarvis = 1", userId)).toHaveLength(0); // untouched until approval
    const old = getProposal(ctx, pid)!;

    const r2 = await runAgent(ctx, { conversationId: r1.conversationId, message: "Keep the first half hour free." });
    expect(r2.payload.proposals).toEqual([pid]);
    expect(blocks(ctx, pid)).toEqual(["1:30-2:00", "3:00-4:00"]);
    // The approval for the earlier revision is now invalid.
    const stale = await approveAndCommit(ctx, { proposalId: pid, revision: old.revision, payloadHash: old.payload_hash });
    expect(stale.outcome).toBe("rejected");

    // A 3:30 event appears before approval: detect it and recompute.
    addLocalEvent(ctx, { title: "Parent call", start: localTimeToUtc("2026-04-17", "15:30", TZ), end: localTimeToUtc("2026-04-17", "16:00", TZ) });
    const cur = getProposal(ctx, pid)!;
    const c = await approveAndCommit(ctx, { proposalId: pid, revision: cur.revision, payloadHash: cur.payload_hash });
    expect(c.outcome).toBe("conflict");
    if (c.outcome === "conflict") expect(c.message).toMatch(/Parent call/);
    const rev = getProposal(ctx, pid)!;
    expect(rev.revision).toBe(cur.revision + 1);
    expect(blocks(ctx, pid)).toEqual(["1:30-2:00", "3:00-3:30"]);
    const pl = CalendarPayload.parse(JSON.parse(rev.payload));
    expect(pl.shortfallMinutes).toBe(30);
    expect(pl.alternatives[0].label).toMatch(/Extend past 4:00 PM/);
    expect(all(db, "SELECT * FROM events WHERE user_id = ? AND created_by_jarvis = 1", userId)).toHaveLength(0);

    // Two concurrent clicks on the same revision produce one write.
    const args = { proposalId: pid, revision: rev.revision, payloadHash: rev.payload_hash };
    const [a, b] = await Promise.all([approveAndCommit(ctx, args), approveAndCommit(ctx, args)]);
    expect([a.outcome, b.outcome].sort()).toEqual(["completed", "duplicate"]);
    expect(all(db, "SELECT * FROM events WHERE user_id = ? AND created_by_jarvis = 1 AND status = 'confirmed'", userId)).toHaveLength(2);
    expect(all(db, "SELECT * FROM action_receipts WHERE proposal_id = ?", pid)).toHaveLength(2); // the conflict receipt + the completed one

    // Undo reverses only Jarvis's local blocks.
    const rid = (a.outcome === "completed" ? a : b).outcome === "completed" ? ((a.outcome === "completed" ? a : b) as { receipt: { id: string } }).receipt.id : "";
    expect(undoReceipt(ctx, rid).message).toMatch(/Removed the 2 block/);
    expect(all(db, "SELECT * FROM events WHERE user_id = ? AND created_by_jarvis = 1 AND status = 'confirmed'", userId)).toHaveLength(0);
  });

  it("reports an insufficient-time case with the shortfall and options", async () => {
    const { ctx } = fridayCtx();
    const r = await runAgent(ctx, { message: "I need 3 hours of memo work between 1 and 4 on Friday" });
    expect(r.payload.text).toMatch(/Only 120 of the 180 minutes fit/);
    expect(r.payload.text).toMatch(/short by 60 minutes/);
    expect(r.payload.text).toMatch(/Options:/);
  });

  it("partial provider failure records what succeeded and retry finishes the rest", async () => {
    const { ctx, db, userId } = fridayCtx();
    let fail = true;
    const real = ctx.providers.calendar;
    const flaky: CalendarProvider = {
      ...real,
      async createEvent(ev, key) {
        if (fail && ev.start.endsWith("19:00:00.000Z")) throw providerError("unavailable", "HTTP 503", true);
        return real.createEvent(ev, key);
      },
    };
    const fctx = makeCtx("personal", userId, { db, clock: ctx.clock, providers: { ...ctx.providers, calendar: flaky } });
    const r = await runAgent(fctx, { message: "I need 90 minutes of memo work between 1 and 4 on Friday" });
    const p = getProposal(fctx, r.payload.proposals![0])!;
    const out = await approveAndCommit(fctx, { proposalId: p.id, revision: p.revision, payloadHash: p.payload_hash });
    expect(out.outcome).toBe("partial");
    if (out.outcome === "partial") expect(out.receipt.affected.map((x) => x.status)).toEqual(["completed", "failed: HTTP 503"]);
    fail = false;
    const retry = await approveAndCommit(fctx, { proposalId: p.id, revision: p.revision, payloadHash: p.payload_hash });
    expect(retry.outcome).toBe("completed");
    expect(all(db, "SELECT * FROM events WHERE user_id = ? AND created_by_jarvis = 1", userId)).toHaveLength(2);
  });
});

describe("email drafts", () => {
  function mailer(mode: { timeout?: boolean; sent: string[]; found?: boolean }): MailSender {
    return {
      id: "test_mail",
      live: true,
      async send(m) {
        mode.sent.push(m.body);
        if (mode.timeout) throw providerError("timeout", "timed out");
        return { providerMessageId: `msg_${mode.sent.length}` };
      },
      async findSent() {
        return mode.found ? { providerMessageId: "msg_found" } : null;
      },
    };
  }
  it("a revised email cannot be sent with an approval issued for an earlier draft", async () => {
    const st = { sent: [] as string[] };
    const { ctx } = personalCtx({ providers: { mail: mailer(st) } });
    const d = createDraft(ctx, { kind: "email", recipients: ["dana@x.example"], subject: "Follow-up", body: "Hi Dana" });
    const p = proposeSend(ctx, d.id);
    editDraft(ctx, d.id, { body: "Hi Dana — warmer" });
    const r = await approveAndCommit(ctx, { proposalId: p.id, revision: p.revision, payloadHash: p.payload_hash });
    expect(r.outcome).toBe("rejected");
    expect(getProposal(ctx, p.id)!.status).toBe("superseded");
    expect(st.sent).toHaveLength(0);
    const p2 = proposeSend(ctx, d.id);
    const ok = await approveAndCommit(ctx, { proposalId: p2.id, revision: p2.revision, payloadHash: p2.payload_hash });
    expect(ok.outcome).toBe("completed");
    expect(st.sent).toEqual(["Hi Dana — warmer"]);
    expect(getDraft(ctx, d.id)!.send_status).toBe("sent");
  });
  it("an ambiguous timeout is 'unknown' and requires reconciliation before any resend", async () => {
    const st = { sent: [] as string[], timeout: true, found: false };
    const { ctx } = personalCtx({ providers: { mail: mailer(st) } });
    const d = createDraft(ctx, { kind: "email", recipients: ["dana@x.example"], subject: "Hi", body: "Body" });
    const p = proposeSend(ctx, d.id);
    const r = await approveAndCommit(ctx, { proposalId: p.id, revision: p.revision, payloadHash: p.payload_hash });
    expect(r.outcome).toBe("unknown");
    expect(getDraft(ctx, d.id)!.send_status).toBe("unknown");
    // Clicking approve again must not resend.
    const again = await approveAndCommit(ctx, { proposalId: p.id, revision: p.revision, payloadHash: p.payload_hash });
    expect(again.outcome).toBe("duplicate");
    expect(st.sent).toHaveLength(1);
    expect((await reconcileSend(ctx, d.id)).status).toBe("unknown");
    st.found = true;
    expect((await reconcileSend(ctx, d.id)).status).toBe("sent");
  });
  it("demo sends go to a scripted outbox only", async () => {
    const { ctx } = await demoCtx();
    const d = createDraft(ctx, { kind: "email", recipients: ["dana@x.example"], subject: "Hi", body: "Body" });
    const p = proposeSend(ctx, d.id);
    expect(p.target).toMatch(/Demo outbox/);
    const r = await approveAndCommit(ctx, { proposalId: p.id, revision: p.revision, payloadHash: p.payload_hash });
    if (r.outcome === "completed") expect(r.receipt.message).toMatch(/No email was sent/);
  });
  it("the recruiter follow-up uses only facts from the thread", async () => {
    const { ctx } = await demoCtx();
    const r = await runAgent(ctx, { message: "Draft a follow-up to the recruiter" });
    const d = getDraft(ctx, r.payload.draftId!)!;
    expect(d.recipients).toEqual(["dana.lee@riverbend-tennis.example"]);
    expect(d.subject).toBe("Re: Assistant Coach role — next steps");
    expect(d.attachments).toEqual([]);
    expect(d.grounding.map((g) => g.fact)).toContain("They asked: share your availability for a 30-minute call next week");
    expect(r.payload.text).toMatch(/Nothing is attached/);
    const w = await runAgent(ctx, { conversationId: r.conversationId, message: "Make it warmer and shorter" });
    expect(getDraft(ctx, w.payload.draftId!)!.revision).toBe(2);
    expect(getDraft(ctx, w.payload.draftId!)!.body).toMatch(/I hope your week is going well/);
  });
});

describe("briefing coverage outcomes", () => {
  const googleLike = (impl: CalendarProvider["listEvents"]): CalendarProvider => ({ id: "google_calendar", live: true, label: "Google Calendar (primary)", listEvents: impl, createEvent: async () => ({ providerEventId: "x" }), updateEvent: async () => ({ providerEventId: "x" }), deleteEvent: async () => undefined });
  it("an empty synced calendar, a revoked connection and an overdue sync are three different briefs", async () => {
    // 1) Synced, zero events.
    const a = personalCtx({ providers: { calendar: googleLike(async () => []) } });
    markConnection(a.db, a.userId, "google_calendar", { status: "connected", success: true, now: "2026-04-17T11:00:00Z" });
    const b1 = await generateBriefing(a.ctx);
    expect(b1.coverage[0].state).toBe("empty");
    expect(b1.successful).toBe(true);
    // 2) Revoked.
    const b = personalCtx({ providers: { calendar: googleLike(async () => { throw providerError("revoked", "Google access was revoked"); }) } });
    markConnection(b.db, b.userId, "google_calendar", { status: "connected", success: true, now: "2026-04-17T11:00:00Z" });
    const b2 = await generateBriefing(b.ctx);
    expect(b2.coverage[0].state).toBe("revoked");
    expect(b2.headline).toMatch(/revoked/);
    expect(b2.successful).toBe(false);
    expect(one<{ status: string }>(b.db, "SELECT status FROM connections WHERE user_id = ?", b.userId)!.status).toBe("revoked");
    // 3) Overdue: last success 20h ago and this refresh times out — cached events are shown and flagged.
    const c = personalCtx({ providers: { calendar: googleLike(async () => { throw providerError("timeout", "Request timed out", true); }) } });
    markConnection(c.db, c.userId, "google_calendar", { status: "connected", success: true, now: "2026-04-16T16:00:00Z" });
    run(c.db, "INSERT INTO events (id, user_id, calendar_id, calendar_label, provider_event_id, title, start_at, end_at, timezone, updated_at) VALUES ('e1', ?, 'primary', 'Google', 'g1', 'Cached meeting', '2026-04-17T15:00:00Z', '2026-04-17T16:00:00Z', ?, '2026-04-16')", c.userId, TZ);
    const b3 = await generateBriefing(c.ctx);
    expect(b3.coverage[0].state).toBe("stale");
    expect(b3.coverage[0].message).toMatch(/overdue.*1 cached event/);
    expect(b3.next?.text).toMatch(/Cached meeting/);
    expect(new Set([b1.coverage[0].state, b2.coverage[0].state, b3.coverage[0].state]).size).toBe(3);
  });
  it("preserves earlier briefings so you can see what Jarvis knew at the time", async () => {
    const { ctx, db, userId } = await demoCtx();
    const thu = all<{ payload: string }>(db, "SELECT payload FROM briefings WHERE user_id = ? ORDER BY generated_at", userId)[0];
    expect(JSON.parse(thu.payload).localDate).toBe("2026-04-16");
    const fri = await generateBriefing(ctx);
    expect(fri.changes.some((c) => /moved to 2:00 PM/.test(c.text))).toBe(true);
    expect(fri.priorities[0].reasons[0]).toMatch(/Due today \(Fri, Apr 17\)/);
    expect(syncCalendar).toBeTypeOf("function");
    expect(getReceipt).toBeTypeOf("function");
  });
});
