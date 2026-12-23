/**
 * Weekly Wrapped: a story-style summary of the last 7 days, computed from the audit log and money. Pure.
 */
import { xpFor, type AuditLike } from "./xp";

export type WrappedInput = {
  entries: AuditLike[];
  expenses: { day: string; amount: number; category: string }[];
  equity: { day: string; total: number }[];
  today: string; // last day of the window (yyyy-mm-dd)
  dayOf: (iso: string) => string;
  hourOf: (iso: string) => number;
};

const shift = (day: string, n: number) => { const t = new Date(day + "T12:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const title = (summary?: string) => /"(.+?)"/.exec(summary ?? "")?.[1];

function window(input: WrappedInput, from: string, to: string) {
  const live = input.entries.filter((e) => (e.outcome ?? "applied") === "applied");
  const inWin = live.filter((e) => { const d = input.dayOf(e.at); return d >= from && d <= to; });
  const done = inWin.filter((e) => e.kind === "task.complete");
  const xpByDay = new Map<string, number>();
  for (const e of inWin) { const x = xpFor(e.kind); if (x) xpByDay.set(input.dayOf(e.at), (xpByDay.get(input.dayOf(e.at)) ?? 0) + x); }
  const xp = [...xpByDay.values()].reduce((a, b) => a + b, 0);
  return { inWin, done, xpByDay, xp };
}

export function weeklyWrapped(input: WrappedInput) {
  const to = input.today, from = shift(to, -6);
  const w = window(input, from, to);
  const prev = window(input, shift(from, -7), shift(from, -1));
  const days = Array.from({ length: 7 }, (_, i) => shift(from, i));
  const perDay = days.map((d) => ({ day: d, xp: w.xpByDay.get(d) ?? 0, done: w.done.filter((e) => input.dayOf(e.at) === d).length }));
  const best = [...perDay].sort((a, b) => b.xp - a.xp)[0];
  const hours = new Map<number, number>();
  for (const e of w.done) hours.set(input.hourOf(e.at), (hours.get(input.hourOf(e.at)) ?? 0) + 1);
  const peak = [...hours.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const count = (k: string) => w.inWin.filter((e) => e.kind === k).length;
  const focusMin = w.inWin.filter((e) => e.kind === "focus.log").reduce((a, e) => a + (Number((e.payload as { minutes?: number } | undefined)?.minutes) || 25), 0);
  const exp = input.expenses.filter((x) => x.day >= from && x.day <= to);
  const spend = Math.round(exp.reduce((a, x) => a + x.amount, 0) * 100) / 100;
  const cats = new Map<string, number>();
  for (const x of exp) cats.set(x.category, (cats.get(x.category) ?? 0) + x.amount);
  const topCat = [...cats.entries()].sort((a, b) => b[1] - a[1])[0];
  const eq = input.equity.filter((x) => x.day >= shift(from, -1) && x.day <= to).sort((a, b) => a.day.localeCompare(b.day));
  const pf = eq.length >= 2 ? Math.round(((eq[eq.length - 1].total - eq[0].total) / eq[0].total) * 1000) / 10 : undefined;
  const wins = [...new Set(w.done.map((e) => title(e.summary)).filter((t): t is string => Boolean(t)))].slice(0, 6);
  const activeDays = perDay.filter((d) => d.xp > 0).length;
  const tasksDone = w.done.length;
  const delta = prev.done.length ? Math.round(((tasksDone - prev.done.length) / prev.done.length) * 100) : undefined;

  // persona: one fitting title for the week
  const early = w.done.filter((e) => input.hourOf(e.at) < 9).length, late = w.done.filter((e) => input.hourOf(e.at) >= 21).length;
  const persona =
    activeDays === 7 ? { title: "The Machine", line: "Seven days, seven days active. Nothing stops you." }
    : focusMin >= 300 ? { title: "Deep Diver", line: `${Math.round(focusMin / 60)} hours of deep focus this week.` }
    : early >= 3 ? { title: "Early Riser", line: "You got things done before most people woke up." }
    : late >= 3 ? { title: "Night Owl", line: "Your best work happened after dark." }
    : count("training.log") + count("coach.session") >= 4 ? { title: "Athlete Mode", line: "Training and coaching ran the week." }
    : count("paper.buy") + count("paper.sell") + count("stock.save") >= 3 ? { title: "Market Mind", line: "You studied the markets like a pro." }
    : tasksDone >= 15 ? { title: "The Closer", line: `${tasksDone} things finished. Closing is your thing.` }
    : tasksDone > 0 ? { title: "Steady Builder", line: "Step by step, the week moved forward." }
    : { title: "Fresh Start", line: "A quiet week. Next one is a blank page." };

  return {
    from, to, persona, tasksDone, deltaTasksPct: delta, xp: w.xp, deltaXp: w.xp - prev.xp, activeDays, perDay, best,
    peakHour: peak, wins, focusMin, habits: count("habit.check"), journal: count("journal.save"), training: count("training.log") + count("coach.session"),
    spend, topCategory: topCat ? { name: topCat[0], amount: Math.round(topCat[1] * 100) / 100 } : undefined, portfolioPct: pf,
    trades: count("paper.buy") + count("paper.sell"), automations: count("routine.run") + count("alert.fired") + count("market.recap"),
  };
}

export type Wrapped = ReturnType<typeof weeklyWrapped>;

export function wrappedLines(w: Wrapped): string[] {
  const hr = (h?: number) => (h === undefined ? "–" : `${h % 12 || 12} ${h < 12 ? "am" : "pm"}`);
  return [
    `🎬 Week ${w.from} → ${w.to}: **${w.persona.title}**: ${w.persona.line}`,
    `✅ ${w.tasksDone} tasks done${w.deltaTasksPct !== undefined ? ` (${w.deltaTasksPct >= 0 ? "+" : ""}${w.deltaTasksPct}% vs last week)` : ""} · ⚡ ${w.xp} XP · ${w.activeDays}/7 active days`,
    `🏆 Best day ${w.best?.day ?? "–"} (${w.best?.xp ?? 0} XP) · most productive around ${hr(w.peakHour)}`,
    `🎯 ${w.focusMin} focus min · ${w.habits} habit check-ins · ${w.journal} journal entries · ${w.training} training sessions`,
    `💵 Spent $${w.spend}${w.topCategory ? ` (most on ${w.topCategory.name}: $${w.topCategory.amount})` : ""}${w.portfolioPct !== undefined ? ` · practice portfolio ${w.portfolioPct >= 0 ? "+" : ""}${w.portfolioPct}%` : ""}`,
    ...(w.wins.length ? [`🌟 Wins: ${w.wins.join(" · ")}`] : []),
  ];
}

/** Year Rewind: the whole calendar year (up to today), month by month and day by day. Pure. */
export function yearWrapped(input: WrappedInput & { year?: number }) {
  const year = input.year ?? Number(input.today.slice(0, 4));
  const from = `${year}-01-01`, end = `${year}-12-31`, to = input.today < end ? input.today : end;
  const w = window(input, from, to);
  const days: { day: string; xp: number; done: number; future: boolean }[] = [];
  for (let d = from; d <= end; d = shift(d, 1)) days.push({ day: d, xp: w.xpByDay.get(d) ?? 0, done: 0, future: d > to });
  const idx = new Map(days.map((d, i) => [d.day, i]));
  for (const e of w.done) { const i = idx.get(input.dayOf(e.at)); if (i !== undefined) days[i].done++; }
  const count = (k: string) => w.inWin.filter((e) => e.kind === k).length;
  const focusOf = (es: AuditLike[]) => es.filter((e) => e.kind === "focus.log").reduce((a, e) => a + (Number((e.payload as { minutes?: number } | undefined)?.minutes) || 25), 0);
  const exp = input.expenses.filter((x) => x.day >= from && x.day <= to);
  const months = Array.from({ length: 12 }, (_, m) => {
    const p = `${year}-${String(m + 1).padStart(2, "0")}`;
    const md = days.filter((d) => d.day.startsWith(p));
    return { month: m + 1, tasks: md.reduce((a, d) => a + d.done, 0), xp: md.reduce((a, d) => a + d.xp, 0), activeDays: md.filter((d) => d.xp > 0).length,
      focusMin: focusOf(w.inWin.filter((e) => input.dayOf(e.at).startsWith(p))), spend: Math.round(exp.filter((x) => x.day.startsWith(p)).reduce((a, x) => a + x.amount, 0)) };
  });
  const bestMonth = [...months].sort((a, b) => b.xp - a.xp)[0];
  const bestDay = [...days].sort((a, b) => b.xp - a.xp)[0];
  let longest = 0, run = 0, current = 0;
  for (const d of days.filter((x) => !x.future)) { run = d.xp > 0 ? run + 1 : 0; longest = Math.max(longest, run); }
  for (let i = days.findIndex((d) => d.day === to); i >= 0 && days[i].xp > 0; i--) current++;
  const hours = new Map<number, number>(), wds = new Map<number, number>();
  for (const e of w.done) { hours.set(input.hourOf(e.at), (hours.get(input.hourOf(e.at)) ?? 0) + 1); const wd = new Date(input.dayOf(e.at) + "T12:00:00Z").getUTCDay() || 7; wds.set(wd, (wds.get(wd) ?? 0) + 1); }
  const peakHour = [...hours.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const peakWeekday = [...wds.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const cats = new Map<string, number>();
  for (const x of exp) cats.set(x.category, (cats.get(x.category) ?? 0) + x.amount);
  const topCategories = [...cats.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name, amount]) => ({ name, amount: Math.round(amount) }));
  const eq = input.equity.filter((x) => x.day >= from && x.day <= to).sort((a, b) => a.day.localeCompare(b.day));
  const portfolioPct = eq.length >= 2 ? Math.round(((eq[eq.length - 1].total - eq[0].total) / eq[0].total) * 1000) / 10 : undefined;
  const wins = [...new Set(w.done.map((e) => title(e.summary)).filter((t): t is string => Boolean(t)))];
  const activeDays = days.filter((d) => d.xp > 0).length, focusMin = focusOf(w.inWin), tasksDone = w.done.length;
  const elapsed = days.filter((d) => !d.future).length;
  const persona =
    activeDays >= elapsed * 0.8 && elapsed >= 30 ? { title: "Unstoppable", line: `Active on ${activeDays} of ${elapsed} days. Consistency is your superpower.` }
    : focusMin >= 3000 ? { title: "Deep Work Legend", line: `${Math.round(focusMin / 60)} hours of deep focus this year.` }
    : count("training.log") + count("coach.session") >= 40 ? { title: "Athlete of the Year", line: "Training and coaching set the rhythm of your year." }
    : count("paper.buy") + count("paper.sell") + count("stock.save") >= 20 ? { title: "Market Strategist", line: "You studied the markets all year long." }
    : tasksDone >= 200 ? { title: "The Finisher", line: `${tasksDone} things done. You close loops.` }
    : longest >= 14 ? { title: "Streak Master", line: `A ${longest}-day streak. Momentum is real.` }
    : tasksDone > 0 ? { title: "The Builder", line: "Brick by brick, the year came together." }
    : { title: "Fresh Chapter", line: "Your story with Jarvis starts now." };
  return {
    year, from, to, persona, tasksDone, xp: w.xp, activeDays, elapsedDays: elapsed, days, months, bestMonth, bestDay, longestStreak: longest, currentStreak: current,
    peakHour, peakWeekday, focusMin, habits: count("habit.check"), journal: count("journal.save"), training: count("training.log") + count("coach.session"),
    goals: count("goal.create"), notes: count("note.create") + count("capture"), spend: Math.round(exp.reduce((a, x) => a + x.amount, 0)), topCategories, portfolioPct,
    trades: count("paper.buy") + count("paper.sell"), automations: count("routine.run") + count("alert.fired") + count("market.recap"), winsCount: wins.length, wins: wins.slice(-10).reverse(),
  };
}

export type YearWrapped = ReturnType<typeof yearWrapped>;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export function yearLines(y: YearWrapped): string[] {
  const hr = (h?: number) => (h === undefined ? "–" : `${h % 12 || 12} ${h < 12 ? "am" : "pm"}`);
  return [
    `🎆 ${y.year} Rewind (through ${y.to}): **${y.persona.title}**: ${y.persona.line}`,
    `✅ ${y.tasksDone} tasks done · ⚡ ${y.xp} XP · ${y.activeDays}/${y.elapsedDays} active days · longest streak ${y.longestStreak} days`,
    `🏆 Best month ${y.bestMonth && y.bestMonth.xp ? MONTHS[y.bestMonth.month - 1] : "–"} · best day ${y.bestDay && y.bestDay.xp ? y.bestDay.day : "–"} · peak hour ${hr(y.peakHour)}`,
    `🎯 ${Math.round(y.focusMin / 60)} h focus · ${y.habits} habit check-ins · ${y.journal} journal entries · ${y.training} training sessions`,
    `💵 Spent $${y.spend}${y.topCategories.length ? ` (top: ${y.topCategories.map((c) => `${c.name} $${c.amount}`).join(", ")})` : ""}${y.portfolioPct !== undefined ? ` · practice portfolio ${y.portfolioPct >= 0 ? "+" : ""}${y.portfolioPct}%` : ""}`,
    `🤖 Jarvis handled ${y.automations} things on autopilot · ${y.winsCount} wins logged`,
  ];
}
