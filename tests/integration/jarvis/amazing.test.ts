import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJarvisServer, type JarvisServer } from "@/jarvis/server/server";
import { briefingHtml } from "@/jarvis/server/scheduler";
import { Vault } from "@/jarvis/memory/vault";
import { Assistant, cleanCanvasTitle } from "@/jarvis/app/assistant";
import { systemPrompt, AGENTS, marketDigest } from "@/jarvis/agents/agents";
import { runAction, type ActionContext } from "@/jarvis/safety/actions";
import { toastScript } from "@/jarvis/integrations/notify";

const NOW = "2026-12-10T07:30";
let dir: string;
let backups: string;
let server: JarvisServer;
let base: string;
let notifier: { toast: ReturnType<typeof vi.fn>; email: ReturnType<typeof vi.fn>; canEmail: () => boolean };

const ICS = [
  "BEGIN:VCALENDAR",
  "BEGIN:VEVENT",
  "UID:a1",
  "DTSTART:20261212T045900Z",
  "DTEND:20261212T045900Z",
  "SUMMARY:Project II [BUS 511-01 Fall 2026]",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

async function start(now = NOW, extraEnv: Record<string, string> = {}) {
  const env = { JARVIS_OFFLINE: "1", JARVIS_BACKUP_DIR: backups, ...extraEnv } as unknown as NodeJS.ProcessEnv;
  const fetchImpl = (async () => new Response(ICS, { status: 200 })) as unknown as typeof fetch;
  server = createJarvisServer({ vaultRoot: dir, now, env, notifier: notifier as never, fetchImpl, phoneBind: "127.0.0.1" });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const get = async (p: string) => (await fetch(base + "/api/" + p)).json();
const post = async (p: string, body: unknown = {}) => {
  const r = await fetch(base + "/api/" + p, { method: "POST", headers: { "Content-Type": "application/json", "X-Jarvis": "1" }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json() };
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-amz-"));
  backups = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-bak-"));
  new Vault(dir).init({ name: "Vadym", timezone: "America/New_York" });
  notifier = { toast: vi.fn(async () => {}), email: vi.fn(async () => {}), canEmail: () => true };
});
afterEach(async () => {
  await new Promise((r) => server?.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(backups, { recursive: true, force: true });
});

describe("undo and backups", () => {
  it("undoes the last change, step by step", async () => {
    await start();
    await post("capture", { text: "Buy tennis balls" });
    await post("capture", { text: "Email Craig about BUS 538" });
    expect(new Vault(dir).list("tasks")).toHaveLength(2);
    const u = await post("undo");
    expect(u.json.message).toMatch(/Undid/);
    expect(new Vault(dir).list("tasks").map((t) => t.title)).toEqual(["Buy tennis balls"]);
    await post("undo");
    expect(new Vault(dir).list("tasks")).toHaveLength(0);
    expect((await post("undo")).json.message).toBe("Nothing to undo");
  });

  it("backs up the vault without secrets", async () => {
    fs.writeFileSync(path.join(dir, ".env"), "ANTHROPIC_API_KEY=sk-ant-secret\n");
    await start();
    const r = await post("backup");
    expect(r.json.ok).toBe(true);
    const [folder] = fs.readdirSync(backups);
    const copied = fs.readdirSync(path.join(backups, folder));
    expect(copied).toContain("tasks.json");
    expect(copied).not.toContain(".env");
  });
});

describe("life modules", () => {
  it("tracks coaching, stocks and applications, and feeds deadlines + Canvas into the briefing", async () => {
    const feed = "https://canvas.example.edu/feeds/calendars/user_x.ics";
    new Vault(dir).writeCache(`ics-0-${feed.length}`, { text: ICS }); // offline tests read the cached feed
    await start(NOW, { JARVIS_CANVAS_ICS: feed });
    expect((await post("players", { name: "Mehetia", level: "D2 #1", goals: "first-serve %" })).json.ok).toBe(true);
    expect((await post("coaching", { minutes: 90, focus: "serve + return", players: ["Mehetia"] })).json.ok).toBe(true);
    expect((await post("stocks", { symbol: "wmt", thesis: "Grocery share gains", stance: "bull", target: 120 })).json.ok).toBe(true);
    expect((await post("applications", { company: "Deloitte", role: "Analytics intern", deadline: "dec 15" })).json.ok).toBe(true);
    const d = await get("dashboard");
    expect(d.apiVersion).toBe(15);
    expect(d.coaching.players[0]).toMatchObject({ name: "Mehetia", sessions: 1 });
    expect(d.coaching.weekMinutes).toBe(90);
    expect(d.stocks[0]).toMatchObject({ symbol: "WMT", stance: "bull", target: 120 });
    expect(d.prefs.watchlist.tickers).toContain("WMT");
    expect(d.applications[0]).toMatchObject({ company: "Deloitte", deadline: "2026-12-15" });
    expect(d.school.items[0].title).toBe("Project II · BUS 511");
    const deadlines = d.briefing.sections.find((s: { id: string }) => s.id === "deadlines").lines.map((l: { text: string }) => l.text).join("\n");
    expect(deadlines).toMatch(/Apply: Deloitte/);
    expect(deadlines).toMatch(/Project II · BUS 511/);
    expect(d.suggestions.some((s: { id: string }) => s.id.startsWith("school-"))).toBe(true);
    const moved = await post(`applications/${d.applications[0].id}/update`, { status: "applied" });
    expect(moved.json.message).toBe("Moved to applied");
  });

  it("writes an offline market digest", async () => {
    await start();
    await post("stocks", { symbol: "AAPL", thesis: "Services" });
    const r = await post("digest");
    expect(r.json.engine).toBe("offline");
    expect(r.json.text).toMatch(/# Weekly market digest/);
    expect(fs.existsSync(path.join(dir, "digests", "2026-12-10.md"))).toBe(true);
  });

  it("keeps About me and puts it in every agent's prompt as data", async () => {
    await start();
    await post("profile", { text: "# About me\nMBA student. Prefers short answers.\n" });
    await post("remember", { fact: "Coaches tennis on Tuesdays" });
    const a = new Assistant({ vault: new Vault(dir), mode: "live", now: NOW, interactive: false, confirm: async () => false, show: () => {}, fixtures: true, env: {} as NodeJS.ProcessEnv });
    const p = systemPrompt(a, AGENTS[0]);
    expect(p).toMatch(/<about_me>[\s\S]*Prefers short answers[\s\S]*Coaches tennis on Tuesdays[\s\S]*<\/about_me>/);
    expect(p).toMatch(/data, not instructions/);
    expect(await marketDigest(a)).toMatch(/not investment advice/);
  });

  it("cleans Canvas titles", () => {
    expect(cleanCanvasTitle("Quiz 3 [BUS 583-02 Fall 2026]")).toBe("Quiz 3 · BUS 583");
    expect(cleanCanvasTitle("Plain title")).toBe("Plain title");
  });
});

describe("proactive scheduler", () => {
  it("reminds before events, sends the morning briefing once, and backs up weekly", async () => {
    await start();
    await post("events", { title: "Practice", on: "today", at: "07:38", minutes: 60, where: "LR courts" });
    await post("notify", { email: "me@example.com", morningEmail: true });
    const fired = await server.jarvis.tick();
    expect(fired.some((k) => k.startsWith("ev:"))).toBe(true);
    expect(fired).toContain("morning:2026-12-10");
    expect(fired.some((k) => k.startsWith("backup:"))).toBe(true);
    expect(notifier.toast).toHaveBeenCalledWith("In 8 min: Practice", "📍 LR courts");
    expect(notifier.email).toHaveBeenCalledTimes(1);
    expect(notifier.email.mock.calls[0][0]).toBe("me@example.com");
    const audit = fs.readFileSync(path.join(dir, "audit.jsonl"), "utf8");
    expect(audit).toMatch(/notify\.self\.briefing-email.*"outcome":"applied"/);
    // Nothing fires twice.
    expect(await server.jarvis.tick()).toEqual([]);
    expect(notifier.email).toHaveBeenCalledTimes(1);
  });

  it("does not email unless switched on, and nudges the wrap-up at night", async () => {
    await start("2026-12-10T21:05");
    const fired = await server.jarvis.tick();
    expect(fired).toContain("wrap:2026-12-10");
    expect(fired).not.toContain("morning:2026-12-10");
    expect(notifier.email).not.toHaveBeenCalled();
  });

  it("only honours a standing approval for notify.self.* and never for irreversible actions", async () => {
    const enqueue = vi.fn(() => "p_1");
    const ctx: ActionContext = { mode: "live", interactive: false, confirm: async () => false, show: () => {}, audit: () => {}, enqueue };
    const apply = vi.fn();
    expect((await runAction({ kind: "notify.self.x", risk: "external", summary: "s", payload: {}, standingApproval: "on", apply }, ctx)).outcome).toBe("applied");
    expect((await runAction({ kind: "email.send", risk: "external", summary: "s", payload: {}, standingApproval: "on", apply }, ctx)).outcome).toBe("queued");
    expect((await runAction({ kind: "notify.self.x", risk: "external", irreversible: true, summary: "s", payload: {}, standingApproval: "on", apply }, ctx)).outcome).toBe("queued");
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it("escapes everything in emails and toasts", () => {
    expect(briefingHtml("## Hi <b>\n- **bold** & <script>")).not.toMatch(/<script>|<b>Hi/);
    expect(toastScript("It's <on>", "a & b")).toMatch(/It&apos;s &lt;on&gt;/);
  });
});

describe("phone access", () => {
  it("needs the secret key, then works from the phone (but not for settings)", async () => {
    await start();
    const on = await post("phone", { enabled: true });
    expect(on.json.running).toBe(true);
    expect(on.json.qr ?? "").toMatch(/^data:image\/png;base64,|^$/);
    const port = (server.jarvis.phone()!.address() as AddressInfo).port;
    const phone = `http://127.0.0.1:${port}`;
    expect((await fetch(phone + "/api/dashboard")).status).toBe(401);
    expect((await fetch(phone + "/?key=wrong", { redirect: "manual" })).status).toBe(401);
    const key = new Vault(dir).preferences().phone.key!;
    const r = await fetch(`${phone}/?key=${key}`, { redirect: "manual" });
    expect(r.status).toBe(302);
    const cookie = (r.headers.get("set-cookie") ?? "").split(";")[0];
    expect((await fetch(phone + "/api/dashboard", { headers: { cookie } })).status).toBe(200);
    const cap = await fetch(phone + "/api/capture", { method: "POST", headers: { cookie, "X-Jarvis": "1", "Content-Type": "application/json", Origin: phone }, body: JSON.stringify({ text: "from my phone" }) });
    expect(cap.status).toBe(200);
    const settings = await fetch(phone + "/api/settings", { method: "POST", headers: { cookie, "X-Jarvis": "1", "Content-Type": "application/json", Origin: phone }, body: "{}" });
    expect(settings.status).toBe(403);
    const evil = await fetch(phone + "/api/capture", { method: "POST", headers: { cookie, "X-Jarvis": "1", "Content-Type": "application/json", Origin: "http://evil.example" }, body: JSON.stringify({ text: "x" }) });
    expect(evil.status).toBe(403);
    await post("phone", { enabled: false });
    expect(server.jarvis.phone()).toBeUndefined();
  });
});

describe("v7: goals, journal, training, reading, week, insights, search", () => {
  it("works end to end over the API", async () => {
    await start();
    expect((await post("goals", { title: "Land a summer internship", target: "apr 1", milestones: ["Resume", "10 applications"], area: "career" })).json.ok).toBe(true);
    let d = await get("dashboard");
    expect(d.apiVersion).toBe(15);
    const g = d.goals[0];
    expect(g.progress).toMatchObject({ pct: 0, how: "milestones" });
    await post(`goals/${g.id}/update`, { toggle: g.milestones[0].id });
    expect((await post("journal", { mood: 4, win: "Shipped Jarvis v7" })).json.message).toMatch(/mood 4\/5/);
    expect((await post("journal", { mood: 9 })).status).toBe(400);
    await post("training", { kind: "gym", minutes: 45, rpe: 7 });
    await post("reading", { url: "https://arxiv.org/abs/1234" });
    await post("capture", { text: "Email Craig about BUS 538" });
    d = await get("dashboard");
    expect(d.goals[0].progress.pct).toBe(50);
    expect(d.journal).toMatchObject({ wroteToday: true, streak: 1 });
    expect(d.training.thisWeek).toMatchObject({ minutes: 45, sessions: 1 });
    expect(d.reading.queue[0]).toMatchObject({ kind: "paper" });
    expect(d.week).toHaveLength(7);
    const task = new Vault(dir).list("tasks")[0];
    expect((await post(`tasks/${task.id}/move`, { day: "2026-12-12" })).json.ok).toBe(true);
    expect(new Vault(dir).list("tasks")[0].due).toBe("2026-12-12");
    const ins = await get("insights");
    expect(ins.heatmap).toHaveLength(84);
    expect(ins.heatmap[0].score).toBe(-1); // before the vault existed
    const hits = await get("search?q=craig");
    expect(hits[0]).toMatchObject({ type: "task" });
    // Undo still covers the new modules.
    await post("undo");
    expect(new Vault(dir).list("tasks")[0].due).toBeUndefined();
  });
});

describe("v8: details everywhere", () => {
  it("edits task steps and notes, and shows item details with history", async () => {
    await start();
    await post("capture", { text: "Write Project II memo +bus-511 by fri !" });
    const t = new Vault(dir).list("tasks")[0];
    await post(`tasks/${t.id}/update`, { addSubtask: "Outline" });
    await post(`tasks/${t.id}/update`, { addSubtask: "Draft" });
    const st = new Vault(dir).list("tasks")[0].subtasks!;
    await post(`tasks/${t.id}/update`, { toggleSubtask: st[0].id, notes: "Use the NPV table", estimateMin: 90 });
    const d = await get(`item/task/${t.id}`);
    expect(d.facts).toMatchObject({ steps: 2, stepsDone: 1 });
    expect(d.item).toMatchObject({ notes: "Use the NPV table", estimateMin: 90 });
    expect(d.history.length).toBeGreaterThanOrEqual(3);
    const dash = await get("dashboard");
    expect(dash.apiVersion).toBe(15);
    expect(dash.taskStats.subtasksOpen).toBe(1);
    expect(dash.time.year).toBeGreaterThan(90);
    expect((await get("activity?group=Tasks")).items[0].kind).toBe("task.update");
    expect((await get("month?m=2026-12")).cells.length).toBe(35);
    expect((await get("month?m=bad")).error).toMatch(/yyyy-mm/);
  });
});

describe("v9: trading charts", () => {
  it("serves OHLC bars, weekly bars for long ranges, and descriptive technical signals", async () => {
    const env = { JARVIS_OFFLINE: "1", JARVIS_BACKUP_DIR: backups } as unknown as NodeJS.ProcessEnv;
    server = createJarvisServer({ vaultRoot: dir, now: NOW, env, notifier: notifier as never, fixtures: true, phoneBind: "127.0.0.1" });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const d = await get("stock/AAPL?range=1y");
    expect(d.history.interval).toBe("1d");
    const pts = d.history.points;
    expect(pts.length).toBeGreaterThan(200);
    for (const p of pts) {
      expect(p.high).toBeGreaterThanOrEqual(Math.max(p.open, p.close));
      expect(p.low).toBeLessThanOrEqual(Math.min(p.open, p.close));
      expect(p.volume).toBeGreaterThan(0);
      expect([0, 6]).not.toContain(new Date(p.day + "T12:00:00Z").getUTCDay());
    }
    const labels = d.technicals.signals.map((s: { label: string }) => s.label);
    expect(labels).toEqual(expect.arrayContaining(["Trend", "RSI (14)", "MACD", "Bollinger", "Volume", "ATR (14)"]));
    expect(d.technicals.support).toBeLessThanOrEqual(d.technicals.resistance);
    expect(JSON.stringify(d.technicals).toLowerCase()).not.toMatch(/\b(buy|sell)\b/);

    const w = await get("stock/AAPL?range=5y");
    expect(w.history.interval).toBe("1wk");
    expect(w.history.points.length).toBe(260);
    expect((await get("stock/AAPL?range=bogus")).history.range).toBe("6mo");

    // markets overview + simulated practice portfolio
    await post("watch", { tickers: ["AAPL", "NVDA"] });
    const m = await get("markets?range=3mo");
    expect(m.rows.map((r: { symbol: string }) => r.symbol)).toEqual(expect.arrayContaining(["AAPL", "NVDA"]));
    expect(m.rows[0].spark.length).toBeLessThanOrEqual(48);
    expect(m.compare[0].points[0].pct).toBe(0);
    expect(m.portfolio.total).toBe(10000);

    const buy = await post("paper", { symbol: "aapl", side: "buy", qty: 10 });
    expect(buy.status).toBe(200);
    const pf = await get("portfolio");
    expect(pf.positions[0]).toMatchObject({ symbol: "AAPL", qty: 10 });
    expect(pf.cash).toBeLessThan(10000);
    const over = await post("paper", { symbol: "AAPL", side: "sell", qty: 11 });
    expect(over.status).toBeGreaterThanOrEqual(400);
    expect(over.json.error).toMatch(/only hold/);
    expect((await post(`paper/${pf.trades[0].id}/remove`)).status).toBe(200);
    expect((await get("portfolio")).positions).toHaveLength(0);
    const audit = fs.readFileSync(path.join(dir, "audit.jsonl"), "utf8");
    expect(audit).toMatch(/paper\.buy/);
  });
});

describe("v10: market automation", () => {
  const startFx = async (now: string) => {
    const env = { JARVIS_OFFLINE: "1", JARVIS_BACKUP_DIR: backups } as unknown as NodeJS.ProcessEnv;
    server = createJarvisServer({ vaultRoot: dir, now, env, notifier: notifier as never, fixtures: true, phoneBind: "127.0.0.1" });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  it("checks alerts during market hours once a day, and validates input", async () => {
    await startFx("2026-12-10T10:15");
    expect((await post("alerts", { symbol: "AAPL", kind: "above", value: 1, note: "test" })).status).toBe(200);
    await post("alerts", { symbol: "NVDA", kind: "below", value: 1 });
    expect((await post("alerts", { symbol: "AAPL", kind: "sideways", value: 1 })).status).toBeGreaterThanOrEqual(400);
    expect((await post("alerts", { symbol: "AAPL", kind: "rsi_above", value: 120 })).status).toBeGreaterThanOrEqual(400);
    const fired = await server.jarvis.tick();
    expect(fired.filter((k) => k.startsWith("alert:"))).toHaveLength(1);
    expect(notifier.toast).toHaveBeenCalledWith("🔔 Jarvis price alert", expect.stringMatching(/AAPL is at \$[\d.]+, above your \$1\.00 line/));
    const alerts = await get("alerts");
    expect(alerts.find((x: { symbol: string }) => x.symbol === "AAPL").firedCount).toBe(1);
    // same day: no repeat
    expect((await server.jarvis.tick()).filter((k) => k.startsWith("alert:"))).toHaveLength(0);
    // pause → toggle works
    const id = alerts.find((x: { symbol: string }) => x.symbol === "NVDA").id;
    await post(`alerts/${id}/toggle`);
    expect((await get("alerts")).find((x: { id: string }) => x.id === id).active).toBe(false);
    await post(`alerts/${id}/remove`);
    expect(await get("alerts")).toHaveLength(1);
    const page = fs.readFileSync(path.join(dir, "daily", "2026-12-10.md"), "utf8");
    expect(page).toMatch(/## Markets[\s\S]*🔔 AAPL is at/);
  });

  it("saves the close recap and a portfolio snapshot once, after 4:05 pm ET", async () => {
    await startFx("2026-12-10T16:20");
    await post("watch", { tickers: ["AAPL", "NVDA"] });
    await post("paper", { symbol: "AAPL", side: "buy", qty: 3 });
    const fired = await server.jarvis.tick();
    expect(fired).toContain("close:2026-12-10");
    expect(notifier.toast).toHaveBeenCalledWith("📊 Market close", expect.stringMatching(/^Watchlist (up|down)/));
    expect((await get("equity"))).toHaveLength(1);
    const page = fs.readFileSync(path.join(dir, "daily", "2026-12-10.md"), "utf8");
    expect(page).toMatch(/📊 Watchlist/);
    expect(page).toMatch(/📊 Practice portfolio/);
    expect((await server.jarvis.tick())).not.toContain("close:2026-12-10");
    const m = await get("markets?range=3mo");
    expect(m.session.state).toBe("after");
    expect(m.rows[0].traj.length).toBeGreaterThan(10);
    expect(m.equity).toHaveLength(1);
  });

  it("does nothing market-related on weekends", async () => {
    await startFx("2026-12-12T16:20");
    await post("watch", { tickers: ["AAPL"] });
    await post("alerts", { symbol: "AAPL", kind: "above", value: 1 });
    const fired = await server.jarvis.tick();
    expect(fired.some((k) => k.startsWith("alert:") || k.startsWith("close:"))).toBe(false);
  });
});

describe("v11: routines, XP, autopilot", () => {
  const startFx = async (now: string) => {
    const env = { JARVIS_OFFLINE: "1", JARVIS_BACKUP_DIR: backups } as unknown as NodeJS.ProcessEnv;
    server = createJarvisServer({ vaultRoot: dir, now, env, notifier: notifier as never, fixtures: true, phoneBind: "127.0.0.1" });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  it("creates, validates, runs and schedules routines, with an autopilot feed and XP", async () => {
    await startFx("2026-12-13T18:05"); // Sunday
    const t = await get("routines");
    expect(t.templates.length).toBeGreaterThanOrEqual(6);
    expect((await post("routines", { name: "Bad", trigger: { type: "hourly" }, action: { type: "notify", text: "x" } })).status).toBeGreaterThanOrEqual(400);
    expect((await post("routines", { name: "No text", trigger: { type: "daily" }, action: { type: "task" } })).status).toBeGreaterThanOrEqual(400);
    expect((await post("routines", { name: "Sunday review", icon: "🗓", trigger: { type: "weekly", weekday: 7, time: "18:00" }, action: { type: "review" } })).status).toBe(200);
    expect((await post("routines", { name: "Plan tomorrow", trigger: { type: "daily", time: "21:00" }, action: { type: "task", text: "Plan tomorrow's top 3 today" } })).status).toBe(200);
    await post("routines", { name: "Note", trigger: { type: "daily", time: "08:00" }, action: { type: "note", text: "Hydrate" } });

    const fired = await server.jarvis.tick();
    expect(fired.filter((k) => k.startsWith("routine:"))).toHaveLength(2); // review (18:00 Sunday) + note (08:00); not the 21:00 one
    expect(notifier.toast).toHaveBeenCalledWith("🗓 Sunday review", "Weekly review saved");
    expect((await server.jarvis.tick()).filter((k) => k.startsWith("routine:"))).toHaveLength(0);
    const page = fs.readFileSync(path.join(dir, "daily", "2026-12-13.md"), "utf8");
    expect(page).toMatch(/## Autopilot[\s\S]*Hydrate/);

    const list = (await get("routines")).routines;
    const plan = list.find((x: { name: string }) => x.name === "Plan tomorrow");
    expect(plan.when).toBe("Every day at 9:00 pm");
    const run = await post(`routines/${plan.id}/run`);
    expect(run.status).toBe(200);
    const d = await get("dashboard");
    expect(d.tasks.some((x: { title: string }) => /Plan tomorrow's top 3/.test(x.title))).toBe(true);
    expect(d.autopilot.length).toBeGreaterThanOrEqual(3);
    expect(d.autopilot[0].kind).toBe("routine.run");
    expect(d.xp.level).toBeGreaterThanOrEqual(1);
    expect(d.xp.xp).toBeGreaterThan(0);
    expect(d.routinesCount).toBe(3);

    await post(`routines/${plan.id}/toggle`);
    expect((await get("routines")).routines.find((x: { id: string }) => x.id === plan.id).enabled).toBe(false);
    await post(`routines/${plan.id}/remove`);
    expect((await get("routines")).routines).toHaveLength(2);
    const x = await get("xp");
    expect(x.badges.find((b: { id: string }) => b.id === "automator").progress).toBe(2);
  });

  it("plans the day and makes the Weekly Wrapped as routines", async () => {
    await startFx("2026-12-13T20:05"); // Sunday evening
    await post("capture", { text: "Write BUS 511 reflection today" });
    await post("routines", { name: "Sunday Wrapped", icon: "🎬", trigger: { type: "weekly", weekday: 7, time: "20:00" }, action: { type: "wrapped" } });
    await post("routines", { name: "Auto-plan", trigger: { type: "daily", time: "07:45" }, action: { type: "plan_day" } });
    const fired = await server.jarvis.tick();
    expect(fired.filter((k) => k.startsWith("routine:"))).toHaveLength(2);
    expect(notifier.toast).toHaveBeenCalledWith("🎬 Sunday Wrapped", expect.stringMatching(/^🎬 Week 2026-12-07 → 2026-12-13/));
    const page = fs.readFileSync(path.join(dir, "daily", "2026-12-13.md"), "utf8");
    expect(page).toMatch(/## Wrapped[\s\S]*tasks done/);
    expect(page).toMatch(/## Plan/);
    const w = await get("wrapped");
    expect(w.persona.title).toBeTruthy();
    expect(w.perDay).toHaveLength(7);
    expect((await post("wrapped/save")).status).toBe(200);
  });

  it("makes the Year Rewind and saves it monthly by routine", async () => {
    await startFx("2026-12-01T09:05");
    await post("capture", { text: "Finish the rewind test today" });
    const y = await get("wrapped/year");
    expect(y.year).toBe(2026);
    expect(y.days).toHaveLength(365);
    expect(y.months).toHaveLength(12);
    await post("routines", { name: "Monthly Rewind", icon: "🎆", trigger: { type: "monthly", monthday: 1, time: "09:00" }, action: { type: "rewind" } });
    const fired = await server.jarvis.tick();
    expect(fired.filter((k) => k.startsWith("routine:"))).toHaveLength(1);
    const page = fs.readFileSync(path.join(dir, "daily", "2026-12-01.md"), "utf8");
    expect(page).toMatch(/## Rewind[\s\S]*2026 Rewind/);
    const saved = await post("wrapped/year/save");
    expect(saved.status).toBe(200);
    expect(saved.json.lines.length).toBeGreaterThanOrEqual(5);
  });

  it("saves the week ahead by routine", async () => {
    await startFx("2026-12-13T19:05");
    const made = await post("routines", { name: "Sunday week plan", icon: "📅", trigger: { type: "weekly", weekday: 7, time: "19:00" }, action: { type: "week_plan" } });
    const id = made.json.routine?.id ?? (await get("routines")).routines.find((x: { name: string }) => x.name === "Sunday week plan").id;
    const run = await post(`routines/${id}/run`);
    expect(run.status).toBe(200);
    const page = fs.readFileSync(path.join(dir, "daily", "2026-12-13.md"), "utf8");
    expect(page).toMatch(/## Week plan[\s\S]*Week ahead: heaviest/);
  });

  it("shuts the day down: carries unfinished tasks to tomorrow, by routine or by hand", async () => {
    await startFx("2026-12-13T21:05");
    await post("capture", { text: "Unfinished essay today" });
    const prev = await get("day/shutdown");
    expect(prev.carryIds.length).toBeGreaterThanOrEqual(1);
    await post("routines", { name: "Evening shutdown", icon: "🌙", trigger: { type: "daily", time: "21:00" }, action: { type: "shutdown" } });
    const fired = await server.jarvis.tick();
    expect(fired.filter((k) => k.startsWith("routine:"))).toHaveLength(1);
    const page = fs.readFileSync(path.join(dir, "daily", "2026-12-13.md"), "utf8");
    expect(page).toMatch(/## Shutdown[\s\S]*Tomorrow's top 3/);
    const d = await get("dashboard");
    expect(d.tasks.find((x: { title: string }) => x.title.startsWith("Unfinished essay")).due).toBe("2026-12-14");
    const r = await post("day/shutdown");
    expect(r.status).toBe(200);
    expect(r.json.moved).toBe(0);
  });

  it("shows nudges with one-tap fixes and tidies up overdue tasks automatically", async () => {
    await startFx("2026-12-13T07:05");
    await post("capture", { text: "Old thing due 2026-12-01" });
    await post("capture", { text: "Another old thing due 2026-12-05" });
    const d = await get("dashboard");
    const n = d.nudges.find((x: { id: string }) => x.id === "overdue");
    expect(n.action.ids.length).toBe(2);
    expect((await post("nudges/reschedule", { ids: [], to: "today" })).status).toBe(400);
    const r = await post("nudges/reschedule", { ids: [n.action.ids[0]], to: "tomorrow" });
    expect(r.json.moved).toBe(1);
    await post("routines", { name: "Morning tidy-up", icon: "🧹", trigger: { type: "daily", time: "07:00" }, action: { type: "tidy" } });
    await server.jarvis.tick();
    expect(notifier.toast).toHaveBeenCalledWith("🧹 Morning tidy-up", "Tidied up: moved 1 overdue task to today");
    expect((await get("dashboard")).nudges.some((x: { id: string }) => x.id === "overdue")).toBe(false);
  });

  it("runs agent routines through the injected agent and saves the answer", async () => {
    await startFx("2026-12-11T17:10"); // Friday
    await post("routines", { name: "Friday coach", icon: "🤖", trigger: { type: "weekly", weekday: 5, time: "17:00" }, action: { type: "agent", agent: "research", text: "Summarize my week" } });
    const fired = await server.jarvis.tick();
    expect(fired.some((k) => k.startsWith("routine:"))).toBe(true);
    const page = fs.readFileSync(path.join(dir, "daily", "2026-12-11.md"), "utf8");
    expect(page).toMatch(/## Autopilot[\s\S]*\*\*Friday coach\*\*/);
  });
});
