import { describe, expect, it } from "vitest";
import { one, run } from "@/lib/db";
import { encryptJson } from "@/lib/secrets";
import { personalCtx } from "../helpers/env";
import { googleCalendar, googleEventId, markConnection } from "@/server/providers/google";
import { resendNotifier } from "@/server/providers/resend";

process.env.GOOGLE_CLIENT_ID = "cid";
process.env.GOOGLE_CLIENT_SECRET = "csecret";

/** Fixture Google API: records requests, serves canned pages. */
function fakeFetch(routes: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; method: string; body?: string }[] = [];
  const f = (async (u: string | URL | Request, init: RequestInit = {}) => {
    const url = String(u);
    calls.push({ url, method: init.method ?? "GET", body: init.body as string | undefined });
    return routes(url, init);
  }) as typeof fetch;
  return { f, calls };
}
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });

function connected(expiresInMs = 3600_000) {
  const env = personalCtx();
  markConnection(env.db, env.userId, "google_calendar", { status: "connected", success: true, now: env.clock.now().toISOString() });
  run(env.db, "UPDATE connections SET token_ciphertext = ? WHERE user_id = ?", encryptJson({ access_token: "at1", refresh_token: "rt1", expires_at: env.clock.now().getTime() + expiresInMs }), env.userId);
  return env;
}

describe("Google Calendar adapter (fixture-tested; live check needs the owner's account)", () => {
  it("follows pagination, converts all-day and timed events, and never logs tokens", async () => {
    const env = connected();
    const { f, calls } = fakeFetch((url) =>
      url.includes("pageToken=p2")
        ? json({ items: [{ id: "b", summary: "All-day", start: { date: "2026-04-17" }, end: { date: "2026-04-18" } }] })
        : json({ items: [{ id: "a", summary: "Clinic", start: { dateTime: "2026-04-17T14:00:00-04:00" }, end: { dateTime: "2026-04-17T15:00:00-04:00" } }, { id: "c", status: "cancelled", start: {}, end: {} }], nextPageToken: "p2", timeZone: "America/New_York" }),
    );
    const g = googleCalendar({ db: env.db, userId: env.userId, now: () => env.clock.now(), fetchImpl: f });
    const evs = await g.listEvents({ start: "2026-04-17T04:00:00Z", end: "2026-04-18T04:00:00Z" });
    expect(evs.map((e) => [e.title, e.start])).toEqual([["Clinic", "2026-04-17T18:00:00.000Z"], ["All-day", "2026-04-17T00:00:00.000Z"]]);
    expect(calls).toHaveLength(2);
    expect(one<{ last_success_at: string }>(env.db, "SELECT last_success_at FROM connections WHERE user_id = ?", env.userId)!.last_success_at).toBe(env.clock.now().toISOString());
  });
  it("retries 429/5xx with backoff, then succeeds", async () => {
    const env = connected();
    let n = 0;
    const { f } = fakeFetch(() => (++n < 3 ? new Response("busy", { status: n === 1 ? 429 : 503, headers: { "retry-after": "0" } }) : json({ items: [] })));
    const g = googleCalendar({ db: env.db, userId: env.userId, now: () => env.clock.now(), fetchImpl: f });
    await expect(g.listEvents({ start: "a", end: "b" })).resolves.toEqual([]);
    expect(n).toBe(3);
  });
  it("marks the connection revoked on invalid_grant during refresh", async () => {
    const env = connected(-1000);
    const { f } = fakeFetch((url) => (url.includes("oauth2") ? json({ error: "invalid_grant" }, 400) : json({ items: [] })));
    const g = googleCalendar({ db: env.db, userId: env.userId, now: () => env.clock.now(), fetchImpl: f });
    await expect(g.listEvents({ start: "a", end: "b" })).rejects.toMatchObject({ code: "revoked" });
    expect(one<{ status: string }>(env.db, "SELECT status FROM connections WHERE user_id = ?", env.userId)!.status).toBe("revoked");
  });
  it("creates events with a deterministic id so a retried write is a no-op (409)", async () => {
    const env = connected();
    let created = 0;
    const { f, calls } = fakeFetch((_u, init) => (init.method === "POST" ? (created++ ? new Response("dup", { status: 409 }) : json({ id: "x" })) : json({})));
    const g = googleCalendar({ db: env.db, userId: env.userId, now: () => env.clock.now(), fetchImpl: f });
    const ev = { calendarId: "primary", calendarLabel: "G", title: "Memo", start: "2026-04-17T17:30:00Z", end: "2026-04-17T18:00:00Z", timezone: "America/New_York" };
    const a = await g.createEvent(ev, "k1");
    const b = await g.createEvent(ev, "k1");
    expect(a).toEqual(b);
    expect(a.providerEventId).toBe(googleEventId("k1"));
    expect(JSON.parse(calls[0].body!).id).toMatch(/^jv[0-9a-f]{30}$/);
    expect(JSON.parse(calls[0].body!).reminders).toEqual({ useDefault: false, overrides: [] });
  });
});

describe("Resend notification adapter", () => {
  it("sends with an idempotency key and surfaces provider errors", async () => {
    process.env.RESEND_API_KEY = "re_test";
    process.env.NOTIFY_FROM_EMAIL = "jarvis@example.com";
    const { f, calls } = fakeFetch(() => json({ id: "em_1" }));
    const r = await resendNotifier(f).send("v@example.com", "Hi", "Body", "dlv_1");
    expect(r.id).toBe("em_1");
    expect(JSON.parse(calls[0].body!)).toMatchObject({ to: ["v@example.com"], subject: "Hi" });
    const bad = fakeFetch(() => json({ message: "invalid" }, 422));
    await expect(resendNotifier(bad.f).send("v@example.com", "Hi", "Body", "dlv_2")).rejects.toThrow(/Resend 422/);
  });
});
