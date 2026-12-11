import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DateTime } from "luxon";
import { atomicWrite, type Vault } from "../memory/vault";
import { parseDay } from "../core/dates";
import type { Bill, CalendarEvent, MailItem } from "../memory/schemas";
import type { CalendarSource, MailSource, SourceStatus } from "./types";

/**
 * Google Calendar + Gmail for the local Jarvis.
 *
 * Sign-in: OAuth 2.0 "installed app" flow with PKCE and a loopback redirect to the Jarvis app
 * (http://127.0.0.1:4777/oauth/google/callback). Your password goes to Google only.
 * Scopes: calendar.events (read events; create time blocks only after you approve each one)
 *         gmail.readonly   (read-only: Jarvis can never send, delete or change mail)
 * Tokens live in <vault>/.secrets/google.json on your PC only.
 */
export const GOOGLE_SCOPES = ["openid", "email", "https://www.googleapis.com/auth/calendar.events", "https://www.googleapis.com/auth/gmail.readonly"];
export const COLOR_TODO = "11"; // Tomato (red): still to do
export const COLOR_DONE = "5"; // Banana (yellow): done

export interface GoogleTokens {
  access_token: string;
  refresh_token?: string;
  expires_at: number;
  scope?: string;
  email?: string;
}

type FetchLike = typeof fetch;

export function googleConfig(env: NodeJS.ProcessEnv): { clientId: string; clientSecret: string } | undefined {
  const clientId = env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = env.GOOGLE_CLIENT_SECRET?.trim();
  return clientId && clientSecret ? { clientId, clientSecret } : undefined;
}

export const redirectUri = (port: number) => `http://127.0.0.1:${port}/oauth/google/callback`;

const secretsDir = (vault: Vault) => vault.file(".secrets");
const tokenFile = (vault: Vault) => path.join(secretsDir(vault), "google.json");

export function loadTokens(vault: Vault): GoogleTokens | undefined {
  try {
    return JSON.parse(fs.readFileSync(tokenFile(vault), "utf8")) as GoogleTokens;
  } catch {
    return undefined;
  }
}

export function saveTokens(vault: Vault, t: GoogleTokens): void {
  fs.mkdirSync(secretsDir(vault), { recursive: true });
  // Keep the folder out of any git backup of the vault.
  if (!fs.existsSync(path.join(secretsDir(vault), ".gitignore"))) fs.writeFileSync(path.join(secretsDir(vault), ".gitignore"), "*\n");
  atomicWrite(tokenFile(vault), JSON.stringify(t, null, 2));
}

export function clearTokens(vault: Vault): void {
  fs.rmSync(tokenFile(vault), { force: true });
}

/** PKCE pair + state for one sign-in attempt. */
export function newAuthRequest(): { state: string; verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(48).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { state: crypto.randomBytes(16).toString("hex"), verifier, challenge };
}

export function authUrl(cfg: { clientId: string }, port: number, req: { state: string; challenge: string }): string {
  const p = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: redirectUri(port),
    response_type: "code",
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    scope: GOOGLE_SCOPES.join(" "),
    state: req.state,
    code_challenge: req.challenge,
    code_challenge_method: "S256",
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${p}`;
}

export async function exchangeCode(cfg: { clientId: string; clientSecret: string }, port: number, code: string, verifier: string, fetchImpl: FetchLike = fetch): Promise<GoogleTokens> {
  const res = await fetchImpl("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: cfg.clientId, client_secret: cfg.clientSecret, redirect_uri: redirectUri(port), grant_type: "authorization_code", code_verifier: verifier }),
    signal: AbortSignal.timeout(10000),
  });
  const j = (await res.json()) as Record<string, unknown>;
  if (!res.ok) throw new Error(`Google sign-in failed: ${j.error_description ?? j.error ?? res.status}`);
  let email: string | undefined;
  if (typeof j.id_token === "string") {
    try {
      email = JSON.parse(Buffer.from(j.id_token.split(".")[1], "base64url").toString("utf8")).email;
    } catch {
      /* optional */
    }
  }
  return { access_token: String(j.access_token), refresh_token: j.refresh_token as string | undefined, expires_at: Date.now() + Number(j.expires_in ?? 3600) * 1000, scope: j.scope as string | undefined, email };
}

/** Authenticated Google API calls with automatic token refresh. */
export class GoogleClient {
  constructor(private vault: Vault, private cfg: { clientId: string; clientSecret: string }, private fetchImpl: FetchLike = fetch) {}

  connected(): GoogleTokens | undefined {
    return loadTokens(this.vault);
  }

  private async token(): Promise<string> {
    const t = loadTokens(this.vault);
    if (!t) throw new Error("Google isn't connected. Click Connect Google in the Jarvis app.");
    if (t.expires_at - 60_000 > Date.now()) return t.access_token;
    if (!t.refresh_token) throw new Error("Google sign-in expired. Connect Google again.");
    const res = await this.fetchImpl("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: this.cfg.clientId, client_secret: this.cfg.clientSecret, refresh_token: t.refresh_token, grant_type: "refresh_token" }),
      signal: AbortSignal.timeout(10000),
    });
    const j = (await res.json()) as Record<string, unknown>;
    if (!res.ok) {
      if (j.error === "invalid_grant") clearTokens(this.vault);
      throw new Error(`Google sign-in expired (${j.error ?? res.status}). Connect Google again.`);
    }
    const next = { ...t, access_token: String(j.access_token), expires_at: Date.now() + Number(j.expires_in ?? 3600) * 1000 };
    saveTokens(this.vault, next);
    return next.access_token;
  }

  async json<T>(url: string, init: RequestInit = {}): Promise<T> {
    const res = await this.fetchImpl(url, {
      ...init,
      headers: { Authorization: `Bearer ${await this.token()}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
      signal: AbortSignal.timeout(12000),
    });
    const text = await res.text();
    const body = text ? JSON.parse(text) : {};
    if (!res.ok) throw new Error(`Google API ${res.status}: ${body?.error?.message ?? text.slice(0, 120)}`);
    return body as T;
  }
}

