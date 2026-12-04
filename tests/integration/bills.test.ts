import { describe, expect, it } from "vitest";
import { all } from "@/lib/db";
import { personalCtx, demoCtx } from "../helpers/env";
import { fixtureMailReader, FIXTURE_INBOX } from "@/server/providers/fixtures";
import { gmailPlainText } from "@/server/providers/google";
import { providerError, type InboxMessage, type MailReader } from "@/server/providers/types";
import { billDigest, extractBill, listBills, morningBillCheck, scanBills, setBillStatus, vendorFrom } from "@/features/bills";
import { generateBriefing } from "@/features/briefing";
import { runAgent } from "@/agent/runtime";
import { updatePrefs } from "@/features/core";

const TZ = "America/New_York";
const msg = (subject: string, body: string, from = "Acme Utilities <billing@acme.example>", date = "2026-04-10T12:00:00Z") => ({ from, subject, body, snippet: body.slice(0, 100), date });

describe("bill extraction (deterministic rules)", () => {
  it("reads vendor, amount and due date from a normal bill", () => {
    const b = extractBill(msg("Your bill is ready", "Amount due: $1,086.42\nDue date: April 24, 2026"), TZ)!;
    expect(b).toMatchObject({ kind: "bill", vendor: "Acme Utilities", amountCents: 108642, dueDate: "2026-04-24", pastDue: false });
  });
  it("handles numeric dates, ISO dates and dates without a year", () => {
    expect(extractBill(msg("Past due notice", "Your payment of $54.00 was due 04/12/2026."), TZ)).toMatchObject({ dueDate: "2026-04-12", pastDue: true, amountCents: 5400 });
    expect(extractBill(msg("Renewal", "Your policy renews on 2026-05-08. Renewal premium: $612.30."), TZ)).toMatchObject({ kind: "renewal", dueDate: "2026-05-08", amountCents: 61230 });
    // Sent in December, due "Jan 5" with no year => next January.
    expect(extractBill(msg("Invoice", "Total due: $20.00. Due Jan 5.", undefined, "2026-12-20T12:00:00Z"), TZ)?.dueDate).toBe("2027-01-05");
  });
  it("prefers the due date over other dates in the email", () => {
    const b = extractBill(msg("Statement", "Statement period March 1 – March 31, 2026. Minimum payment $25.00 is due April 22, 2026."), TZ)!;
    expect(b.dueDate).toBe("2026-04-22");
  });
  it("ignores marketing and recognises payment confirmations", () => {
    expect(extractBill(msg("Spring SALE — 40% off", "Sale ends Sunday April 19. Prices from $9.99."), TZ)).toBeNull();
    expect(extractBill(msg("Newsletter", "Here's what's new this month."), TZ)).toBeNull();
    expect(extractBill(msg("Payment received — thank you", "We received your payment of $39.00."), TZ)).toMatchObject({ kind: "receipt", amountCents: 3900 });
  });
  it("derives a readable vendor name when the sender name is generic", () => {
    expect(vendorFrom("billing <billing@mail.piedmontpower.com>")).toBe("Piedmontpower");
    expect(vendorFrom('"StreamBox" <account@streambox.example>')).toBe("StreamBox");
    expect(vendorFrom("no-reply@catawba.example")).toBe("Catawba");
  });
  it("extracts text from Gmail HTML-only messages", () => {
    const html = Buffer.from("<html><style>p{}</style><p>Amount due: <b>&#36;12.50</b></p><p>Due&nbsp;May 3</p></html>").toString("base64url");
    expect(gmailPlainText({ mimeType: "multipart/alternative", parts: [{ mimeType: "text/html", body: { data: html } }] })).toMatch(/Amount due: \$12\.50\s+Due May 3/);
  });
});

