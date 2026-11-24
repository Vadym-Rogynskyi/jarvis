import crypto from "node:crypto";

export const newId = (prefix: string) => `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;

/** Deterministic id from parts: used for run ids, notification dedupe keys, idempotency keys. */
export function stableId(prefix: string, ...parts: (string | number | null | undefined)[]): string {
  const h = crypto.createHash("sha256").update(parts.map((p) => String(p ?? "")).join("␟")).digest("hex");
  return `${prefix}_${h.slice(0, 24)}`;
}

export function sha256(data: string | Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

/** Canonical JSON (sorted keys) so equal payloads hash equally. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(",")}}`;
}
export const payloadHash = (v: unknown) => sha256(canonicalJson(v));
