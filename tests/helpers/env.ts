import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { openDb, type Db } from "@/lib/db";
import { fixedClock } from "@/lib/clock";
import { makeCtx, type Providers } from "@/server/context";
import { createUser } from "@/features/core";
import { seedDemoWorkspace } from "@/server/demo/seed";
import { DEMO_REFERENCE_ISO } from "@/lib/clock";
import { fixtureListingProvider, fixtureResearchProvider } from "@/server/providers/fixtures";

process.env.JARVIS_QUIET = "1";
process.env.SESSION_SECRET ??= "test-secret-test-secret-test-secret-123456";

export function tempDb(): Db {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-test-"));
  return openDb(path.join(dir, "test.db"));
}

export async function demoCtx(iso = DEMO_REFERENCE_ISO) {
  const db = tempDb();
  const userId = "usr_demo_test";
  await seedDemoWorkspace(db, userId);
  const clock = fixedClock(iso);
  const ctx = makeCtx("demo", userId, { db, clock });
  return { db, clock, ctx, userId };
}

export function personalCtx(opts: { iso?: string; providers?: Partial<Providers>; db?: Db; userId?: string } = {}) {
  const db = opts.db ?? tempDb();
  const clock = fixedClock(opts.iso ?? "2026-04-17T12:00:00.000Z");
  const userId = opts.userId ?? "usr_owner_test";
  createUser({ db, clock }, { id: userId, kind: "owner", displayName: "Owner Test", email: `${userId}@example.com` });
  const ctx = makeCtx("personal", userId, { db, clock, providers: { research: fixtureResearchProvider(), listings: fixtureListingProvider(), model: null, ...(opts.providers ?? {}) } });
  return { db, clock, ctx, userId };
}
