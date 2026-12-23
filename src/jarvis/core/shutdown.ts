/**
 * Evening shutdown: what got done today, what carries over to tomorrow, and tomorrow's top 3. Pure.
 */
export type ShutdownTask = { id: string; title: string; status: string; priority: string; due?: string };

const RANK: Record<string, number> = { urgent: 0, high: 1, normal: 2, low: 3 };

export function shutdownPlan(i: { today: string; tomorrow: string; tasks: ShutdownTask[]; doneToday: string[] }) {
  const open = i.tasks.filter((t) => t.status === "open");
  const carry = open.filter((t) => t.due !== undefined && t.due <= i.today);
  const byRank = (a: ShutdownTask, b: ShutdownTask) => (RANK[a.priority] ?? 2) - (RANK[b.priority] ?? 2) || (a.due ?? "9999").localeCompare(b.due ?? "9999");
  const top3 = [...carry, ...open.filter((t) => t.due === i.tomorrow)].sort(byRank).slice(0, 3);
  const done = [...new Set(i.doneToday)];
  const lines = [
    `🌙 Shutdown: ${done.length} done today${carry.length ? `, ${carry.length} moved to tomorrow` : ", nothing left over"}`,
    ...(done.length ? [`✅ Done: ${done.slice(0, 8).join(", ")}${done.length > 8 ? ` +${done.length - 8} more` : ""}`] : []),
    ...(carry.length ? [`↪ Tomorrow: ${carry.slice(0, 8).map((t) => t.title).join(", ")}${carry.length > 8 ? ` +${carry.length - 8} more` : ""}`] : []),
    top3.length ? `🎯 Tomorrow's top 3: ${top3.map((t, k) => `${k + 1}. ${t.title}`).join("  ")}` : "🎯 Tomorrow is open: pick one thing that matters.",
  ];
  return { done, carryIds: carry.map((t) => t.id), top3: top3.map((t) => ({ id: t.id, title: t.title })), lines };
}
