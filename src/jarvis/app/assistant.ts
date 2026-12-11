import fs from "node:fs";
import { DateTime } from "luxon";
import { Vault, newId } from "../memory/vault";
import { makeClock, isoDay, type Clock } from "../core/dates";
import { parseCapture, slugify, type ParsedCapture } from "../core/capture";
import { composeBriefing, renderBriefingMarkdown, type Briefing } from "../core/briefing";
import { fixtureSources, liveSources } from "../integrations/sources";
import { geocode } from "../integrations/web";
import { calendarCreateExecutor, GoogleClient, googleConfig, loadTokens } from "../integrations/google";
import { dayScore, planDay, scoreTrend, type PlanBlock } from "../core/productivity";
import {
  focusMinutes,
  guessCategory,
  habitStreak,
  isScheduled,
  moneySummary,
  nextOccurrence,
  parseHabitSchedule,
  renderReviewMarkdown,
  weeklyReview,
  type MoneySummary,
  type WeeklyReview,
} from "../core/life";
import type { SourceStatus, Sources } from "../integrations/types";
import {
  ExecutorRegistry,
  runAction,
  type Action,
  type ActionContext,
  type ActionResult,
} from "../safety/actions";
import type { Commitment, Countdown, Expense, Habit, Note, PendingAction, Preferences, Project, Task } from "../memory/schemas";

export interface AssistantOptions {
  vault: Vault;
  mode: "live" | "dry-run";
  fixtures?: boolean;
  /** Fixed "now" (ISO) for reproducible runs. */
  now?: string;
  interactive: boolean;
  confirm(question: string): Promise<boolean>;
  show(text: string): void;
  sources?: Sources;
  executors?: ExecutorRegistry;
  /** Environment for connectors (JARVIS_OFFLINE, keys). Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
}

/**
 * The assistant core used by every interface (CLI today; chat, voice and the
 * web app later). It owns the vault, the clock, the sources and the action
 * pipeline, and exposes high-level operations. No terminal code in here.
 */
export class Assistant {
  readonly vault: Vault;
  readonly prefs: Preferences;
  readonly clock: Clock;
  readonly sources: Sources;
  readonly executors: ExecutorRegistry;
  readonly actx: ActionContext;
  readonly mode: "live" | "dry-run";

  constructor(private opts: AssistantOptions) {
    this.vault = opts.vault;
    this.vault.requireInit();
    this.prefs = this.vault.preferences();
    this.mode = opts.mode;
    this.clock = makeClock(this.prefs.timezone, opts.now);
    this.sources = opts.sources ?? (opts.fixtures ? fixtureSources(this.clock.now()) : liveSources(this.vault, this.prefs, opts.env ?? process.env));
    this.executors = opts.executors ?? defaultExecutors(this.vault, Boolean(opts.fixtures), opts.env ?? process.env);
    this.actx = {
      mode: opts.mode,
      interactive: opts.interactive,
      confirm: opts.confirm,
      show: opts.show,
      audit: (e) => this.vault.appendAudit({ id: newId("a"), at: this.nowIso(), ...e }),
      enqueue: (a) => this.enqueue(a),
    };
  }

  now(): DateTime {
    return this.clock.now();
  }
  nowIso(): string {
    return this.now().toISO() as string;
  }
  today(): string {
    return isoDay(this.now());
  }

  run<R>(action: Action<R>): Promise<ActionResult<R>> {
    return runAction(action, this.actx);
  }

  private dailyHeading(date: string): string {
    return `${date} (${DateTime.fromISO(date).toFormat("cccc")})`;
  }

  // ------------------------------------------------------------------ capture

  parse(raw: string): ParsedCapture {
    return parseCapture(raw, this.now(), this.vault.list("projects").map((p) => p.slug));
  }

