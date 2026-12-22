import { chartSeries, technicals } from "../core/indicators";
import { portfolio, rebase, replay, thin } from "../core/portfolio";
import { ACTIONS, TRIGGERS, describeAction, describeTrigger, type RoutineCtx } from "../core/routines";
import { xpSummary } from "../core/xp";
import { weeklyWrapped, wrappedLines, yearWrapped, yearLines, type Wrapped, type YearWrapped } from "../core/wrapped";
import { nudges } from "../core/nudges";
import { shutdownPlan } from "../core/shutdown";
import { ALERT_KINDS, checkAlert, describeAlert, marketRecap, marketSession, trajectory, type AlertKind } from "../core/markets";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DateTime } from "luxon";
import { Vault, newId } from "../memory/vault";
import { makeClock, isoDay, parseDay, type Clock } from "../core/dates";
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
import type { EquitySnapshot, Routine, Goal, HistRange, JournalEntry, PaperTrade, PriceAlert, Training, Reading } from "../memory/schemas";
import { RoutineSchema } from "../memory/schemas";
import { activity as buildActivity, historyFor, moneyDepth, monthGrid, taskStats, timeProgress } from "../core/details";
import { goalProgress, insights as buildInsights, journalSummary, search as searchItems, trainingSummary, weekPlan, weekPlanLines, type SearchHit } from "../core/insights";
import type { Application, CoachSession, Commitment, Countdown, Expense, Habit, Note, PendingAction, Player, Preferences, Project, StockNote, Task, CalendarEvent } from "../memory/schemas";
import { suggest, type Suggestion } from "../core/suggest";
import { IcsCalendar } from "../integrations/ics";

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
  fetchImpl?: typeof fetch;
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
    // Every local change is undoable: snapshot the small vault files right before it applies.
    if (this.mode === "live" && action.risk === "local_write" && !/^(undo|backup)\./.test(action.kind)) {
      const inner = action.apply.bind(action);
      const today = this.today();
      action = { ...action, apply: () => { this.vault.snapshot(action.summary, `daily/${today}.md`); return inner(); } };
    }
    return runAction(action, this.actx);
  }

  // ------------------------------------------------------------------ undo & backups

  async undo(): Promise<{ label?: string; result: ActionResult }> {
    const label = this.vault.lastUndoLabel();
    if (!label) return { result: { outcome: "declined", risk: "local_write", error: "Nothing to undo." } };
    const result = await this.run({ kind: "undo.restore", risk: "local_write", summary: `undo: ${label}`, payload: { label }, apply: () => this.vault.undoLast() });
    if (result.outcome === "applied") Object.assign(this.prefs, this.vault.preferences());
    return { label, result };
  }

  /** Where folder backups go: JARVIS_BACKUP_DIR, else OneDrive\Documents, else ~/Documents, each + "Jarvis Backups". */
  backupDir(): string {
    const env = this.opts.env ?? process.env;
    if (env.JARVIS_BACKUP_DIR?.trim()) return env.JARVIS_BACKUP_DIR.trim();
    const home = os.homedir();
    const oneDrive = env.OneDrive || env.OneDriveConsumer;
    const docs = [oneDrive && path.join(oneDrive, "Documents"), path.join(home, "Documents")].find((d) => d && fs.existsSync(d)) || home;
    return path.join(docs, "Jarvis Backups");
  }

  async backup(): Promise<{ dir?: string; result: ActionResult<string> }> {
    const stamp = this.now().toFormat("yyyy-LL-dd_HHmm");
    const dest = this.backupDir();
    const result = await this.run({ kind: "backup.create", risk: "local_write", summary: `back up the vault to ${dest}`, payload: { dest }, apply: () => this.vault.backup(dest, stamp) });
    return { dir: result.result, result };
  }

  lastBackup(): string | undefined {
    try {
      const all = fs.readdirSync(this.backupDir()).filter((n) => n.startsWith("Jarvis-")).sort();
      const last = all.pop();
      return last ? last.replace(/^Jarvis-/, "").replace("_", " ") : undefined;
    } catch {
      return undefined;
    }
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
    const [events, mail, bills, news, quotes, weather, tech, school] = await Promise.all([
      this.sources.calendar.listEvents(day.toISO() as string, day.plus({ days: 1 }).toISO() as string),
      this.sources.mail.needsReply(),
      this.sources.mail.bills(),
      this.sources.news.headlines(this.prefs.watchlist.topics),
      this.sources.news.quotes(this.prefs.watchlist.tickers),
      this.sources.weather.forecast().catch(() => undefined),
      this.sources.tech.headlines().catch(() => []),
      this.school(14).catch(() => [] as CalendarEvent[]),
    ]);
    const extraDeadlines = [
      ...school.map((e) => ({ day: DateTime.fromISO(e.start).setZone(zone).toISODate()!, text: e.title, meta: "Canvas" })),
      ...this.vault.list("applications").filter((a) => a.deadline && (a.status === "idea" || a.status === "applied")).map((a) => ({ day: a.deadline!, text: `Apply: ${a.company}${a.role ? ` (${a.role})` : ""}`, meta: "career" })),
    ];
    return composeBriefing({
      extraDeadlines,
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

  // ------------------------------------------------------------------ profile memory ("About me")

  profile(): string {
    try {
      return fs.readFileSync(this.vault.file("profile.md"), "utf8").replace(/^\uFEFF/, "");
    } catch {
      return "";
    }
  }

  async saveProfile(text: string): Promise<ActionResult> {
    const clean = text.replace(/\r\n/g, "\n").slice(0, 20000);
    return this.run({ kind: "memory.profile", risk: "local_write", summary: "update About me (profile.md)", payload: { chars: clean.length }, apply: () => atomicWriteFile(this.vault.file("profile.md"), clean.endsWith("\n") ? clean : clean + "\n") });
  }

  /** Append one fact to profile.md under "## Remembered". */
  async remember(fact: string): Promise<ActionResult> {
    const line = fact.replace(/\s+/g, " ").trim().slice(0, 300);
    if (!line) throw new Error("Nothing to remember.");
    const cur = this.profile();
    const next = /^## Remembered$/m.test(cur) ? cur.replace(/^## Remembered\n/m, `## Remembered\n- ${line} (${this.today()})\n`) : `${cur.trimEnd()}\n\n## Remembered\n- ${line} (${this.today()})\n`;
    return this.run({ kind: "memory.add", risk: "local_write", summary: `remember: ${line}`, payload: { fact: line }, apply: () => atomicWriteFile(this.vault.file("profile.md"), next) });
  }

  // ------------------------------------------------------------------ tennis coaching

  async addPlayer(name: string, level = "", goals = ""): Promise<{ player: Player; result: ActionResult }> {
    const at = this.nowIso();
    const player: Player = { id: newId("pl"), createdAt: at, updatedAt: at, source: "app", name: name.trim(), level, goals, notes: "", archived: false };
    if (!player.name) throw new Error("Player needs a name.");
    const result = await this.run({ kind: "player.create", risk: "local_write", summary: `add player ${player.name}`, payload: player, apply: () => this.vault.upsert("players", player) });
    return { player, result };
  }

  async updatePlayer(ref: string, patch: Partial<Pick<Player, "level" | "goals" | "notes" | "archived" | "name">>): Promise<ActionResult> {
    const p = this.findByName("players", ref, (x) => x.name);
    const next = { ...p, ...patch, updatedAt: this.nowIso() };
    return this.run({ kind: "player.update", risk: "local_write", summary: `update player ${p.name}`, payload: patch, apply: () => this.vault.upsert("players", next) });
  }

  async logCoaching(input: { minutes?: number; focus?: string; players?: string[]; notes?: string; day?: string }): Promise<{ session: CoachSession; result: ActionResult }> {
    const at = this.nowIso();
    const names = (input.players ?? []).map((n) => n.trim()).filter(Boolean);
    const session: CoachSession = { id: newId("cs"), createdAt: at, updatedAt: at, source: "app", day: input.day ?? this.today(), minutes: Math.max(5, Math.round(input.minutes ?? 90)), focus: (input.focus ?? "").trim(), players: names, notes: (input.notes ?? "").trim() };
    const result = await this.run({ kind: "coach.session", risk: "local_write", summary: `coaching ${session.minutes}m${session.focus ? `: ${session.focus}` : ""}`, payload: session, apply: () => {
      this.vault.upsert("sessions", session);
      this.vault.appendDaily(session.day, this.dailyHeading(session.day), "Log", `${this.now().toFormat("HH:mm")} 🎾 coached ${session.minutes}m${session.focus ? ` — ${session.focus}` : ""}${names.length ? ` (${names.join(", ")})` : ""}`);
    } });
    return { session, result };
  }

  coaching() {
    const today = this.today();
    const sessions = this.vault.list("sessions").sort((a, b) => b.day.localeCompare(a.day));
    const weekStart = DateTime.fromISO(today).startOf("week").toISODate()!;
    const monthStart = today.slice(0, 7);
    const week = sessions.filter((s) => s.day >= weekStart);
    const players = this.vault.list("players").filter((p) => !p.archived).map((p) => {
      const mine = sessions.filter((s) => s.players.some((n) => n.toLowerCase() === p.name.toLowerCase()));
      return { ...p, sessions: mine.length, lastDay: mine[0]?.day, lastFocus: mine[0]?.focus };
    });
    return {
      recent: sessions.slice(0, 6),
      players,
      weekMinutes: week.reduce((t, s) => t + s.minutes, 0),
      weekSessions: week.length,
      monthSessions: sessions.filter((s) => s.day.startsWith(monthStart)).length,
    };
  }

  // ------------------------------------------------------------------ investment club stock notes

  async saveStock(symbol: string, patch: { thesis?: string; stance?: StockNote["stance"]; target?: number | null }): Promise<{ stock: StockNote; result: ActionResult }> {
    const sym = symbol.trim().toUpperCase().replace(/[^A-Z0-9.^=-]/g, "");
    if (!sym) throw new Error("Give a ticker symbol, like AAPL.");
    const at = this.nowIso();
    const cur = this.vault.list("stocks").find((x) => x.symbol === sym);
    const stock: StockNote = { ...(cur ?? { id: newId("s"), createdAt: at, source: "app", symbol: sym, thesis: "", stance: "watch" as const }), updatedAt: at };
    if (patch.thesis !== undefined) stock.thesis = patch.thesis.trim();
    if (patch.stance) stock.stance = patch.stance;
    if (patch.target === null) delete stock.target;
    else if (patch.target !== undefined && patch.target > 0) stock.target = patch.target;
    const result = await this.run({ kind: "stock.save", risk: "local_write", summary: `${cur ? "update" : "add"} ${sym} note`, payload: stock, apply: () => {
      this.vault.upsert("stocks", stock);
      if (!this.prefs.watchlist.tickers.includes(sym)) {
        const next = structuredClone(this.prefs);
        next.watchlist.tickers = [...next.watchlist.tickers, sym];
        this.vault.savePreferences(next);
        this.prefs.watchlist.tickers = next.watchlist.tickers;
      }
    } });
    return { stock, result };
  }

  async removeStock(symbol: string): Promise<ActionResult> {
    const sym = symbol.trim().toUpperCase();
    const s = this.vault.list("stocks").find((x) => x.symbol === sym);
    if (!s) throw new Error(`No note for ${sym}.`);
    return this.run({ kind: "stock.remove", risk: "local_write", summary: `remove ${sym} note`, payload: { symbol: sym }, apply: () => this.vault.save("stocks", this.vault.list("stocks").filter((x) => x.id !== s.id)) });
  }

  /** Save a weekly market digest (written by the Researcher agent or the offline fallback) to digests/. */
  async saveDigest(markdown: string): Promise<{ file: string; result: ActionResult }> {
    const file = `digests/${this.today()}.md`;
    const result = await this.run({ kind: "digest.save", risk: "local_write", summary: `save market digest to ${file}`, payload: { file }, apply: () => atomicWriteFile(this.vault.file(file), markdown.endsWith("\n") ? markdown : markdown + "\n") });
    return { file, result };
  }

  latestDigest(): { day: string; text: string } | undefined {
    try {
      const dir = this.vault.file("digests");
      const last = fs.readdirSync(dir).filter((n) => n.endsWith(".md")).sort().pop();
      return last ? { day: last.replace(/\.md$/, ""), text: fs.readFileSync(path.join(dir, last), "utf8") } : undefined;
    } catch {
      return undefined;
    }
  }

  // ------------------------------------------------------------------ career applications

  async addApplication(input: { company: string; role?: string; status?: Application["status"]; deadline?: string; link?: string; notes?: string }): Promise<{ app: Application; result: ActionResult }> {
    const at = this.nowIso();
    const deadline = input.deadline ? (parseDayPhrase(input.deadline, this.now()) ?? undefined) : undefined;
    const app: Application = { id: newId("ap"), createdAt: at, updatedAt: at, source: "app", company: input.company.trim(), role: (input.role ?? "").trim(), status: input.status ?? "idea", deadline, link: safeLink(input.link), notes: (input.notes ?? "").trim() };
    if (!app.company) throw new Error("Application needs a company.");
    const result = await this.run({ kind: "application.create", risk: "local_write", summary: `track application: ${app.company}${app.role ? ` (${app.role})` : ""}`, payload: app, apply: () => this.vault.upsert("applications", app) });
    return { app, result };
  }

  async updateApplication(ref: string, patch: Partial<Pick<Application, "status" | "notes" | "role" | "link">> & { deadline?: string | null }): Promise<ActionResult> {
    const a = this.findByName("applications", ref, (x) => x.company);
    const next: Application = { ...a, updatedAt: this.nowIso() };
    if (patch.status) next.status = patch.status;
    if (patch.notes !== undefined) next.notes = patch.notes;
    if (patch.role !== undefined) next.role = patch.role;
    if (patch.link !== undefined) next.link = safeLink(patch.link);
    if (patch.deadline === null) delete next.deadline;
    else if (patch.deadline) next.deadline = parseDayPhrase(patch.deadline, this.now()) ?? next.deadline;
    return this.run({ kind: "application.update", risk: "local_write", summary: `${a.company}: ${patch.status ?? "updated"}`, payload: patch, apply: () => this.vault.upsert("applications", next) });
  }

  async removeApplication(ref: string): Promise<ActionResult> {
    const a = this.findByName("applications", ref, (x) => x.company);
    return this.run({ kind: "application.remove", risk: "local_write", summary: `stop tracking ${a.company}`, payload: { id: a.id }, apply: () => this.vault.save("applications", this.vault.list("applications").filter((x) => x.id !== a.id)) });
  }

  // ------------------------------------------------------------------ school (Canvas calendar feed)

  canvasConfigured(): boolean {
    return canvasUrls(this.opts.env ?? process.env).length > 0;
  }

  /** Upcoming Canvas items (assignments, quizzes, discussions) from the private Canvas calendar feed. */
  async school(days = 14): Promise<CalendarEvent[]> {
    const env = this.opts.env ?? process.env;
    const urls = canvasUrls(env);
    if (!urls.length) return [];
    const cal = new IcsCalendar(this.vault, urls, this.prefs.timezone, env, this.opts.fetchImpl ?? fetch);
    const now = this.now();
    const items = await cal.listEvents(now.startOf("day").toISO()!, now.plus({ days }).toISO()!).catch(() => []);
    return items.map((e) => ({ ...e, title: cleanCanvasTitle(e.title), source: "canvas" })).sort((a, b) => a.start.localeCompare(b.start));
  }

  // ------------------------------------------------------------------ suggestions

  async suggestions(): Promise<Suggestion[]> {
    const today = this.today();
    const day = DateTime.fromISO(today, { zone: this.prefs.timezone });
    const tasks = this.vault.list("tasks");
    const [events, bills, weather, school] = await Promise.all([
      this.sources.calendar.listEvents(day.toISO()!, day.plus({ days: 1 }).toISO()!).catch(() => []),
      this.sources.mail.bills().catch(() => []),
      this.sources.weather.forecast().catch(() => undefined),
      this.school(4).catch(() => []),
    ]);
    const { rankTasks } = await import("../core/priority");
    const ranked = rankTasks(tasks, today, this.vault.list("projects"));
    return suggest({
      now: this.now(), prefs: this.prefs, ranked, events, habits: this.vault.list("habits"), commitments: this.vault.list("commitments"),
      money: this.money(), bills, weather, focusToday: this.focusToday(), applications: this.vault.list("applications"), school,
      existingTaskTitles: tasks.filter((t) => t.status === "open").map((t) => t.title),
      journaledToday: this.vault.list("journal").some((e) => e.day === today),
      trainingStatus: trainingSummary(this.vault.list("training"), today).status,
      goalsBehind: this.goals().filter((g) => g.status === "active" && g.progress.onTrack === false).map((g) => ({ title: g.title, pct: g.progress.pct })),
    });
  }

  // ------------------------------------------------------------------ goals

  async addGoal(input: { title: string; why?: string; area?: string; target?: string; milestones?: string[]; metric?: { current?: number; target: number; unit?: string }; project?: string; habit?: string }): Promise<{ goal: Goal; result: ActionResult }> {
    const at = this.nowIso();
    const title = input.title.trim();
    if (!title) throw new Error("A goal needs a title.");
    const habit = input.habit ? this.vault.list("habits").find((h) => h.id === input.habit || h.name.toLowerCase() === input.habit!.toLowerCase()) : undefined;
    const goal: Goal = {
      id: newId("g"), createdAt: at, updatedAt: at, source: "app", title, why: (input.why ?? "").trim(), area: (input.area ?? "personal").trim().toLowerCase() || "personal",
      targetDay: input.target ? (parseDayPhrase(input.target, this.now()) ?? undefined) : undefined,
      milestones: (input.milestones ?? []).map((m) => m.trim()).filter(Boolean).map((text) => ({ id: newId("m"), text, done: false })),
      metric: input.metric && input.metric.target > 0 ? { current: input.metric.current ?? 0, target: input.metric.target, unit: input.metric.unit ?? "" } : undefined,
      project: input.project ? slugify(input.project.replace(/^\+/, "")) : undefined,
      habitId: habit?.id,
      status: "active",
    };
    const result = await this.run({ kind: "goal.create", risk: "local_write", summary: `new goal: ${title}`, payload: goal, apply: () => this.vault.upsert("goals", goal) });
    return { goal, result };
  }

  async updateGoal(ref: string, patch: { toggleMilestone?: string; addMilestone?: string; current?: number; status?: Goal["status"]; why?: string; target?: string | null }): Promise<ActionResult> {
    const g = this.findGoal(ref);
    const next: Goal = structuredClone(g);
    next.updatedAt = this.nowIso();
    let what = "updated";
    if (patch.toggleMilestone) {
      const m = next.milestones.find((x) => x.id === patch.toggleMilestone);
      if (!m) throw new Error("No such milestone.");
      m.done = !m.done;
      what = `${m.done ? "✓" : "↺"} ${m.text}`;
    }
    if (patch.addMilestone?.trim()) { next.milestones.push({ id: newId("m"), text: patch.addMilestone.trim(), done: false }); what = `+ milestone ${patch.addMilestone.trim()}`; }
    if (patch.current !== undefined && next.metric) { next.metric.current = patch.current; what = `progress ${patch.current}/${next.metric.target}`; }
    if (patch.status) { next.status = patch.status; what = patch.status === "done" ? "achieved 🎉" : patch.status; }
    if (patch.why !== undefined) next.why = patch.why;
    if (patch.target === null) delete next.targetDay;
    else if (patch.target) next.targetDay = parseDayPhrase(patch.target, this.now()) ?? next.targetDay;
    return this.run({ kind: "goal.update", risk: "local_write", summary: `${g.title}: ${what}`, payload: patch, apply: () => this.vault.upsert("goals", next) });
  }

  async removeGoal(ref: string): Promise<ActionResult> {
    const g = this.findGoal(ref);
    return this.run({ kind: "goal.remove", risk: "local_write", summary: `remove goal ${g.title}`, payload: { id: g.id }, apply: () => this.vault.save("goals", this.vault.list("goals").filter((x) => x.id !== g.id)) });
  }

  goals() {
    const ctx = { today: this.today(), tasks: this.vault.list("tasks"), habits: this.vault.list("habits"), projects: this.vault.list("projects") };
    return this.vault
      .list("goals")
      .map((g) => ({ ...g, progress: goalProgress(g, ctx) }))
      .sort((a, b) => (a.status === "active" ? 0 : 1) - (b.status === "active" ? 0 : 1) || (a.targetDay ?? "9999").localeCompare(b.targetDay ?? "9999"));
  }

  private findGoal(ref: string): Goal {
    const all = this.vault.list("goals");
    const r = ref.trim().toLowerCase();
    const m = all.filter((g) => g.id === ref || g.title.toLowerCase() === r);
    if (m.length === 1) return m[0];
    const p = all.filter((g) => g.id.startsWith(ref) || g.title.toLowerCase().includes(r));
    if (p.length === 1) return p[0];
    throw new Error(p.length ? `"${ref}" matches several goals.` : `No goal "${ref}".`);
  }

  // ------------------------------------------------------------------ journal

  async journal(input: { mood: number; energy?: number; win?: string; gratitude?: string; note?: string; day?: string }): Promise<{ entry: JournalEntry; result: ActionResult }> {
    const day = input.day ?? this.today();
    const mood = Math.round(input.mood);
    if (!(mood >= 1 && mood <= 5)) throw new Error("Mood is 1 to 5.");
    const at = this.nowIso();
    const cur = this.vault.list("journal").find((e) => e.day === day);
    const entry: JournalEntry = {
      ...(cur ?? { id: newId("j"), createdAt: at, source: "app", day }), updatedAt: at, mood,
      energy: input.energy ? Math.max(1, Math.min(5, Math.round(input.energy))) : cur?.energy,
      win: (input.win ?? cur?.win ?? "").trim(), gratitude: (input.gratitude ?? cur?.gratitude ?? "").trim(), note: (input.note ?? cur?.note ?? "").trim(),
    };
    const result = await this.run({ kind: "journal.save", risk: "local_write", summary: `journal ${day}: mood ${mood}/5`, payload: { day, mood }, apply: () => {
      this.vault.upsert("journal", entry);
      if (!cur) this.vault.appendDaily(day, this.dailyHeading(day), "Log", `${this.now().toFormat("HH:mm")} 📓 journal — mood ${mood}/5${entry.win ? `, win: ${entry.win}` : ""}`);
    } });
    return { entry, result };
  }

  journalSummary() {
    const entries = this.vault.list("journal").sort((a, b) => b.day.localeCompare(a.day));
    return { ...journalSummary(entries, this.today()), today: entries.find((e) => e.day === this.today()), recent: entries.slice(0, 5) };
  }

  // ------------------------------------------------------------------ training

  async logTraining(input: { kind?: Training["kind"]; minutes: number; rpe?: number; note?: string; day?: string }): Promise<{ session: Training; result: ActionResult }> {
    const at = this.nowIso();
    const minutes = Math.round(input.minutes);
    if (!(minutes > 0)) throw new Error("How many minutes?");
    const session: Training = { id: newId("tr"), createdAt: at, updatedAt: at, source: "app", day: input.day ?? this.today(), kind: input.kind ?? "tennis", minutes, rpe: Math.max(1, Math.min(10, Math.round(input.rpe ?? 6))), note: (input.note ?? "").trim() };
    const result = await this.run({ kind: "training.log", risk: "local_write", summary: `${session.kind} ${minutes}m @ RPE ${session.rpe}`, payload: session, apply: () => {
      this.vault.upsert("training", session);
      this.vault.appendDaily(session.day, this.dailyHeading(session.day), "Log", `${this.now().toFormat("HH:mm")} 💪 ${session.kind} ${minutes}m (RPE ${session.rpe})${session.note ? ` — ${session.note}` : ""}`);
    } });
    return { session, result };
  }

  async removeTraining(id: string): Promise<ActionResult> {
    const s = this.vault.list("training").find((x) => x.id === id);
    if (!s) throw new Error("No such session.");
    return this.run({ kind: "training.remove", risk: "local_write", summary: `remove ${s.kind} session`, payload: { id }, apply: () => this.vault.save("training", this.vault.list("training").filter((x) => x.id !== id)) });
  }

  training() {
    const all = this.vault.list("training").sort((a, b) => b.day.localeCompare(a.day) || b.createdAt.localeCompare(a.createdAt));
    return { ...trainingSummary(all, this.today()), recent: all.slice(0, 6) };
  }

  // ------------------------------------------------------------------ read later

  async addReading(input: { title?: string; url?: string; kind?: Reading["kind"]; tags?: string[] }): Promise<{ item: Reading; result: ActionResult }> {
    const url = safeLink(input.url);
    const title = (input.title ?? "").trim() || (url ? url.replace(/^https?:\/\/(www\.)?/, "").slice(0, 80) : "");
    if (!title) throw new Error("Give a title or a link.");
    const kind = input.kind ?? (url && /youtube\.com|youtu\.be|vimeo/.test(url) ? "video" : url && /arxiv|doi\.org|\.pdf$/.test(url) ? "paper" : "article");
    const at = this.nowIso();
    const item: Reading = { id: newId("r"), createdAt: at, updatedAt: at, source: "app", title, url, kind, status: "queue", tags: (input.tags ?? []).map((t) => t.trim()).filter(Boolean) };
    const result = await this.run({ kind: "reading.add", risk: "local_write", summary: `read later: ${title}`, payload: item, apply: () => this.vault.upsert("reading", item) });
    return { item, result };
  }

  async markRead(id: string, done = true): Promise<ActionResult> {
    const r = this.vault.list("reading").find((x) => x.id === id);
    if (!r) throw new Error("No such item.");
    const next: Reading = { ...r, status: done ? "done" : "queue", doneAt: done ? this.nowIso() : undefined, updatedAt: this.nowIso() };
    return this.run({ kind: "reading.done", risk: "local_write", summary: `${done ? "finished" : "back to queue"}: ${r.title}`, payload: { id }, apply: () => this.vault.upsert("reading", next) });
  }

  async removeReading(id: string): Promise<ActionResult> {
    return this.run({ kind: "reading.remove", risk: "local_write", summary: "remove reading item", payload: { id }, apply: () => this.vault.save("reading", this.vault.list("reading").filter((x) => x.id !== id)) });
  }

  reading() {
    const all = this.vault.list("reading");
    const month = this.today().slice(0, 7);
    return { queue: all.filter((r) => r.status === "queue").sort((a, b) => b.createdAt.localeCompare(a.createdAt)), doneThisMonth: all.filter((r) => r.status === "done" && (r.doneAt ?? "").startsWith(month)).length, recentDone: all.filter((r) => r.status === "done").sort((a, b) => (b.doneAt ?? "").localeCompare(a.doneAt ?? "")).slice(0, 3) };
  }

  // ------------------------------------------------------------------ markets & practice portfolio (simulated)

  /** Every ticker Jarvis follows: watchlist + club notes + practice holdings. */
  tickers(): string[] {
    return [...new Set([...this.prefs.watchlist.tickers, ...this.vault.list("stocks").map((x) => x.symbol), ...this.vault.list("paper").map((x) => x.symbol)].map((x) => x.toUpperCase()))].slice(0, 16);
  }

  /** Simulated trade at the current quote (or a given price). No real money, no broker. */
  async paperTrade(input: { symbol?: string; side?: string; qty?: number; price?: number; note?: string }): Promise<{ trade: PaperTrade; result: ActionResult }> {
    const symbol = (input.symbol ?? "").trim().toUpperCase();
    if (!/^[A-Z.^=-]{1,10}$/.test(symbol)) throw new Error("Which ticker? (e.g. AAPL)");
    const side = input.side === "sell" ? "sell" : input.side === "buy" ? "buy" : undefined;
    if (!side) throw new Error("Buy or sell?");
    const qty = Number(input.qty);
    if (!Number.isFinite(qty) || qty <= 0 || qty > 1e6) throw new Error("How many shares? (a positive number)");
    let price = input.price !== undefined && input.price !== null && String(input.price) !== "" ? Number(input.price) : undefined;
    if (price === undefined) price = (await this.sources.news.quotes([symbol]).catch(() => []))[0]?.price;
    if (!price || !Number.isFinite(price) || price <= 0) throw new Error(`No price for ${symbol} right now. Enter one.`);
    const at = this.nowIso();
    const trade: PaperTrade = { id: newId("pt"), createdAt: at, updatedAt: at, source: "app", symbol, side, qty: Math.round(qty * 10000) / 10000, price: Math.round(price * 100) / 100, day: this.today(), note: input.note?.trim() || undefined };
    replay([...this.vault.list("paper"), trade]); // throws on oversell / not enough practice cash
    const result = await this.run({ kind: `paper.${side}`, risk: "local_write", summary: `practice ${side} ${trade.qty} ${symbol} @ $${trade.price}`, payload: trade, apply: () => this.vault.upsert("paper", trade) });
    return { trade, result };
  }

  async paperRemove(id: string): Promise<ActionResult> {
    const all = this.vault.list("paper");
    const t = all.find((x) => x.id === id);
    if (!t) throw new Error("No such practice trade.");
    replay(all.filter((x) => x.id !== id)); // removing a buy that later sells depend on is refused
    return this.run({ kind: "paper.remove", risk: "local_write", summary: `remove practice ${t.side} ${t.symbol}`, payload: { id }, apply: () => this.vault.save("paper", this.vault.list("paper").filter((x) => x.id !== id)) });
  }

  async portfolio() {
    const trades = this.vault.list("paper");
    const quotes = await this.sources.news.quotes([...new Set(trades.map((t) => t.symbol))]).catch(() => []);
    return { ...portfolio(trades, quotes), trades: [...trades].reverse().sort((a, b) => b.day.localeCompare(a.day)).slice(0, 40) };
  }

  // ------------------------------------------------------------------ v10: alerts, equity history, market recap (automation)

  alerts(): PriceAlert[] {
    return [...this.vault.list("alerts")].sort((a, b) => Number(b.active) - Number(a.active) || a.symbol.localeCompare(b.symbol));
  }

  async addAlert(input: { symbol?: string; kind?: string; value?: number; note?: string }): Promise<{ alert: PriceAlert; result: ActionResult }> {
    const symbol = (input.symbol ?? "").trim().toUpperCase();
    if (!/^[A-Z.^=-]{1,10}$/.test(symbol)) throw new Error("Which ticker? (e.g. AAPL)");
    const kind = (ALERT_KINDS as readonly string[]).includes(input.kind ?? "") ? (input.kind as AlertKind) : undefined;
    if (!kind) throw new Error("Pick a condition: above, below, move, rsi_above or rsi_below.");
    const value = Number(input.value);
    if (!Number.isFinite(value) || value <= 0) throw new Error("Enter a positive number.");
    if ((kind === "rsi_above" || kind === "rsi_below") && value >= 100) throw new Error("RSI is between 0 and 100.");
    const at = this.nowIso();
    const alert: PriceAlert = { id: newId("al"), createdAt: at, updatedAt: at, source: "app", symbol, kind, value, note: input.note?.trim() || undefined, active: true, firedCount: 0 };
    const result = await this.run({ kind: "alert.add", risk: "local_write", summary: `alert: ${describeAlert(alert)}`, payload: alert, apply: () => this.vault.upsert("alerts", alert) });
    return { alert, result };
  }

  async toggleAlert(id: string): Promise<ActionResult> {
    const a = this.vault.list("alerts").find((x) => x.id === id);
    if (!a) throw new Error("No such alert.");
    const next = { ...a, active: !a.active, updatedAt: this.nowIso() };
    return this.run({ kind: "alert.toggle", risk: "local_write", summary: `${next.active ? "resume" : "pause"} alert ${describeAlert(a)}`, payload: { id }, apply: () => this.vault.upsert("alerts", next) });
  }

  async removeAlert(id: string): Promise<ActionResult> {
    const a = this.vault.list("alerts").find((x) => x.id === id);
    if (!a) throw new Error("No such alert.");
    return this.run({ kind: "alert.remove", risk: "local_write", summary: `remove alert ${describeAlert(a)}`, payload: { id }, apply: () => this.vault.save("alerts", this.vault.list("alerts").filter((x) => x.id !== id)) });
  }

  /** Checks every active alert against live quotes and daily RSI. Each alert fires at most once per day. */
  async checkAlerts(): Promise<{ fired: { alert: PriceAlert; message: string }[]; checked: number }> {
    const today = this.today();
    const active = this.vault.list("alerts").filter((a) => a.active);
    if (!active.length) return { fired: [], checked: 0 };
    const syms = [...new Set(active.map((a) => a.symbol))];
    const quotes = await this.sources.news.quotes(syms).catch(() => []);
    const needRsi = new Set(active.filter((a) => a.kind.startsWith("rsi")).map((a) => a.symbol));
    const rsiOf = new Map<string, number | undefined>();
    for (const sym of needRsi) {
      const h = this.sources.news.history ? await this.sources.news.history(sym, "6mo").catch(() => undefined) : undefined;
      rsiOf.set(sym, h ? technicals(h.points).rsi : undefined);
    }
    const fired: { alert: PriceAlert; message: string }[] = [];
    for (const a of active) {
      if (a.lastFiredAt && DateTime.fromISO(a.lastFiredAt).setZone(this.prefs.timezone).toISODate() === today) continue;
      const q = quotes.find((x) => x.symbol === a.symbol);
      const msg = checkAlert(a, { price: q?.price, changePct: q?.changePct, rsi: rsiOf.get(a.symbol) });
      if (!msg) continue;
      const updated = { ...a, lastFiredAt: this.nowIso(), firedCount: a.firedCount + 1, updatedAt: this.nowIso() };
      await this.run({ kind: "alert.fired", risk: "local_write", summary: msg, payload: { id: a.id }, apply: () => { this.vault.upsert("alerts", updated); this.vault.appendDaily(today, this.dailyHeading(today), "Markets", `${this.now().toFormat("HH:mm")} 🔔 ${msg}${a.note ? ` (${a.note})` : ""}`); } });
      fired.push({ alert: updated, message: msg });
    }
    return { fired, checked: active.length };
  }

  /** Records today's practice-portfolio value (replaces an earlier snapshot for the same day). */
  async snapshotEquity(): Promise<EquitySnapshot | undefined> {
    if (!this.vault.list("paper").length) return undefined;
    const pf = await this.portfolio();
    const day = this.today();
    const at = this.nowIso();
    const prev = this.vault.list("equity").find((x) => x.day === day);
    const snap: EquitySnapshot = { id: prev?.id ?? newId("eq"), createdAt: prev?.createdAt ?? at, updatedAt: at, source: "app", day, total: pf.total, cash: pf.cash, invested: pf.invested, returnPct: pf.returnPct };
    await this.run({ kind: "equity.snapshot", risk: "local_write", summary: `practice portfolio $${pf.total} on ${day}`, payload: snap, apply: () => this.vault.upsert("equity", snap) });
    return snap;
  }

  equityHistory(): EquitySnapshot[] {
    return [...this.vault.list("equity")].sort((a, b) => a.day.localeCompare(b.day)).slice(-365);
  }

  /** End-of-day recap written to today's page (Markets section). */
  async saveMarketRecap(): Promise<{ lines: string[]; result: ActionResult }> {
    const syms = this.tickers();
    const quotes = await this.sources.news.quotes(syms).catch(() => []);
    const pf = this.vault.list("paper").length ? await this.portfolio() : undefined;
    const today = this.today();
    const firedToday = this.vault.list("alerts").filter((a) => a.lastFiredAt && DateTime.fromISO(a.lastFiredAt).setZone(this.prefs.timezone).toISODate() === today).map((a) => describeAlert(a));
    const lines = marketRecap(quotes.map((q) => ({ symbol: q.symbol, price: q.price, changePct: q.changePct })), pf, firedToday);
    const result = await this.run({ kind: "market.recap", risk: "local_write", summary: `market recap for ${today}`, payload: { lines }, apply: () => { for (const l of lines) this.vault.appendDaily(today, this.dailyHeading(today), "Markets", `📊 ${l}`); } });
    return { lines, result };
  }

  // ------------------------------------------------------------------ v11: routines (automation), XP, autopilot feed

  routines(): (Routine & { when: string; does: string })[] {
    return this.vault.list("routines").map((r) => ({ ...r, when: describeTrigger(r.trigger), does: describeAction(r.action) })).sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name));
  }

  async addRoutine(input: { name?: string; icon?: string; trigger?: Partial<Routine["trigger"]>; action?: Partial<Routine["action"]> }): Promise<{ routine: Routine; result: ActionResult }> {
    const name = (input.name ?? "").trim();
    if (!name) throw new Error("Give the routine a name.");
    const tt = input.trigger?.type;
    if (!tt || !(TRIGGERS as readonly string[]).includes(tt)) throw new Error("Pick when it should run.");
    const at = input.action?.type;
    if (!at || !(ACTIONS as readonly string[]).includes(at)) throw new Error("Pick what it should do.");
    if (["task", "note", "notify", "agent"].includes(at) && !input.action?.text?.trim()) throw new Error("Say what to add, write, notify or ask.");
    if (input.trigger?.time && !/^\d{1,2}:\d{2}$/.test(input.trigger.time)) throw new Error("Time looks like 18:30.");
    const now = this.nowIso();
    const routine = RoutineSchema.parse({ id: newId("rt"), createdAt: now, updatedAt: now, source: "app", name, icon: input.icon, enabled: true, trigger: { ...input.trigger, type: tt }, action: { ...input.action, type: at, text: input.action?.text?.trim() || undefined }, runCount: 0 });
    const result = await this.run({ kind: "routine.create", risk: "local_write", summary: `routine "${name}": ${describeTrigger(routine.trigger)} → ${describeAction(routine.action)}`, payload: routine, apply: () => this.vault.upsert("routines", routine) });
    return { routine, result };
  }

  async toggleRoutine(id: string): Promise<ActionResult> {
    const r = this.vault.list("routines").find((x) => x.id === id);
    if (!r) throw new Error("No such routine.");
    const next = { ...r, enabled: !r.enabled, updatedAt: this.nowIso() };
    return this.run({ kind: "routine.toggle", risk: "local_write", summary: `${next.enabled ? "resume" : "pause"} routine "${r.name}"`, payload: { id }, apply: () => this.vault.upsert("routines", next) });
  }

  async removeRoutine(id: string): Promise<ActionResult> {
    const r = this.vault.list("routines").find((x) => x.id === id);
    if (!r) throw new Error("No such routine.");
    return this.run({ kind: "routine.remove", risk: "local_write", summary: `remove routine "${r.name}"`, payload: { id }, apply: () => this.vault.save("routines", this.vault.list("routines").filter((x) => x.id !== id)) });
  }

  /** Context the scheduler needs to decide which routines are due. */
  async routineContext(marketClosedToday: boolean): Promise<RoutineCtx> {
    const today = this.today();
    const wx = this.vault.list("routines").some((r) => r.enabled && r.trigger.type === "rain_tomorrow") ? await this.sources.weather.forecast().catch(() => undefined) : undefined;
    const tomorrow = this.now().plus({ days: 1 }).toISODate();
    return {
      now: this.now(),
      rainTomorrowPct: wx?.days.find((d) => d.day === tomorrow)?.rainPct,
      overdueCount: this.vault.list("tasks").filter((t) => t.status === "open" && t.due !== undefined && t.due < today).length,
      marketClosedToday,
    };
  }

  /** Runs one routine now. `askAgent` is injected by the server (model client + env live there). */
  async runRoutine(id: string, reason = "manual", askAgent?: (agent: string, message: string) => Promise<string>): Promise<{ routine: Routine; message: string; result: ActionResult }> {
    const r = this.vault.list("routines").find((x) => x.id === id);
    if (!r) throw new Error("No such routine.");
    const today = this.today();
    const text = r.action.text ?? r.name;
    let message = "";
    let pageLines: string[] = [];
    switch (r.action.type) {
      case "task": {
        // Kept verbatim (no date parsing, so "Plan tomorrow's top 3" stays intact), due today.
        const at = this.nowIso();
        const t: Task = { id: newId("t"), createdAt: at, updatedAt: at, source: "routine", title: text, status: "open", priority: "normal", due: today, tags: ["autopilot"], people: [] };
        await this.run({ kind: "task.create", risk: "local_write", summary: `routine task: "${text}"`, payload: t, apply: () => this.vault.upsert("tasks", t) });
        message = `Added task: ${text}`;
        break;
      }
      case "note": { pageLines = [text]; message = `Noted: ${text}`; break; }
      case "notify": { message = text; break; }
      case "review": { const rv = this.review(); await this.saveReview(rv); message = "Weekly review saved"; break; }
      case "briefing": { await this.saveBriefing(await this.briefing()); message = "Today's briefing saved"; break; }
      case "plan_day": {
        const p = await this.plan();
        const fmt = (iso: string) => DateTime.fromISO(iso).setZone(this.prefs.timezone).toFormat("h:mm a");
        pageLines = p.blocks.length ? p.blocks.map((b) => `${fmt(b.start)}–${fmt(b.end)} ▸ ${b.title}${b.why ? ` (${b.why})` : ""}`) : [`Nothing to place: ${p.freeMin} free minutes today.`];
        if (p.unplanned.length) pageLines.push(`Not placed: ${p.unplanned.map((u) => u.title).join(", ")}`);
        message = p.blocks.length ? `Day planned: ${p.blocks.length} blocks, first at ${fmt(p.blocks[0].start)}` : "Nothing to plan today";
        break;
      }
      case "tidy": {
        const overdue = this.vault.list("tasks").filter((t) => t.status === "open" && t.due !== undefined && t.due < today);
        const { moved } = await this.rescheduleTasks(overdue.map((t) => t.id), "today");
        message = moved ? `Tidied up: moved ${moved} overdue task${moved === 1 ? "" : "s"} to today` : "Nothing overdue: already tidy";
        break;
      }
      case "week_plan": {
        pageLines = weekPlanLines(await this.week(7));
        message = pageLines[0].replace(/^🗓 /, "");
        break;
      }
      case "shutdown": {
        const s = this.shutdown();
        if (s.carryIds.length) await this.rescheduleTasks(s.carryIds, "tomorrow");
        pageLines = s.lines;
        message = s.lines[0].replace(/^🌙 /, "");
        break;
      }
      case "rewind": {
        pageLines = yearLines(this.yearWrapped());
        message = pageLines[0].replace(/\*\*/g, "");
        break;
      }
      case "wrapped": {
        pageLines = wrappedLines(this.wrapped());
        message = pageLines[0].replace(/\*\*/g, "");
        break;
      }
      case "agent": {
        const reply = askAgent ? await askAgent(r.action.agent ?? "research", text).catch((e) => `(agent unavailable: ${(e as Error).message})`) : "(agents need the Jarvis app running)";
        pageLines = [`**${r.name}**`, ...reply.split(/\r?\n/).filter((l) => l.trim()).slice(0, 25)];
        message = `${r.name}: answer saved to today's page`;
        break;
      }
    }
    const updated = { ...r, lastRunAt: this.nowIso(), runCount: r.runCount + 1, lastResult: message.slice(0, 200), updatedAt: this.nowIso() };
    const result = await this.run({ kind: "routine.run", risk: "local_write", summary: `${r.icon ? r.icon + " " : ""}${r.name}: ${message}${reason !== "manual" ? ` (${reason})` : ""}`, payload: { id, reason }, apply: () => {
      this.vault.upsert("routines", updated);
      const section = r.action.type === "plan_day" ? "Plan" : r.action.type === "wrapped" ? "Wrapped" : r.action.type === "rewind" ? "Rewind" : r.action.type === "shutdown" ? "Shutdown" : r.action.type === "week_plan" ? "Week plan" : "Autopilot";
      for (const l of pageLines) this.vault.appendDaily(today, this.dailyHeading(today), section, l);
    } });
    return { routine: updated, message, result };
  }

  /** "Jarvis noticed": things that need attention now, with one-tap fixes. */
  nudges(view: { habits: { id: string; name: string; today: boolean; done: boolean; streak: number }[]; events: { start: string; end?: string; allDay?: boolean }[] }) {
    const now = this.now();
    const nowMs = now.toMillis();
    const next = view.events.filter((e) => !e.allDay && Date.parse(e.start) > nowMs).sort((a, b) => a.start.localeCompare(b.start))[0];
    const inEvent = view.events.some((e) => !e.allDay && Date.parse(e.start) <= nowMs && e.end && Date.parse(e.end) > nowMs);
    const m = this.money();
    return nudges({
      today: this.today(), hour: now.hour, dayOfMonth: now.day, daysInMonth: now.daysInMonth ?? 30,
      tasks: this.vault.list("tasks"), habits: view.habits, money: { total: m.total, budget: m.budget },
      goals: this.goals().map((g) => ({ id: g.id, title: g.title, targetDay: g.targetDay, pct: g.progress.pct, createdAt: g.createdAt })),
      focusToday: this.focusToday(), focusGoal: this.prefs.focus.dailyGoalMin,
      freeNowMin: inEvent ? 0 : next && DateTime.fromISO(next.start).hasSame(now, "day") ? Math.round((Date.parse(next.start) - nowMs) / 60000) : undefined,
    });
  }

  /** One-tap fix: move several tasks to today / tomorrow / next Monday. */
  async rescheduleTasks(ids: string[], to: "today" | "tomorrow" | "next week"): Promise<{ moved: number; day: string }> {
    const now = this.now();
    const day = to === "today" ? this.today() : to === "tomorrow" ? (now.plus({ days: 1 }).toISODate() as string) : (now.plus({ days: 8 - now.weekday }).toISODate() as string);
    let moved = 0;
    for (const id of ids.slice(0, 50)) {
      const t = this.vault.list("tasks").find((x) => x.id === id && x.status === "open");
      if (!t || t.due === day) continue;
      await this.moveTask(id, day);
      moved++;
    }
    return { moved, day };
  }

  /** Weekly Wrapped for the 7 days ending today. */
  wrapped(): Wrapped {
    const zone = this.prefs.timezone;
    return weeklyWrapped({
      entries: this.vault.audit(), expenses: this.vault.list("expenses"), equity: this.vault.list("equity"), today: this.today(),
      dayOf: (iso) => DateTime.fromISO(iso).setZone(zone).toISODate() ?? iso.slice(0, 10), hourOf: (iso) => DateTime.fromISO(iso).setZone(zone).hour,
    });
  }

  /** Evening shutdown preview: done today, what would carry to tomorrow, tomorrow's top 3. Read-only. */
  shutdown() {
    const zone = this.prefs.timezone, today = this.today();
    const tomorrow = isoDay(this.now().plus({ days: 1 }));
    const doneToday = this.vault.audit()
      .filter((e) => e.kind === "task.complete" && e.outcome === "applied" && (DateTime.fromISO(e.at).setZone(zone).toISODate() ?? "") === today)
      .map((e) => /"(.+)"/.exec(e.summary)?.[1] ?? e.summary);
    return shutdownPlan({ today, tomorrow, tasks: this.vault.list("tasks"), doneToday });
  }

  /** Run the shutdown now: move unfinished to tomorrow and write the summary to today's page. */
  async runShutdown(): Promise<{ lines: string[]; moved: number; result: ActionResult }> {
    const s = this.shutdown();
    const { moved } = s.carryIds.length ? await this.rescheduleTasks(s.carryIds, "tomorrow") : { moved: 0 };
    const today = this.today();
    const result = await this.run({ kind: "shutdown.save", risk: "local_write", summary: `Shutdown saved to ${today}`, payload: { lines: s.lines }, apply: () => { for (const l of s.lines) this.vault.appendDaily(today, this.dailyHeading(today), "Shutdown", l); } });
    return { lines: s.lines, moved, result };
  }

  /** Year Rewind for a calendar year (default: this year, up to today). */
  yearWrapped(year?: number): YearWrapped {
    const zone = this.prefs.timezone;
    return yearWrapped({
      entries: this.vault.audit(), expenses: this.vault.list("expenses"), equity: this.vault.list("equity"), today: this.today(), year,
      dayOf: (iso) => DateTime.fromISO(iso).setZone(zone).toISODate() ?? iso.slice(0, 10), hourOf: (iso) => DateTime.fromISO(iso).setZone(zone).hour,
    });
  }

  async saveYear(year?: number): Promise<{ lines: string[]; result: ActionResult }> {
    const lines = yearLines(this.yearWrapped(year));
    const today = this.today();
    const result = await this.run({ kind: "wrapped.year", risk: "local_write", summary: `Year Rewind saved to ${today}`, payload: { lines }, apply: () => { for (const l of lines) this.vault.appendDaily(today, this.dailyHeading(today), "Rewind", l); } });
    return { lines, result };
  }

  async saveWrapped(): Promise<{ lines: string[]; result: ActionResult }> {
    const lines = wrappedLines(this.wrapped());
    const today = this.today();
    const result = await this.run({ kind: "wrapped.save", risk: "local_write", summary: `Weekly Wrapped saved to ${today}`, payload: { lines }, apply: () => { for (const l of lines) this.vault.appendDaily(today, this.dailyHeading(today), "Wrapped", l); } });
    return { lines, result };
  }

  xp() {
    const zone = this.prefs.timezone;
    return xpSummary(this.vault.audit(), this.today(), (iso) => DateTime.fromISO(iso).setZone(zone).toISODate() ?? iso.slice(0, 10), { routines: this.vault.list("routines").length });
  }

  /** What Jarvis did on its own: routine runs, alerts, recaps, snapshots, saved briefings and backups. */
  autopilotFeed(limit = 25) {
    const kinds = new Set(["routine.run", "alert.fired", "market.recap", "equity.snapshot", "briefing.save", "backup.create", "review.save", "digest.save", "wrapped.save", "wrapped.year", "shutdown.save"]);
    return this.vault.audit().filter((e) => kinds.has(e.kind) && e.outcome === "applied").slice(-limit).reverse().map((e) => ({ at: e.at, kind: e.kind, summary: e.summary }));
  }

  /** Watchlist overview: quotes, sparkline, range return, technical read, a rebased comparison, and the practice portfolio. */
  async markets(range: HistRange = "3mo") {
    const syms = this.tickers();
    const quotes = await this.sources.news.quotes(syms).catch(() => []);
    const hist = this.sources.news.history;
    const rows = await Promise.all(
      syms.map(async (sym) => {
        const hh = hist ? await hist.call(this.sources.news, sym, range).catch(() => undefined) : undefined;
        const pts = hh?.points ?? [];
        const q = quotes.find((x) => x.symbol === sym);
        const t = technicals(pts);
        const first = pts[0]?.close;
        const lastClose = pts[pts.length - 1]?.close;
        const note = this.vault.list("stocks").find((x) => x.symbol === sym);
        return {
          traj: trajectory(pts, 40),
          symbol: sym, name: q?.name, price: q?.price ?? lastClose, changePct: q?.changePct, volume: q?.volume,
          rangePct: first && lastClose ? Math.round(((lastClose - first) / first) * 1000) / 10 : undefined,
          spark: thin(pts.map((p) => p.close), 48), rsi: t.rsi, score: t.score,
          trend: t.signals.find((x) => x.label === "Trend")?.value, pos52: q?.high52 && q.low52 && q.price && q.high52 > q.low52 ? Math.round(((q.price - q.low52) / (q.high52 - q.low52)) * 100) : undefined,
          stance: note?.stance, target: note?.target, points: pts,
        };
      }),
    );
    const compare = rebase(rows.map((r) => ({ symbol: r.symbol, points: thin(r.points, 90) })));
    const withPct = rows.filter((r) => r.changePct !== undefined);
    const breadth = { up: withPct.filter((r) => (r.changePct ?? 0) > 0).length, down: withPct.filter((r) => (r.changePct ?? 0) < 0).length, flat: withPct.filter((r) => r.changePct === 0).length };
    const sorted = [...withPct].sort((a, b) => (b.changePct ?? 0) - (a.changePct ?? 0));
    return {
      range, asOf: this.nowIso(),
      rows: rows.map(({ points: _p, ...r }) => r),
      compare, breadth,
      best: sorted[0]?.symbol, worst: sorted[sorted.length - 1]?.symbol,
      avgChangePct: withPct.length ? Math.round((withPct.reduce((a, r) => a + (r.changePct ?? 0), 0) / withPct.length) * 100) / 100 : undefined,
      portfolio: await this.portfolio(),
      session: marketSession(this.now()),
      alerts: this.alerts().map((x) => ({ ...x, text: describeAlert(x) })),
      equity: this.equityHistory(),
    };
  }

  // ------------------------------------------------------------------ week planner, insights, search

  async moveTask(ref: string, day: string): Promise<ActionResult> {
    const t = this.vault.find("tasks", ref);
    if (!t) throw new Error(`No task "${ref}".`);
    const d = parseDayPhrase(day, this.now());
    if (!d) throw new Error("Which day?");
    const next: Task = { ...t, due: d, snoozedUntil: undefined, updatedAt: this.nowIso() };
    return this.run({ kind: "task.move", risk: "local_write", summary: `move "${t.title}" to ${d}`, payload: { id: t.id, day: d }, apply: () => this.vault.upsert("tasks", next) });
  }

  async week(days = 7) {
    const zone = this.prefs.timezone;
    const start = DateTime.fromISO(this.today(), { zone });
    const events = await this.sources.calendar.listEvents(start.toISO()!, start.plus({ days }).toISO()!).catch(() => []);
    const school = await this.school(days).catch(() => [] as CalendarEvent[]);
    return weekPlan({ today: this.today(), zone, tasks: this.vault.list("tasks"), events: [...events, ...school.map((e) => ({ ...e, title: `🎓 ${e.title}` }))], days });
  }

  insights() {
    const p = this.productivity(84);
    return {
      ...buildInsights({ today: this.today(), zone: this.prefs.timezone, since: this.startedOn(), scores: p.trend, tasks: this.vault.list("tasks"), focus: this.vault.focusSessions(), habits: this.vault.list("habits"), training: trainingSummary(this.vault.list("training"), this.today()), journal: journalSummary(this.vault.list("journal"), this.today()) }),
      money: this.money(),
    };
  }

  /** The first day there is any record in the vault (for charts that shouldn't show days before you started). */
  startedOn(): string | undefined {
    const z = this.prefs.timezone;
    const stamps = [...this.vault.list("tasks"), ...this.vault.list("habits"), ...this.vault.list("journal"), ...this.vault.list("notes")].map((x) => x.createdAt).filter(Boolean).sort();
    return stamps[0] ? DateTime.fromISO(stamps[0]).setZone(z).toISODate()! : undefined;
  }

  search(q: string): SearchHit[] {
    const v = this.vault;
    return searchItems(q, [
      ...v.list("tasks").filter((t) => t.status === "open").map((t) => ({ type: "task" as const, id: t.id, title: t.title, detail: [t.project && `+${t.project}`, t.due && `due ${t.due}`, ...t.tags].filter(Boolean).join(" ") })),
      ...v.list("notes").map((n) => ({ type: "note" as const, id: n.id, title: n.text.slice(0, 120), detail: n.kind })),
      ...v.list("projects").map((p) => ({ type: "project" as const, id: p.slug, title: p.name, detail: `${p.area ?? ""} ${p.status}` })),
      ...v.list("goals").map((g) => ({ type: "goal" as const, id: g.id, title: g.title, detail: `${g.area} ${g.why}` })),
      ...v.list("applications").map((a) => ({ type: "application" as const, id: a.id, title: a.company, detail: `${a.role} ${a.status}` })),
      ...v.list("stocks").map((x) => ({ type: "stock" as const, id: x.id, title: x.symbol, detail: x.thesis })),
      ...v.list("reading").map((r) => ({ type: "reading" as const, id: r.id, title: r.title, detail: `${r.kind} ${r.status}` })),
      ...v.list("players").map((p) => ({ type: "player" as const, id: p.id, title: p.name, detail: `${p.level} ${p.goals}` })),
      ...v.list("commitments").filter((c) => c.status === "open").map((c) => ({ type: "commitment" as const, id: c.id, title: c.text, detail: c.to ?? "" })),
    ]);
  }

  // ------------------------------------------------------------------ v8: details everywhere

  async updateTask(ref: string, patch: { title?: string; notes?: string; priority?: Task["priority"]; estimateMin?: number | null; tags?: string[]; addSubtask?: string; toggleSubtask?: string; removeSubtask?: string; dueTime?: string | null }): Promise<ActionResult> {
    const t = this.vault.find("tasks", ref);
    if (!t) throw new Error(`No task "${ref}".`);
    const next: Task = structuredClone(t);
    next.updatedAt = this.nowIso();
    const subs = (next.subtasks ??= []);
    let what = "updated";
    if (patch.title?.trim()) next.title = patch.title.trim();
    if (patch.notes !== undefined) { next.notes = patch.notes.slice(0, 5000); what = "notes"; }
    if (patch.priority) { next.priority = patch.priority; what = `priority ${patch.priority}`; }
    if (patch.estimateMin === null) delete next.estimateMin;
    else if (patch.estimateMin && patch.estimateMin > 0) { next.estimateMin = Math.round(patch.estimateMin); what = `estimate ${next.estimateMin}m`; }
    if (patch.tags) next.tags = [...new Set(patch.tags.map((x) => x.trim().replace(/^#/, "")).filter(Boolean))];
    if (patch.dueTime === null) delete next.dueTime;
    else if (patch.dueTime && /^([01]\d|2[0-3]):[0-5]\d$/.test(patch.dueTime)) next.dueTime = patch.dueTime;
    if (patch.addSubtask?.trim()) { subs.push({ id: newId("st"), text: patch.addSubtask.trim(), done: false }); what = `+ step ${patch.addSubtask.trim()}`; }
    if (patch.toggleSubtask) {
      const st = subs.find((x) => x.id === patch.toggleSubtask);
      if (!st) throw new Error("No such step.");
      st.done = !st.done;
      what = `${st.done ? "✓" : "↺"} ${st.text}`;
    }
    if (patch.removeSubtask) next.subtasks = subs.filter((x) => x.id !== patch.removeSubtask);
    return this.run({ kind: "task.update", risk: "local_write", summary: `${t.title}: ${what}`, payload: { id: t.id, ...patch }, apply: () => this.vault.upsert("tasks", next) });
  }

  moneyDepth() {
    return moneyDepth(this.vault.list("expenses"), this.today(), this.prefs.money.monthlyBudget);
  }

  taskStats() {
    return taskStats(this.vault.list("tasks"), this.today(), this.prefs.timezone);
  }

  timeProgress() {
    return timeProgress(this.now().setZone(this.prefs.timezone));
  }

  activity(opts: { group?: string; q?: string; limit?: number } = {}) {
    return buildActivity(this.vault.audit(), opts);
  }

  async month(month = this.today().slice(0, 7)) {
    const zone = this.prefs.timezone;
    const first = DateTime.fromISO(`${month}-01`, { zone });
    const from = first.startOf("week");
    const to = from.plus({ days: 42 });
    const [events, school, bills] = await Promise.all([
      this.sources.calendar.listEvents(from.toISO()!, to.toISO()!).catch(() => [] as CalendarEvent[]),
      this.school(Math.max(1, Math.ceil(to.diff(this.now(), "days").days))).catch(() => [] as CalendarEvent[]),
      this.sources.mail.bills().catch(() => []),
    ]);
    const extra = [
      ...this.vault.list("countdowns").map((c) => ({ day: c.day, kind: "countdown" as const, title: c.title })),
      ...this.vault.list("goals").filter((g) => g.targetDay && g.status === "active").map((g) => ({ day: g.targetDay!, kind: "goal" as const, title: g.title })),
      ...this.vault.list("applications").filter((a) => a.deadline && a.status !== "rejected").map((a) => ({ day: a.deadline!, kind: "deadline" as const, title: `Apply: ${a.company}` })),
      ...this.vault.list("projects").filter((p) => p.deadline && p.status === "active").map((p) => ({ day: p.deadline!, kind: "deadline" as const, title: `${p.name} deadline` })),
      ...bills.map((b) => ({ day: b.due, kind: "bill" as const, title: `${b.payee} $${b.amount}` })),
    ];
    return { month, cells: monthGrid({ month, zone, events: [...events, ...school.map((e) => ({ ...e, source: "canvas" }))], tasks: this.vault.list("tasks"), extra }) };
  }

  async stockDetail(symbol: string, range: HistRange = "6mo") {
    const sym = symbol.toUpperCase();
    const [quote] = await this.sources.news.quotes([sym]).catch(() => []);
    const history = this.sources.news.history ? await this.sources.news.history(sym, range).catch(() => undefined) : undefined;
    const pts = history?.points ?? [];
    const first = pts[0]?.close;
    const closes = pts.map((p) => p.close);
    const returns = closes.slice(1).map((c, i) => Math.log(c / closes[i]));
    const mean = returns.length ? returns.reduce((a, b) => a + b, 0) / returns.length : 0;
    const vol = returns.length > 2 ? Math.sqrt(returns.reduce((a, r) => a + (r - mean) ** 2, 0) / (returns.length - 1)) * Math.sqrt(252) * 100 : undefined;
    const news = await this.sources.news.headlines([sym]).catch(() => []);
    return {
      symbol: sym, quote, history, note: this.vault.list("stocks").find((x) => x.symbol === sym),
      stats: {
        rangeChangePct: first && quote ? Math.round(((quote.price - first) / first) * 1000) / 10 : undefined,
        rangeHigh: closes.length ? Math.max(...closes) : undefined,
        rangeLow: closes.length ? Math.min(...closes) : undefined,
        volatilityPct: vol !== undefined ? Math.round(vol * 10) / 10 : undefined,
        pos52: quote?.high52 && quote.low52 && quote.high52 > quote.low52 ? Math.round(((quote.price - quote.low52) / (quote.high52 - quote.low52)) * 100) : undefined,
      },
      news: news.slice(0, 5),
      technicals: technicals(pts),
      series: chartSeries(pts),
    };
  }

  /** Everything about one record: the record, computed facts, related items and its history. */
  async itemDetail(type: string, id: string): Promise<Record<string, unknown>> {
    const v = this.vault;
    const audit = v.audit();
    const today = this.today();
    const zone = this.prefs.timezone;
    if (type === "task") {
      const t = v.find("tasks", id);
      if (!t) throw new Error("Task not found.");
      const focus = v.focusSessions().filter((f) => f.taskId === t.id);
      const project = t.project ? v.list("projects").find((p) => p.slug === t.project) : undefined;
      const siblings = t.project ? v.list("tasks").filter((x) => x.project === t.project && x.id !== t.id && x.status === "open").slice(0, 6) : [];
      const goals = this.goals().filter((g) => g.project && g.project === t.project);
      const age = Math.round(DateTime.fromISO(today).diff(DateTime.fromISO(DateTime.fromISO(t.createdAt).setZone(zone).toISODate()!), "days").days);
      return { type, item: t, facts: { ageDays: age, focusMin: focus.reduce((a, f) => a + f.minutes, 0), focusSessions: focus.length, daysUntilDue: t.due ? Math.round(DateTime.fromISO(t.due).diff(DateTime.fromISO(today), "days").days) : undefined, steps: t.subtasks?.length ?? 0, stepsDone: (t.subtasks ?? []).filter((s) => s.done).length }, project, siblings, goals: goals.map((g) => ({ id: g.id, title: g.title, pct: g.progress.pct })), history: historyFor(audit, t.id, t.title) };
    }
    if (type === "goal") {
      const g = this.goals().find((x) => x.id === id);
      if (!g) throw new Error("Goal not found.");
      const tasks = g.project ? v.list("tasks").filter((x) => x.project === g.project).slice(0, 12) : [];
      const habit = g.habitId ? v.list("habits").find((h) => h.id === g.habitId) : undefined;
      return { type, item: g, tasks, habit, history: historyFor(audit, g.id, g.title) };
    }
    if (type === "application") {
      const a = v.list("applications").find((x) => x.id === id);
      if (!a) throw new Error("Application not found.");
      const tasks = v.list("tasks").filter((x) => x.title.toLowerCase().includes(a.company.toLowerCase())).slice(0, 8);
      const notes = v.list("notes").filter((x) => x.text.toLowerCase().includes(a.company.toLowerCase())).slice(0, 6);
      return { type, item: a, facts: { daysTracked: Math.round(DateTime.fromISO(today).diff(DateTime.fromISO(a.createdAt.slice(0, 10)), "days").days), daysToDeadline: a.deadline ? Math.round(DateTime.fromISO(a.deadline).diff(DateTime.fromISO(today), "days").days) : undefined }, tasks, notes, history: historyFor(audit, a.id, a.company) };
    }
    if (type === "player") {
      const p = v.list("players").find((x) => x.id === id);
      if (!p) throw new Error("Player not found.");
      const sessions = v.list("sessions").filter((s) => s.players.some((n) => n.toLowerCase() === p.name.toLowerCase())).sort((a, b) => b.day.localeCompare(a.day));
      const focusCounts = new Map<string, number>();
      for (const s of sessions) for (const f of s.focus.split(/[+,&/]| and /).map((x) => x.trim().toLowerCase()).filter(Boolean)) focusCounts.set(f, (focusCounts.get(f) ?? 0) + 1);
      return { type, item: p, sessions: sessions.slice(0, 15), facts: { sessions: sessions.length, minutes: sessions.reduce((a, s) => a + s.minutes, 0), first: sessions[sessions.length - 1]?.day, last: sessions[0]?.day }, topics: [...focusCounts].map(([topic, n]) => ({ topic, n })).sort((a, b) => b.n - a.n).slice(0, 6), history: historyFor(audit, p.id, p.name) };
    }
    if (type === "project") {
      const p = v.list("projects").find((x) => x.slug === id);
      if (!p) throw new Error("Project not found.");
      const tasks = v.list("tasks").filter((x) => x.project === p.slug);
      const focus = v.focusSessions().filter((f) => tasks.some((t) => t.id === f.taskId));
      return { type, item: p, open: tasks.filter((t) => t.status === "open"), done: tasks.filter((t) => t.status === "done").slice(-8).reverse(), facts: { open: tasks.filter((t) => t.status === "open").length, done: tasks.filter((t) => t.status === "done").length, focusMin: focus.reduce((a, f) => a + f.minutes, 0), daysToDeadline: p.deadline ? Math.round(DateTime.fromISO(p.deadline).diff(DateTime.fromISO(today), "days").days) : undefined }, goals: this.goals().filter((g) => g.project === p.slug).map((g) => ({ id: g.id, title: g.title, pct: g.progress.pct })), history: historyFor(audit, p.slug, p.name) };
    }
    if (type === "stock") return { type, ...(await this.stockDetail(id)) };
    throw new Error(`Unknown type "${type}".`);
  }

  // ------------------------------------------------------------------ notifications & phone settings

  async setNotify(patch: Partial<Preferences["notify"]>): Promise<ActionResult> {
    const next = structuredClone(this.prefs);
    next.notify = { ...next.notify, ...patch };
    if (patch.email === "") delete next.notify.email;
    return this.run({ kind: "prefs.notify", risk: "local_write", summary: `notifications: ${Object.keys(patch).join(", ")}`, payload: { ...patch }, apply: () => { this.vault.savePreferences(next); this.prefs.notify = next.notify; } });
  }

  async setPhone(patch: Partial<Preferences["phone"]>): Promise<ActionResult> {
    const next = structuredClone(this.prefs);
    next.phone = { ...next.phone, ...patch };
    return this.run({ kind: "prefs.phone", risk: "local_write", summary: `phone access ${next.phone.enabled ? "on" : "off"}`, payload: { enabled: next.phone.enabled }, apply: () => { this.vault.savePreferences(next); this.prefs.phone = next.phone; } });
  }

  async setTheme(theme: Preferences["theme"]): Promise<ActionResult> {
    const next = structuredClone(this.prefs);
    next.theme = theme;
    return this.run({ kind: "prefs.theme", risk: "local_write", summary: `theme ${theme}`, payload: { theme }, apply: () => { this.vault.savePreferences(next); this.prefs.theme = theme; } });
  }

  private findByName<K extends "players" | "applications">(coll: K, ref: string, name: (x: K extends "players" ? Player : Application) => string) {
    const items = this.vault.list(coll) as (K extends "players" ? Player : Application)[];
    const exact = items.filter((x) => x.id === ref || name(x).toLowerCase() === ref.trim().toLowerCase());
    if (exact.length === 1) return exact[0];
    const pre = items.filter((x) => x.id.startsWith(ref) || name(x).toLowerCase().startsWith(ref.trim().toLowerCase()));
    if (pre.length === 1) return pre[0];
    throw new Error(pre.length ? `"${ref}" matches several — be more specific.` : `Nothing called "${ref}".`);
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

function atomicWriteFile(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, file);
}

function safeLink(link?: string): string | undefined {
  const l = link?.trim();
  return l && /^https?:\/\//i.test(l) ? l.slice(0, 500) : undefined;
}

function parseDayPhrase(phrase: string, now: DateTime): string | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(phrase.trim())) return phrase.trim();
  return parseDay(phrase, now);
}

/** Private Canvas calendar feed link(s) from JARVIS_CANVAS_ICS. */
export const canvasUrls = (env: NodeJS.ProcessEnv) => (env.JARVIS_CANVAS_ICS ?? "").split(/[\s,]+/).map((u) => u.trim()).filter((u) => /^(https|webcal):\/\//i.test(u));

/** "Project II [BUS 511-01 Fall 2026]" → "Project II · BUS 511". */
export function cleanCanvasTitle(t: string): string {
  const m = t.match(/^(.*?)\s*\[([A-Z]{2,5})[\s-]?(\d{3})[^\]]*\]\s*$/);
  return m ? `${m[1].trim()} · ${m[2]} ${m[3]}` : t.trim();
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
