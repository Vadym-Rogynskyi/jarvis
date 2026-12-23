/**
 * XP, levels, streaks and achievements, computed from the audit log. Pure.
 * Only real, applied actions count (dry runs, refusals and pending actions earn nothing).
 */

export type AuditLike = { at: string; kind: string; outcome?: string; summary?: string; payload?: unknown };

/** XP per action kind (prefix match on the part before the dot when no exact entry). */
export const XP_TABLE: Record<string, number> = {
  "task.complete": 10, "task.create": 2, "habit.check": 5, "journal.save": 8, "training.log": 10, "focus.log": 6,
  "goal.create": 5, "goal.update": 4, "reading.done": 12, "reading.add": 1, "review.save": 20, "briefing.save": 3,
  "expense.create": 2, "coach.session": 8, "application.create": 6, "application.update": 3, "stock.save": 5, "digest.save": 10,
  "paper.buy": 3, "paper.sell": 3, "alert.add": 2, "routine.create": 5, "memory.add": 2, "note.create": 2, "idea.create": 2,
};

export const xpFor = (kind: string) => XP_TABLE[kind] ?? 0;

/** Cumulative XP needed to reach level n (level 1 = 0). Gentle curve: 120, 340, 625, 960, ... */
export const levelFloor = (n: number) => Math.round(120 * Math.pow(Math.max(0, n - 1), 1.5));

export function levelOf(xp: number) {
  let n = 1;
  while (levelFloor(n + 1) <= xp) n++;
  const lo = levelFloor(n), hi = levelFloor(n + 1);
  return { level: n, xp, into: xp - lo, need: hi - lo, pct: Math.round(((xp - lo) / (hi - lo)) * 100), title: TITLES[Math.min(TITLES.length - 1, Math.floor((n - 1) / 3))] };
}

const TITLES = ["Rookie", "Apprentice", "Operator", "Strategist", "Commander", "Architect", "Legend", "Stark-level"];

export type Badge = { id: string; icon: string; title: string; desc: string; earned: boolean; progress: number; target: number };

/** XP summary for `today` (yyyy-mm-dd, in the user's zone; `dayOf` maps an ISO time to that zone's date). */
export function xpSummary(entries: AuditLike[], today: string, dayOf: (iso: string) => string, extra: { routines?: number } = {}) {
  const live = entries.filter((e) => (e.outcome ?? "applied") === "applied");
  const byDay = new Map<string, number>();
  const count = new Map<string, number>();
  let total = 0;
  let early = 0, late = 0, weekend = 0;
  for (const e of live) {
    count.set(e.kind, (count.get(e.kind) ?? 0) + 1);
    const x = xpFor(e.kind);
    if (!x) continue;
    total += x;
    const d = dayOf(e.at);
    byDay.set(d, (byDay.get(d) ?? 0) + x);
    if (e.kind === "task.complete") {
      const hour = Number(e.at.slice(11, 13));
      if (hour < 8) early++;
      if (hour >= 22) late++;
      const wd = new Date(d + "T12:00:00Z").getUTCDay();
      if (wd === 0 || wd === 6) weekend++;
    }
  }
  // streak: consecutive days with XP ending today (or yesterday if today has none yet)
  const dayStr = (base: string, back: number) => { const t = new Date(base + "T12:00:00Z"); t.setUTCDate(t.getUTCDate() - back); return t.toISOString().slice(0, 10); };
  let streak = 0;
  const start = byDay.get(today) ? 0 : 1;
  while (byDay.get(dayStr(today, start + streak))) streak++;
  let best = 0, run = 0;
  const days = [...byDay.keys()].sort();
  for (let i = 0; i < days.length; i++) { run = i && dayStr(days[i], 1) === days[i - 1] ? run + 1 : 1; best = Math.max(best, run); }
  const week = Array.from({ length: 7 }, (_, i) => { const d = dayStr(today, 6 - i); return { day: d, xp: byDay.get(d) ?? 0 }; });
  const c = (k: string) => count.get(k) ?? 0;
  const focusMin = live.filter((e) => e.kind === "focus.log").reduce((a, e) => a + (Number((e.payload as { minutes?: number } | undefined)?.minutes) || 25), 0);
  const B = (id: string, icon: string, title: string, desc: string, progress: number, target: number): Badge => ({ id, icon, title, desc, progress: Math.min(progress, target), target, earned: progress >= target });
  const badges: Badge[] = [
    B("first-steps", "👣", "First steps", "Finish 10 tasks", c("task.complete"), 10),
    B("centurion", "💯", "Centurion", "Finish 100 tasks", c("task.complete"), 100),
    B("streak-7", "🔥", "On fire", "7-day streak", Math.max(streak, best), 7),
    B("streak-30", "🌋", "Unstoppable", "30-day streak", Math.max(streak, best), 30),
    B("early-bird", "🌅", "Early bird", "Finish 5 tasks before 8 am", early, 5),
    B("night-owl", "🦉", "Night owl", "Finish 5 tasks after 10 pm", late, 5),
    B("weekend", "🏖", "Weekend warrior", "Finish 10 tasks on weekends", weekend, 10),
    B("focus", "🎯", "Deep focus", "10 hours of focus sessions", Math.round(focusMin / 60), 10),
    B("athlete", "🏋", "Athlete", "Log 20 training sessions", c("training.log"), 20),
    B("coach", "🎾", "Coach", "Log 10 coaching sessions", c("coach.session"), 10),
    B("writer", "✍", "Reflective", "Write 10 journal entries", c("journal.save"), 10),
    B("reader", "📚", "Bookworm", "Finish 5 things on your reading list", c("reading.done"), 5),
    B("trader", "📈", "Paper trader", "Make 10 practice trades", c("paper.buy") + c("paper.sell"), 10),
    B("analyst", "🔬", "Analyst", "Save 5 stock notes", c("stock.save"), 5),
    B("planner", "🗓", "Planner", "Save 4 weekly reviews", c("review.save"), 4),
    B("automator", "⚙", "Automator", "Create 3 routines", extra.routines ?? c("routine.create"), 3),
    B("hunter", "💼", "Job hunter", "Track 5 applications", c("application.create"), 5),
    B("budget", "💵", "Money aware", "Log 30 expenses", c("expense.create"), 30),
  ];
  return {
    ...levelOf(total), today: byDay.get(today) ?? 0, streak, bestStreak: Math.max(best, streak), week,
    badges, earned: badges.filter((b) => b.earned).length,
    next: badges.filter((b) => !b.earned).sort((a, b) => b.progress / b.target - a.progress / a.target)[0],
  };
}
