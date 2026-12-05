/** Adapter contracts. Every external integration is reachable only through one of these. */

export interface ProviderError extends Error {
  code: "revoked" | "rate_limited" | "timeout" | "unavailable" | "not_configured" | "bad_response" | "budget";
  retryable: boolean;
}
export function providerError(code: ProviderError["code"], message: string, retryable = false): ProviderError {
  const e = new Error(message) as ProviderError;
  e.code = code;
  e.retryable = retryable;
  return e;
}
export const isProviderError = (e: unknown): e is ProviderError => e instanceof Error && "code" in e && "retryable" in e;

// ---------- Research ----------
export interface SearchSource {
  url: string;
  title: string;
  publisher?: string;
  publishedAt?: string;
  excerpt?: string;
  isOfficial?: boolean;
}
export interface SearchClaim {
  text: string;
  sourceUrls: string[];
}
export interface ResearchResult {
  claims: SearchClaim[];
  sources: SearchSource[];
  unanswered: string[];
  partial: boolean;
  gapNote?: string;
  searchesUsed: number;
}
export interface ResearchProvider {
  id: string;
  live: boolean;
  research(question: string, opts: { depth: "quick" | "detailed"; maxSearches: number; signal?: AbortSignal }): Promise<ResearchResult>;
}

// ---------- Watch listings ----------
export interface RawListing {
  url: string;
  title: string;
  organization?: string;
  location?: string;
  deadline?: string; // YYYY-MM-DD
  publishedAt?: string;
  description?: string;
}
export interface ListingSourceResult {
  sourceId: string;
  sourceLabel: string;
  ok: boolean;
  error?: string;
  listings: RawListing[];
}
export interface ListingProvider {
  id: string;
  live: boolean;
  fetch(spec: { query: string; geography: string[]; sources: string[] }, signal?: AbortSignal, meta?: { priorRuns: number }): Promise<ListingSourceResult[]>;
}

// ---------- Calendar ----------
export interface ProviderEvent {
  providerEventId: string;
  calendarId: string;
  calendarLabel: string;
  title: string;
  start: string; // UTC ISO
  end: string;
  timezone: string;
  location?: string;
  attendees?: string[];
  description?: string;
  createdByJarvis?: boolean;
}
export interface CalendarProvider {
  id: string;
  live: boolean;
  label: string;
  listEvents(range: { start: string; end: string }, signal?: AbortSignal): Promise<ProviderEvent[]>;
  /** Writes are invoked only from approved-proposal handlers. */
  createEvent(ev: Omit<ProviderEvent, "providerEventId">, idempotencyKey: string): Promise<{ providerEventId: string }>;
  updateEvent(providerEventId: string, patch: { start: string; end: string }, idempotencyKey: string): Promise<{ providerEventId: string }>;
  deleteEvent(providerEventId: string): Promise<void>;
}

// ---------- Mail ----------
export interface OutgoingMail {
  to: string[];
  subject: string;
  body: string;
  idempotencyKey: string;
}
export interface MailSender {
  id: string;
  live: boolean;
  send(m: OutgoingMail): Promise<{ providerMessageId: string }>;
  /** Used after an ambiguous timeout before any resend. */
  findSent(idempotencyKey: string): Promise<{ providerMessageId: string } | null>;
}

// ---------- Mail reading (bill & deadline watcher) ----------
export interface InboxMessage {
  id: string; // provider message id
  threadId?: string;
  from: string; // raw From header, e.g. "Duke Energy <billing@duke-energy.com>"
  subject: string;
  date: string; // UTC ISO
  snippet: string;
  body?: string; // plain text, already truncated by the adapter
  link?: string; // where the owner can open the original message
}
export interface MailReader {
  id: string;
  live: boolean;
  label: string;
  /** Read-only search. Adapters must never modify, label or delete mail. */
  search(q: { query: string; newerThanDays: number; max: number }, signal?: AbortSignal): Promise<InboxMessage[]>;
}

// ---------- Model ----------
export interface ModelTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}
export type ModelContent =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };
export interface ModelMessage {
  role: "user" | "assistant";
  content: string | ModelContent[];
}
export interface ModelTurn {
  stopReason: "end_turn" | "tool_use" | "max_tokens" | "other";
  content: ModelContent[];
}
export interface ModelClient {
  id: string;
  live: boolean;
  turn(args: { system: string; messages: ModelMessage[]; tools: ModelTool[]; maxTokens: number; signal?: AbortSignal }): Promise<ModelTurn>;
}
