import { startDemoVisitor } from "@/server/auth";
import { cookieOptions, encodeSession, SESSION_COOKIE } from "@/server/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /demo — opens a fresh fictional workspace for this visitor and lands on Today. */
export async function GET(req: Request) {
  const v = await startDemoVisitor();
  const o = cookieOptions(2);
  const res = new Response(null, { status: 303, headers: { location: new URL("/", req.url).toString() } });
  res.headers.append("Set-Cookie", `${SESSION_COOKIE}=${encodeSession({ kind: "demo", userId: v.userId, issuedAt: new Date().toISOString(), startedAt: v.startedAt })}; Path=/; Max-Age=${o.maxAge}; HttpOnly; SameSite=Lax${o.secure ? "; Secure" : ""}`);
  return res;
}
