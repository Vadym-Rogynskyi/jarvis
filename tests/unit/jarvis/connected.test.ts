import { describe, expect, it } from "vitest";
import { DateTime } from "luxon";
import { dayScore, planDay } from "@/jarvis/core/productivity";
import { PreferencesSchema, type Task } from "@/jarvis/memory/schemas";
import { authUrl, extractBill, mapGoogleEvent, mapMail, newAuthRequest } from "@/jarvis/integrations/google";
import { parseYahooChart } from "@/jarvis/integrations/web";
import { AGENTS, TOOLS } from "@/jarvis/agents/agents";

const zone = "America/New_York";
const now = DateTime.fromISO("2026-12-10T07:30", { zone });
const at = "2026-12-01T09:00:00.000-05:00";
const prefs = PreferencesSchema.parse({ name: "Vadym" });
const t = (over: Partial<Task>): Task => ({ id: "t_x", createdAt: at, updatedAt: at, source: "t", title: "x", status: "open", priority: "normal", tags: [], people: [], ...over });

describe("productivity score", () => {
  it("adds up tasks, focus, habits and promises", () => {
    const s = dayScore({
      day: "2026-12-10", zone,
      tasks: [t({ id: "a", status: "done", completedAt: "2026-12-10T10:00:00.000-05:00" }), t({ id: "b", status: "done", completedAt: "2026-12-10T11:00:00.000-05:00" }), t({ id: "c", status: "done", completedAt: "2026-12-10T12:00:00.000-05:00" })],
      focus: [{ id: "f", at: "2026-12-10T09:00:00.000-05:00", minutes: 60, label: "" }],
      habits: [{ id: "h", createdAt: at, updatedAt: at, source: "t", name: "Read", schedule: "daily", log: ["2026-12-10"], archived: false }, { id: "h2", createdAt: at, updatedAt: at, source: "t", name: "Gym", schedule: "daily", log: [], archived: false }],
      commitments: [],
      focusGoalMin: 120,
    });
    expect(s.parts).toEqual({ tasks: 40, focus: 15, habits: 10, promises: 10 });
    expect(s).toMatchObject({ score: 75, label: "Strong", doneTasks: 3 });
  });
  it("an empty day is a fresh start, not a failure", () => {
    expect(dayScore({ day: "2026-12-10", zone, tasks: [], focus: [], habits: [], commitments: [], focusGoalMin: 120 })).toMatchObject({ score: 10, label: "Fresh start" });
  });
});

describe("plan my day", () => {
  it("fills free gaps around events with the most important tasks", () => {
    const p = planDay({
      now, day: "2026-12-10", prefs, projects: [],
      tasks: [t({ id: "t1", title: "Urgent essay", priority: "urgent", estimateMin: 90 }), t({ id: "t2", title: "Email prof", estimateMin: 20, due: "2026-12-10" }), t({ id: "t3", title: "Later thing", priority: "low" })],
      events: [{ id: "e", title: "Class", start: "2026-12-10T09:30:00-05:00", end: "2026-12-10T11:00:00-05:00", allDay: false, source: "t" }],
    });
    const fmt = (iso: string) => DateTime.fromISO(iso).setZone(zone).toFormat("HH:mm");
    expect(p.blocks.map((b) => `${fmt(b.start)}-${fmt(b.end)} ${b.title}`)).toEqual(["08:00-08:20 Email prof", "08:30-09:15 Later thing", "11:00-12:30 Urgent essay"]);
    expect(p.freeMin).toBe(510);
  });
  it("only plans what's left of today", () => {
    const late = DateTime.fromISO("2026-12-10T17:20", { zone });
    const p = planDay({ now: late, day: "2026-12-10", prefs, projects: [], tasks: [t({ id: "t1", title: "A", estimateMin: 90 })], events: [] });
    expect(p.blocks).toHaveLength(1);
    expect(DateTime.fromISO(p.blocks[0].start).setZone(zone).toFormat("HH:mm")).toBe("17:30");
    expect(p.blocks[0].minutes).toBe(30);
  });
});

describe("google mapping", () => {
  it("builds a PKCE sign-in URL with read-only Gmail", () => {
    const r = newAuthRequest();
    const u = new URL(authUrl({ clientId: "cid" }, 4777, r));
    expect(u.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:4777/oauth/google/callback");
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("scope")).toContain("gmail.readonly");
    expect(u.searchParams.get("scope")).not.toContain("gmail.send");
  });
  it("maps calendar events and skips cancelled ones", () => {
    expect(mapGoogleEvent({ id: "1", summary: "Class", start: { dateTime: "2026-12-10T09:30:00-05:00" }, end: { dateTime: "2026-12-10T11:00:00-05:00" } }, zone)).toMatchObject({ id: "g_1", title: "Class", allDay: false });
    expect(mapGoogleEvent({ id: "2", start: { date: "2026-12-12" }, end: { date: "2026-12-13" } }, zone)).toMatchObject({ allDay: true, title: "(no title)" });
    expect(mapGoogleEvent({ id: "3", status: "cancelled", start: { date: "2026-12-12" }, end: { date: "2026-12-13" } }, zone)).toBeUndefined();
  });
  it("reads mail headers and bills", () => {
    const m = { id: "m1", snippet: "Your bill of $45.20 is due Dec 15. Pay online &amp; save", internalDate: String(Date.parse("2026-12-09T12:00:00Z")), payload: { headers: [{ name: "From", value: '"Verizon" <billing@verizon.com>' }, { name: "Subject", value: "Your bill is ready" }] } };
    expect(mapMail(m)).toMatchObject({ from: "Verizon", subject: "Your bill is ready", snippet: "Your bill of $45.20 is due Dec 15. Pay online & save" });
    expect(extractBill(m, now)).toMatchObject({ payee: "Verizon", amount: 45.2, due: "2026-12-15" });
    expect(extractBill({ ...m, snippet: "Thanks for your payment" }, now)).toBeUndefined();
  });
});

describe("markets", () => {
  it("parses Yahoo chart meta", () => {
    expect(parseYahooChart({ chart: { result: [{ meta: { symbol: "AAPL", regularMarketPrice: 341.43, chartPreviousClose: 352.27, regularMarketTime: 1796936401 } }] } })).toMatchObject({ symbol: "AAPL", price: 341.43, changePct: -3.08 });
    expect(parseYahooChart({ chart: { result: [] } })).toBeUndefined();
  });
});

describe("agents", () => {
  it("every agent only uses tools that exist", () => {
    const names = new Set(TOOLS.map((x) => x.name));
    for (const a of AGENTS) for (const tool of a.tools) expect(names.has(tool), `${a.id}:${tool}`).toBe(true);
    expect(AGENTS.map((a) => a.id)).toEqual(["chief", "planner", "inbox", "research", "coach", "career", "money"]);
  });
});
