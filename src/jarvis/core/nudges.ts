/**
 * "Jarvis noticed": things that need attention right now, each with an optional one-tap fix. Pure.
 * Fixes are local only (move tasks, check a habit, start focus, open something). Nothing is sent or bought.
 */

export type NudgeAction =
  | { type: "reschedule"; ids: string[]; to: "today" | "tomorrow" | "next week"; label: string }
  | { type: "habit_check"; id: string; label: string }
  | { type: "start_focus"; minutes: number; taskId?: string; label: string }
  | { type: "open"; tab: string; label: string };

export type Nudge = { id: string; icon: string; tone: "warn" | "info" | "good"; title: string; detail: string; action?: NudgeAction; weight: number };

export type NudgeInput = {
  today: string;
  hour: number; // local hour now
  dayOfMonth: number;
  daysInMonth: number;
  tasks: { id: string; title: string; status: string; priority: string; due?: string; createdAt: string; updatedAt: string }[];
  habits: { id: string; name: string; today: boolean; done: boolean; streak: number }[];
  money?: { total: number; budget?: number };
  goals: { id: string; title: string; targetDay?: string; pct: number; createdAt: string }[];
  focusToday: number;
  focusGoal: number;
  freeNowMin?: number; // minutes until the next event (undefined = rest of day free)
};

const daysBetween = (a: string, b: string) => Math.round((Date.parse(b + "T12:00:00Z") - Date.parse(a + "T12:00:00Z")) / 86400000);

export function nudges(i: NudgeInput): Nudge[] {
  const out: Nudge[] = [];
  const open = i.tasks.filter((t) => t.status === "open");

  // 1) overdue tasks -> move them to today in one tap
  const overdue = open.filter((t) => t.due && t.due < i.today);
  if (overdue.length) {
    const oldest = overdue.reduce((m, t) => (t.due! < m ? t.due! : m), i.today);
    out.push({ id: "overdue", icon: "⏰", tone: "warn", weight: 90 + overdue.length,
      title: `${overdue.length} task${overdue.length === 1 ? " is" : "s are"} overdue`,
      detail: `${overdue.slice(0, 3).map((t) => t.title).join(" · ")}${overdue.length > 3 ? ` +${overdue.length - 3} more` : ""} · oldest ${daysBetween(oldest, i.today)} days late`,
      action: { type: "reschedule", ids: overdue.map((t) => t.id), to: "today", label: "Move all to today" } });
  }

  // 2) too much due today -> push the low-priority ones to tomorrow
  const dueToday = open.filter((t) => t.due === i.today);
  const light = dueToday.filter((t) => t.priority === "low" || t.priority === "normal");
  if (dueToday.length >= 7 && light.length >= 2) {
    out.push({ id: "overload", icon: "🧯", tone: "warn", weight: 80,
      title: `Today is overloaded: ${dueToday.length} tasks due`,
      detail: `Keep the important ones; move ${light.length} lower-priority tasks to tomorrow.`,
      action: { type: "reschedule", ids: light.map((t) => t.id), to: "tomorrow", label: `Move ${light.length} to tomorrow` } });
  }

  // 3) habit streak at risk (evening, not done yet)
  for (const h of i.habits.filter((x) => x.today && !x.done)) {
    if (i.hour >= 17) out.push({ id: `habit-${h.id}`, icon: h.streak >= 3 ? "🔥" : "✅", tone: h.streak >= 3 ? "warn" : "info", weight: 70 + Math.min(h.streak, 20),
      title: h.streak >= 3 ? `Your ${h.streak}-day ${h.name} streak ends tonight` : `${h.name} isn't checked off yet`,
      detail: h.streak >= 3 ? "Do it now (or check it off if it's already done) to keep the streak." : "A quick check-in keeps the habit alive.",
      action: { type: "habit_check", id: h.id, label: "Check it off" } });
  }

  // 4) budget pace: project month-end spend from the current pace
  if (i.money?.budget && i.dayOfMonth >= 5 && i.money.total > 0) {
    const projected = Math.round((i.money.total / i.dayOfMonth) * i.daysInMonth);
    if (projected > i.money.budget * 1.05) {
      const perDayLeft = Math.max(0, Math.round((i.money.budget - i.money.total) / Math.max(1, i.daysInMonth - i.dayOfMonth)));
      out.push({ id: "budget", icon: "💸", tone: "warn", weight: 75,
        title: `On pace to spend $${projected.toLocaleString("en-US")} this month`,
        detail: `Budget is $${i.money.budget.toLocaleString("en-US")}. Keep to about $${perDayLeft}/day for the rest of the month to land on it.`,
        action: { type: "open", tab: "money", label: "See spending" } });
    } else if (i.dayOfMonth >= 20 && projected <= i.money.budget * 0.85) {
      out.push({ id: "budget-good", icon: "🟢", tone: "good", weight: 20, title: "Spending is under budget this month", detail: `About $${(i.money.budget - projected).toLocaleString("en-US")} left at this pace.` });
    }
  }

  // 5) goals behind pace (time elapsed vs progress)
  for (const g of i.goals) {
    if (!g.targetDay || g.pct >= 100) continue;
    const total = daysBetween(g.createdAt.slice(0, 10), g.targetDay), gone = daysBetween(g.createdAt.slice(0, 10), i.today);
    if (total <= 0 || gone <= 0) continue;
    const timePct = Math.min(100, Math.round((gone / total) * 100));
    if (timePct - g.pct >= 20) out.push({ id: `goal-${g.id}`, icon: "🎯", tone: "warn", weight: 60,
      title: `"${g.title}" is behind`, detail: `${timePct}% of the time used, ${g.pct}% done · ${daysBetween(i.today, g.targetDay)} days left.`, action: { type: "open", tab: "insights", label: "Open goals" } });
  }

  // 6) stale tasks (open for 3+ weeks, no due date or long past) -> next week
  const stale = open.filter((t) => !t.due && daysBetween(t.updatedAt.slice(0, 10), i.today) >= 21);
  if (stale.length >= 2) out.push({ id: "stale", icon: "🕸", tone: "info", weight: 40,
    title: `${stale.length} tasks haven't moved in 3+ weeks`, detail: `${stale.slice(0, 3).map((t) => t.title).join(" · ")}. Give them a date, or let them go.`,
    action: { type: "reschedule", ids: stale.map((t) => t.id), to: "next week", label: "Schedule for next week" } });

  // 7) free window now and no focus yet
  const top = [...open].sort((a, b) => ({ urgent: 0, high: 1, normal: 2, low: 3 }[a.priority] ?? 2) - ({ urgent: 0, high: 1, normal: 2, low: 3 }[b.priority] ?? 2))[0];
  if (i.hour >= 8 && i.hour < 22 && i.focusToday < i.focusGoal && (i.freeNowMin === undefined || i.freeNowMin >= 30) && top) {
    const m = i.freeNowMin === undefined ? 50 : i.freeNowMin >= 60 ? 50 : 25;
    out.push({ id: "focus-now", icon: "🎧", tone: "info", weight: 50,
      title: `You have ${i.freeNowMin === undefined ? "the rest of the day" : `${i.freeNowMin} free minutes`}: focus on "${top.title}"`,
      detail: `${i.focusToday} of ${i.focusGoal} focus minutes done today.`, action: { type: "start_focus", minutes: m, taskId: top.id, label: `Start ${m} min` } });
  }

  // 8) everything clear
  if (!out.length) out.push({ id: "clear", icon: "🌤", tone: "good", weight: 0, title: "All clear", detail: "Nothing needs your attention. Nice work." });
  return out.sort((a, b) => b.weight - a.weight).slice(0, 6);
}