describe("bill scan, merge and digest", () => {
  const setup = () => {
    const env = personalCtx({ iso: "2026-04-17T12:00:00Z" });
    env.ctx.providers.mailReader = fixtureMailReader(() => env.clock.now());
    return env;
  };

  it("merges reminders, skips promos, applies payment confirmations, and is idempotent", async () => {
    const { ctx } = setup();
    const r = await scanBills(ctx, { trigger: "manual" });
    expect(r.status).toBe("succeeded");
    expect(r.messagesChecked).toBe(FIXTURE_INBOX.length);
    // power (2 emails → 1), phone, stream, tuition, insurance, gym = 6 bills; promo ignored
    expect(r.newItems).toBe(6);
    expect(r.updatedItems).toBe(1);
    expect(r.autoPaid).toBe(1);
    const open = listBills(ctx);
    expect(open.map((b) => b.vendor).sort()).toEqual(["Catawba Wireless", "Lenoir Valley University Bursar", "Northstate Auto Insurance", "Piedmont Power", "StreamBox"]);
    const power = open.find((b) => b.vendor === "Piedmont Power")!;
    expect(power.message_ids).toHaveLength(2);
    expect(listBills(ctx, { status: "paid" })[0]).toMatchObject({ vendor: "CourtSide Gym", status_note: expect.stringMatching(/Payment confirmation email/) });

    const again = await scanBills(ctx, { trigger: "manual" });
    expect([again.newItems, again.updatedItems, again.autoPaid]).toEqual([0, 0, 0]);
    expect(listBills(ctx, { status: "all" })).toHaveLength(6);
  });

  it("groups the digest into overdue / next 7 days / later", async () => {
    const { ctx } = setup();
    await scanBills(ctx, { trigger: "manual" });
    const d = billDigest(ctx);
    expect(d.overdue.map((b) => b.vendor)).toEqual(["Catawba Wireless"]);
    expect(d.dueSoon.map((b) => b.vendor)).toEqual(["StreamBox", "Piedmont Power"]);
    expect(d.later.map((b) => b.vendor)).toEqual(["Lenoir Valley University Bursar", "Northstate Auto Insurance"]);
    expect(d.headline).toBe("1 overdue, 2 due in the next 7 days ($155.91 total)");
    expect(d.lines[0]).toBe("⚠ Catawba Wireless — $54.00, was due Sun, Apr 12");
  });

  it("owner status wins over later payment emails, and never claims to pay", async () => {
    const { ctx, db, userId } = setup();
    await scanBills(ctx, { trigger: "manual" });
    const phone = listBills(ctx).find((b) => b.vendor === "Catawba Wireless")!;
    setBillStatus(ctx, phone.id, "paid");
    expect(billDigest(ctx).overdue).toHaveLength(0);
    const act = all<{ summary: string }>(db, "SELECT summary FROM activity WHERE user_id = ? AND kind = 'bill'", userId);
    expect(act[0].summary).toMatch(/Jarvis doesn't make payments/);
    // Reopened by the owner: a later receipt must not silently close it again.
    setBillStatus(ctx, phone.id, "open");
    const receipt: InboxMessage = { id: "m_phone_paid", from: "Catawba Wireless <no-reply@catawbawireless.example>", subject: "Payment received", date: "2026-04-17T10:00:00Z", snippet: "We received your payment of $54.00." };
    ctx.providers.mailReader = fixtureMailReader(() => ctx.clock.now(), [...FIXTURE_INBOX, receipt]);
    expect((await scanBills(ctx, { trigger: "manual" })).autoPaid).toBe(0);
  });

  it("drops stale bills and reports a revoked mailbox without touching saved bills", async () => {
    const { ctx } = setup();
    await scanBills(ctx, { trigger: "manual" });
    const before = listBills(ctx).length;
    const broken: MailReader = { id: "x", live: true, label: "Gmail (read-only)", search: async () => { throw providerError("revoked", "nope"); } };
    ctx.providers.mailReader = broken;
    const r = await scanBills(ctx, { trigger: "manual" });
    expect(r.status).toBe("failed");
    expect(r.summary).toMatch(/Reconnect Google/);
    expect(listBills(ctx)).toHaveLength(before);

    const old: InboxMessage = { id: "m_old", from: "Old Co <a@old.example>", subject: "Invoice", date: "2026-03-10T12:00:00Z", snippet: "Total due: $10.00. Due March 15, 2026." };
    ctx.providers.mailReader = fixtureMailReader(() => ctx.clock.now(), [old]);
    expect((await scanBills(ctx, { trigger: "manual" })).newItems).toBe(0);
  });

  it("says how to turn it on when no mailbox is connected", async () => {
    const { ctx } = personalCtx();
    ctx.providers.mailReader = null;
    const r = await scanBills(ctx, { trigger: "manual" });
    expect(r.status).toBe("not_connected");
    expect(r.summary).toMatch(/Connect \+ watch my bills/);
  });

  it("morning check sends one digest per day and feeds the brief's deadlines", async () => {
    const { ctx, db, userId } = setup();
    updatePrefs(ctx, { onboarded_at: "2026-04-01T00:00:00Z" });
    const sent: { dedupeKey: string; title: string; body: string }[] = [];
    const r = await morningBillCheck(ctx, "2026-04-17", (n) => sent.push(n));
    expect(r?.notified).toBe(true);
    expect(sent[0].dedupeKey).toBe("bills:2026-04-17");
    expect(sent[0].title).toBe("Bills: 1 overdue, 2 due in the next 7 days ($155.91 total)");
    expect(sent[0].body).toMatch(/never pays bills/);
    const b = await generateBriefing(ctx, "morning");
    // Morning brief looks 3 days ahead (through Apr 20): only the overdue bill qualifies.
    expect(b.deadlines.filter((x) => x.refs[0]?.kind === "bill").map((x) => x.text)).toEqual(["Catawba Wireless — $54.00, was due Sun, Apr 12"]);
    // The weekly brief looks 7 days ahead and also lists the renewal and the electric bill.
    const w = await generateBriefing(ctx, "weekly");
    expect(w.deadlines.filter((x) => x.refs[0]?.kind === "bill").map((x) => x.text)).toEqual(["Catawba Wireless — $54.00, was due Sun, Apr 12", "StreamBox — $15.49, renews Tue, Apr 21", "Piedmont Power — $86.42, due Fri, Apr 24"]);
    expect(b.coverage.some((c) => c.label === "Bills (email)" && c.state === "ok")).toBe(true);
    void db;
    void userId;
  });
});

describe("asking Jarvis about bills", () => {
  it("personal local engine uses the list_bills tool and cites the emails", async () => {
    const env = personalCtx({ iso: "2026-04-17T12:00:00Z" });
    env.ctx.providers.mailReader = fixtureMailReader(() => env.clock.now());
    await scanBills(env.ctx, { trigger: "manual" });
    const r = await runAgent(env.ctx, { message: "Do I have any overdue bills?" });
    expect(r.payload.intent).toBe("bills");
    expect(r.payload.citations.filter((c) => c.kind === "bill")).toHaveLength(5);
    const calls = all<{ tool: string; status: string }>(env.db, "SELECT tool, status FROM tool_calls WHERE user_id = ?", env.userId);
    expect(calls).toEqual([{ tool: "list_bills", status: "ok" }]);
  });

  it("the demo's scripted engine answers from the fictional inbox", async () => {
    const { ctx } = await demoCtx();
    await scanBills(ctx, { trigger: "manual" });
    const a = (await runAgent(ctx, { message: "What bills do I have due this week?" })).payload;
    expect(a.intent).toBe("bills");
    expect(a.text).toMatch(/\*\*Overdue\*\*\n- Catawba Wireless — \$54\.00/);
    expect(a.text).toMatch(/can't pay bills/);
  });
});