// ------------------------------------------------------------------ calendar

interface GEvent { id: string; summary?: string; location?: string; start?: { dateTime?: string; date?: string }; end?: { dateTime?: string; date?: string }; status?: string }

export function mapGoogleEvent(e: GEvent, zone: string): CalendarEvent | undefined {
  if (e.status === "cancelled" || !e.start || !e.end) return undefined;
  const allDay = Boolean(e.start.date && !e.start.dateTime);
  const start = allDay ? DateTime.fromISO(e.start.date!, { zone }).toISO()! : e.start.dateTime!;
  const end = allDay ? DateTime.fromISO(e.end.date!, { zone }).toISO()! : e.end.dateTime!;
  return { id: `g_${e.id}`, title: e.summary || "(no title)", start, end, allDay, location: e.location, calendar: "Google", source: "google" };
}

export class GoogleCalendar implements CalendarSource {
  private lastError?: string;
  constructor(private client: GoogleClient, private vault: Vault, private zone: string) {}
  status(): SourceStatus {
    const t = this.client.connected();
    if (this.lastError) return { name: "Google Calendar", provides: "calendar", state: "error", detail: this.lastError };
    return { name: `Google Calendar${t?.email ? ` (${t.email})` : ""}`, provides: "calendar", state: "connected" };
  }
  async listEvents(fromIso: string, toIso: string): Promise<CalendarEvent[]> {
    const key = `gcal-${fromIso.slice(0, 10)}-${toIso.slice(0, 10)}`;
    const cached = this.vault.readCache<CalendarEvent[]>(key, 5 * 60 * 1000);
    if (cached) return cached;
    try {
      const p = new URLSearchParams({ timeMin: new Date(fromIso).toISOString(), timeMax: new Date(toIso).toISOString(), singleEvents: "true", orderBy: "startTime", maxResults: "100" });
      const r = await this.client.json<{ items?: GEvent[] }>(`https://www.googleapis.com/calendar/v3/calendars/primary/events?${p}`);
      const events = (r.items ?? []).map((e) => mapGoogleEvent(e, this.zone)).filter((e): e is CalendarEvent => Boolean(e));
      this.vault.writeCache(key, events);
      return events;
    } catch (e) {
      this.lastError = (e as Error).message;
      return this.vault.readCache<CalendarEvent[]>(key, 7 * 864e5) ?? [];
    }
  }
}

/** Your local calendar.json events plus Google's, de-duplicated by id. */
export class MergedCalendar implements CalendarSource {
  constructor(private local: CalendarSource, private google: CalendarSource) {}
  status(): SourceStatus {
    return this.google.status();
  }
  async listEvents(fromIso: string, toIso: string): Promise<CalendarEvent[]> {
    const [a, b] = await Promise.all([this.local.listEvents(fromIso, toIso), this.google.listEvents(fromIso, toIso)]);
    const seen = new Set<string>();
    return [...a, ...b].filter((e) => !seen.has(e.id) && seen.add(e.id)).sort((x, y) => Date.parse(x.start) - Date.parse(y.start));
  }
}

