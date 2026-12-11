import { DateTime } from "luxon";
import { daysBetween, relativeDay } from "./dates";
import { rankTasks } from "./priority";
import { countdownLines, describeRepeat, habitStreak, isScheduled, type MoneySummary } from "./life";
import type {
  Bill,
  BriefingSectionId,
  CalendarEvent,
  Commitment,
  Countdown,
  Habit,
  MailItem,
  Weather,
  MarketQuote,
  NewsItem,
  Preferences,
  Project,
  Task,
} from "../memory/schemas";
import type { SourceStatus } from "../integrations/types";

export interface BriefingInput {
  now: DateTime;
  /** The day being briefed (YYYY-MM-DD). Usually today. */
  date: string;
  prefs: Preferences;
  tasks: Task[];
  commitments: Commitment[];
  projects: Project[];
  events: CalendarEvent[];
  mail: MailItem[];
  bills: Bill[];
  news: NewsItem[];
  quotes: MarketQuote[];
  yesterdayLog: string[];
  completedYesterday: number;
  sources: SourceStatus[];
  weather?: Weather;
  habits?: Habit[];
  money?: MoneySummary;
  countdowns?: Countdown[];
  focusYesterdayMin?: number;
  tech?: NewsItem[];
  /** Extra dated items: Canvas assignments, application deadlines. */
  extraDeadlines?: { day: string; text: string; meta?: string }[];
}

export type Tone = "warn" | "ok" | "muted" | "plain";
export interface BriefingLine {
  text: string;
  meta?: string;
  tone?: Tone;
  /** Id of the vault record, so you can act on it (`jarvis done t_k3f`). */
  ref?: string;
}
export interface BriefingSection {
  id: BriefingSectionId;
  title: string;
  lines: BriefingLine[];
  empty: string;
}
export interface Briefing {
  date: string;
  generatedAt: string;
  greeting: string;
  headline: string;
  sections: BriefingSection[];
  sources: SourceStatus[];
}

const TITLES: Record<BriefingSectionId, string> = {
  weather: "Weather",
  habits: "Habits today",
  money: "Money this month",
  countdowns: "Countdowns",
  schedule: "Schedule",
  priorities: "Top priorities",
  deadlines: "Deadlines (next {h} days)",
  commitments: "You promised",
  inbox: "Needs a reply",
  bills: "Bills",
  projects: "Projects",
  markets: "Markets",
  news: "News",
  tech: "AI & Tech",
  yesterday: "Yesterday",
};

function hm(iso: string, zone: string): string {
  return DateTime.fromISO(iso).setZone(zone).toFormat("HH:mm");
}

function fmtMinutes(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h && m ? `${h}h${m}m` : h ? `${h}h` : `${m}m`;
}

/** Gaps of at least `minMin` minutes inside the workday, after `now` when briefing today. */
export function freeBlocks(events: CalendarEvent[], date: string, input: Pick<BriefingInput, "now" | "prefs">): { start: DateTime; end: DateTime }[] {
  const zone = input.prefs.timezone;
  const dayStart = DateTime.fromISO(`${date}T${input.prefs.workday.start}`, { zone });
  const dayEnd = DateTime.fromISO(`${date}T${input.prefs.workday.end}`, { zone });
  let cursor = dayStart;
  if (input.now.toISODate() === date && input.now > cursor) {
    const n = input.now.setZone(zone);
    cursor = n.startOf("hour").plus({ minutes: Math.ceil(n.minute / 15) * 15 });
  }
  const busy = events
    .filter((e) => !e.allDay)
    .map((e) => ({ s: DateTime.fromISO(e.start).setZone(zone), e: DateTime.fromISO(e.end).setZone(zone) }))
    .sort((a, b) => a.s.toMillis() - b.s.toMillis());
  const out: { start: DateTime; end: DateTime }[] = [];
  const push = (s: DateTime, e: DateTime) => {
    if (e.diff(s, "minutes").minutes >= input.prefs.briefing.minFreeBlockMin) out.push({ start: s, end: e });
  };
  for (const b of busy) {
    if (b.e <= cursor) continue;
    if (b.s >= dayEnd) break;
    if (b.s > cursor) push(cursor, b.s < dayEnd ? b.s : dayEnd);
    if (b.e > cursor) cursor = b.e;
  }
  if (cursor < dayEnd) push(cursor, dayEnd);
  return out;
}

