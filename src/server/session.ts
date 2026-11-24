import { hmac, safeEqual } from "@/lib/secrets";

export const SESSION_COOKIE = "jarvis_session";

export type Session =
  | { kind: "owner"; userId: string; issuedAt: string }
  | { kind: "demo"; userId: string; issuedAt: string; startedAt: string };

export function encodeSession(s: Session): string {
  const body = Buffer.from(JSON.stringify(s)).toString("base64url");
  return `${body}.${hmac(body)}`;
}

export function decodeSession(raw: string | undefined | null): Session | null {
  if (!raw) return null;
  const [body, sig] = raw.split(".");
  if (!body || !sig || !safeEqual(sig, hmac(body))) return null;
  try {
    const s = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Session;
    if (s.kind !== "owner" && s.kind !== "demo") return null;
    const ageDays = (Date.now() - new Date(s.issuedAt).getTime()) / 86_400_000;
    if (!(ageDays >= 0 && ageDays < (s.kind === "owner" ? 30 : 2))) return null;
    return s;
  } catch {
    return null;
  }
}

export const cookieOptions = (maxAgeDays: number) => ({
  httpOnly: true,
  sameSite: "lax" as const,
  secure: process.env.NODE_ENV === "production" && !process.env.JARVIS_INSECURE_COOKIES,
  path: "/",
  maxAge: maxAgeDays * 86400,
});
