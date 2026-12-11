import { DateTime } from "luxon";
import { daysBetween } from "./dates";
import { habitStreak, isScheduled, type MoneySummary } from "./life";
import type { Ranked } from "./priority";
import type { Application, Bill, CalendarEvent, Commitment, Habit, Preferences, Task, Weather } from "../memory/schemas";

/**
 * "Jarvis suggests": a few timely, concrete nudges computed from your data (no AI needed).
 * Each one carries an action the app can run with one click.
 */
export interface Suggestion {
  id: string;
  icon: string;
  title: string;
  detail?: string;
  priority: number;
  action?:
    | { type: "focus"; taskId: string; minutes: number }
    | { type: "ask"; agent: string; prompt: string }
    | { type: "capture"; text: string }
    | { type: "review" }
    | { type: "wrap" }
    | { type: "journal" }
    | { type: "tab"; tab: string };
}

export interface SuggestInput {
  now: DateTime;
  prefs: Preferences;
  ranked: Ranked<Task>[];
  events: CalendarEvent[];
  habits: Habit[];
  commitments: Commitment[];
  money: MoneySummary;
  bills: Bill[];
  weather?: Weather;
  focusToday: number;
  applications: Application[];
  school: CalendarEvent[];
  existingTaskTitles: string[];
  journaledToday?: boolean;
  trainingStatus?: string;
  goalsBehind?: { title: string; pct: number }[];
}

const fmtDur = (min: number) => (min >= 60 ? `${Math.floor(min / 60)}h${min % 60 ? ` ${min % 60}m` : ""}` : `${min}m`);

