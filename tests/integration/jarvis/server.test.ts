import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type http from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createJarvisServer } from "@/jarvis/server/server";
import { run } from "@/jarvis/cli/main";
import { Vault } from "@/jarvis/memory/vault";

const NOW = "2026-12-10T07:30";
let dir: string;
let server: http.Server;
let base: string;

async function start(fixtures = true) {
  server = createJarvisServer({ vaultRoot: dir, fixtures, now: NOW, env: {} as NodeJS.ProcessEnv });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const cli = (args: string[], interactive = false) =>
  run([...args, "--vault", dir, "--now", NOW, "--no-color"], { out: () => {}, err: () => {}, interactive, color: false, env: {} as NodeJS.ProcessEnv, confirm: async () => false });
const get = async (p: string) => (await fetch(base + p)).json();
const post = async (p: string, body: unknown = {}, headers: Record<string, string> = { "X-Jarvis": "1" }) => {
  const r = await fetch(base + "/api/" + p, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json() };
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-srv-"));
});
afterEach(async () => {
  await new Promise((r) => server?.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("jarvis app server", () => {
  it("serves the dashboard page and explains a missing vault", async () => {
    await start();
    const page = await fetch(base + "/");
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(await page.text()).toContain("<title>Jarvis</title>");
    const r = await fetch(base + "/api/dashboard");
    expect(r.status).toBe(409);
    expect((await r.json()).error).toContain("jarvis init");
  });

  it("returns a full dashboard", async () => {
    await cli(["init", "--name", "Vadym", "--example"]);
    await start();
    const d = await get("/api/dashboard");
    expect(d.prefs.name).toBe("Vadym");
    expect(d.briefing.sections.length).toBe(15);
    expect(d.tasks[0]).toMatchObject({ title: "Submit discussion post" });
    expect(d.tasks[0].reasons).toContain("due tomorrow");
    expect(d.commitments).toHaveLength(1);
    expect(d.projects.find((p: { slug: string }) => p.slug === "bus-583")).toMatchObject({ open: 2, done: 0 });
    expect(d.events.map((e: { title: string }) => e.title)).toContain("Investment Club research meeting");
    expect(d.stats).toMatchObject({ open: 4, promises: 1 });
  });

  it("refuses writes without the X-Jarvis header or from another site", async () => {
    await cli(["init"]);
    await start();
    expect((await post("capture", { text: "x" }, {})).status).toBe(403);
    expect((await post("capture", { text: "x" }, { "X-Jarvis": "1", Origin: "https://evil.example" })).status).toBe(403);
    expect(new Vault(dir).list("notes")).toHaveLength(0);
  });

  it("captures, completes, snoozes and reopens tasks", async () => {
    await cli(["init"]);
    await start();
    const parsed = (await post("parse", { text: "Pay rent by fri !" })).json;
    expect(parsed).toMatchObject({ kind: "task", due: "2026-12-11", priority: "high" });
    expect(new Vault(dir).list("tasks")).toHaveLength(0); // parse never writes

    const cap = await post("capture", { text: "Pay rent by fri !" });
    expect(cap.json).toMatchObject({ ok: true, message: "Saved task: Pay rent" });
    const id = cap.json.id;

    expect((await post(`tasks/${id}/snooze`, { when: "mon" })).json.message).toContain("2026-12-14");
    expect((await get("/api/dashboard")).tasks).toHaveLength(0);
    expect((await post(`tasks/${id}/done`)).json.message).toBe("Done: Pay rent");
    expect((await get("/api/dashboard")).stats.doneToday).toBe(1);
    await post(`tasks/${id}/reopen`);
    expect(new Vault(dir).find("tasks", id).status).toBe("open");
    expect((await post("capture", { text: "  " })).status).toBe(400);
    expect((await post("tasks/t_nope/done")).status).toBe(400);
  });

  it("handles promises, projects, events and the log", async () => {
    await cli(["init"]);
    await start(false);
    await post("capture", { text: "I told Craig I'd send the slides tomorrow" });
    const c = (await get("/api/dashboard")).commitments[0];
    await post(`commitments/${c.id}/kept`);
    expect((await get("/api/dashboard")).commitments).toHaveLength(0);

    expect((await post("projects", { name: "BUS 583", area: "school", deadline: "dec 18" })).json.ok).toBe(true);
    expect(new Vault(dir).find("projects", "bus-583")).toMatchObject({ area: "school", deadline: "2026-12-18" });
    await post("projects/bus-583/pause");
    expect(new Vault(dir).find("projects", "bus-583").status).toBe("paused");

    await post("events", { title: "Dentist", on: "today", at: "09:00", minutes: 45 });
    expect((await get("/api/dashboard")).events[0].title).toBe("Dentist");

    await post("log", { text: "Finished slides" });
    expect((await get("/api/dashboard")).log.log[0]).toBe("07:30 Finished slides");
  });

  it("approves external actions only with typed confirmation", async () => {
    await cli(["init"]);
    await cli(["outbox", "a@b.c", "Hello", "--fixtures"]); // non-interactive → queued
    await start(true);
    const [p] = (await get("/api/dashboard")).pending;
    expect(p.summary).toContain("a@b.c");

    const no = await post(`pending/approve/${p.id}`, { confirm: ["nope"] });
    expect(no.json.outcome).toBe("declined");
    expect(fs.existsSync(path.join(dir, "outbox.jsonl"))).toBe(false);

    const yes = await post(`pending/approve/${p.id}`, { confirm: ["yes"] });
    expect(yes.json).toMatchObject({ ok: true, outcome: "applied" });
    expect(fs.readFileSync(path.join(dir, "outbox.jsonl"), "utf8")).toContain("Hello");
    expect((await get("/api/dashboard")).pending).toHaveLength(0);
  });
});

describe("jarvis app server: life features", () => {
  it("habits, money, focus, countdowns, review and wrap over the API", async () => {
    await cli(["init"]);
    await start(true);
    await post("habits", { name: "Gym", days: "mon wed fri" });
    await post("habits", { name: "Read" });
    let d = await get("/api/dashboard");
    const read = d.habits.find((h: { name: string }) => h.name === "Read");
    expect((await post(`habits/${read.id}/check`)).json.message).toContain("1-day streak");
    await post("expenses", { amount: 12.5, note: "lunch" });
    await post("budget", { amount: 300 });
    await post("focus", { minutes: 25 });
    await post("countdowns", { title: "Break", on: "dec 19" });
    d = await get("/api/dashboard");
    expect(d.stats).toMatchObject({ focusMin: 25, habitsDone: 1 });
    expect(d.money).toMatchObject({ total: 12.5, budget: 300 });
    expect(d.countdowns[0]).toMatchObject({ title: "Break", days: 9 });
    expect(d.weather.place).toContain("sample");
    const rv = await get("/api/review");
    expect(rv.focusMinutes).toBe(25);
    expect((await post("review")).json.message).toContain("2026-W50.md");
    expect((await post("wrap", {})).json.wrap.focusMin).toBe(25);
  });
});

describe("jarvis app server: upgrades", () => {
  it("reports its API version and shuts down on request", async () => {
    await cli(["init"]);
    let stopped = false;
    server = createJarvisServer({ vaultRoot: dir, now: NOW, env: {} as NodeJS.ProcessEnv, onShutdown: () => (stopped = true) });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const st = await get("/api/status");
    expect(st).toMatchObject({ ok: true, apiVersion: 14 });
    expect((await get("/api/dashboard")).apiVersion).toBe(14);
    expect((await post("shutdown", {}, {})).status).toBe(403);
    await post("shutdown");
    await new Promise((r) => setTimeout(r, 100));
    expect(stopped).toBe(true);
  });
});

describe("jarvis app server: agents, planning, google", () => {
  it("offline agent answers from your data and saves captures", async () => {
    await cli(["init", "--example"]);
    await start(true);
    const plan = (await post("ask", { agent: "planner", message: "Plan my day" })).json;
    expect(plan).toMatchObject({ engine: "offline", agent: "planner" });
    expect(plan.reply).toMatch(/plan for your \d+ free minutes/i);
    const saved = (await post("ask", { message: "add Call the bank tomorrow at 10am" })).json;
    expect(saved.reply).toContain("Saved task");
    expect(new Vault(dir).list("tasks").some((x) => x.title === "Call the bank")).toBe(true);
  });

  it("runs Claude-style tool loops through the safety pipeline (fake model)", async () => {
    await cli(["init"]);
    const calls: Record<string, unknown>[] = [];
    const modelClient = {
      messages: {
        async create(params: Record<string, unknown>) {
          calls.push(params);
          if (calls.length === 1) return { stop_reason: "tool_use", content: [{ type: "tool_use", id: "tu1", name: "add_item", input: { text: "Finish essay by fri !" } }] };
          return { stop_reason: "end_turn", content: [{ type: "text", text: "Added your essay for Friday." }] };
        },
      },
    };
    server = createJarvisServer({ vaultRoot: dir, now: NOW, env: {} as NodeJS.ProcessEnv, modelClient });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const r = (await post("ask", { agent: "chief", message: "remind me to finish my essay by friday, it's important" })).json;
    expect(r).toMatchObject({ engine: "claude", reply: "Added your essay for Friday.", actions: [{ tool: "add_item" }] });
    expect(new Vault(dir).list("tasks")[0]).toMatchObject({ title: "Finish essay", due: "2026-12-11", priority: "high" });
    expect(new Vault(dir).audit().at(-1)).toMatchObject({ kind: "task.create", outcome: "applied" });
    const toolNames = (calls[0].tools as { name: string }[]).map((x) => x.name);
    expect(toolNames).toContain("plan_day");
    expect(toolNames).toContain("web_search");
    expect(String(calls[0].system)).toContain("Chief of Staff");
  });

  it("plan → Google Calendar goes to approvals; approving creates the event (fixture)", async () => {
    await cli(["init"]);
    await cli(["capture", "Write report ~60m !"]);
    await start(true);
    const ap = (await post("plan/apply", { target: "google" })).json;
    expect(ap.message).toContain("waiting for your approval");
    const [p] = (await get("/api/dashboard")).pending;
    expect(p).toMatchObject({ kind: "calendar.create" });
    expect(p.preview).toContain("no reminders");
    await post(`pending/approve/${p.id}`, { confirm: ["yes"] });
    expect(new Vault(dir).list("calendar").map((e) => e.title)).toContain("Write report");
  });

  it("google sign-in: setup page without keys, PKCE redirect and token save with keys", async () => {
    await cli(["init"]);
    await start(true);
    expect(await (await fetch(base + "/oauth/google/start")).text()).toContain("GOOGLE_CLIENT_ID");
    await new Promise((r) => server.close(r));

    const fakeFetch = (async (url: string, init: { body: URLSearchParams }) => {
      expect(String(url)).toBe("https://oauth2.googleapis.com/token");
      expect(init.body.get("code_verifier")).toBeTruthy();
      const idToken = `x.${Buffer.from(JSON.stringify({ email: "vadym@example.com" })).toString("base64url")}.y`;
      return new Response(JSON.stringify({ access_token: "at", refresh_token: "rt", expires_in: 3600, id_token: idToken }), { status: 200 });
    }) as unknown as typeof fetch;
    server = createJarvisServer({ vaultRoot: dir, now: NOW, env: { GOOGLE_CLIENT_ID: "cid", GOOGLE_CLIENT_SECRET: "sec" } as unknown as NodeJS.ProcessEnv, fetchImpl: fakeFetch });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const start2 = await fetch(base + "/oauth/google/start", { redirect: "manual" });
    const loc = new URL(start2.headers.get("location")!);
    expect(loc.host).toBe("accounts.google.com");
    const done = await (await fetch(base + `/oauth/google/callback?code=abc&state=${loc.searchParams.get("state")}`)).text();
    expect(done).toContain("Google connected");
    const tokens = JSON.parse(fs.readFileSync(path.join(dir, ".secrets", "google.json"), "utf8"));
    expect(tokens).toMatchObject({ access_token: "at", refresh_token: "rt", email: "vadym@example.com" });
    expect(fs.readFileSync(path.join(dir, ".secrets", ".gitignore"), "utf8")).toBe("*\n");
    expect(await (await fetch(base + "/oauth/google/callback?code=abc&state=bogus")).text()).toContain("expired");
  });
});

describe("jarvis app server: easy setup", () => {
  it("saves settings without ever returning secret values", async () => {
    await cli(["init"]);
    await start(true);
    expect((await post("settings", { anthropicKey: "nope" })).status).toBe(400);
    expect((await post("settings", { calendarLink: "file:///x" })).status).toBe(400);
    const r = await post("settings", { name: "Vadym", anthropicKey: "sk-ant-test123", calendarLink: "https://calendar.google.com/calendar/ical/x/basic.ics", topics: ["AI", "tennis"], tickers: ["nvda", "bad ticker!"], budget: 500 });
    expect(r.json.message).toContain("Claude key");
    const st = await get("/api/settings");
    expect(st).toMatchObject({ ANTHROPIC_API_KEY: true, JARVIS_CALENDAR_ICS: true, name: "Vadym", topics: ["ai", "tennis"], tickers: ["NVDA"], budget: 500 });
    expect(JSON.stringify(await get("/api/dashboard"))).not.toContain("sk-ant-test123");
    expect(fs.readFileSync(path.join(dir, ".env"), "utf8")).toContain("ANTHROPIC_API_KEY=sk-ant-test123");
    expect(JSON.stringify(new Vault(dir).audit())).not.toContain("sk-ant-test123");
  });
});
