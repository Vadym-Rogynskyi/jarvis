import fs from "node:fs";
import { DateTime } from "luxon";
import { Vault, newId } from "../memory/vault";
import { makeClock, isoDay, type Clock } from "../core/dates";
import { parseCapture, slugify, type ParsedCapture } from "../core/capture";
import { composeBriefing, renderBriefingMarkdown, type Briefing } from "../core/briefing";
import { fixtureSources, liveSources } from "../integrations/sources";
import type { SourceStatus, Sources } from "../integrations/types";
import {
  ExecutorRegistry,
  runAction,
  type Action,
  type ActionContext,
  type ActionResult,
} from "../safety/actions";
import type { Commitment, Note, PendingAction, Preferences, Project, Task } from "../memory/schemas";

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
    this.sources = opts.sources ?? (opts.fixtures ? fixtureSources(this.clock.now()) : liveSources(this.vault));
    this.executors = opts.executors ?? defaultExecutors(this.vault, Boolean(opts.fixtures));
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
          case "task": {
            const t: Task = {
              id: newId("t"), createdAt: at, updatedAt: at, source, title: parsed.text, status: "open",
              priority: parsed.priority, project: parsed.project, tags: parsed.tags, people: parsed.people,
              due: parsed.due, dueTime: parsed.dueTime, estimateMin: parsed.estimateMin,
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
        const line = parsed.kind === "log" ? `${time} ${parsed.text}` : `${time} [${parsed.kind}] ${parsed.text}${id ? ` \`${id}\`` : ""}`;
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

  async completeTask(ref: string): Promise<{ task: Task; result: ActionResult }> {
    const task = this.vault.find("tasks", ref);
    const at = this.nowIso();
    const today = this.today();
    const result = await this.run({
      kind: "task.complete",
      risk: "local_write",
      summary: `mark done: "${task.title}"`,
      payload: { id: task.id },
      apply: () => {
        this.vault.upsert("tasks", { ...task, status: "done", completedAt: at, updatedAt: at });
        if (task.project) this.touchProject(task.project, at);
        this.vault.appendDaily(today, this.dailyHeading(today), "Done", `${this.now().toFormat("HH:mm")} ${task.title} \`${task.id}\``);
      },
    });
    return { task, result };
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
    return [this.sources.calendar.status(), this.sources.mail.status(), this.sources.news.status()];
  }

  async briefing(date = this.today()): Promise<Briefing> {
    const zone = this.prefs.timezone;
    const day = DateTime.fromISO(date, { zone });
    const yesterday = isoDay(day.minus({ days: 1 }));
    const tasks = this.vault.list("tasks");
    const [events, mail, bills, news, quotes] = await Promise.all([
      this.sources.calendar.listEvents(day.toISO() as string, day.plus({ days: 1 }).toISO() as string),
      this.sources.mail.needsReply(),
      this.sources.mail.bills(),
      this.sources.news.headlines(this.prefs.watchlist.topics),
      this.sources.news.quotes(this.prefs.watchlist.tickers),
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
export function defaultExecutors(vault: Vault, fixtures: boolean): ExecutorRegistry {
  const reg = new ExecutorRegistry();
  if (fixtures) {
    reg.register("outbox.send", (payload) => {
      fs.appendFileSync(vault.file("outbox.jsonl"), JSON.stringify({ at: new Date().toISOString(), payload }) + "\n", "utf8");
      return { delivered: "outbox.jsonl (simulated)" };
    });
  }
  return reg;
}
