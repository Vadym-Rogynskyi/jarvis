"use client";

export class ApiError extends Error {
  constructor(public status: number, message: string, public body?: unknown) {
    super(message);
  }
}

/** Same-origin fetch with the CSRF header the server requires for mutations. */
export async function api<T = unknown>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const { json, ...rest } = init;
  const res = await fetch(`/api/${path}`, {
    ...rest,
    headers: { "x-jarvis": "1", ...(json !== undefined ? { "content-type": "application/json" } : {}), ...(rest.headers ?? {}) },
    body: json !== undefined ? JSON.stringify(json) : rest.body,
    credentials: "same-origin",
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new ApiError(res.status, (data && (data.error || data.reason)) || `HTTP ${res.status}`, data);
  return data as T;
}

export function fmtTime(iso: string | null | undefined, tz?: string, withDate = true) {
  if (!iso) return "—";
  const d = new Date(iso);
  return d.toLocaleString("en-US", { timeZone: tz, ...(withDate ? { weekday: "short", month: "short", day: "numeric" } : {}), hour: "numeric", minute: "2-digit", timeZoneName: "short" });
}
export function fmtDate(iso: string | null | undefined, tz?: string) {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString("en-US", { timeZone: tz, weekday: "short", month: "short", day: "numeric", year: "numeric" });
}

/** Minimal, safe markdown: **bold**, _italic_, bullet lines, paragraphs. No HTML passthrough. */
export function renderLines(text: string): { type: "p" | "ul" | "ol"; items: string[] }[] {
  const blocks: { type: "p" | "ul" | "ol"; items: string[] }[] = [];
  for (const raw of text.split(/\n{2,}/)) {
    const lines = raw.split("\n");
    let cur: { type: "p" | "ul" | "ol"; items: string[] } | null = null;
    for (const l of lines) {
      const num = /^\s*\d+\.\s+/.test(l);
      const bullet = /^\s*[•\-*]\s+/.test(l);
      const type = num ? "ol" : bullet ? "ul" : "p";
      if (!cur || cur.type !== type) {
        cur = { type, items: [] };
        blocks.push(cur);
      }
      cur.items.push(bullet ? l.replace(/^\s*[•\-*]\s+/, "") : num ? l.replace(/^\s*\d+\.\s+/, "") : l);
    }
  }
  return blocks;
}
