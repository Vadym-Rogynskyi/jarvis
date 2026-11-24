import { getDb, one, run } from "@/lib/db";
import { newId } from "@/lib/ids";
import { makeCtx, type Ctx } from "./context";
import { decodeSession, SESSION_COOKIE, type Session } from "./session";
import { seedDemoWorkspace, purgeUser, pruneDemoVisitors } from "./demo/seed";

/** "demo" deployments (e.g. the public Vercel demo) never expose personal mode at all. */
export const deploymentMode = (): "full" | "demo" => (process.env.DEPLOYMENT_MODE === "demo" ? "demo" : "full");

export function readSession(req: Request): Session | null {
  const raw = req.headers.get("cookie") ?? "";
  const m = raw.split(/;\s*/).find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  return decodeSession(m ? decodeURIComponent(m.slice(SESSION_COOKIE.length + 1)) : null);
}

/** Resolves the session to a context bound to the correct database. Returns null if not signed in. */
export function ctxFromSession(s: Session | null): Ctx | null {
  if (!s) return null;
  if (s.kind === "owner") {
    if (deploymentMode() === "demo") return null;
    const db = getDb("personal");
    if (!one(db, "SELECT 1 FROM users WHERE id = ? AND kind = 'owner'", s.userId)) return null;
    return makeCtx("personal", s.userId);
  }
  const db = getDb("demo");
  if (!one(db, "SELECT 1 FROM users WHERE id = ? AND kind = 'demo_visitor'", s.userId)) return null;
  return makeCtx("demo", s.userId, {}, s.startedAt);
}

export async function startDemoVisitor(): Promise<{ userId: string; startedAt: string }> {
  const db = getDb("demo");
  pruneDemoVisitors(db);
  const userId = newId("vis");
  await seedDemoWorkspace(db, userId);
  const startedAt = new Date().toISOString();
  run(db, "INSERT INTO demo_sessions (user_id, started_at) VALUES (?, ?)", userId, startedAt);
  return { userId, startedAt };
}

/** Resets only this visitor's workspace (same id; other visitors are untouched). */
export async function resetDemoVisitor(userId: string) {
  const db = getDb("demo");
  purgeUser(db, userId);
  await seedDemoWorkspace(db, userId);
  const startedAt = new Date().toISOString();
  run(db, "INSERT OR REPLACE INTO demo_sessions (user_id, started_at) VALUES (?, ?)", userId, startedAt);
  return { startedAt };
}

export function ownerExists() {
  return !!one(getDb("personal"), "SELECT 1 FROM users WHERE kind = 'owner'");
}

/**
 * Serverless instances don't share disk. If a demo visitor lands on an instance that has never seen
 * them, re-seed the same fictional workspace under their id (content is deterministic).
 */
export async function ensureDemoVisitor(s: Session | null) {
  if (s?.kind !== "demo") return;
  const db = getDb("demo");
  if (one(db, "SELECT 1 FROM users WHERE id = ?", s.userId)) return;
  if (!/^vis_[a-f0-9]{20}$/.test(s.userId)) return;
  await seedDemoWorkspace(db, s.userId);
  run(db, "INSERT OR REPLACE INTO demo_sessions (user_id, started_at) VALUES (?, ?)", s.userId, s.startedAt);
}
