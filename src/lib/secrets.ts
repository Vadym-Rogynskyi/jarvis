import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { dataDir } from "./db";

/**
 * SESSION_SECRET signs cookies and derives the key that encrypts stored OAuth tokens.
 * In local development a random secret is generated once into data/.session-secret.
 * In production (NODE_ENV=production or VERCEL) it must be set explicitly.
 */
let cached: string | undefined;
export function sessionSecret(): string {
  if (cached) return cached;
  const env = process.env.SESSION_SECRET;
  if (env && env.length >= 32) return (cached = env);
  if (process.env.VERCEL || process.env.JARVIS_REQUIRE_SECRET) {
    throw new Error("SESSION_SECRET (>= 32 chars) must be set in this deployment.");
  }
  const file = path.join(dataDir(), ".session-secret");
  if (fs.existsSync(file)) return (cached = fs.readFileSync(file, "utf8").trim());
  const s = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(file, s, { mode: 0o600 });
  return (cached = s);
}

function key() {
  return crypto.createHash("sha256").update(`token-key:${sessionSecret()}`).digest();
}
export function encryptJson(v: unknown): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const enc = Buffer.concat([c.update(JSON.stringify(v), "utf8"), c.final()]);
  return [iv, c.getAuthTag(), enc].map((b) => b.toString("base64url")).join(".");
}
export function decryptJson<T>(s: string): T {
  const [iv, tag, enc] = s.split(".").map((p) => Buffer.from(p, "base64url"));
  const d = crypto.createDecipheriv("aes-256-gcm", key(), iv);
  d.setAuthTag(tag);
  return JSON.parse(Buffer.concat([d.update(enc), d.final()]).toString("utf8")) as T;
}

export function hmac(data: string) {
  return crypto.createHmac("sha256", sessionSecret()).update(data).digest("base64url");
}
export function safeEqual(a: string, b: string) {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

export function hashPassword(pw: string): string {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(pw, salt, 64);
  return `scrypt$${salt.toString("base64url")}$${h.toString("base64url")}`;
}
export function verifyPassword(pw: string, stored: string): boolean {
  const [alg, salt, h] = stored.split("$");
  if (alg !== "scrypt" || !salt || !h) return false;
  const got = crypto.scryptSync(pw, Buffer.from(salt, "base64url"), 64);
  return crypto.timingSafeEqual(got, Buffer.from(h, "base64url"));
}