export function suggest(i: SuggestInput, max = 4): Suggestion[] {
  const zone = i.prefs.timezone;
  const now = i.now.setZone(zone);
  const today = now.toISODate() as string;
  const out: Suggestion[] = [];
  const wdEnd = DateTime.fromISO(`${today}T${i.prefs.workday.end}`, { zone });
  const timed = i.events.filter((e) => !e.allDay).map((e) => ({ e, s: DateTime.fromISO(e.start).setZone(zone), en: DateTime.fromISO(e.end).setZone(zone) }));
  const inEvent = timed.find((x) => x.s <= now && x.en > now);
  const next = timed.filter((x) => x.s > now).sort((a, b) => a.s.toMillis() - b.s.toMillis())[0];

  // 1. Use the free time you have right now.
  const top = i.ranked[0];
  if (!inEvent && top && now < wdEnd) {
    const until = next && next.s < wdEnd ? next.s : wdEnd;
    const free = Math.floor(until.diff(now, "minutes").minutes);
    if (free >= 25) {
      const minutes = Math.min(free - 5, top.item.estimateMin ?? 50, 90);
      out.push({
        id: `free-${top.item.id}`,
        icon: "⚡",
        title: `${fmtDur(free)} free${next && next.s < wdEnd ? ` until ${next.e.title}` : ""}: start "${top.item.title}"`,
        detail: top.reasons.join(", ") || "your most important task",
        priority: 90,
        action: { type: "focus", taskId: top.item.id, minutes: Math.max(15, Math.round(minutes / 5) * 5) },
      });
    }
  }

  // 2. Something starts soon (with a weather heads-up for outdoor plans).
  if (next) {
    const mins = Math.round(next.s.diff(now, "minutes").minutes);
    if (mins <= 60) {
      const outdoor = /tennis|practice|match|run|outdoor|field|court/i.test(`${next.e.title} ${next.e.location ?? ""}`);
      const rain = i.weather?.days.find((d) => d.day === today)?.rainPct ?? 0;
      out.push({ id: `soon-${next.e.id}`, icon: "⏰", title: `${next.e.title} in ${fmtDur(mins)}`, detail: [next.e.location, outdoor && rain >= 50 ? `${rain}% chance of rain` : ""].filter(Boolean).join(" · ") || undefined, priority: 95 - mins / 3 });
    }
  }

  // 3. Overdue work.
  const overdue = i.ranked.filter((r) => r.item.due && r.item.due < today);
  if (overdue.length) out.push({ id: "overdue", icon: "🧹", title: `${overdue.length} overdue task${overdue.length === 1 ? "" : "s"}: reschedule or finish`, detail: overdue.slice(0, 3).map((r) => r.item.title).join(", "), priority: 80, action: { type: "ask", agent: "planner", prompt: "Look at my overdue tasks and propose new days for each, then snooze them." } });

  // 4. Promises due.
  for (const c of i.commitments.filter((c) => c.status === "open" && c.due && c.due <= today).slice(0, 1)) {
    out.push({ id: `promise-${c.id}`, icon: "🤝", title: `You promised${c.to ? ` ${c.to}` : ""}: ${c.text}`, detail: c.due! < today ? `was due ${c.due}` : "due today", priority: 85 });
  }

  // 5. Streak at risk in the evening.
  if (now.hour >= 17) {
    const atRisk = i.habits.filter((h) => !h.archived && isScheduled(h, today) && !h.log.includes(today)).map((h) => ({ h, s: habitStreak(h, today) })).filter((x) => x.s >= 2).sort((a, b) => b.s - a.s)[0];
    if (atRisk) out.push({ id: `streak-${atRisk.h.id}`, icon: "🔥", title: `Keep your ${atRisk.s}-day "${atRisk.h.name}" streak alive`, detail: "still open today", priority: 75 });
  }

  // 6. Focus goal.
  const goal = i.prefs.focus.dailyGoalMin;
  if (goal && now.hour >= 14 && now < wdEnd && i.focusToday < goal) {
    const left = Math.round(goal - i.focusToday);
    out.push({ id: "focus-goal", icon: "🎯", title: `${fmtDur(left)} left to hit today's focus goal`, priority: 55, action: top ? { type: "focus", taskId: top.item.id, minutes: Math.min(50, left) } : undefined });
  }

  // 7. Money pace and bills.
  if (i.money.budget && i.money.projected > i.money.budget * 1.05) {
    out.push({ id: "budget", icon: "💸", title: `Spending pace $${Math.round(i.money.projected)} vs $${i.money.budget} budget`, detail: i.money.byCategory.slice(0, 2).map((c) => `${c.category} $${Math.round(c.total)}`).join(" · "), priority: 60, action: { type: "ask", agent: "money", prompt: "Where can I cut back to stay within my budget this month?" } });
  }
  for (const b of i.bills.filter((b) => b.status === "due" && daysBetween(today, b.due) >= 0 && daysBetween(today, b.due) <= 2).slice(0, 1)) {
    out.push({ id: `bill-${b.id}`, icon: "🧾", title: `${b.payee}: $${b.amount.toFixed(2)} due ${b.due === today ? "today" : b.due}`, priority: 82 });
  }

  // 8. School deadlines not on your list yet.
  const titles = i.existingTaskTitles.map((t) => t.toLowerCase());
  for (const s of i.school.filter((e) => daysBetween(today, DateTime.fromISO(e.start).setZone(zone).toISODate()!) <= 3).slice(0, 2)) {
    if (titles.some((t) => t.includes(s.title.toLowerCase().slice(0, 18)))) continue;
    const due = DateTime.fromISO(s.start).setZone(zone);
    out.push({ id: `school-${s.id}`, icon: "🎓", title: `${s.title} due ${due.toFormat("ccc")}`, detail: "from Canvas · not on your task list yet", priority: 78, action: { type: "capture", text: `${s.title} due:${due.toISODate()} !` } });
  }

  // 9. Applications with deadlines.
  for (const a of i.applications.filter((a) => (a.status === "idea") && a.deadline && daysBetween(today, a.deadline) >= 0 && daysBetween(today, a.deadline) <= 7).slice(0, 1)) {
    out.push({ id: `app-${a.id}`, icon: "💼", title: `Apply to ${a.company}${a.role ? ` (${a.role})` : ""} by ${a.deadline}`, priority: 70, action: { type: "ask", agent: "chief", prompt: `Help me prepare my application to ${a.company}${a.role ? ` for ${a.role}` : ""}: what to tailor and a checklist.` } });
  }

  // 10. Weekly review on Sunday evening; wrap-up at night.
  if (now.weekday === 7 && now.hour >= 17) out.push({ id: "review", icon: "📊", title: "Review your week", detail: "wins, slips and next week in 2 minutes", priority: 65, action: { type: "review" } });
  const [wh] = i.prefs.notify.wrapTime.split(":").map(Number);
  if (now.hour >= wh) out.push({ id: "wrap", icon: "🌙", title: "Wrap up your day", detail: "see what you did and move leftovers to tomorrow", priority: 72, action: { type: "wrap" } });

  // 11. Evening journal, training load, goals falling behind.
  if (i.journaledToday === false && now.hour >= 19) out.push({ id: "journal", icon: "📓", title: "How was today? 30-second journal", detail: "mood, one win, one thing you're grateful for", priority: 58, action: { type: "journal" } });
  if (i.trainingStatus === "high") out.push({ id: "load", icon: "🧊", title: "Training load is spiking — make today lighter", detail: "this week is >1.5× your 4-week average", priority: 62 });
  for (const g of (i.goalsBehind ?? []).slice(0, 1)) out.push({ id: `goal-${g.title}`, icon: "🎯", title: `"${g.title}" is behind schedule (${g.pct}%)`, detail: "pick one milestone to move forward today", priority: 52, action: { type: "tab", tab: "life" } });

  return out.sort((a, b) => b.priority - a.priority).slice(0, max);
}
