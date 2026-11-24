/**
 * Logger that redacts secrets and never prints document bodies.
 * Pass metadata objects; keys matching the deny list are replaced.
 */
const DENY = /token|secret|password|authorization|cookie|api[_-]?key|body|content|text|ciphertext/i;

function redact(v: unknown, depth = 0): unknown {
  if (depth > 4 || v == null) return v;
  if (typeof v === "string") return v.length > 300 ? `${v.slice(0, 120)}…[${v.length} chars]` : v;
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => redact(x, depth + 1));
  if (typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = DENY.test(k) ? "[redacted]" : redact(val, depth + 1);
    return out;
  }
  return v;
}

export const log = {
  info: (msg: string, meta?: Record<string, unknown>) => {
    if (process.env.JARVIS_QUIET) return;
    console.log(`[jarvis] ${msg}`, meta ? JSON.stringify(redact(meta)) : "");
  },
  warn: (msg: string, meta?: Record<string, unknown>) => console.warn(`[jarvis] ${msg}`, meta ? JSON.stringify(redact(meta)) : ""),
  error: (msg: string, meta?: Record<string, unknown>) => console.error(`[jarvis] ${msg}`, meta ? JSON.stringify(redact(meta)) : ""),
  redact,
};
