import { all, one, parseJson, run, tx } from "@/lib/db";
import { newId } from "@/lib/ids";
import { localDate } from "@/lib/time";
import { nowIso, type Ctx } from "@/server/context";

// ---------------- Users & preferences ----------------
export interface Prefs {
  timezone: string;
  working_start: string;
  working_end: string;
  quiet_start: string;
  quiet_end: string;
  buffer_minutes: number;
  briefing_time: string;
  briefing_days: string;
  topics: string[];
  answer_length: "short" | "medium" | "detailed";
  language: "en" | "uk" | "ru";
  notification_channel: "inbox" | "email" | "both";
  verified_email: string | null;
  muted_until: string | null;
  batch_notifications: number;
  onboarded_at: string | null;
  display_name: string;
}

export function getPrefs(ctx: Ctx): Prefs {
  const r = one<Record<string, unknown>>(ctx.db, "SELECT p.*, u.display_name FROM preferences p JOIN users u ON u.id = p.user_id WHERE p.user_id = ?", ctx.userId);
  if (!r) throw new Error("Preferences missing for user");
  return { ...(r as unknown as Prefs), topics: parseJson<string[]>(r.topics, []), buffer_minutes: Number(r.buffer_minutes), batch_notifications: Number(r.batch_notifications) };
}

export function createUser(ctx: Pick<Ctx, "db" | "clock">, u: { id?: string; kind: "owner" | "demo_visitor"; displayName: string; email?: string; passwordHash?: string; timezone?: string }) {
  const id = u.id ?? newId("usr");
  const now = ctx.clock.now().toISOString();
  tx(ctx.db, () => {
    run(ctx.db, "INSERT INTO users (id, kind, email, password_hash, display_name, created_at) VALUES (?, ?, ?, ?, ?, ?)", id, u.kind, u.email, u.passwordHash, u.displayName, now);
    run(ctx.db, "INSERT INTO preferences (user_id, timezone, updated_at) VALUES (?, ?, ?)", id, u.timezone ?? "America/New_York", now);
  });
  return id;
}

const PREF_FIELDS = new Set(["timezone", "working_start", "working_end", "quiet_start", "quiet_end", "buffer_minutes", "briefing_time", "briefing_days", "topics", "answer_length", "language", "notification_channel", "verified_email", "muted_until", "batch_notifications", "onboarded_at"]);
export function updatePrefs(ctx: Ctx, patch: Partial<Prefs> & { display_name?: string }) {
  tx(ctx.db, () => {
    for (const [k, v] of Object.entries(patch)) {
      if (k === "display_name" && typeof v === "string") run(ctx.db, "UPDATE users SET display_name = ? WHERE id = ?", v.slice(0, 80), ctx.userId);
      if (!PREF_FIELDS.has(k)) continue;
      run(ctx.db, `UPDATE preferences SET ${k} = ?, updated_at = ? WHERE user_id = ?`, k === "topics" ? JSON.stringify(v) : (v as string | number | null), nowIso(ctx), ctx.userId);
    }
  });
  if (patch.timezone) ctx.tz = patch.timezone;
}

// ---------------- Activity ----------------
export function logActivity(ctx: Ctx, a: { kind: string; summary: string; status: string; refKind?: string; refId?: string }) {
  run(ctx.db, "INSERT INTO activity (id, user_id, at, kind, summary, status, ref_kind, ref_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", newId("act"), ctx.userId, nowIso(ctx), a.kind, a.summary, a.status, a.refKind, a.refId);
}
export const listActivity = (ctx: Ctx, limit = 50) => all(ctx.db, "SELECT * FROM activity WHERE user_id = ? ORDER BY at DESC, rowid DESC LIMIT ?", ctx.userId, limit);

// ---------------- Budgets ----------------
export const BUDGETS = {
  interactive: { model: Number(process.env.DAILY_MODEL_CALLS ?? 150), search: Number(process.env.DAILY_SEARCH_CALLS ?? 40) },
  scheduled: { model: Number(process.env.DAILY_SCHEDULED_MODEL_CALLS ?? 40), search: Number(process.env.DAILY_SCHEDULED_SEARCH_CALLS ?? 30) },
};
export function budgetState(ctx: Ctx) {
  const day = localDate(ctx.clock.now(), ctx.tz);
  const r = one<{ model_calls: number; search_calls: number }>(ctx.db, "SELECT model_calls, search_calls FROM budgets WHERE user_id = ? AND day = ? AND lane = ?", ctx.userId, day, ctx.lane);
  const lim = BUDGETS[ctx.lane];
  return { day, lane: ctx.lane, modelUsed: Number(r?.model_calls ?? 0), searchUsed: Number(r?.search_calls ?? 0), modelLimit: lim.model, searchLimit: lim.search };
}
/** Atomically reserve n units; returns how many were granted (0..n). */
export function reserveBudget(ctx: Ctx, kind: "model" | "search", n = 1): number {
  return tx(ctx.db, () => {
    const s = budgetState(ctx);
    const used = kind === "model" ? s.modelUsed : s.searchUsed;
    const limit = kind === "model" ? s.modelLimit : s.searchLimit;
    const grant = Math.max(0, Math.min(n, limit - used));
    if (grant > 0) {
      const col = kind === "model" ? "model_calls" : "search_calls";
      run(ctx.db, `INSERT INTO budgets (user_id, day, lane, ${col}) VALUES (?, ?, ?, ?) ON CONFLICT(user_id, day, lane) DO UPDATE SET ${col} = ${col} + ?`, ctx.userId, s.day, ctx.lane, grant, grant);
    }
    return grant;
  });
}
/** Return unused reserved units (e.g. research used fewer searches than reserved). */
export function refundBudget(ctx: Ctx, kind: "model" | "search", n: number) {
  if (n <= 0) return;
  const col = kind === "model" ? "model_calls" : "search_calls";
  run(ctx.db, `UPDATE budgets SET ${col} = MAX(0, ${col} - ?) WHERE user_id = ? AND day = ? AND lane = ?`, n, ctx.userId, localDate(ctx.clock.now(), ctx.tz), ctx.lane);
}