/** Executor for approved `calendar.create`: a time block with no reminders, red (to do) unless marked done. */
export function calendarCreateExecutor(client: GoogleClient) {
  return async (payload: unknown) => {
    const p = payload as { title: string; start: string; end: string; timeZone: string; done?: boolean; description?: string };
    const body = {
      summary: p.title,
      description: p.description ?? "Planned by Jarvis",
      start: { dateTime: p.start, timeZone: p.timeZone },
      end: { dateTime: p.end, timeZone: p.timeZone },
      reminders: { useDefault: false, overrides: [] },
      colorId: p.done ? COLOR_DONE : COLOR_TODO,
    };
    const r = await client.json<{ id: string; htmlLink?: string }>("https://www.googleapis.com/calendar/v3/calendars/primary/events", { method: "POST", body: JSON.stringify(body) });
    return { id: r.id, link: r.htmlLink };
  };
}

// ------------------------------------------------------------------ gmail (read-only)

interface GMessage { id: string; snippet?: string; internalDate?: string; labelIds?: string[]; payload?: { headers?: { name: string; value: string }[] } }

const header = (m: GMessage, name: string) => m.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";
const cleanFrom = (from: string) => from.replace(/\s*<[^>]+>\s*$/, "").replace(/^"|"$/g, "").trim() || from;
const decodeEntities = (s: string) => s.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");

export function mapMail(m: GMessage): MailItem {
  return {
    id: `gm_${m.id}`,
    from: cleanFrom(header(m, "From")),
    subject: header(m, "Subject") || "(no subject)",
    receivedAt: new Date(Number(m.internalDate ?? Date.now())).toISOString(),
    needsReply: true,
    snippet: m.snippet ? decodeEntities(m.snippet).slice(0, 160) : undefined,
    source: "gmail",
  };
}

/** Pull an amount and due date out of a bill email (best effort; misses are fine). */
export function extractBill(m: GMessage, now: DateTime): Bill | undefined {
  const text = `${header(m, "Subject")} ${decodeEntities(m.snippet ?? "")}`;
  const amt = text.match(/\$\s?([\d,]+\.\d{2})/);
  if (!amt) return undefined;
  const dueM = text.match(/\bdue(?:\s+(?:on|by|date:?))?\s+((?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:,?\s+\d{4})?|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)/i);
  const due = dueM ? parseDay(dueM[1].replace(/[.,]/g, ""), now) : null;
  if (!due) return undefined;
  return { id: `gb_${m.id}`, payee: cleanFrom(header(m, "From")), amount: Number(amt[1].replace(/,/g, "")), currency: "USD", due, status: "due", source: "gmail" };
}

export class GmailInbox implements MailSource {
  private lastError?: string;
  constructor(private client: GoogleClient, private vault: Vault, private now: () => DateTime) {}
  status(): SourceStatus {
    if (this.lastError) return { name: "Gmail (read-only)", provides: "mail", state: "error", detail: this.lastError };
    const t = this.client.connected();
    return { name: `Gmail (read-only${t?.email ? `, ${t.email}` : ""})`, provides: "mail", state: "connected" };
  }
  private async search(q: string, max: number): Promise<GMessage[]> {
    const list = await this.client.json<{ messages?: { id: string }[] }>(`https://gmail.googleapis.com/gmail/v1/users/me/messages?${new URLSearchParams({ q, maxResults: String(max) })}`);
    const ids = (list.messages ?? []).map((m) => m.id);
    return Promise.all(
      ids.map((id) =>
        this.client.json<GMessage>(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`),
      ),
    );
  }
  async needsReply(): Promise<MailItem[]> {
    const cached = this.vault.readCache<MailItem[]>("gmail-reply", 10 * 60 * 1000);
    if (cached) return cached;
    try {
      const msgs = await this.search("in:inbox is:unread category:primary newer_than:4d -from:me -from:(noreply OR no-reply OR notifications OR newsletter)", 10);
      const items = msgs.map(mapMail);
      this.vault.writeCache("gmail-reply", items);
      return items;
    } catch (e) {
      this.lastError = (e as Error).message;
      return this.vault.readCache<MailItem[]>("gmail-reply", 7 * 864e5) ?? [];
    }
  }
  async bills(): Promise<Bill[]> {
    const cached = this.vault.readCache<Bill[]>("gmail-bills", 60 * 60 * 1000);
    if (cached) return cached;
    try {
      const msgs = await this.search('newer_than:30d ("amount due" OR "payment due" OR "bill is ready" OR "statement is ready" OR invoice) -in:spam', 15);
      const bills = msgs.map((m) => extractBill(m, this.now())).filter((b): b is Bill => Boolean(b));
      this.vault.writeCache("gmail-bills", bills);
      return bills;
    } catch (e) {
      this.lastError = (e as Error).message;
      return this.vault.readCache<Bill[]>("gmail-bills", 7 * 864e5) ?? [];
    }
  }
}
