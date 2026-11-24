/** npm run watch:run -- [watch id or part of its name]   Runs a watch immediately for the owner (manual trigger). */
import { all, getDb } from "@/lib/db";
import { makeCtx } from "@/server/context";
import { runWatch } from "@/features/watches";
import { deliverDue } from "@/features/notifications";
for (const f of [".env.local", ".env"]) try { process.loadEnvFile?.(f); } catch { /* none */ }
const q = process.argv[2] ?? "";
const db = getDb("personal");
const watches = all<{ id: string; user_id: string; name: string }>(db, "SELECT id, user_id, name FROM watches WHERE id = ? OR name LIKE ?", q, `%${q}%`);
if (!watches.length) { console.error("No matching watch. Create one in the Watchlist first."); process.exit(1); }
for (const w of watches) {
  const ctx = makeCtx("personal", w.user_id, { lane: "scheduled" });
  const r = await runWatch(ctx, w.id, { trigger: "manual" });
  const d = await deliverDue(ctx);
  console.log(`${w.name}: ${r.status} — ${r.summary} (${r.notificationsCreated} new notification(s); ${d.delivered} delivered, ${d.deferred} held for quiet hours)`);
}
