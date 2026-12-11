import type { Bill, CalendarEvent, MailItem, MarketQuote, PriceHistory, NewsItem, Weather } from "../memory/schemas";

/**
 * Integration contracts. Every connector implements one of these read
 * interfaces; anything that changes the outside world goes through
 * `safety/actions.ts` as an Action instead, never directly from here.
 *
 * Modes:
 *  - live     real data (Phase 2+: Google, Notion, Granola, news/markets)
 *  - fixture  realistic sample data, no network (demos, tests, `--fixtures`)
 */
export type SourceState = "connected" | "not_configured" | "fixture" | "error";

export interface SourceStatus {
  name: string;
  /** What the briefing uses it for. */
  provides: "calendar" | "mail" | "bills" | "news" | "markets" | "notes" | "meetings" | "weather" | "tech";
  state: SourceState;
  detail?: string;
}

export interface CalendarSource {
  status(): SourceStatus;
  /** Events overlapping [fromIso, toIso). */
  listEvents(fromIso: string, toIso: string): Promise<CalendarEvent[]>;
}

export interface MailSource {
  status(): SourceStatus;
  needsReply(): Promise<MailItem[]>;
  bills(): Promise<Bill[]>;
}

export interface NewsSource {
  status(): SourceStatus;
  headlines(topics: string[]): Promise<NewsItem[]>;
  quotes(symbols: string[]): Promise<MarketQuote[]>;
  /** Daily closes for one symbol. Optional: sources without history return undefined. */
  history?(symbol: string, range: "1mo" | "3mo" | "6mo" | "1y"): Promise<PriceHistory | undefined>;
}

export interface WeatherSource {
  status(): SourceStatus;
  forecast(): Promise<Weather | undefined>;
}

/** AI & technology headlines (Hacker News + news about AI and tech). */
export interface TechSource {
  status(): SourceStatus;
  headlines(): Promise<NewsItem[]>;
}

export interface Sources {
  calendar: CalendarSource;
  mail: MailSource;
  news: NewsSource;
  weather: WeatherSource;
  tech: TechSource;
}
