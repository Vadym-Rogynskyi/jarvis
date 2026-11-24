import { z } from "zod";
import { all, one, run, tx } from "@/lib/db";
import { newId } from "@/lib/ids";
import { nextOccurrence } from "@/lib/time";
import { nowIso, type Ctx } from "@/server/context";
import { logActivity } from "./core";

export const TaskInput = z.object({
  title: z.string().trim().min(1).max(200),
  notes: z.string().max(4000).optional(),
  dueAt: z.string().datetime().optional().nullable(),
  durationMinutes: z.number().int().min(5).max(24 * 60).optional().nullable(),
  priority: z.number().int().min(1).max(3).default(2),
  consequence: z.string().max(300).optional().nullable(),
  recurrenceRule: z.string().max(120).optional().nullable(),
  sourceKind: z.string().max(40).optional().nullable(),
  sourceRef: z.string().max(400).optional().nullable(),
  dependsOn: z.array(z.string()).optional(),
  idempotencyKey: z.string().max(120).optional(),
});
export type TaskInput = z.input<typeof TaskInput>;

export interface TaskRow {
  id: string;
  title: string;
  notes: string | null;
  due_at: string | null;
  duration_minutes: number | null;
  priority: number;
  consequence: string | null;
  status: "open" | "done";
  recurrence_rule: string | null;
  source_kind: string | null;
  source_ref: string | null;
  completed_at: string | null;
  created_at: string;
  blocked_by?: string[];
}

/** Idempotent create: the same idempotencyKey returns the existing task (double-click safe). */
export function createTask(ctx: Ctx, input: TaskInput): { task: TaskRow; created: boolean } {
  const t = TaskInput.parse(input);
  return tx(ctx.db, () => {
    if (t.idempotencyKey) {
      const ex = one<TaskRow>(ctx.db, "SELECT * FROM tasks WHERE user_id = ? AND idempotency_key = ?", ctx.userId, t.idempotencyKey);
      if (ex) return { task: ex, created: false };
    }
    const id = newId("tsk");
    const now = nowIso(ctx);
    run(
      ctx.db,
      `INSERT INTO tasks (id, user_id, title, notes, due_at, duration_minutes, priority, consequence, recurrence_rule, recurrence_tz, source_kind, source_ref, idempotency_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, ctx.userId, t.title, t.notes, t.dueAt, t.durationMinutes, t.priority, t.consequence, t.recurrenceRule, t.recurrenceRule ? ctx.tz : null, t.sourceKind, t.sourceRef, t.idempotencyKey, now, now,
    );
    for (const dep of t.dependsOn ?? []) {
      if (one(ctx.db, "SELECT 1 FROM tasks WHERE id = ? AND user_id = ?", dep, ctx.userId)) run(ctx.db, "INSERT OR IGNORE INTO task_dependencies (task_id, depends_on_id) VALUES (?, ?)", id, dep);
    }
    logActivity(ctx, { kind: "task", summary: `Created task “${t.title}”`, status: "completed", refKind: "task", refId: id });
    return { task: getTask(ctx, id)!, created: true };
  });
}

export function getTask(ctx: Ctx, id: string): TaskRow | undefined {
  const t = one<TaskRow>(ctx.db, "SELECT * FROM tasks WHERE id = ? AND user_id = ?", id, ctx.userId);
  if (t) t.blocked_by = all<{ title: string }>(ctx.db, "SELECT t.title FROM task_dependencies d JOIN tasks t ON t.id = d.depends_on_id WHERE d.task_id = ? AND t.status = 'open'", id).map((r) => r.title);
  return t;
}

export function listTasks(ctx: Ctx, opts: { status?: "open" | "done" | "all" } = {}): TaskRow[] {
  const status = opts.status ?? "open";
  const rows = all<TaskRow>(
    ctx.db,
    `SELECT * FROM tasks WHERE user_id = ? ${status === "all" ? "" : "AND status = ?"} ORDER BY CASE WHEN due_at IS NULL THEN 1 ELSE 0 END, due_at, priority`,
    ...(status === "all" ? [ctx.userId] : [ctx.userId, status]),
  );
  const deps = all<{ task_id: string; title: string }>(ctx.db, "SELECT d.task_id, t.title FROM task_dependencies d JOIN tasks t ON t.id = d.depends_on_id WHERE t.user_id = ? AND t.status = 'open'", ctx.userId);
  for (const r of rows) r.blocked_by = deps.filter((d) => d.task_id === r.id).map((d) => d.title);
  return rows;
}

/** Complete a task. Recurring tasks roll forward to their next local occurrence instead. Returns undo info. */
export function completeTask(ctx: Ctx, id: string) {
  const t = getTask(ctx, id);
  if (!t) throw new Error("Task not found");
  const now = nowIso(ctx);
  if (t.recurrence_rule && t.due_at) {
    const next = nextOccurrence(t.recurrence_rule, ctx.tz, new Date(t.due_at));
    run(ctx.db, "UPDATE tasks SET due_at = ?, updated_at = ? WHERE id = ? AND user_id = ?", next, now, id, ctx.userId);
    logActivity(ctx, { kind: "task", summary: `Completed this occurrence of “${t.title}”; next due ${next}`, status: "completed", refKind: "task", refId: id });
    return { undo: { kind: "task_restore_due", taskId: id, dueAt: t.due_at } };
  }
  run(ctx.db, "UPDATE tasks SET status = 'done', completed_at = ?, updated_at = ? WHERE id = ? AND user_id = ?", now, now, id, ctx.userId);
  logActivity(ctx, { kind: "task", summary: `Completed “${t.title}”`, status: "completed", refKind: "task", refId: id });
  return { undo: { kind: "task_reopen", taskId: id } };
}

export function updateTask(ctx: Ctx, id: string, patch: { title?: string; dueAt?: string | null; durationMinutes?: number | null; priority?: number; status?: "open" | "done"; notes?: string }) {
  const t = getTask(ctx, id);
  if (!t) throw new Error("Task not found");
  const now = nowIso(ctx);
  run(
    ctx.db,
    `UPDATE tasks SET title = ?, due_at = ?, duration_minutes = ?, priority = ?, status = ?, notes = ?, completed_at = CASE WHEN ? = 'done' THEN COALESCE(completed_at, ?) ELSE NULL END, updated_at = ? WHERE id = ? AND user_id = ?`,
    patch.title ?? t.title,
    patch.dueAt === undefined ? t.due_at : patch.dueAt,
    patch.durationMinutes === undefined ? t.duration_minutes : patch.durationMinutes,
    patch.priority ?? t.priority,
    patch.status ?? t.status,
    patch.notes ?? t.notes,
    patch.status ?? t.status,
    now,
    now,
    id,
    ctx.userId,
  );
  logActivity(ctx, { kind: "task", summary: patch.dueAt !== undefined ? `Rescheduled “${t.title}”` : `Updated “${t.title}”`, status: "completed", refKind: "task", refId: id });
  return getTask(ctx, id)!;
}

export function deleteTask(ctx: Ctx, id: string) {
  const t = getTask(ctx, id);
  if (!t) throw new Error("Task not found");
  run(ctx.db, "DELETE FROM tasks WHERE id = ? AND user_id = ?", id, ctx.userId);
  logActivity(ctx, { kind: "task", summary: `Deleted “${t.title}”`, status: "completed" });
}
