import { cookies } from "next/headers";
import { getDb, one, run } from "@/lib/db";
import { newId } from "@/lib/ids";
import { makeCtx, type Ctx } from "./context";
import { decodeSession, SESSION_COOKIE, type Session } from "./session";
import { seedDemoWorkspace, purgeUser, pruneDemoVisitors } from "./demo/seed";

/** "demo" deployments (e.g. the public Vercel demo) never expose personal mode at all. */
export const deploymentMode = (): "full" | "demo" => (process.env.DEPLOYMENT_MODE === "demo" ? "demo" : "full");

export async function readSession(): Promise<Session | null> {
  const jar = await cookies();
  return decodeSession(jar.get(SESSION_COOKIE)?.value);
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
