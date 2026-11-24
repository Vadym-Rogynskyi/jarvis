import { one, run, type Db } from "@/lib/db";
import { decryptJson, encryptJson } from "@/lib/secrets";
import { sha256 } from "@/lib/ids";
import { fetchWithPolicy } from "./http";
import { providerError, type CalendarProvider, type MailSender, type ProviderEvent } from "./types";

/**
 * Google Calendar (and optional Gmail send) adapter.
 * Scopes requested: calendar.events (read/write events on calendars the user picks: primary).
 * Gmail send is a separate, optional consent: gmail.send only (cannot read mail).
 */
export const GOOGLE_SCOPES = {
  calendar: ["https://www.googleapis.com/auth/calendar.events", "openid", "email"],
  gmailSend: ["https://www.googleapis.com/auth/gmail.send"],
};

export interface GoogleTokens {
  access_token: string;
  refresh_token?: string;
  expires_at: number; // epoch ms
  scope?: string;
}

export function googleConfigured() {
  return !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && process.env.GOOGLE_REDIRECT_URI);
}

export function googleAuthUrl(state: string, scopes: string[]) {
  const p = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID!,
    redirect_uri: process.env.GOOGLE_REDIRECT_URI!,
    response_type: "code",
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    scope: scopes.join(" "),
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${p}`;
}

export async function exchangeCode(code: string, fetchImpl: typeof fetch = fetch): Promise<GoogleTokens> {
  const res = await fetchWithPolicy("https://oauth2.googleapis.com/token", {
    method: "POST",
    fetchImpl,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: process.env.GOOGLE_CLIENT_ID!,
      client_secret: process.env.GOOGLE_CLIENT_SECRET!,
      redirect_uri: process.env.GOOGLE_REDIRECT_URI!,
      grant_type: "authorization_code",
    }),
  });
  const j = (await res.json()) as Record<string, unknown>;
  if (!res.ok) throw providerError("bad_response", `Token exchange failed: ${j.error ?? res.status}`);
  return { access_token: String(j.access_token), refresh_token: j.refresh_token as string | undefined, expires_at: Date.now() + Number(j.expires_in ?? 3600) * 1000, scope: j.scope as string };
}

interface GoogleDeps {
  db: Db;
  userId: string;
  now: () => Date;
  fetchImpl?: typeof fetch;
}

function loadTokens({ db, userId }: GoogleDeps): GoogleTokens {
  const row = one<{ token_ciphertext: string | null; status: string }>(db, "SELECT token_ciphertext, status FROM connections WHERE user_id = ? AND provider = 'google_calendar'", userId);
  if (!row?.token_ciphertext || row.status === "revoked") throw providerError("revoked", "Google is not connected");
  return decryptJson<GoogleTokens>(row.token_ciphertext);
}

export function markConnection(db: Db, userId: string, provider: string, fields: { status?: string; error?: string | null; success?: boolean; now: string }) {
  run(
    db,
    `INSERT INTO connections (id, user_id, provider, status, updated_at, last_attempt_at, last_success_at, last_error) VALUES (?, ?, ?, ?, ?, ?, CASE WHEN ? THEN ? END, ?)
     ON CONFLICT(user_id, provider) DO UPDATE SET
       status = COALESCE(?, status), last_attempt_at = ?, updated_at = ?,
       last_error = CASE WHEN ? THEN NULL ELSE COALESCE(?, last_error) END,
       last_success_at = CASE WHEN ? THEN ? ELSE last_success_at END`,
    `conn_${sha256(userId + provider).slice(0, 16)}`,
    userId,
    provider,
    fields.status ?? "error",
    fields.now,
    fields.now,
    fields.success ? 1 : 0,
    fields.now,
    fields.error ?? null,
    fields.status ?? null,
    fields.now,
    fields.now,
    fields.success ? 1 : 0,
    fields.error ?? null,
    fields.success ? 1 : 0,
    fields.now,
  );
}

async function accessToken(d: GoogleDeps): Promise<string> {
  const t = loadTokens(d);
  if (t.expires_at - 60_000 > d.now().getTime()) return t.access_token;
  if (!t.refresh_token) throw providerError("revoked", "Google session expired; reconnect");
  const res = await fetchWithPolicy("https://oauth2.googleapis.com/token", {
    method: "POST",
    fetchImpl: d.fetchImpl,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID ?? "", client_secret: process.env.GOOGLE_CLIENT_SECRET ?? "", refresh_token: t.refresh_token, grant_type: "refresh_token" }),
  });
  const j = (await res.json()) as Record<string, unknown>;
  if (!res.ok) {
    if (j.error === "invalid_grant") {
      markConnection(d.db, d.userId, "google_calendar", { status: "revoked", error: "Access was revoked in your Google account", now: d.now().toISOString() });
      throw providerError("revoked", "Google access was revoked");
    }
    throw providerError("unavailable", `Token refresh failed (${res.status})`, true);
  }
  const next: GoogleTokens = { ...t, access_token: String(j.access_token), expires_at: d.now().getTime() + Number(j.expires_in ?? 3600) * 1000 };
  run(d.db, "UPDATE connections SET token_ciphertext = ? WHERE user_id = ? AND provider = 'google_calendar'", encryptJson(next), d.userId);
  return next.access_token;
}

async function gfetch(d: GoogleDeps, url: string, init: RequestInit = {}) {
  const token = await accessToken(d);
  const res = await fetchWithPolicy(url, { ...init, fetchImpl: d.fetchImpl, headers: { ...(init.headers ?? {}), authorization: `Bearer ${token}`, "content-type": "application/json" } });
  if (res.status === 401 || res.status === 403) {
    const body = await res.text();
    if (res.status === 401 || /insufficientPermissions|forbidden/i.test(body)) {
      markConnection(d.db, d.userId, "google_calendar", { status: "revoked", error: `Google returned ${res.status}`, now: d.now().toISOString() });
      throw providerError("revoked", "Google access was revoked or lacks permission");
    }
  }
  if (res.status === 429) throw providerError("rate_limited", "Google rate limit reached", true);
  if (res.status >= 500) throw providerError("unavailable", `Google error ${res.status}`, true);
  return res;
}

/** Google event id from our idempotency key (base32hex alphabet: 0-9a-v). Retries hit 409 = already created. */
export const googleEventId = (key: string) => `jv${sha256(key).slice(0, 30)}`;

export function googleCalendar(d: GoogleDeps): CalendarProvider {
  const base = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
  return {
    id: "google_calendar",
    live: true,
    label: "Google Calendar (primary)",
    async listEvents({ start, end }, signal) {
      const out: ProviderEvent[] = [];
      let pageToken: string | undefined;
      let pages = 0;
      do {
        const p = new URLSearchParams({ timeMin: start, timeMax: end, singleEvents: "true", orderBy: "startTime", maxResults: "250" });
        if (pageToken) p.set("pageToken", pageToken);
        const res = await gfetch(d, `${base}?${p}`, { signal });
        if (!res.ok) throw providerError("bad_response", `Google list failed ${res.status}`);
        const j = (await res.json()) as { items?: Record<string, unknown>[]; nextPageToken?: string; timeZone?: string };
        for (const it of j.items ?? []) {
          if (it.status === "cancelled") continue;
          const s = it.start as { dateTime?: string; date?: string; timeZone?: string };
          const e = it.end as { dateTime?: string; date?: string };
          const tz = s.timeZone ?? j.timeZone ?? "UTC";
          out.push({
            providerEventId: String(it.id),
            calendarId: "primary",
            calendarLabel: "Google Calendar (primary)",
            title: String(it.summary ?? "(no title)"),
            start: new Date(s.dateTime ?? `${s.date}T00:00:00Z`).toISOString(),
            end: new Date(e.dateTime ?? `${e.date}T00:00:00Z`).toISOString(),
            timezone: tz,
            location: it.location as string | undefined,
            description: it.description as string | undefined,
            attendees: ((it.attendees as { email: string }[]) ?? []).map((a) => a.email),
            createdByJarvis: String(it.id).startsWith("jv"),
          });
        }
        pageToken = j.nextPageToken;
      } while (pageToken && ++pages < 20);
      markConnection(d.db, d.userId, "google_calendar", { status: "connected", success: true, error: null, now: d.now().toISOString() });
      return out;
    },
    async createEvent(ev, key) {
      const id = googleEventId(key);
      const res = await gfetch(d, base, {
        method: "POST",
        body: JSON.stringify({ id, summary: ev.title, description: ev.description, location: ev.location, start: { dateTime: ev.start, timeZone: ev.timezone }, end: { dateTime: ev.end, timeZone: ev.timezone }, reminders: { useDefault: false, overrides: [] } }),
      });
      if (res.status === 409) return { providerEventId: id }; // already created by an earlier attempt
      if (!res.ok) throw providerError("bad_response", `Google create failed ${res.status}`);
      return { providerEventId: id };
    },
    async updateEvent(eventId, patch) {
      const res = await gfetch(d, `${base}/${encodeURIComponent(eventId)}`, { method: "PATCH", body: JSON.stringify({ start: { dateTime: patch.start }, end: { dateTime: patch.end } }) });
      if (!res.ok) throw providerError("bad_response", `Google update failed ${res.status}`);
      return { providerEventId: eventId };
    },
    async deleteEvent(eventId) {
      const res = await gfetch(d, `${base}/${encodeURIComponent(eventId)}`, { method: "DELETE" });
      if (!res.ok && res.status !== 410 && res.status !== 404) throw providerError("bad_response", `Google delete failed ${res.status}`);
    },
  };
}

/** Gmail send (gmail.send scope only). Idempotency via a custom header we can search for. */
export function gmailSender(d: GoogleDeps): MailSender {
  return {
    id: "gmail_send",
    live: true,
    async send(m) {
      const raw = [
        `To: ${m.to.join(", ")}`,
        `Subject: ${m.subject}`,
        `X-Jarvis-Id: ${m.idempotencyKey}`,
        "Content-Type: text/plain; charset=UTF-8",
        "",
        m.body,
      ].join("\r\n");
      const res = await gfetch(d, "https://gmail.googleapis.com/gmail/v1/users/me/messages/send", { method: "POST", body: JSON.stringify({ raw: Buffer.from(raw).toString("base64url") }) });
      if (!res.ok) throw providerError("bad_response", `Gmail send failed ${res.status}`);
      const j = (await res.json()) as { id: string };
      return { providerMessageId: j.id };
    },
    async findSent() {
      // gmail.send cannot read mailboxes; reconciliation therefore requires the owner to check Sent.
      return null;
    },
  };
}
