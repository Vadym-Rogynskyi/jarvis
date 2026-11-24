import { beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.JARVIS_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-http-"));
process.env.SESSION_SECRET = "http-test-secret-http-test-secret-000";
process.env.JARVIS_QUIET = "1";
process.env.CRON_SECRET = "cron-secret-0123456789";
delete process.env.ANTHROPIC_API_KEY;

const { dispatch } = await import("@/server/api");
const { getDb, all } = await import("@/lib/db");
const { createUser } = await import("@/features/core");
const { hashPassword } = await import("@/lib/secrets");
const { systemClock } = await import("@/lib/clock");

type Jar = { cookie?: string };
async function call(jar: Jar, method: string, p: string, body?: unknown, headers: Record<string, string> = {}) {
  const req = new Request(`http://localhost/api/${p}`, {
    method,
    headers: { ...(method !== "GET" ? { "x-jarvis": "1" } : {}), ...(body ? { "content-type": "application/json" } : {}), ...(jar.cookie ? { cookie: jar.cookie } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const res = await dispatch(req, p.split("?")[0].split("/"));
  const set = res.headers.get("set-cookie");
  if (set) jar.cookie = set.split(";")[0];
  const text = await res.text();
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {
    /* SSE or file */
  }
  return { status: res.status, data: data as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

const owner: Jar = {};
const owner2: Jar = {};
beforeAll(async () => {
  const db = getDb("personal");
  createUser({ db, clock: systemClock }, { kind: "owner", displayName: "Vadym", email: "v@example.com", passwordHash: hashPassword("correct horse battery") });
  createUser({ db, clock: systemClock }, { kind: "owner", displayName: "Other", email: "o@example.com", passwordHash: hashPassword("another long password") });
  expect((await call(owner, "POST", "auth/login", { email: "v@example.com", password: "correct horse battery" })).status).toBe(200);
  expect((await call(owner2, "POST", "auth/login", { email: "o@example.com", password: "another long password" })).status).toBe(200);
});

describe("access control", () => {
  it("unauthenticated visitors can't reach private records, worker endpoints or paid tools", async () => {
    const anon: Jar = {};
    for (const [m, p, b] of [
      ["GET", "tasks"], ["GET", "briefing"], ["GET", "library"], ["GET", "memory"], ["GET", "export"], ["GET", "inbox"],
      ["POST", "ask", { message: "hi" }], ["POST", "research", { question: "stipends", depth: "quick" }], ["POST", "watches/preview", { text: "check every day" }],
    ] as const) {
      expect((await call(anon, m, p, b)).status, `${m} ${p}`).toBe(401);
    }
    expect((await call(anon, "POST", "cron/tick")).status).toBe(401);
    expect((await call(anon, "POST", "cron/tick", undefined, { authorization: "Bearer wrong-secret-xxxxxxxx" })).status).toBe(401);
    expect((await call(anon, "POST", "auth/login", { email: "v@example.com", password: "nope" })).status).toBe(401);
    expect((await call({ cookie: "jarvis_session=forged.signature" }, "GET", "tasks")).status).toBe(401);
  });
  it("mutations without the same-origin header are refused (CSRF)", async () => {
    const r = await call(owner, "POST", "tasks", { title: "x" }, { "x-jarvis": "0" });
    expect(r.status).toBe(403);
  });
  it("the cron endpoint works with the secret", async () => {
    const r = await call({}, "POST", "cron/tick", undefined, { authorization: "Bearer cron-secret-0123456789" });
    expect(r.status).toBe(200);
    expect(r.data).toHaveProperty("scheduled");
  });
  it("one user cannot read or change another user's records by changing an id", async () => {
    const t = await call(owner, "POST", "tasks", { title: "Private task" });
    const id = t.data.task.id;
    expect((await call(owner2, "GET", `tasks/${id}`)).status).toBe(404);
    expect((await call(owner2, "PATCH", `tasks/${id}`, { title: "hacked" })).status).toBe(404);
    expect((await call(owner2, "DELETE", `tasks/${id}`)).status).toBe(404);
    expect((await call(owner2, "GET", "tasks")).data).toHaveLength(0);
    expect((await call(owner, "GET", `tasks/${id}`)).data.title).toBe("Private task");
  });
});

describe("demo isolation", () => {
  it("demo visitors are independent, resettable, and never touch personal data or paid tools", async () => {
    const a: Jar = {};
    const b: Jar = {};
    await call(a, "POST", "demo/start");
    await call(b, "POST", "demo/start");
    const before = (await call(b, "GET", "tasks")).data.length;
    await call(a, "POST", "tasks", { title: "Visitor A's task" });
    expect((await call(b, "GET", "tasks")).data.map((t: { title: string }) => t.title)).not.toContain("Visitor A's task");
    expect((await call(a, "GET", "tasks")).data.map((t: { title: string }) => t.title)).toContain("Visitor A's task");
    // Reset A: back to the seed; B unchanged.
    await call(b, "POST", "tasks", { title: "Visitor B's task" });
    expect((await call(a, "POST", "demo/reset")).status).toBe(200);
    expect((await call(a, "GET", "tasks")).data.map((t: { title: string }) => t.title)).not.toContain("Visitor A's task");
    expect((await call(b, "GET", "tasks")).data).toHaveLength(before + 1);
    // Demo can't see owner records or use owner-only operations.
    expect((await call(a, "GET", "tasks")).data.map((t: { title: string }) => t.title)).not.toContain("Private task");
    expect((await call(a, "POST", "integrations/google/start", { allowSend: true })).status).toBe(403);
    expect((await call(a, "POST", "privacy/delete-all", { confirm: "DELETE MY DATA" })).status).toBe(403);
    const st = (await call(a, "GET", "status")).data;
    expect(st.mode).toBe("demo");
    expect(st.integrations.every((i: { status: string; id: string }) => i.status === "demo" || i.id === "local_calendar")).toBe(true);
    // Demo answers are scripted and labelled; demo data lives in a separate database file.
    const ask = await call(a, "POST", "ask", { message: "What changed since yesterday?" });
    expect(String(ask.data)).toMatch(/"engine":"scripted"/);
    expect(all(getDb("personal"), "SELECT * FROM users WHERE kind = 'demo_visitor'")).toHaveLength(0);
  });
  it("the demo opens with no secrets configured", async () => {
    const r = await call({}, "GET", "session");
    expect(r.data.signedIn).toBe(false);
    const j: Jar = {};
    expect((await call(j, "POST", "demo/start")).status).toBe(200);
    expect((await call(j, "GET", "briefing")).data.dateLabel).toBe("Friday, April 17, 2026");
  });
});

describe("integrations", () => {
  it("distinguishes configured, connected and last succeeded, and names the next step", async () => {
    const st = (await call(owner, "GET", "status")).data;
    const g = st.integrations.find((i: { id: string }) => i.id === "google_calendar");
    expect(g).toMatchObject({ configured: false, connected: false, status: "not_configured" });
    expect(g.nextStep).toMatch(/GOOGLE_CLIENT_ID/);
    expect(st.scheduler.operating).toBe(true); // the cron call above counted as a heartbeat
    expect(st.config.find((c: { name: string }) => c.name === "CRON_SECRET").present).toBe(true);
    expect(JSON.stringify(st)).not.toContain("cron-secret-0123456789");
  });
});