  /** Parse a line, store it in the right place, keep the raw text, and note it in today's log. */
  async capture(raw: string, source = "capture"): Promise<{ parsed: ParsedCapture; id?: string; result: ActionResult; createdProject?: string }> {
    const parsed = this.parse(raw);
    const at = this.nowIso();
    const today = this.today();
    const projects = this.vault.list("projects");
    const needsProject = parsed.project && !projects.some((p) => p.slug === parsed.project) ? parsed.project : undefined;
    let id: string | undefined;

    const action: Action = {
      kind: `${parsed.kind === "idea" ? "note" : parsed.kind}.create`,
      risk: "local_write",
      summary: `save ${parsed.kind}: "${parsed.text}"`,
      payload: parsed,
      apply: () => {
        if (needsProject) this.vault.upsert("projects", newProject(needsProject, needsProject, at));
        switch (parsed.kind) {
          case "expense": {
            const e: Expense = {
              id: newId("x"), createdAt: at, updatedAt: at, source, day: today, amount: parsed.amount!, currency: this.prefs.money.currency,
              category: parsed.category ?? "other", note: parsed.text,
            };
            this.vault.upsert("expenses", e);
            id = e.id;
            break;
          }
          case "task": {
            const t: Task = {
              id: newId("t"), createdAt: at, updatedAt: at, source, title: parsed.text, status: "open",
              priority: parsed.priority, project: parsed.project, tags: parsed.tags, people: parsed.people,
              due: parsed.due, dueTime: parsed.dueTime, estimateMin: parsed.estimateMin, repeat: parsed.repeat,
            };
            this.vault.upsert("tasks", t);
            id = t.id;
            break;
          }
          case "note":
          case "idea": {
            const n: Note = { id: newId("n"), createdAt: at, updatedAt: at, source, kind: parsed.kind, text: parsed.text, project: parsed.project, tags: parsed.tags, people: parsed.people };
            this.vault.upsert("notes", n);
            id = n.id;
            break;
          }
          case "commitment": {
            const c: Commitment = { id: newId("c"), createdAt: at, updatedAt: at, source, text: parsed.text, to: parsed.to, due: parsed.due, status: "open", project: parsed.project, tags: parsed.tags };
            this.vault.upsert("commitments", c);
            id = c.id;
            break;
          }
          case "log":
            break;
        }
        if (parsed.project) this.touchProject(parsed.project, at);
        this.vault.appendCapture({ id: newId("cap"), at, raw, classifiedAs: parsed.kind, refId: id });
        const time = this.now().toFormat("HH:mm");
        const label = parsed.kind === "expense" ? `$${parsed.amount!.toFixed(2)} ${parsed.text}` : parsed.text;
        const line = parsed.kind === "log" ? `${time} ${parsed.text}` : `${time} [${parsed.kind}] ${label}${id ? ` \`${id}\`` : ""}`;
        this.vault.appendDaily(today, this.dailyHeading(today), parsed.kind === "log" ? "Log" : "Captured", line);
        return id;
      },
    };
    const result = await this.run(action);
    return { parsed, id, result, createdProject: needsProject };
  }

  private touchProject(slug: string, at: string): void {
    const p = this.vault.list("projects").find((x) => x.slug === slug);
    if (p) this.vault.upsert("projects", { ...p, lastActivityAt: at, updatedAt: at });
  }

  // ------------------------------------------------------------------ tasks

  async completeTask(ref: string): Promise<{ task: Task; result: ActionResult; next?: Task }> {
    const task = this.vault.find("tasks", ref);
    const at = this.nowIso();
    const today = this.today();
    let next: Task | undefined;
    if (task.repeat && task.status === "open") {
      let due = nextOccurrence(task.repeat, task.due ?? today);
      for (let i = 0; due && due <= today && i < 400; i++) due = nextOccurrence(task.repeat, due);
      if (due) next = { ...task, id: newId("t"), createdAt: at, updatedAt: at, status: "open", due, snoozedUntil: undefined, completedAt: undefined };
    }
    const result = await this.run({
      kind: "task.complete",
      risk: "local_write",
      summary: `mark done: "${task.title}"${next ? ` (next: ${next.due})` : ""}`,
      payload: { id: task.id, next: next?.due },
      apply: () => {
        this.vault.upsert("tasks", { ...task, status: "done", completedAt: at, updatedAt: at });
        if (next) this.vault.upsert("tasks", next);
        if (task.project) this.touchProject(task.project, at);
        this.vault.appendDaily(today, this.dailyHeading(today), "Done", `${this.now().toFormat("HH:mm")} ${task.title} \`${task.id}\``);
      },
    });
    return { task, result, next };
  }

  async reopenTask(ref: string): Promise<ActionResult> {
    const task = this.vault.find("tasks", ref);
    return this.run({
      kind: "task.reopen",
      risk: "local_write",
      summary: `reopen: "${task.title}"`,
      payload: { id: task.id },
      apply: () => this.vault.upsert("tasks", { ...task, status: "open", completedAt: undefined, updatedAt: this.nowIso() }),
    });
  }

  async snoozeTask(ref: string, untilDay: string): Promise<{ task: Task; result: ActionResult }> {
    const task = this.vault.find("tasks", ref);
    const result = await this.run({
      kind: "task.snooze",
      risk: "local_write",
      summary: `snooze "${task.title}" until ${untilDay}`,
      payload: { id: task.id, until: untilDay },
      apply: () => this.vault.upsert("tasks", { ...task, snoozedUntil: untilDay, updatedAt: this.nowIso() }),
    });
    return { task, result };
  }

  async keepCommitment(ref: string, status: "kept" | "dropped"): Promise<{ c: Commitment; result: ActionResult }> {
    const c = this.vault.find("commitments", ref);
    const result = await this.run({
      kind: "commitment.update",
      risk: "local_write",
      summary: `${status === "kept" ? "kept" : "dropped"} promise: "${c.text}"`,
      payload: { id: c.id, status },
      apply: () => this.vault.upsert("commitments", { ...c, status, updatedAt: this.nowIso() }),
    });
    return { c, result };
  }

  async log(text: string): Promise<ActionResult> {
    const today = this.today();
    return this.run({
      kind: "log.append",
      risk: "local_write",
      summary: `log: "${text}"`,
      payload: { text },
      apply: () => this.vault.appendDaily(today, this.dailyHeading(today), "Log", `${this.now().toFormat("HH:mm")} ${text}`),
    });
  }

  // ------------------------------------------------------------------ projects

  async addProject(name: string, opts: { area?: string; deadline?: string; description?: string } = {}): Promise<{ project: Project; result: ActionResult }> {
    const slug = slugify(name);
    if (!slug) throw new Error("Project name needs at least one letter or digit.");
    if (this.vault.list("projects").some((p) => p.slug === slug)) throw new Error(`Project +${slug} already exists.`);
    const at = this.nowIso();
    const project: Project = { ...newProject(slug, name, at), ...opts };
    const result = await this.run({
      kind: "project.create",
      risk: "local_write",
      summary: `create project "${name}" (+${slug})`,
      payload: project,
      apply: () => {
        this.vault.upsert("projects", project);
        const notes = this.vault.projectNotesPath(slug);
        if (!fs.existsSync(notes)) fs.writeFileSync(notes, `# ${name}\n\n## Goal\n\n## Notes\n`, "utf8");
      },
    });
    return { project, result };
  }

  async setProjectStatus(ref: string, status: Project["status"]): Promise<ActionResult> {
    const p = this.vault.find("projects", ref);
    return this.run({
      kind: "project.update",
      risk: "local_write",
      summary: `set +${p.slug} to ${status}`,
      payload: { slug: p.slug, status },
      apply: () => this.vault.upsert("projects", { ...p, status, updatedAt: this.nowIso() }),
    });
  }

  // ------------------------------------------------------------------ habits

  async addHabit(name: string, schedule?: string): Promise<{ habit: Habit; result: ActionResult }> {
    if (!name.trim()) throw new Error("Habit needs a name.");
    const at = this.nowIso();
    const habit: Habit = { id: newId("h"), createdAt: at, updatedAt: at, source: "cli", name: name.trim(), schedule: parseHabitSchedule(schedule, this.now()), log: [], archived: false };
    const result = await this.run({ kind: "habit.create", risk: "local_write", summary: `new habit "${habit.name}" (${habit.schedule})`, payload: habit, apply: () => this.vault.upsert("habits", habit) });
    return { habit, result };
  }

  /** Mark a habit done (or undone) for a day, default today. */
  async checkHabit(ref: string, done = true, day = this.today()): Promise<{ habit: Habit; streak: number; result: ActionResult }> {
    const h = this.findHabit(ref);
    const log = new Set(h.log);
    if (done) log.add(day);
    else log.delete(day);
    const updated = { ...h, log: [...log].sort(), updatedAt: this.nowIso() };
    const result = await this.run({
      kind: done ? "habit.check" : "habit.uncheck",
      risk: "local_write",
      summary: `${done ? "did" : "undo"} "${h.name}" on ${day}`,
      payload: { id: h.id, day },
      apply: () => {
        this.vault.upsert("habits", updated);
        if (done && day === this.today()) this.vault.appendDaily(day, this.dailyHeading(day), "Done", `${this.now().toFormat("HH:mm")} habit: ${h.name}`);
      },
    });
    return { habit: updated, streak: habitStreak(updated, this.today()), result };
  }

  async archiveHabit(ref: string): Promise<ActionResult> {
    const h = this.findHabit(ref);
    return this.run({ kind: "habit.archive", risk: "local_write", summary: `archive habit "${h.name}"`, payload: { id: h.id }, apply: () => this.vault.upsert("habits", { ...h, archived: true, updatedAt: this.nowIso() }) });
  }

  /** Habits can be referred to by id or by (start of) name: `jarvis habit done gym`. */
  findHabit(ref: string): Habit {
    const all = this.vault.list("habits").filter((h) => !h.archived);
    const byName = all.filter((h) => h.name.toLowerCase().startsWith(ref.toLowerCase()));
    if (byName.length === 1) return byName[0];
    return this.vault.find("habits", ref);
  }

  // ------------------------------------------------------------------ money

  async addExpense(amount: number, note: string, category?: string, day = this.today()): Promise<{ expense: Expense; result: ActionResult }> {
    if (!(amount > 0)) throw new Error("Amount must be a positive number.");
    const at = this.nowIso();
    const expense: Expense = { id: newId("x"), createdAt: at, updatedAt: at, source: "cli", day, amount: Math.round(amount * 100) / 100, currency: this.prefs.money.currency, category: (category || guessCategory(note)).toLowerCase(), note: note || "Expense" };
    const result = await this.run({ kind: "expense.create", risk: "local_write", summary: `spent ${expense.amount} on ${expense.note} (${expense.category})`, payload: expense, apply: () => this.vault.upsert("expenses", expense) });
    return { expense, result };
  }

  async deleteExpense(ref: string): Promise<ActionResult> {
    const e = this.vault.find("expenses", ref);
    return this.run({ kind: "expense.remove", risk: "local_write", summary: `remove expense ${e.amount} ${e.note}`, payload: { id: e.id }, apply: () => this.vault.save("expenses", this.vault.list("expenses").filter((x) => x.id !== e.id)) });
  }

  async setBudget(amount: number | undefined): Promise<ActionResult> {
    const next = structuredClone(this.prefs);
    next.money.monthlyBudget = amount;
    return this.run({ kind: "prefs.budget", risk: "local_write", summary: amount ? `monthly budget ${amount}` : "remove monthly budget", payload: { amount }, apply: () => { this.vault.savePreferences(next); this.prefs.money.monthlyBudget = amount; } });
  }

  money(): MoneySummary {
    return moneySummary(this.vault.list("expenses"), this.today(), this.prefs.money.monthlyBudget);
  }

  // ------------------------------------------------------------------ focus

  async logFocus(minutes: number, taskRef?: string, label = ""): Promise<ActionResult> {
    if (!(minutes > 0)) throw new Error("Minutes must be positive.");
    const task = taskRef ? this.vault.find("tasks", taskRef) : undefined;
    const session = { id: newId("f"), at: this.nowIso(), minutes: Math.round(minutes * 10) / 10, taskId: task?.id, label: label || task?.title || "Focus" };
    const today = this.today();
    return this.run({
      kind: "focus.log",
      risk: "local_write",
      summary: `focused ${session.minutes} min on ${session.label}`,
      payload: session,
      apply: () => {
        this.vault.appendFocus(session);
        this.vault.appendDaily(today, this.dailyHeading(today), "Log", `${this.now().toFormat("HH:mm")} focus ${Math.round(session.minutes)}m: ${session.label}`);
      },
    });
  }

  focusToday(): number {
    return focusMinutes(this.vault.focusSessions(), this.today(), this.prefs.timezone);
  }

  // ------------------------------------------------------------------ countdowns

  async addCountdown(title: string, day: string): Promise<ActionResult> {
    const at = this.nowIso();
    const c: Countdown = { id: newId("d"), createdAt: at, updatedAt: at, source: "cli", title, day };
    return this.run({ kind: "countdown.create", risk: "local_write", summary: `countdown "${title}" on ${day}`, payload: c, apply: () => this.vault.upsert("countdowns", c) });
  }

  async removeCountdown(ref: string): Promise<ActionResult> {
    const c = this.vault.find("countdowns", ref);
    return this.run({ kind: "countdown.remove", risk: "local_write", summary: `remove countdown "${c.title}"`, payload: { id: c.id }, apply: () => this.vault.save("countdowns", this.vault.list("countdowns").filter((x) => x.id !== c.id)) });
  }

  async setName(name: string): Promise<ActionResult> {
    const next = structuredClone(this.prefs);
    next.name = name.trim().slice(0, 40) || next.name;
    return this.run({ kind: "prefs.name", risk: "local_write", summary: `name ${next.name}`, payload: { name: next.name }, apply: () => { this.vault.savePreferences(next); this.prefs.name = next.name; } });
  }

  // ------------------------------------------------------------------ location

  async setLocation(place: string): Promise<{ name: string; result: ActionResult }> {
    const loc = await geocode(place, this.opts.env ?? process.env);
    const next = structuredClone(this.prefs);
    next.location = loc;
    const result = await this.run({ kind: "prefs.location", risk: "local_write", summary: `location ${loc.name}`, payload: loc, apply: () => { this.vault.savePreferences(next); this.prefs.location = loc; } });
    return { name: loc.name, result };
  }

  // ------------------------------------------------------------------ review + wrap-up

  review(weeksAgo = 0): WeeklyReview {
    return weeklyReview({
      today: this.today(),
      zone: this.prefs.timezone,
      tasks: this.vault.list("tasks"),
      commitments: this.vault.list("commitments"),
      habits: this.vault.list("habits"),
      focus: this.vault.focusSessions(),
      expenses: this.vault.list("expenses"),
      projects: this.vault.list("projects"),
      weeksAgo,
    });
  }

  async saveReview(r: WeeklyReview): Promise<{ file: string; result: ActionResult }> {
    const week = DateTime.fromISO(r.weekStart).toFormat("kkkk-'W'WW");
    const rel = `reviews/${week}.md`;
    const result = await this.run({
      kind: "review.save",
      risk: "local_write",
      summary: `save weekly review to ${rel}`,
      payload: { week },
      apply: () => {
        fs.mkdirSync(this.vault.file("reviews"), { recursive: true });
        fs.writeFileSync(this.vault.file(rel), renderReviewMarkdown(r, this.prefs.money.currency === "USD" ? "$" : `${this.prefs.money.currency} `), "utf8");
      },
    });
    return { file: this.vault.file(rel), result };
  }

  /** End-of-day summary; with roll=true, unfinished work due today or earlier moves to tomorrow. */
  async wrapUp(roll = false): Promise<{ done: Task[]; focusMin: number; habits: { name: string; done: boolean }[]; spent: number; leftover: Task[]; rolledTo?: string; result?: ActionResult }> {
    const today = this.today();
    const tomorrow = DateTime.fromISO(today).plus({ days: 1 }).toISODate() as string;
    const tasks = this.vault.list("tasks");
    const done = tasks.filter((t) => t.completedAt && DateTime.fromISO(t.completedAt).setZone(this.prefs.timezone).toISODate() === today);
    const leftover = tasks.filter((t) => t.status === "open" && t.due && t.due <= today && (!t.snoozedUntil || t.snoozedUntil <= today));
    const habits = this.vault.list("habits").filter((h) => !h.archived && isScheduled(h, today)).map((h) => ({ name: h.name, done: h.log.includes(today) }));
    const spent = this.money().today;
    let result: ActionResult | undefined;
    if (roll && leftover.length) {
      result = await this.run({
        kind: "task.roll",
        risk: "local_write",
        summary: `move ${leftover.length} unfinished task(s) to ${tomorrow}`,
        payload: { ids: leftover.map((t) => t.id), to: tomorrow },
        apply: () => {
          const ids = new Set(leftover.map((t) => t.id));
          this.vault.save("tasks", this.vault.list("tasks").map((t) => (ids.has(t.id) ? { ...t, due: tomorrow, updatedAt: this.nowIso() } : t)));
        },
      });
    }
    return { done, focusMin: this.focusToday(), habits, spent, leftover, rolledTo: roll && leftover.length ? tomorrow : undefined, result };
  }

  // ------------------------------------------------------------------ productivity

  productivity(days = 7) {
    const base = {
      zone: this.prefs.timezone,
      tasks: this.vault.list("tasks"),
      focus: this.vault.focusSessions(),
      habits: this.vault.list("habits"),
      commitments: this.vault.list("commitments"),
      focusGoalMin: this.prefs.focus.dailyGoalMin,
    };
    const trend = scoreTrend({ ...base, today: this.today(), days });
    return { today: dayScore({ ...base, day: this.today() }), trend, average: Math.round(trend.reduce((a, d) => a + d.score, 0) / trend.length) };
  }

  async plan(day = this.today()) {
    const z = this.prefs.timezone;
    const d = DateTime.fromISO(day, { zone: z });
    const events = await this.sources.calendar.listEvents(d.toISO() as string, d.plus({ days: 1 }).toISO() as string);
    return planDay({ now: this.now(), day, prefs: this.prefs, tasks: this.vault.list("tasks"), projects: this.vault.list("projects"), events });
  }

  /**
   * Put planned blocks on a calendar. "local" writes to calendar.json (L1).
   * "google" proposes one Google Calendar event per block (L2): confirmed in a terminal, or queued for approval in the app.
   */
  async applyPlan(blocks: PlanBlock[], target: "local" | "google"): Promise<ActionResult[]> {
    const out: ActionResult[] = [];
    for (const b of blocks) {
      if (target === "local") {
        const s = DateTime.fromISO(b.start).setZone(this.prefs.timezone);
        out.push(await this.addLocalEvent(`▶ ${b.title}`, s.toISODate() as string, s.toFormat("HH:mm"), b.minutes));
      } else {
        const s = DateTime.fromISO(b.start).setZone(this.prefs.timezone);
        out.push(
          await this.propose(
            "calendar.create",
            `add "${b.title}" to Google Calendar ${s.toFormat("ccc HH:mm")}–${DateTime.fromISO(b.end).setZone(this.prefs.timezone).toFormat("HH:mm")}`,
            { title: b.title, start: b.start, end: b.end, timeZone: this.prefs.timezone, description: `Planned by Jarvis · ${b.why}` },
            `  Calendar: Google (primary)\n  Title:    ${b.title}\n  When:     ${s.toFormat("cccc LLL d, HH:mm")} (${b.minutes} min)\n  Color:    red (to do) · no reminders`,
          ),
        );
      }
    }
    return out;
  }

  googleStatus(): { configured: boolean; connected: boolean; email?: string } {
    const cfg = googleConfig(this.opts.env ?? process.env);
    const t = loadTokens(this.vault);
    return { configured: Boolean(cfg), connected: Boolean(t), email: t?.email };
  }

  // ------------------------------------------------------------------ local calendar

  /** Add an event to calendar.json (your own local calendar; Google comes in Phase 2). */
  async addLocalEvent(title: string, day: string, time: string | undefined, durationMin: number, location?: string): Promise<ActionResult> {
    const zone = this.prefs.timezone;
    const allDay = !time;
    const start = DateTime.fromISO(`${day}T${time ?? "00:00"}`, { zone });
    if (!start.isValid) throw new Error(`Invalid date/time: ${day} ${time ?? ""}`);
    const end = allDay ? start.plus({ days: 1 }) : start.plus({ minutes: durationMin });
    const ev = { id: newId("e"), title, start: start.toISO() as string, end: end.toISO() as string, allDay, location, source: "vault" };
    return this.run({
      kind: "calendar.local.add",
      risk: "local_write",
      summary: `add to local calendar: ${title} ${day}${time ? ` ${time}` : " (all day)"}`,
      payload: ev,
      apply: () => this.vault.upsert("calendar", ev),
    });
  }

  // ------------------------------------------------------------------ watchlist

  async updateWatchlist(add: { tickers?: string[]; topics?: string[] }, remove = false): Promise<ActionResult> {
    const next = structuredClone(this.prefs);
    const edit = (list: string[], items: string[] = []) => {
      const set = new Set(list);
      for (const i of items) {
        if (remove) set.delete(i);
        else set.add(i);
      }
      return [...set];
    };
    next.watchlist.tickers = edit(next.watchlist.tickers, add.tickers?.map((t) => t.toUpperCase()));
    next.watchlist.topics = edit(next.watchlist.topics, add.topics?.map((t) => t.toLowerCase()));
    return this.run({
      kind: "watch.update",
      risk: "local_write",
      summary: `${remove ? "remove from" : "add to"} watchlist: ${[...(add.tickers ?? []), ...(add.topics ?? [])].join(", ")}`,
      payload: next.watchlist,
      apply: () => {
        this.vault.savePreferences(next);
        Object.assign(this.prefs.watchlist, next.watchlist);
      },
    });
  }

  // ------------------------------------------------------------------ briefing

  sourceStatuses(): SourceStatus[] {
    return [this.sources.weather.status(), this.sources.calendar.status(), this.sources.mail.status(), this.sources.news.status(), this.sources.tech.status()];
  }

  async briefing(date = this.today()): Promise<Briefing> {
    const zone = this.prefs.timezone;
    const day = DateTime.fromISO(date, { zone });
    const yesterday = isoDay(day.minus({ days: 1 }));
    const tasks = this.vault.list("tasks");
    const [events, mail, bills, news, quotes, weather, tech] = await Promise.all([
      this.sources.calendar.listEvents(day.toISO() as string, day.plus({ days: 1 }).toISO() as string),
      this.sources.mail.needsReply(),
      this.sources.mail.bills(),
      this.sources.news.headlines(this.prefs.watchlist.topics),
      this.sources.news.quotes(this.prefs.watchlist.tickers),
      this.sources.weather.forecast().catch(() => undefined),
      this.sources.tech.headlines().catch(() => []),
    ]);
    return composeBriefing({
      now: this.now(),
      date,
      prefs: this.prefs,
      tasks,
      commitments: this.vault.list("commitments"),
      projects: this.vault.list("projects"),
      events,
      mail,
      bills,
      news,
      quotes,
      yesterdayLog: this.vault.dailySection(yesterday, "Log"),
      completedYesterday: tasks.filter((t) => t.completedAt && DateTime.fromISO(t.completedAt).setZone(zone).toISODate() === yesterday).length,
      sources: this.sourceStatuses(),
      weather,
      habits: this.vault.list("habits"),
      money: moneySummary(this.vault.list("expenses"), date, this.prefs.money.monthlyBudget),
      countdowns: this.vault.list("countdowns"),
      focusYesterdayMin: focusMinutes(this.vault.focusSessions(), yesterday, zone),
      tech,
    });
  }

  async saveBriefing(b: Briefing): Promise<ActionResult> {
    return this.run({
      kind: "briefing.save",
      risk: "local_write",
      summary: `save briefing to daily/${b.date}.md`,
      payload: { date: b.date },
      apply: () => this.vault.replaceDailySection(b.date, this.dailyHeading(b.date), "Briefing", renderBriefingMarkdown(b)),
    });
  }

  // ------------------------------------------------------------------ approvals

  private enqueue(a: Action): string {
    const at = this.nowIso();
    const p: PendingAction = {
      id: newId("p"), createdAt: at, updatedAt: at, kind: a.kind, risk: a.risk, irreversible: Boolean(a.irreversible),
      summary: a.summary, preview: a.preview, payload: a.payload, status: "pending",
    };
    this.vault.upsert("pending", p);
    return p.id;
  }

  /** Propose an external action: runs now with confirmation, or is queued when nobody is there to confirm. */
  async propose(kind: string, summary: string, payload: unknown, preview?: string): Promise<ActionResult> {
    const exec = this.executors.get(kind);
    return this.run({
      kind,
      risk: "external",
      summary,
      payload,
      preview,
      apply: () => {
        if (!exec) throw new Error(`No connector can perform "${kind}" yet.`);
        return exec(payload);
      },
    });
  }

  async approve(ref: string): Promise<{ pending: PendingAction; result: ActionResult }> {
    const pending = this.vault.find("pending", ref);
    if (pending.status !== "pending") throw new Error(`${pending.id} is already ${pending.status}.`);
    const exec = this.executors.get(pending.kind);
    if (!exec) throw new Error(`No connector can perform "${pending.kind}" yet (connectors arrive in Phase 2).`);
    if (!this.opts.interactive) throw new Error("Approvals need a person at the keyboard. Run `jarvis approve` in a terminal.");
    const result = await this.run({
      kind: pending.kind,
      risk: "external",
      irreversible: pending.irreversible,
      summary: pending.summary,
      payload: pending.payload,
      preview: pending.preview,
      apply: () => exec(pending.payload),
    });
    if (result.outcome === "applied" || result.outcome === "failed") {
      this.vault.upsert("pending", { ...pending, status: result.outcome === "applied" ? "executed" : "failed", error: result.error, updatedAt: this.nowIso() });
    }
    return { pending, result };
  }

  async reject(ref: string): Promise<PendingAction> {
    const pending = this.vault.find("pending", ref);
    if (pending.status !== "pending") throw new Error(`${pending.id} is already ${pending.status}.`);
    const updated = { ...pending, status: "rejected" as const, updatedAt: this.nowIso() };
    await this.run({
      kind: "prefs.pending-reject",
      risk: "local_write",
      summary: `reject pending action ${pending.id}: ${pending.summary}`,
      payload: { id: pending.id },
      apply: () => this.vault.upsert("pending", updated),
    });
    return updated;
  }
}

