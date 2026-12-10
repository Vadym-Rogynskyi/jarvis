import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "@/jarvis/cli/main";
import { Vault, atomicWrite } from "@/jarvis/memory/vault";

const NOW = "2026-12-10T07:30";
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-cli-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Run the CLI in-process with a temp vault, a pinned clock and scripted answers. */
async function jarvis(args: string[], opts: { answers?: string[]; interactive?: boolean } = {}) {
  let out = "";
  let err = "";
  const answers = [...(opts.answers ?? [])];
  const code = await run([...args, "--vault", dir, "--now", NOW, "--no-color"], {
    out: (t) => void (out += t),
    err: (t) => void (err += t),
    interactive: opts.interactive ?? true,
    color: false,
    env: {} as NodeJS.ProcessEnv,
    confirm: async () => (answers.shift() ?? "no") === "yes",
  });
  return { code, out, err };
}

const json = async (args: string[]) => JSON.parse((await jarvis([...args, "--json"])).out);

describe("vault", () => {
  it("init creates readable files and never overwrites", async () => {
    expect((await jarvis(["init", "--name", "Vadym"])).code).toBe(0);
    const v = new Vault(dir);
    expect(v.preferences()).toMatchObject({ name: "Vadym", timezone: "America/New_York" });
    expect(JSON.parse(fs.readFileSync(path.join(dir, "tasks.json"), "utf8"))).toEqual({ schemaVersion: 1, items: [] });
    fs.writeFileSync(path.join(dir, "profile.md"), "mine");
    await jarvis(["init"]);
    expect(fs.readFileSync(path.join(dir, "profile.md"), "utf8")).toBe("mine");
  });

  it("reports a broken file by name instead of crashing", async () => {
    await jarvis(["init"]);
    fs.writeFileSync(path.join(dir, "tasks.json"), '{"schemaVersion":1,"items":[{"id":"t_1"}]}');
    const r = await jarvis(["tasks"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("tasks.json");
    const doc = await jarvis(["doctor"]);
    expect(doc.code).toBe(1);
    expect(doc.out).toMatch(/✗ tasks\.json/);
  });

  it("reads Windows line endings and a BOM", async () => {
    await jarvis(["init"]);
    const v = new Vault(dir);
    atomicWrite(v.file("captures.jsonl"), '{"id":"cap_1","at":"2026-12-10T07:00:00.000-05:00","raw":"x","classifiedAs":"note"}\r\n');
    atomicWrite(v.file("notes.json"), '﻿{"schemaVersion":1,"items":[]}\r\n');
    expect(v.captures()).toHaveLength(1);
    expect(v.list("notes")).toEqual([]);
  });

  it("commands before init explain what to do", async () => {
    const r = await jarvis(["tasks"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("jarvis init");
  });
});

describe("capture → tasks → done", () => {
  it("files captures, writes the daily log and completes by id prefix", async () => {
    await jarvis(["init"]);
    const cap = await json(["capture", "Submit Project II +bus-511 by fri at 5pm !"]);
    expect(cap.parsed).toMatchObject({ kind: "task", project: "bus-511", due: "2026-12-11", dueTime: "17:00", priority: "high" });
    expect(cap.createdProject).toBe("bus-511");

    await jarvis(["capture", "I told Craig I'd send the slides tomorrow"]);
    await jarvis(["capture", "idea: weekly stock pitch night"]);

    const tasks = await json(["tasks"]);
    expect(tasks).toHaveLength(1);
    expect(tasks[0].reasons).toContain("due tomorrow");

    const promises = await json(["promises"]);
    expect(promises[0]).toMatchObject({ to: "Craig", text: "Send the slides", due: "2026-12-11" });

    const done = await jarvis(["done", cap.id.slice(0, 4)]);
    expect(done.out).toContain("done: Submit Project II");
    expect(await json(["tasks"])).toHaveLength(0);

    const day = fs.readFileSync(path.join(dir, "daily", "2026-12-10.md"), "utf8");
    expect(day).toContain("# 2026-12-10 (Thursday)");
    expect(day).toMatch(/## Captured\n- 07:30 \[task\] Submit Project II/);
    expect(day).toMatch(/## Done\n- 07:30 Submit Project II/);
    expect(new Vault(dir).captures()).toHaveLength(3);
    expect(new Vault(dir).audit().map((a) => a.outcome)).toEqual(["applied", "applied", "applied", "applied"]);
  });

  it("--dry-run writes nothing", async () => {
    await jarvis(["init"]);
    const r = await jarvis(["capture", "Buy groceries tomorrow", "--dry-run"]);
    expect(r.out).toContain("[dry-run] would write");
    expect(new Vault(dir).list("tasks")).toHaveLength(0);
    expect(fs.existsSync(path.join(dir, "daily", "2026-12-10.md"))).toBe(false);
  });

  it("snooze hides a task until its day, reopen undoes done", async () => {
    await jarvis(["init"]);
    const { id } = await json(["capture", "t: Clean the car"]);
    await jarvis(["snooze", id, "mon"]);
    expect(await json(["tasks"])).toHaveLength(0);
    await jarvis(["done", id]);
    await jarvis(["reopen", id]);
    expect(new Vault(dir).find("tasks", id).status).toBe("open");
  });

  it("rejects ambiguous ids and bad input with clear messages", async () => {
    await jarvis(["init"]);
    await jarvis(["capture", "t: one"]);
    await jarvis(["capture", "t: two"]);
    expect((await jarvis(["done", "t_"])).err).toContain("matches 2 items");
    expect((await jarvis(["snooze", "t_", "someday-ish"])).code).toBe(2);
    expect((await jarvis(["capture"])).code).toBe(2);
    expect((await jarvis(["frobnicate"])).err).toContain("Unknown command");
  });
});

describe("briefing", () => {
  it("shows example data with fixtures and saves to the daily page", async () => {
    await jarvis(["init", "--name", "Vadym", "--example"]);
    const r = await jarvis(["briefing", "--fixtures", "--save"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Good morning, Vadym. Thursday, December 10.");
    expect(r.out).toContain("12:00–13:00  Investment Club research meeting");
    expect(r.out).toContain("Submit discussion post");
    expect(r.out).toContain("To Coach: Send the practice plan");
    expect(r.out).toContain("$45.00  Phone plan (sample)");
    expect(r.out).toMatch(/SPY\s+612\.40\s+\+0\.42%/);
    const day = fs.readFileSync(path.join(dir, "daily", "2026-12-10.md"), "utf8");
    expect(day).toContain("## Briefing");
    // Saving twice replaces the section instead of duplicating it.
    await jarvis(["briefing", "--fixtures", "--save"]);
    expect(fs.readFileSync(path.join(dir, "daily", "2026-12-10.md"), "utf8").match(/## Briefing/g)).toHaveLength(1);
  });

  it("is honest about missing connectors in live mode", async () => {
    await jarvis(["init"]);
    const b = await json(["briefing"]);
    const inbox = b.sections.find((s: { id: string }) => s.id === "inbox");
    expect(inbox.empty).toContain("Gmail not connected yet");
  });

  it("uses local calendar events and yesterday's log", async () => {
    await jarvis(["init"]);
    await jarvis(["event", "add", "Dentist", "--on", "today", "--at", "9am", "--for", "45m", "--where", "Main St"]);
    const v = new Vault(dir);
    v.appendDaily("2026-12-09", "2026-12-09 (Wednesday)", "Log", "21:00 Finished the slides");
    const r = await jarvis(["briefing"]);
    expect(r.out).toContain("09:00–09:45  Dentist  Main St");
    expect(r.out).toContain("21:00 Finished the slides");
  });
});

describe("approvals", () => {
  it("external actions need a typed yes and are audited", async () => {
    await jarvis(["init"]);
    const no = await jarvis(["outbox", "a@b.c", "Hi", "--fixtures"], { answers: ["no"] });
    expect(no.out).toContain("cancelled");
    expect(fs.existsSync(path.join(dir, "outbox.jsonl"))).toBe(false);

    const yes = await jarvis(["outbox", "a@b.c", "Hi", "there", "--fixtures"], { answers: ["yes"] });
    expect(yes.out).toContain("sent (simulated");
    expect(fs.readFileSync(path.join(dir, "outbox.jsonl"), "utf8")).toContain('"subject":"Hi"');
    const outcomes = new Vault(dir).audit().map((a) => `${a.risk}:${a.outcome}`);
    expect(outcomes).toEqual(["external:declined", "external:applied"]);
  });

  it("queues when not interactive, then approve / reject from the queue", async () => {
    await jarvis(["init"]);
    const q = await jarvis(["outbox", "a@b.c", "Queued", "--fixtures"], { interactive: false });
    expect(q.out).toContain("waiting for approval");
    const pending = await json(["pending"]);
    expect(pending).toHaveLength(1);

    expect((await jarvis(["approve", pending[0].id, "--fixtures"], { interactive: false })).err).toContain("need a person");
    expect((await jarvis(["approve", pending[0].id])).err).toContain("No connector"); // without --fixtures nothing can send it
    const ok = await jarvis(["approve", pending[0].id, "--fixtures"], { answers: ["yes"] });
    expect(ok.out).toContain("done: send email to a@b.c");
    expect(new Vault(dir).find("pending", pending[0].id).status).toBe("executed");
    expect((await jarvis(["approve", pending[0].id, "--fixtures"])).err).toContain("already executed");

    await jarvis(["outbox", "x@y.z", "Second", "--fixtures"], { interactive: false });
    const [second] = await json(["pending"]);
    await jarvis(["reject", second.id]);
    expect(await json(["pending"])).toHaveLength(0);
  });

  it("outbox refuses to run without fixtures (no real sending in Phase 1)", async () => {
    await jarvis(["init"]);
    expect((await jarvis(["outbox", "a@b.c", "Hi"])).code).toBe(2);
  });
});

describe("projects, watchlist, doctor", () => {
  it("manages projects", async () => {
    await jarvis(["init"]);
    await jarvis(["project", "add", "Investment Club", "--area", "club", "--deadline", "dec 18"]);
    await jarvis(["capture", "Draft digest +investment-club"]);
    const list = await json(["project", "list"]);
    expect(list[0]).toMatchObject({ slug: "investment-club", area: "club", deadline: "2026-12-18" });
    const show = await json(["project", "show", "invest"]);
    expect(show.tasks[0].title).toBe("Draft digest");
    expect(fs.existsSync(path.join(dir, "projects", "investment-club.md"))).toBe(true);
    expect((await jarvis(["project", "add", "Investment Club"])).err).toContain("already exists");
  });

  it("edits the watchlist", async () => {
    await jarvis(["init"]);
    await jarvis(["watch", "add", "aapl", "WMT", "topic:AI"]);
    expect(await json(["watch"])).toEqual({ tickers: ["AAPL", "WMT"], topics: ["ai"] });
    await jarvis(["watch", "remove", "WMT"]);
    expect((await json(["watch"])).tickers).toEqual(["AAPL"]);
    expect((await jarvis(["watch", "add", "not a ticker!"])).code).toBe(2);
  });

  it("doctor passes on a fresh vault and never prints secret values", async () => {
    await jarvis(["init"]);
    fs.writeFileSync(path.join(dir, ".env"), "NOTION_TOKEN=secret-value-123\n");
    const r = await jarvis(["doctor"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Jarvis is healthy.");
    expect(r.out).toMatch(/✓ Notion\s+keys set/);
    expect(r.out).not.toContain("secret-value-123");
  });
});

describe("life features", () => {
  it("repeating tasks schedule their next occurrence when done", async () => {
    await jarvis(["init"]);
    const { id } = await json(["capture", "Practice serves every mon and thu"]);
    const r = await jarvis(["done", id]);
    expect(r.out).toContain("next: 2026-12-14");
    const open = await json(["tasks"]);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ title: "Practice serves", due: "2026-12-14", repeat: "weekly:mon,thu" });
  });

  it("habits: add, check by name, streak", async () => {
    await jarvis(["init"]);
    await jarvis(["habit", "add", "Read 20 pages"]);
    await jarvis(["habit", "add", "Gym", "--days", "mon", "wed", "fri"]);
    expect((await jarvis(["habit", "done", "read"])).out).toContain("1🔥 streak");
    const list = await json(["habit"]);
    expect(list.find((h: { name: string }) => h.name === "Gym").schedule).toBe("weekly:mon,wed,fri");
    expect(list.find((h: { name: string }) => h.name === "Read 20 pages")).toMatchObject({ doneToday: true, streak: 1, week: { done: 1, scheduled: 1 } });
    await jarvis(["habit", "undo", "read"]);
    expect((await json(["habit"])).find((h: { name: string }) => h.name === "Read 20 pages").doneToday).toBe(false);
    expect((await jarvis(["briefing"])).out).toContain("Habits today");
  });

  it("money: spend, capture, budget", async () => {
    await jarvis(["init"]);
    await jarvis(["spend", "12.5", "lunch"]);
    await jarvis(["capture", "spent 40 on gas"]);
    const m = await json(["money", "--budget", "600"]);
    expect(m).toMatchObject({ total: 52.5, budget: 600 });
    expect(m.byCategory.map((c: { category: string }) => c.category)).toEqual(["transport", "food"]);
    expect((await jarvis(["briefing"])).out).toContain("$52.50 spent of $600");
  });

  it("countdowns, focus, review and wrap-up", async () => {
    await jarvis(["init"]);
    await jarvis(["countdown", "add", "Winter break", "--on", "dec", "19"]);
    expect((await json(["countdown"]))[0]).toMatchObject({ title: "Winter break", days: 9 });
    await jarvis(["focus", "50", "--log"]);
    await jarvis(["capture", "t: Late task due:2026-12-09"]);
    const w = await json(["wrap"]);
    expect(w).toMatchObject({ focusMin: 50 });
    expect(w.leftover.map((t: { title: string }) => t.title)).toEqual(["Late task"]);
    await jarvis(["wrap", "--roll"]);
    expect((await json(["tasks"]))[0].due).toBe("2026-12-11");
    const r = await jarvis(["review", "--save"]);
    expect(r.out).toContain("# Week 2026-12-07 → 2026-12-13");
    expect(fs.readFileSync(path.join(dir, "reviews", "2026-W50.md"), "utf8")).toContain("Focus: 50 min");
  });

  it("weather and news say how to set them up when not configured", async () => {
    await jarvis(["init"]);
    expect((await jarvis(["weather"])).out).toContain("jarvis location");
    expect((await jarvis(["news"])).out).toContain("topic:");
  });
});