export function composeBriefing(input: BriefingInput): Briefing {
  const { prefs, date } = input;
  const zone = prefs.timezone;
  const horizon = prefs.briefing.horizonDays;
  const within = (day: string) => daysBetween(date, day) <= horizon;
  const statusOf = (p: SourceStatus["provides"]) => input.sources.find((s) => s.provides === p);
  const notConnected = (p: SourceStatus["provides"], fallback: string) => {
    const s = statusOf(p);
    return s && s.state === "not_configured" ? `${s.name} not connected yet. ${s.detail ?? ""}`.trim() : fallback;
  };

  const sections = new Map<BriefingSectionId, BriefingSection>();
  const add = (id: BriefingSectionId, lines: BriefingLine[], empty: string) =>
    sections.set(id, { id, title: TITLES[id].replace("{h}", String(horizon)), lines, empty });

  // Schedule + free blocks
  const todays = input.events
    .filter((e) => DateTime.fromISO(e.start).setZone(zone).toISODate() === date || (e.allDay && e.start.startsWith(date)))
    .sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  const sched: BriefingLine[] = todays.map((e) => ({
    text: e.allDay ? `All day  ${e.title}` : `${hm(e.start, zone)}–${hm(e.end, zone)}  ${e.title}`,
    meta: e.location,
  }));
  const blocks = freeBlocks(todays, date, input);
  if (blocks.length) {
    sched.push({
      text: `Free for focus: ${blocks.map((b) => `${b.start.toFormat("HH:mm")}–${b.end.toFormat("HH:mm")} (${fmtMinutes(Math.round(b.end.diff(b.start, "minutes").minutes))})`).join(", ")}`,
      tone: "muted",
    });
  }
  add("schedule", sched, notConnected("calendar", "Nothing on the calendar."));

  // Priorities
  const ranked = rankTasks(input.tasks, date, input.projects);
  const top = ranked.slice(0, prefs.briefing.topN);
  add(
    "priorities",
    top.map((r) => ({
      text: r.item.title + (r.item.dueTime ? ` (${r.item.dueTime})` : ""),
      meta: [r.reasons.join(", "), r.item.project ? `+${r.item.project}` : "", r.item.repeat ? `↻ ${describeRepeat(r.item.repeat)}` : ""].filter(Boolean).join(" · ") || undefined,
      tone: r.reasons.some((x) => x.startsWith("overdue")) ? "warn" : "plain",
      ref: r.item.id,
    })),
    "No open tasks. Capture one with `jarvis capture \"...\"`.",
  );

  // Deadlines: dated tasks + project deadlines within the horizon
  const dated: { day: string; line: BriefingLine }[] = [];
  for (const r of ranked) {
    const t = r.item;
    if (t.due && within(t.due)) {
      dated.push({ day: t.due, line: { text: `${relativeDay(t.due, date)}  ${t.title}`, meta: t.project ? `+${t.project}` : undefined, tone: t.due < date ? "warn" : "plain", ref: t.id } });
    }
  }
  for (const p of input.projects) {
    if (p.status === "active" && p.deadline && within(p.deadline)) {
      dated.push({ day: p.deadline, line: { text: `${relativeDay(p.deadline, date)}  ${p.name} (project deadline)`, tone: p.deadline < date ? "warn" : "plain", ref: p.slug } });
    }
  }
  const titles = dated.map((d) => d.line.text.toLowerCase());
  for (const x of input.extraDeadlines ?? []) {
    if (!within(x.day) || titles.some((t) => t.includes(x.text.toLowerCase().slice(0, 18)))) continue;
    dated.push({ day: x.day, line: { text: `${relativeDay(x.day, date)}  ${x.text}`, meta: x.meta, tone: x.day < date ? "warn" : "plain" } });
  }
  dated.sort((a, b) => a.day.localeCompare(b.day));
  add("deadlines", dated.map((d) => d.line), "Nothing due soon.");

  // Commitments
  const owed = input.commitments
    .filter((c) => c.status === "open")
    .sort((a, b) => (a.due ?? "9999").localeCompare(b.due ?? "9999"));
  add(
    "commitments",
    owed.map((c) => ({
      text: `${c.to ? `To ${c.to}: ` : ""}${c.text}`,
      meta: c.due ? relativeDay(c.due, date) : undefined,
      tone: c.due && c.due < date ? "warn" : "plain",
      ref: c.id,
    })),
    "No open promises.",
  );

  // Inbox
  add(
    "inbox",
    input.mail.filter((m) => m.needsReply).map((m) => ({ text: `${m.from}: ${m.subject}`, meta: m.snippet })),
    notConnected("mail", "Inbox zero for replies."),
  );

  // Bills
  const bills = input.bills.filter((b) => b.status === "due" && within(b.due)).sort((a, b) => a.due.localeCompare(b.due));
  add(
    "bills",
    bills.map((b) => ({
      text: `${b.currency === "USD" ? "$" : `${b.currency} `}${b.amount.toFixed(2)}  ${b.payee}`,
      meta: relativeDay(b.due, date),
      tone: b.due <= date ? "warn" : "plain",
    })),
    notConnected("mail", "No bills due soon."),
  );

  // Projects: approaching deadlines or gone quiet
  const projLines: BriefingLine[] = [];
  for (const p of input.projects.filter((x) => x.status === "active")) {
    const open = input.tasks.filter((t) => t.project === p.slug && t.status === "open").length;
    const quiet = -daysBetween(date, DateTime.fromISO(p.lastActivityAt).setZone(zone).toISODate() as string);
    const bits: string[] = [`${open} open task${open === 1 ? "" : "s"}`];
    let tone: Tone = "plain";
    if (p.deadline) bits.push(`deadline ${relativeDay(p.deadline, date)}`);
    if (quiet >= prefs.briefing.staleProjectDays) {
      bits.push(`quiet for ${quiet} days`);
      tone = "warn";
    }
    if (open === 0 && !p.deadline) bits.push("no next step");
    projLines.push({ text: p.name, meta: bits.join(" · "), tone, ref: p.slug });
  }
  add("projects", projLines, "No active projects. Add one with `jarvis project add \"Name\"`.");

  // Markets + news
  add(
    "markets",
    input.quotes.map((q) => ({
      text: `${q.symbol.padEnd(5)} ${q.price.toFixed(2)}  ${q.changePct >= 0 ? "+" : ""}${q.changePct.toFixed(2)}%`,
      tone: q.changePct >= 0 ? "ok" : "warn",
    })),
    notConnected("news", prefs.watchlist.tickers.length ? "Live quotes arrive with the markets connector." : "Add tickers: `jarvis watch add AAPL WMT`."),
  );
  add(
    "news",
    input.news.slice(0, 5).map((n) => ({ text: n.title, meta: n.outlet })),
    notConnected("news", "No headlines."),
  );

  // Weather
  const w = input.weather;
  const wl: BriefingLine[] = [];
  if (w) {
    const today = w.days.find((d) => d.day === date) ?? w.days[0];
    wl.push({ text: `${weatherWord(w.current.code)}, ${Math.round(w.current.temp)}°${w.unit} now`, meta: w.place });
    if (today) wl.push({ text: `High ${Math.round(today.max)}° · low ${Math.round(today.min)}°${today.rainPct !== undefined ? ` · ${today.rainPct}% rain` : ""}`, tone: (today.rainPct ?? 0) >= 50 ? "warn" : "plain" });
    const tmr = w.days.find((d) => d.day > date);
    if (tmr) wl.push({ text: `Tomorrow: ${weatherWord(tmr.code).toLowerCase()}, ${Math.round(tmr.max)}°/${Math.round(tmr.min)}°${tmr.rainPct !== undefined ? `, ${tmr.rainPct}% rain` : ""}`, tone: "muted" });
    if ((today?.rainPct ?? 0) >= 50) wl.push({ text: "Bring an umbrella; outdoor practice may move.", tone: "warn" });
  }
  add("weather", wl, prefs.location ? "Weather unavailable right now." : 'Set your city: jarvis location "Hickory, NC"');

  // Habits
  const habits = (input.habits ?? []).filter((h) => !h.archived && isScheduled(h, date));
  add(
    "habits",
    habits.map((h) => {
      const done = h.log.includes(date);
      const streak = habitStreak(h, date);
      return { text: `${done ? "✓" : "○"} ${h.name}`, meta: streak ? `${streak}-day streak` : undefined, tone: done ? "ok" : "plain", ref: h.id };
    }),
    'No habits yet. Try: jarvis habit add "Gym" --days "mon wed fri"',
  );

  // Money
  const m = input.money;
  const ml: BriefingLine[] = [];
  if (m && (m.total > 0 || m.budget)) {
    const cur = prefs.money.currency === "USD" ? "$" : `${prefs.money.currency} `;
    const over = m.budget !== undefined && m.projected > m.budget;
    ml.push({ text: `${cur}${m.total.toFixed(2)} spent${m.budget ? ` of ${cur}${m.budget.toFixed(0)}` : ""}`, meta: m.byCategory.slice(0, 3).map((c) => `${c.category} ${cur}${c.total.toFixed(0)}`).join(" · ") || undefined, tone: over ? "warn" : "plain" });
    if (m.budget) ml.push({ text: over ? `On pace for ${cur}${m.projected.toFixed(0)}: slow down a bit` : `On pace for ${cur}${m.projected.toFixed(0)}: within budget`, tone: over ? "warn" : "ok" });
  }
  add("money", ml, 'Log spending fast: jarvis c "$12 lunch"');

  // Countdowns
  add(
    "countdowns",
    countdownLines(input.countdowns ?? [], date)
      .slice(0, 5)
      .map((c) => ({ text: c.days === 0 ? `Today: ${c.title}` : `${c.days} day${c.days === 1 ? "" : "s"} until ${c.title}`, meta: c.day, ref: c.id })),
    'Add one: jarvis countdown add "Graduation" --on 2027-12-12',
  );

  add(
    "tech",
    (input.tech ?? []).slice(0, 5).map((n) => ({ text: n.title, meta: [n.outlet, n.points ? `${n.points} pts` : ""].filter(Boolean).join(" · ") })),
    "No AI & tech headlines right now.",
  );

  // Yesterday
  const y: BriefingLine[] = input.yesterdayLog.slice(-5).map((l) => ({ text: l, tone: "muted" }));
  if (input.focusYesterdayMin) y.unshift({ text: `Focused for ${fmtMinutes(Math.round(input.focusYesterdayMin))}.`, tone: "ok" });
  if (input.completedYesterday) y.unshift({ text: `Finished ${input.completedYesterday} task${input.completedYesterday === 1 ? "" : "s"}.`, tone: "ok" });
  add("yesterday", y, "Nothing logged yesterday.");

  const overdue = ranked.filter((r) => r.item.due && r.item.due < date).length;
  const dueToday = ranked.filter((r) => r.item.due === date).length;
  const parts = [
    `${todays.length} event${todays.length === 1 ? "" : "s"}`,
    `${dueToday} due today`,
    overdue ? `${overdue} overdue` : "",
    bills.length ? `${bills.length} bill${bills.length === 1 ? "" : "s"} this week` : "",
    owed.length ? `${owed.length} promise${owed.length === 1 ? "" : "s"} open` : "",
  ].filter(Boolean);

  const hour = input.now.setZone(zone).hour;
  const part = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
  const weekday = DateTime.fromISO(date, { zone }).toFormat("cccc, LLLL d");

  return {
    date,
    generatedAt: input.now.toISO() as string,
    greeting: `${part}, ${prefs.name}. ${weekday}.`,
    headline: parts.join(" · "),
    sections: prefs.briefing.sections.map((id) => sections.get(id)).filter((s): s is BriefingSection => Boolean(s)),
    sources: input.sources,
  };
}

