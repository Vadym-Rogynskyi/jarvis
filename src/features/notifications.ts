import { DateTime } from "luxon";
import { all, one, parseJson, run } from "@/lib/db";
import { stableId } from "@/lib/ids";
import { utcIso } from "@/lib/time";
import { nowIso, type Ctx } from "@/server/context";
import { getPrefs, type Prefs } from "./core";

/**
 * "Found a change" (notifications row) is separate from "delivered" (delivered_at / deliveries).
 * dedupe_key is unique per user, so retries and overlapping runs never duplicate inbox entries.
 */
export function inQuietHours(prefs: Pick<Prefs, "quiet_start" | "quiet_end" | "timezone">, at: Date): boolean {
  const d = DateTime.fromJSDate(at).setZone(prefs.timezone);
  const m = d.hour * 60 + d.minute;
  const [qs, qsm] = prefs.quiet_start.split(":").map(Number);
  const [qe, qem] = prefs.quiet_end.split(":").map(Number);
  const s = qs * 60 + qsm;
  const e = qe * 60 + qem;
  return s <= e ? m >= s && m < e : m >= s || m < e;
}

export function deliverAfter(prefs: Pick<Prefs, "quiet_start" | "quiet_end" | "timezone" | "muted_until">, at: Date): string {
  let t = at;
  if (prefs.muted_until && new Date(prefs.muted_until) > t) t = new Date(prefs.muted_until);
  if (inQuietHours(prefs, t)) {
    const d = DateTime.fromJSDate(t).setZone(prefs.timezone);
    const [qe, qem] = prefs.quiet_end.split(":").map(Number);
    let end = d.set({ hour: qe, minute: qem, second: 0, millisecond: 0 });
    if (end <= d) end = end.plus({ days: 1 });
    return utcIso(end);
  }
  return t.toISOString();
}

export interface NewNotification {
  dedupeKey: string;
  kind: string;
  title: string;
  body: string;
  link?: string;
  payload?: unknown;
}

export function enqueueNotification(ctx: Ctx, n: NewNotification): { id: string; created: boolean } {
  const prefs = getPrefs(ctx);
  const id = stableId("ntf", ctx.userId, n.dedupeKey);
  const now = ctx.clock.now();
  const r = run(
    ctx.db,
    "INSERT OR IGNORE INTO notifications (id, user_id, dedupe_key, kind, title, body, link, payload, created_at, deliver_after) VALUES (?,?,?,?,?,?,?,?,?,?)",
    id, ctx.userId, n.dedupeKey, n.kind, n.title, n.body, n.link, n.payload ? JSON.stringify(n.payload) : null, now.toISOString(), deliverAfter(prefs, now),
  );
  return { id, created: Number(r.changes) > 0 };
}

/** Move due notifications into the inbox; send optional email to the verified address. */
export async function deliverDue(ctx: Ctx): Promise<{ delivered: number; emailed: number; deferred: number }> {
  const prefs = getPrefs(ctx);
  const now = nowIso(ctx);
  const due = all<{ id: string; title: string; body: string }>(ctx.db, "SELECT id, title, body FROM notifications WHERE user_id = ? AND delivered_at IS NULL AND deliver_after <= ? ORDER BY created_at", ctx.userId, now);
  const deferred = Number(one<{ c: number }>(ctx.db, "SELECT COUNT(*) c FROM notifications WHERE user_id = ? AND delivered_at IS NULL AND deliver_after > ?", ctx.userId, now)?.c ?? 0);
  let emailed = 0;
  for (const n of due) {
    run(ctx.db, "UPDATE notifications SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL", now, n.id);
    run(ctx.db, "INSERT OR IGNORE INTO deliveries (id, notification_id, user_id, channel, status, updated_at) VALUES (?,?,?,?,?,?)", stableId("dlv", n.id, "inbox"), n.id, ctx.userId, "inbox", "delivered", now);
    if ((prefs.notification_channel === "email" || prefs.notification_channel === "both") && prefs.verified_email) {
      const did = stableId("dlv", n.id, "email");
      run(ctx.db, "INSERT OR IGNORE INTO deliveries (id, notification_id, user_id, channel, status, updated_at) VALUES (?,?,?,?,?,?)", did, n.id, ctx.userId, "email", "pending", now);
      const d = one<{ status: string; attempts: number }>(ctx.db, "SELECT status, attempts FROM deliveries WHERE id = ?", did);
      if (!ctx.providers.emailNotifier) {
        run(ctx.db, "UPDATE deliveries SET status = 'skipped', last_error = 'Email channel not configured', updated_at = ? WHERE id = ? AND status = 'pending'", now, did);
      } else if (d && d.status === "pending" && d.attempts < 3) {
        try {
          const r = await ctx.providers.emailNotifier.send(prefs.verified_email, `Jarvis: ${n.title}`, n.body, did);
          run(ctx.db, "UPDATE deliveries SET status = 'delivered', provider_receipt = ?, attempts = attempts + 1, updated_at = ? WHERE id = ?", r.id, now, did);
          emailed++;
        } catch (e) {
          run(ctx.db, "UPDATE deliveries SET status = CASE WHEN attempts + 1 >= 3 THEN 'failed' ELSE 'pending' END, attempts = attempts + 1, last_error = ?, updated_at = ? WHERE id = ?", (e as Error).message, now, did);
        }
      }
    }
  }
  return { delivered: due.length, emailed, deferred };
}

export function inbox(ctx: Ctx) {
  const rows = all<Record<string, unknown>>(ctx.db, "SELECT * FROM notifications WHERE user_id = ? AND delivered_at IS NOT NULL ORDER BY delivered_at DESC, created_at DESC LIMIT 50", ctx.userId);
  const pending = all<Record<string, unknown>>(ctx.db, "SELECT id, title, deliver_after, created_at FROM notifications WHERE user_id = ? AND delivered_at IS NULL ORDER BY deliver_after", ctx.userId);
  return {
    items: rows.map((r) => ({ ...r, payload: parseJson(r.payload, null), deliveries: all(ctx.db, "SELECT channel, status, provider_receipt, last_error FROM deliveries WHERE notification_id = ?", r.id as string) })),
    pending,
    unread: rows.filter((r) => !r.read_at).length,
  };
}
export function markRead(ctx: Ctx, id: string | "all") {
  if (id === "all") run(ctx.db, "UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL AND delivered_at IS NOT NULL", nowIso(ctx), ctx.userId);
  else run(ctx.db, "UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ?", nowIso(ctx), id, ctx.userId);
}
