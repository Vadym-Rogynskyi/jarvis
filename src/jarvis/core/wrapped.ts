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
