import { describe, expect, it, vi } from "vitest";
import { DateTime } from "luxon";
import { composeBriefing, freeBlocks, renderBriefingMarkdown, renderBriefingText, type BriefingInput } from "@/jarvis/core/briefing";
import { rankTasks } from "@/jarvis/core/priority";
import { PreferencesSchema, type Task } from "@/jarvis/memory/schemas";
import { effectiveRisk, policyFor, runAction, type Action, type ActionContext } from "@/jarvis/safety/actions";
import { fixtureSources } from "@/jarvis/integrations/sources";

const zone = "America/New_York";
const now = DateTime.fromISO("2026-12-10T07:30", { zone });
const at = "2026-12-01T09:00:00.000-05:00";
const prefs = PreferencesSchema.parse({ name: "Vadym" });

function task(over: Partial<Task>): Task {
  return { id: "t_x", createdAt: at, updatedAt: at, source: "test", title: "x", status: "open", priority: "normal", tags: [], people: [], ...over };
}

describe("rankTasks", () => {
  it("puts overdue first, explains why, and hides done/snoozed work", () => {
    const ranked = rankTasks(
      [
        task({ id: "t_late", title: "late", due: "2026-12-08" }),
        task({ id: "t_today", title: "today", due: "2026-12-10" }),
        task({ id: "t_urgent", title: "urgent", priority: "urgent" }),
        task({ id: "t_someday", title: "someday", priority: "low" }),
        task({ id: "t_done", status: "done" }),
        task({ id: "t_snoozed", snoozedUntil: "2026-12-12" }),
      ],
      "2026-12-10",
    );
    expect(ranked.map((r) => r.item.id)).toEqual(["t_late", "t_today", "t_urgent", "t_someday"]);
    expect(ranked[0].reasons).toContain("overdue 2d");
  });
});

describe("briefing", () => {
  async function input(over: Partial<BriefingInput> = {}): Promise<BriefingInput> {
    const fx = fixtureSources(now);
    return {
      now,
      date: "2026-12-10",
      prefs,
      tasks: [task({ id: "t_a", title: "Submit post", due: "2026-12-11", priority: "high", project: "bus-583" })],
      commitments: [{ id: "c_a", createdAt: at, updatedAt: at, source: "t", text: "Send plan", to: "Coach", due: "2026-12-09", status: "open", tags: [] }],
      projects: [{ slug: "jarvis", name: "Jarvis", status: "active", createdAt: at, updatedAt: at, lastActivityAt: at }],
      events: await fx.calendar.listEvents(now.startOf("day").toISO()!, now.endOf("day").toISO()!),
      mail: await fx.mail.needsReply(),
      bills: await fx.mail.bills(),
      news: await fx.news.headlines([]),
      quotes: await fx.news.quotes(["SPY", "AAPL"]),
      yesterdayLog: ["21:00 Finished slides"],
      completedYesterday: 2,
      sources: [fx.calendar.status(), fx.mail.status(), fx.news.status()],
      ...over,
    };
  }

  it("builds every section with real content", async () => {
    const b = composeBriefing(await input());
    expect(b.greeting).toBe("Good morning, Vadym. Thursday, December 10.");
    expect(b.headline).toContain("3 events");
    const byId = Object.fromEntries(b.sections.map((s) => [s.id, s]));
    expect(byId.schedule.lines[0].text).toBe("12:00–13:00  Investment Club research meeting");
    expect(byId.schedule.lines.at(-1)?.text).toMatch(/^Free for focus: 08:00–12:00 \(4h\)/);
    expect(byId.priorities.lines[0]).toMatchObject({ text: "Submit post", ref: "t_a" });
    expect(byId.commitments.lines[0]).toMatchObject({ text: "To Coach: Send plan", tone: "warn" });
    expect(byId.bills.lines).toHaveLength(2);
    expect(byId.markets.lines.map((l) => l.text.split(" ")[0])).toEqual(["SPY", "AAPL"]);
    expect(byId.projects.lines[0].meta).toContain("quiet for 9 days");
    expect(byId.yesterday.lines[0].text).toBe("Finished 2 tasks.");
  });

  it("says plainly when a source is not connected", async () => {
    const b = composeBriefing(
      await input({ mail: [], bills: [], sources: [{ name: "Gmail", provides: "mail", state: "not_configured", detail: "Phase 2" }] }),
    );
    const inbox = b.sections.find((s) => s.id === "inbox")!;
    expect(inbox.lines).toHaveLength(0);
    expect(inbox.empty).toBe("Gmail not connected yet. Phase 2");
  });

  it("follows the section order in preferences", async () => {
    const custom = PreferencesSchema.parse({ briefing: { sections: ["deadlines", "priorities"] } });
    const b = composeBriefing(await input({ prefs: custom }));
    expect(b.sections.map((s) => s.id)).toEqual(["deadlines", "priorities"]);
  });

  it("renders text and markdown", async () => {
    const b = composeBriefing(await input());
    expect(renderBriefingText(b)).toContain("Top priorities\n  • Submit post");
    expect(renderBriefingMarkdown(b)).toContain("### Schedule");
  });

  it("finds free blocks only after now when briefing today", () => {
    const later = DateTime.fromISO("2026-12-10T13:10", { zone });
    const blocks = freeBlocks([], "2026-12-10", { now: later, prefs });
    expect(blocks[0].start.toFormat("HH:mm")).toBe("13:15");
    expect(blocks[0].end.toFormat("HH:mm")).toBe("18:00");
  });
});

