import { daysBetween } from "./dates";
import type { Project, Task } from "../memory/schemas";

export interface Ranked<T> {
  item: T;
  score: number;
  reasons: string[];
}

const PRIORITY_POINTS = { urgent: 100, high: 60, normal: 30, low: 10 } as const;

/** A task is actionable today if it is open and not snoozed past today. */
export function isActionable(t: Task, today: string): boolean {
  return t.status === "open" && (!t.snoozedUntil || t.snoozedUntil <= today);
}

/**
 * Transparent scoring: every point comes with a reason the briefing can show.
 * Overdue and due-today work beats everything except urgent items; an upcoming
 * project deadline gives its tasks a small push.
 */
export function scoreTask(t: Task, today: string, projects: Project[] = []): Ranked<Task> {
  const reasons: string[] = [];
  let score = PRIORITY_POINTS[t.priority];
  if (t.priority === "urgent" || t.priority === "high") reasons.push(`${t.priority} priority`);

  if (t.due) {
    const d = daysBetween(today, t.due);
    if (d < 0) {
      score += 80 + Math.min(-d, 10) * 5;
      reasons.push(`overdue ${-d}d`);
    } else if (d === 0) {
      score += 70;
      reasons.push("due today");
    } else if (d === 1) {
      score += 45;
      reasons.push("due tomorrow");
    } else if (d <= 3) {
      score += 30;
      reasons.push(`due in ${d}d`);
    } else if (d <= 7) {
      score += 15;
      reasons.push(`due in ${d}d`);
    }
  }

  const project = t.project ? projects.find((p) => p.slug === t.project) : undefined;
  if (project?.deadline && project.status === "active") {
    const d = daysBetween(today, project.deadline);
    if (d >= 0 && d <= 7) {
      score += 10;
      reasons.push(`${project.name} deadline ${d === 0 ? "today" : `in ${d}d`}`);
    }
  }
  return { item: t, score, reasons };
}

export function rankTasks(tasks: Task[], today: string, projects: Project[] = []): Ranked<Task>[] {
  return tasks
    .filter((t) => isActionable(t, today))
    .map((t) => scoreTask(t, today, projects))
    .sort((a, b) => b.score - a.score || (a.item.due ?? "9999").localeCompare(b.item.due ?? "9999") || a.item.createdAt.localeCompare(b.item.createdAt));
}
