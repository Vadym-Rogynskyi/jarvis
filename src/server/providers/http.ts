import dns from "node:dns/promises";
import net from "node:net";
import { providerError } from "./types";

/** fetch with timeout, bounded retries on 429/5xx, and caller cancellation. */
export async function fetchWithPolicy(
  url: string,
  init: RequestInit & { timeoutMs?: number; retries?: number; fetchImpl?: typeof fetch } = {},
): Promise<Response> {
  const { timeoutMs = 10_000, retries = 2, fetchImpl = fetch, signal, ...rest } = init;
  let attempt = 0;
  for (;;) {
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    signal?.addEventListener("abort", onAbort);
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, { ...rest, signal: ac.signal });
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        attempt++;
        const ra = Number(res.headers.get("retry-after"));
        await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 5000) : 300 * 2 ** attempt);
        continue;
      }
      return res;
    } catch (e) {
      if (signal?.aborted) throw providerError("timeout", "Cancelled");
      if (attempt < retries) {
        attempt++;
        await sleep(300 * 2 ** attempt);
        continue;
      }
      throw providerError("timeout", `Request failed: ${(e as Error).message}`, true);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------- SSRF guard ----------------
function isPrivateIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const l = ip.toLowerCase();
  if (l.startsWith("::ffff:")) return isPrivateIp(l.slice(7));
  return l === "::1" || l === "::" || l.startsWith("fc") || l.startsWith("fd") || l.startsWith("fe80");
}

/**
 * Validates that a user-supplied URL may be fetched: https/http only, no credentials,
 * standard ports, and every resolved address is public. Blocks metadata endpoints and LAN services.
 */
export async function assertPublicUrl(raw: string, lookup: (h: string) => Promise<{ address: string }[]> = (h) => dns.lookup(h, { all: true })) {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw providerError("bad_response", "Not a valid URL");
  }
  if (!["http:", "https:"].includes(u.protocol)) throw providerError("bad_response", "Only http(s) URLs are allowed");
  if (u.username || u.password) throw providerError("bad_response", "URLs with credentials are not allowed");
  if (u.port && !["80", "443"].includes(u.port)) throw providerError("bad_response", "Non-standard ports are not allowed");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) throw providerError("bad_response", "Private hosts are not allowed");
  const addrs = net.isIP(host) ? [{ address: host }] : await lookup(host);
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw providerError("bad_response", "That address resolves to a private network");
  return u;
}

/** Fetch a public page with SSRF checks applied on every redirect hop. */
export async function fetchPublicPage(raw: string, signal?: AbortSignal, maxBytes = 1_500_000): Promise<{ url: string; html: string }> {
  let current = raw;
  for (let hop = 0; hop < 4; hop++) {
    await assertPublicUrl(current);
    const res = await fetchWithPolicy(current, { redirect: "manual", signal, headers: { "user-agent": "JarvisWatch/1.0 (+personal assistant)" } });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      current = new URL(res.headers.get("location")!, current).toString();
      continue;
    }
    if (!res.ok) throw providerError(res.status >= 500 ? "unavailable" : "bad_response", `HTTP ${res.status}`, res.status >= 500);
    const buf = await res.arrayBuffer();
    if (buf.byteLength > maxBytes) throw providerError("bad_response", "Page too large");
    return { url: current, html: new TextDecoder().decode(buf) };
  }
  throw providerError("bad_response", "Too many redirects");
}