describe("safety policy", () => {
  it("never lets an action under-declare its risk", () => {
    expect(effectiveRisk({ kind: "email.send", risk: "local_write" }).risk).toBe("external");
    expect(effectiveRisk({ kind: "task.create", risk: "local_write" }).risk).toBe("local_write");
    expect(effectiveRisk({ kind: "calendar.local.add", risk: "local_write" }).risk).toBe("local_write");
    expect(effectiveRisk({ kind: "calendar.create", risk: "local_write" }).risk).toBe("external");
    expect(policyFor("payment.send")).toEqual({ risk: "external", irreversible: true });
    expect(policyFor("drive.file.delete").irreversible).toBe(true);
    expect(policyFor("something.unknown").risk).toBe("external");
  });

  it.each([
    "task.create", "note.create", "commitment.create", "log.create", "task.complete", "task.reopen", "task.snooze",
    "commitment.update", "log.append", "project.create", "project.update", "calendar.local.add", "watch.update",
    "briefing.save", "prefs.pending-reject", "habit.create", "habit.check", "habit.uncheck", "habit.archive", "expense.create",
    "expense.remove", "prefs.budget", "focus.log", "countdown.create", "countdown.remove", "prefs.location", "review.save", "task.roll", "prefs.keys", "prefs.name",
    "undo.restore", "backup.create", "memory.profile", "memory.add", "player.create", "player.update", "coach.session", "stock.save", "stock.remove",
    "digest.save", "goal.create", "goal.update", "goal.remove", "journal.save", "training.log", "training.remove", "reading.add", "reading.done", "reading.remove", "task.move", "task.update", "application.create", "application.update", "application.remove", "prefs.notify", "prefs.phone", "prefs.theme", "paper.buy", "paper.sell", "paper.remove", "alert.add", "alert.toggle", "alert.remove", "alert.fired", "equity.snapshot", "market.recap", "routine.create", "routine.toggle", "routine.remove", "routine.run", "wrapped.save", "wrapped.year", "shutdown.save",
  ])("built-in %s is a local write (never prompts)", (kind) => {
    expect(policyFor(kind)).toEqual({ risk: "local_write", irreversible: false });
  });

  function ctx(over: Partial<ActionContext> = {}) {
    const audit = vi.fn();
    const enqueue = vi.fn(() => "p_1");
    const c: ActionContext = { mode: "live", interactive: true, confirm: vi.fn(async () => true), show: vi.fn(), audit, enqueue, ...over };
    return { c, audit, enqueue };
  }
  const ext = (apply = vi.fn(() => "sent")): Action => ({ kind: "email.send", risk: "external", summary: "send", payload: { to: "a@b.c" }, apply });

  it("dry-run simulates writes and external actions without running them", async () => {
    const apply = vi.fn();
    const { c, audit } = ctx({ mode: "dry-run" });
    expect((await runAction({ kind: "task.create", risk: "local_write", summary: "s", payload: {}, apply }, c)).outcome).toBe("simulated");
    expect((await runAction(ext(apply), c)).outcome).toBe("simulated");
    expect(apply).not.toHaveBeenCalled();
    expect(audit.mock.calls.map((x) => x[0].outcome)).toEqual(["simulated", "simulated"]);
  });

  it("external actions need a typed yes", async () => {
    const apply = vi.fn();
    const { c, audit } = ctx({ confirm: vi.fn(async () => false) });
    expect((await runAction(ext(apply), c)).outcome).toBe("declined");
    expect(apply).not.toHaveBeenCalled();
    expect(audit.mock.calls[0][0].outcome).toBe("declined");

    const ok = ctx();
    expect((await runAction(ext(), ok.c)).outcome).toBe("applied");
  });

  it("irreversible actions need a second yes", async () => {
    const answers = [true, false];
    const apply = vi.fn();
    const { c } = ctx({ confirm: vi.fn(async () => answers.shift()!) });
    const r = await runAction({ kind: "file.delete", risk: "external", summary: "delete", payload: {}, apply }, c);
    expect(r.outcome).toBe("declined");
    expect(c.confirm).toHaveBeenCalledTimes(2);
    expect(apply).not.toHaveBeenCalled();
  });

  it("queues external actions when nobody is at the keyboard", async () => {
    const apply = vi.fn();
    const { c, enqueue } = ctx({ interactive: false });
    const r = await runAction(ext(apply), c);
    expect(r).toMatchObject({ outcome: "queued", pendingId: "p_1" });
    expect(enqueue).toHaveBeenCalledOnce();
    expect(apply).not.toHaveBeenCalled();
  });

  it("records failures instead of throwing", async () => {
    const { c, audit } = ctx();
    const r = await runAction({ kind: "task.create", risk: "local_write", summary: "s", payload: {}, apply: () => { throw new Error("disk full"); } }, c);
    expect(r).toMatchObject({ outcome: "failed", error: "disk full" });
    expect(audit.mock.calls[0][0]).toMatchObject({ outcome: "failed", error: "disk full" });
  });
});