function newProject(slug: string, name: string, at: string): Project {
  return { slug, name, status: "active", createdAt: at, updatedAt: at, lastActivityAt: at };
}

/**
 * Built-in executors. Real connectors (Gmail send, Calendar insert, Notion) register
 * here in Phase 2-3. In fixture mode an "outbox" stands in for sending email: it only
 * appends to `outbox.jsonl` in the vault, so the approval flow can be tried safely.
 */
export function defaultExecutors(vault: Vault, fixtures: boolean, env: NodeJS.ProcessEnv = process.env): ExecutorRegistry {
  const reg = new ExecutorRegistry();
  const cfg = googleConfig(env);
  if (!fixtures && cfg && loadTokens(vault)) reg.register("calendar.create", calendarCreateExecutor(new GoogleClient(vault, cfg)));
  if (fixtures) {
    // Practice stand-in for Google Calendar: approved blocks land in calendar.json.
    reg.register("calendar.create", (payload) => {
      const p = payload as { title: string; start: string; end: string };
      const ev = { id: newId("e"), title: p.title, start: p.start, end: p.end, allDay: false, source: "fixture-google" };
      vault.upsert("calendar", ev);
      return { id: ev.id, simulated: true };
    });
    reg.register("outbox.send", (payload) => {
      fs.appendFileSync(vault.file("outbox.jsonl"), JSON.stringify({ at: new Date().toISOString(), payload }) + "\n", "utf8");
      return { delivered: "outbox.jsonl (simulated)" };
    });
  }
  return reg;
}
