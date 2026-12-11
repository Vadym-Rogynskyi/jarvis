import fs from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { DateTime } from "luxon";
import type { Vault } from "../memory/vault";
import type { CalendarSource, MailSource, NewsSource, SourceStatus, Sources } from "./types";
import type { Bill, CalendarEvent, MailItem, MarketQuote, NewsItem, Preferences, Weather } from "../memory/schemas";
import { GoogleNewsRss, OpenMeteoWeather, TechNews } from "./web";
import { GmailInbox, GoogleCalendar, GoogleClient, MergedCalendar, googleConfig, loadTokens } from "./google";
import { IcsCalendar } from "./ics";

/** Private iCal links from JARVIS_CALENDAR_ICS (several allowed, separated by spaces or commas). */
export const icsUrls = (env: NodeJS.ProcessEnv) => (env.JARVIS_CALENDAR_ICS ?? "").split(/[\s,]+/).map((u) => u.trim()).filter((u) => /^(https|webcal):\/\//i.test(u));

/** Planned connectors and the env variable names each will read. Values are never printed. */
export const INTEGRATIONS = [
  { id: "google", label: "Google Calendar + Gmail", env: ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"], phase: 2 },
  { id: "notion", label: "Notion", env: ["NOTION_TOKEN"], phase: 2 },
  { id: "granola", label: "Granola meeting notes", env: ["GRANOLA_API_KEY"], phase: 2 },

  { id: "claude", label: "Claude (ask/research)", env: ["ANTHROPIC_API_KEY"], phase: 4 },
] as const;

/**
 * Load `.env` files without overriding variables already set in the shell.
 * Order: the vault's `.env` (private, outside the repo), then the repo's `.env.local` and `.env`.
 */
export function loadEnvFiles(vaultRoot: string, env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string[] {
  const loaded: string[] = [];
  for (const file of [path.join(vaultRoot, ".env"), path.join(cwd, ".env.local"), path.join(cwd, ".env")]) {
    if (!fs.existsSync(file)) continue;
    const vars = parseEnv(fs.readFileSync(file, "utf8"));
    for (const [k, v] of Object.entries(vars)) if (env[k] === undefined && v !== undefined) env[k] = v;
    loaded.push(file);
  }
  return loaded;
}

/** Compare instants, not strings: events may carry different UTC offsets. */
export function overlaps(e: { start: string; end: string }, fromIso: string, toIso: string): boolean {
  return Date.parse(e.start) < Date.parse(toIso) && Date.parse(e.end) > Date.parse(fromIso);
}

export function envConfigured(names: readonly string[], env: NodeJS.ProcessEnv): boolean {
  return names.every((n) => Boolean(env[n]?.trim()));
}

// ---------------------------------------------------------------------------
// Live (Phase 1): your own events in calendar.json; everything else reports
// "not connected yet" so the briefing never pretends to know.
// ---------------------------------------------------------------------------

export class VaultCalendar implements CalendarSource {
  constructor(private vault: Vault) {}
  status(): SourceStatus {
    return { name: "Local calendar (calendar.json)", provides: "calendar", state: "connected" };
  }
  async listEvents(fromIso: string, toIso: string): Promise<CalendarEvent[]> {
    return this.vault
      .list("calendar")
      .filter((e) => overlaps(e, fromIso, toIso))
      .sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  }
}

const notConnected = (name: string, provides: SourceStatus["provides"], hint: string): SourceStatus => ({
  name,
  provides,
  state: "not_configured",
  detail: hint,
});

export class DisconnectedMail implements MailSource {
  status() {
    return notConnected("Gmail", "mail", "Connect Google in the app (Connections) to see emails that need a reply and bills");
  }
  async needsReply(): Promise<MailItem[]> {
    return [];
  }
  async bills(): Promise<Bill[]> {
    return [];
  }
}

export class DisconnectedNews implements NewsSource {
  status() {
    return notConnected("News & markets", "news", "Phase 2: headlines for your topics + watchlist quotes");
  }
  async headlines(): Promise<NewsItem[]> {
    return [];
  }
  async quotes(): Promise<MarketQuote[]> {
    return [];
  }
}

export function liveSources(vault: Vault, prefs: Preferences, env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): Sources {
  const cfg = googleConfig(env);
  const google = cfg && loadTokens(vault) && env.JARVIS_OFFLINE !== "1" ? new GoogleClient(vault, cfg, fetchImpl) : undefined;
  let calendar: CalendarSource = new VaultCalendar(vault);
  const links = icsUrls(env);
  if (links.length) calendar = new MergedCalendar(calendar, new IcsCalendar(vault, links, prefs.timezone, env, fetchImpl));
  if (google) calendar = new MergedCalendar(calendar, new GoogleCalendar(google, vault, prefs.timezone));
  return {
    calendar,
    mail: google ? new GmailInbox(google, vault, () => DateTime.now().setZone(prefs.timezone)) : new DisconnectedMail(),
    tech: new TechNews(vault, env),
    news: new GoogleNewsRss(vault, prefs, env),
    weather: new OpenMeteoWeather(vault, prefs, env),
  };
}

// ---------------------------------------------------------------------------
// Fixtures: realistic, clearly fictional data relative to "now". No network.
// ---------------------------------------------------------------------------

export function fixtureSources(now: DateTime): Sources {
  const day = now.startOf("day");
  const at = (h: number, m = 0) => day.set({ hour: h, minute: m }).toISO() as string;
  const fx = (name: string, provides: SourceStatus["provides"]): SourceStatus => ({
    name: `${name} (sample data)`,
    provides,
    state: "fixture",
    detail: "fictional sample data from --fixtures",
  });
  const events: CalendarEvent[] = [
    { id: "fx_e1", title: "Investment Club research meeting", start: at(12), end: at(13), allDay: false, location: "Lineberger 201", source: "fixture" },
    { id: "fx_e2", title: "Team practice (volunteer coach)", start: at(15), end: at(17), allDay: false, location: "Tennis center", source: "fixture" },
    { id: "fx_e3", title: "BUS 583 live session", start: at(18, 30), end: at(20), allDay: false, source: "fixture" },
  ];
  const mail: MailItem[] = [
    { id: "fx_m1", from: "Professor (sample)", subject: "Feedback on your discussion post", receivedAt: day.minus({ hours: 5 }).toISO() as string, needsReply: true, snippet: "Could you expand on your second point by Friday?", source: "fixture" },
    { id: "fx_m2", from: "Group project teammate (sample)", subject: "Slides split for Monday?", receivedAt: day.minus({ hours: 14 }).toISO() as string, needsReply: true, source: "fixture" },
  ];
  const bills: Bill[] = [
    { id: "fx_b1", payee: "Phone plan (sample)", amount: 45, currency: "USD", due: day.plus({ days: 2 }).toISODate() as string, status: "due", source: "fixture" },
    { id: "fx_b2", payee: "Streaming subscription (sample)", amount: 15.99, currency: "USD", due: day.plus({ days: 6 }).toISODate() as string, status: "due", source: "fixture" },
  ];
  const news: NewsItem[] = [
    { title: "Sample headline: Fed minutes due this afternoon", outlet: "Sample Wire", topic: "markets" },
    { title: "Sample headline: AI chip demand lifts semiconductor stocks", outlet: "Sample Wire", topic: "ai" },
    { title: "Sample headline: College tennis rankings update", outlet: "Sample Sports", topic: "tennis" },
  ];
  const quotes: Record<string, [number, number]> = { SPY: [612.4, 0.42], AAPL: [231.1, -0.85], WMT: [98.3, 1.12], NVDA: [181.5, 2.3] };
  const asOf = now.toISO() as string;
  const weather: Weather = {
    place: "Hickory, North Carolina (sample)",
    unit: "F",
    asOf,
    current: { temp: 47, code: 2, wind: 6 },
    days: [0, 1, 2].map((i) => ({ day: day.plus({ days: i }).toISODate() as string, max: [54, 49, 58][i], min: [36, 33, 40][i], rainPct: [10, 60, 20][i], code: [2, 61, 1][i] })),
  };
  return {
    weather: { status: () => fx("Weather", "weather"), forecast: async () => weather },
    tech: {
      status: () => fx("AI & Tech news", "tech"),
      headlines: async () => [
        { title: "Sample: New open-weights model tops coding benchmarks", outlet: "Hacker News", points: 812, comments: 344, topic: "tech", url: "https://news.ycombinator.com/" },
        { title: "Sample: Chipmakers expand AI data-center capacity", outlet: "Sample Wire", topic: "AI" },
        { title: "Sample: Browser vendors ship on-device speech recognition", outlet: "Sample Tech", topic: "Tech" },
      ],
    },
    calendar: {
      status: () => fx("Calendar", "calendar"),
      listEvents: async (from, to) => events.filter((e) => overlaps(e, from, to)),
    },
    mail: { status: () => fx("Gmail", "mail"), needsReply: async () => mail, bills: async () => bills },
    news: {
      status: () => fx("News & markets", "news"),
      headlines: async () => news,
      quotes: async (symbols) =>
        (symbols.length ? symbols : Object.keys(quotes))
          .filter((s) => quotes[s.toUpperCase()])
          .map((s) => ({ symbol: s.toUpperCase(), price: quotes[s.toUpperCase()][0], changePct: quotes[s.toUpperCase()][1], asOf })),
    },
  };
}