/** WMO weather codes (Open-Meteo) to words. */
export function weatherWord(code: number): string {
  if (code === 0) return "Clear";
  if (code <= 2) return "Partly cloudy";
  if (code === 3) return "Cloudy";
  if (code === 45 || code === 48) return "Fog";
  if (code >= 51 && code <= 57) return "Drizzle";
  if (code >= 61 && code <= 67) return "Rain";
  if (code >= 71 && code <= 77) return "Snow";
  if (code >= 80 && code <= 82) return "Showers";
  if (code === 85 || code === 86) return "Snow showers";
  if (code >= 95) return "Thunderstorms";
  return "Mixed";
}

export interface Styler {
  bold(s: string): string;
  dim(s: string): string;
  warn(s: string): string;
  ok(s: string): string;
  accent(s: string): string;
}
export const plainStyler: Styler = { bold: (s) => s, dim: (s) => s, warn: (s) => s, ok: (s) => s, accent: (s) => s };

export function renderBriefingText(b: Briefing, st: Styler = plainStyler): string {
  const out: string[] = [st.bold(b.greeting), st.dim(b.headline), ""];
  for (const s of b.sections) {
    out.push(st.accent(st.bold(s.title)));
    if (!s.lines.length) out.push(`  ${st.dim(s.empty)}`);
    for (const l of s.lines) {
      const paint = l.tone === "warn" ? st.warn : l.tone === "ok" ? st.ok : l.tone === "muted" ? st.dim : (x: string) => x;
      const meta = [l.meta, l.ref].filter(Boolean).join(" · ");
      out.push(`  • ${paint(l.text)}${meta ? st.dim(`  ${meta}`) : ""}`);
    }
    out.push("");
  }
  const offline = b.sources.filter((s) => s.state !== "connected");
  if (offline.length) out.push(st.dim(`Sources: ${b.sources.map((s) => `${s.name} [${s.state}]`).join(", ")}`));
  return out.join("\n").replace(/\n*$/, "\n");
}

export function renderBriefingMarkdown(b: Briefing): string {
  const out: string[] = [`_${b.headline}_`, ""];
  for (const s of b.sections) {
    out.push(`### ${s.title}`);
    if (!s.lines.length) out.push(`- _${s.empty}_`);
    for (const l of s.lines) out.push(`- ${l.text}${l.meta ? ` — ${l.meta}` : ""}${l.ref ? ` \`${l.ref}\`` : ""}`);
    out.push("");
  }
  out.push(`_Generated ${b.generatedAt}_`);
  return out.join("\n");
}
