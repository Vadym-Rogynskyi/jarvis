import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { DateTime } from "luxon";
import { Assistant } from "../app/assistant";
import { Vault, VaultError, resolveVaultRoot, type CollectionName } from "../memory/vault";
import { parseDay, parseTime, relativeDay, isValidZone } from "../core/dates";
import { rankTasks } from "../core/priority";
import { renderBriefingMarkdown, renderBriefingText, weatherWord } from "../core/briefing";
import { countdownLines, describeRepeat, habitRate, habitStreak, isScheduled, renderReviewMarkdown } from "../core/life";
import { INTEGRATIONS, envConfigured, loadEnvFiles } from "../integrations/sources";
import { makeStyler, parseArgv, splitArgs, str, UsageError, type ParsedArgs } from "./ui";
import type { ActionResult } from "../safety/actions";
import { API_VERSION, createJarvisServer } from "../server/server";
import { AGENTS, runAgent } from "../agents/agents";
import { clearTokens, googleConfig, loadTokens } from "../integrations/google";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export interface CliIO {
  out(text: string): void;
  err(text: string): void;
  /** Ask a yes/no question; true only for an exact "yes". */
  confirm(question: string): Promise<boolean>;
  interactive: boolean;
  color: boolean;
  env: NodeJS.ProcessEnv;
}

export const HELP = `Jarvis — local-first personal assistant

Usage: jarvis <command> [options]

Daily
  briefing [--date D] [--save] [--md]   Morning overview: schedule, priorities, deadlines, promises,
                                         inbox, bills, projects, markets, news, yesterday   (alias: b)
  capture "<text>" [--explain]          Quick capture; Jarvis files it as task/note/idea/promise/log (alias: c)
                                         markers: t: n: i: c: l:  +project #tag @person ! !! !low
                                         due:fri "by dec 15" tomorrow "at 3pm" ~30m
  log ["text"]                          Add to today's log (no text: show today's page)
  today                                 Show today's daily page

Tasks & promises
  tasks [--all] [--project P]           Open tasks, best first (alias: t)
  done <id>...                          Complete tasks (id prefix is enough)
  reopen <id>                           Undo a completion
  snooze <id> <when>                    Hide until a day (tomorrow, mon, dec 20, 3d)
  promises [--all]                      What you promised people
  kept <id> | dropped <id>              Close a promise
  notes [--project P] [--limit N]       Notes and ideas

Life
  habit [list] | add "<name>" [--days "mon wed fri"|weekdays] | done <name> | undo <name> | archive <name>
  focus [minutes] [task-id]             Focus timer in the terminal (default 25m); logs the session
  spend <amount> "<what>" [#category]   Log spending (or capture "$12 lunch"); money [--budget 600] shows the month
  countdown [list] | add "<title>" --on <day> | remove <id>
  review [--last] [--save]              Weekly review: wins, slipped, habits, focus, money, next week
  wrap [--roll]                         End-of-day wrap-up; --roll moves unfinished work to tomorrow
  location "<City, ST>"                 Set your city for weather;  weather · news   show live data

AI & productivity
  ask [--agent chief|planner|inbox|research|coach|money] "<question>"   Talk to a Jarvis agent
  agents                                List the agents
  plan [--apply local|google]           Time-block today's free time with your best tasks
  score                                 Productivity score today + last 7 days
  tech                                  AI & technology headlines (Hacker News + news)
  connect google | disconnect google    Google Calendar + Gmail (read-only); see docs/JARVIS_CLI.md

Projects, calendar, watchlist
  project list | add "<name>" [--area A] [--deadline D] | show <slug> | pause|resume|finish <slug>
  event add "<title>" --on <day> [--at 15:00] [--for 90m] [--where X]  |  event list [--date D]
  watch [add|remove] AAPL WMT topic:ai  Tickers and news topics for the briefing

Safety
  pending                               External actions waiting for your approval
  approve <id> | reject <id>            Run (after typed confirmation) or discard
  outbox "<to>" "<subject>" ["body"]    Try the approval flow (needs --fixtures; writes outbox.jsonl only)
  audit [--limit N]                     What Jarvis did, newest last

School, coaching, club, career
  school [--days 14]                    Canvas assignments due soon (Settings → Canvas link)
  coach [list] | log [--minutes 90] [--focus "serve"] [--players "A, B"] | player "<name>" [--level L] [--goals G]
  stock [list] | add <SYM> [--thesis "..."] [--stance bull|bear|hold|watch] [--target 250] | remove <SYM> | digest
  job [list] | add "<company>" [--role R] [--deadline D] [--link URL] | move <company> <idea|applied|interview|offer|rejected>
  suggest                               What Jarvis suggests right now
  remember "<fact>"                     Add a fact to About me (every agent reads it)

Goals, journal, training, reading
  goal [list] | add "<title>" [--target "may 1"] [--milestones "a; b; c"] [--why W] [--area A]
       | done <goal> <milestone words> | progress <goal> --current 12 | achieved <goal>
  journal --mood 1-5 [--energy 1-5] [--win "..."] [--gratitude "..."]   or just: journal
  train --minutes 60 [--kind tennis|gym|run|mobility|match] [--rpe 1-10] [--notes "..."]   or: train (summary)
  read [list] | add "<title or link>" [--kind book|video|paper] | done <id>
  week                                  The next 7 days: events + tasks per day
  insights                              Trends, streaks and highlights
  find "<words>"                        Search everything

Safety net
  undo                                  Undo the last change Jarvis made (keeps 30 steps)
  backup                                Copy your vault to Documents/Jarvis Backups (also weekly, automatically)

App
  app [--port 4777] [--no-open]         Open the Jarvis dashboard app (animated, clickable) in its own window

Setup
  init [--name N] [--timezone TZ] [--example]   Create the vault (default ~/Jarvis or JARVIS_VAULT)
  doctor                                Check vault files, config and connectors (exit 1 on failure)
  shell                                 Interactive mode; plain lines are captured

Global options
  --vault <path>   --dry-run (show changes, write nothing)   --json   --no-color
  --fixtures (sample calendar/mail/news data)   --now <ISO> (pin the clock)
`;

const ALIASES: Record<string, string> = { j: "ask", chat: "ask", b: "briefing", brief: "briefing", c: "capture", add: "capture", t: "tasks", ls: "tasks", promise: "promises" };

interface Ctx {
  args: ParsedArgs;
  io: CliIO;
  vault: Vault;
  json: boolean;
  st: ReturnType<typeof makeStyler>;
}

const bar = (pct: number) => "█".repeat(Math.max(0, Math.min(10, Math.round(pct / 10)))).padEnd(10, "░");

export async function run(argv: string[], ioOverride?: Partial<CliIO>): Promise<number> {
  const io = defaultIO(ioOverride);
  let args: ParsedArgs;
  try {
    args = parseArgv(argv);
  } catch (e) {
    io.err(`${(e as Error).message}\n`);
    return 2;
  }
  const command = args.command ? (ALIASES[args.command] ?? args.command) : undefined;
  const st = makeStyler(io.color && !args.flags["no-color"] && !io.env.NO_COLOR);
  if (!command || command === "help" || (args.flags.help && !command)) {
    io.out(HELP);
    return 0;
  }
  const vault = new Vault(resolveVaultRoot(str(args.flags, "vault"), io.env));
  loadEnvFiles(vault.root, io.env);
  const ctx: Ctx = { args, io, vault, json: Boolean(args.flags.json), st };
  try {
    const handler = COMMANDS[command];
    if (!handler) throw new UsageError(`Unknown command "${args.command}". Run \`jarvis help\`.`);
    return await handler(ctx);
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(`${st.err("Usage:")} ${e.message}\n`);
      return 2;
    }
    if (e instanceof VaultError) {
      io.err(`${st.err("Vault:")} ${e.message}\n`);
      return 1;
    }
    io.err(`${st.err("Error:")} ${(e as Error).message}\n`);
    if (io.env.JARVIS_DEBUG) io.err(`${(e as Error).stack}\n`);
    return 1;
  }
}

function defaultIO(o: Partial<CliIO> = {}): CliIO {
  const interactive = o.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  return {
    out: o.out ?? ((t) => process.stdout.write(t)),
    err: o.err ?? ((t) => process.stderr.write(t)),
    interactive,
    color: o.color ?? Boolean(process.stdout.isTTY),
    env: o.env ?? process.env,
    confirm:
      o.confirm ??
      ((q) =>
        new Promise<boolean>((resolve) => {
          const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
          rl.question(`${q}: `, (a) => {
            rl.close();
            resolve(a.trim().toLowerCase() === "yes");
          });
        })),
  };
}

function assistant(ctx: Ctx): Assistant {
  const f = ctx.args.flags;
  return new Assistant({
    vault: ctx.vault,
    mode: f["dry-run"] ? "dry-run" : "live",
    fixtures: Boolean(f.fixtures) || ctx.io.env.JARVIS_FIXTURES === "1",
    now: str(f, "now") ?? ctx.io.env.JARVIS_NOW,
    interactive: ctx.io.interactive,
    confirm: ctx.io.confirm,
    show: (t) => ctx.io.out(`${t}\n`),
    env: ctx.io.env,
  });
}

function emit(ctx: Ctx, data: unknown, text: () => string): number {
  ctx.io.out(ctx.json ? JSON.stringify(data, null, 2) + "\n" : text());
  return 0;
}

function outcomeNote(ctx: Ctx, r: ActionResult): string {
  switch (r.outcome) {
    case "simulated":
      return ctx.st.dim(" (dry run, nothing written)");
    case "declined":
      return ctx.st.warn(" (cancelled)");
    case "queued":
      return ctx.st.warn(` (waiting for approval: jarvis approve ${r.pendingId})`);
    case "failed":
      return ctx.st.err(` (failed: ${r.error})`);
    default:
      return "";
  }
}

function needText(ctx: Ctx, what: string): string {
  const text = ctx.args.positionals.join(" ").trim();
  if (!text) throw new UsageError(`${what} needs text, e.g. jarvis ${ctx.args.command} "..."`);
  return text;
}

function dayFlag(a: Assistant, value: string | undefined, label: string): string | undefined {
  if (value === undefined) return undefined;
  const d = parseDay(value, a.now());
  if (!d) throw new UsageError(`Can't read ${label} "${value}". Try today, fri, dec 15, 2026-12-15, 3d.`);
  return d;
}

type Handler = (ctx: Ctx) => Promise<number>;

const COMMANDS: Record<string, Handler> = {
  async init(ctx) {
    const tz = str(ctx.args.flags, "timezone");
    if (tz && !isValidZone(tz)) throw new UsageError(`Unknown timezone "${tz}" (example: America/New_York)`);
    const created = ctx.vault.init({ name: str(ctx.args.flags, "name"), timezone: tz });
    let seeded = 0;
    if (ctx.args.flags.example) seeded = await seedExample(assistant(ctx));
    return emit(ctx, { vault: ctx.vault.root, created, seeded }, () =>
      [
        `${ctx.st.ok("✓")} Vault ready at ${ctx.vault.root}`,
        created.length ? `  created: ${created.join(", ")}` : "  (already existed, nothing overwritten)",
        seeded ? `  added ${seeded} example items; remove them any time` : "",
        `Next: jarvis capture "Call the bank tomorrow at 10am !"  then  jarvis briefing`,
        "",
      ].filter(Boolean).join("\n") + "\n",
    );
  },

  async capture(ctx) {
    const a = assistant(ctx);
    const text = needText(ctx, "capture");
    if (ctx.args.flags.explain) {
      const parsed = a.parse(text);
      return emit(ctx, parsed, () => JSON.stringify(parsed, null, 2) + "\n");
    }
    const r = await a.capture(text);
    const p = r.parsed;
    const bits = [
      p.project ? `+${p.project}` : "",
      p.due ? `due ${relativeDay(p.due, a.today())} (${p.due})${p.dueTime ? ` ${p.dueTime}` : ""}` : p.dueTime ? `at ${p.dueTime}` : "",
      p.priority !== "normal" ? p.priority : "",
      p.to ? `to ${p.to}` : "",
      p.repeat ? `↻ ${describeRepeat(p.repeat)}` : "",
      p.amount ? `$${p.amount.toFixed(2)} · ${p.category}` : "",
      p.estimateMin ? `~${p.estimateMin}m` : "",
      p.tags.length ? p.tags.map((t) => `#${t}`).join(" ") : "",
      p.people.length ? p.people.map((x) => `@${x}`).join(" ") : "",
    ].filter(Boolean);
    return emit(ctx, { ...r }, () =>
      `${ctx.st.ok("✓")} ${p.kind}: ${p.text}${r.id ? ctx.st.dim(`  ${r.id}`) : ""}${outcomeNote(ctx, r.result)}\n` +
        (bits.length ? `  ${ctx.st.dim(bits.join(" · "))}\n` : "") +
        (r.createdProject ? `  ${ctx.st.dim(`new project +${r.createdProject} created`)}\n` : ""),
    );
  },

  async briefing(ctx) {
    const a = assistant(ctx);
    const date = dayFlag(a, str(ctx.args.flags, "date"), "--date") ?? a.today();
    const b = await a.briefing(date);
    let saved = "";
    if (ctx.args.flags.save) {
      const r = await a.saveBriefing(b);
      saved = r.outcome === "applied" ? `\n${ctx.st.dim(`Saved to ${path.join("daily", `${date}.md`)}`)}\n` : outcomeNote(ctx, r);
    }
    if (ctx.args.flags.md) return emit(ctx, b, () => renderBriefingMarkdown(b) + "\n");
    return emit(ctx, b, () => renderBriefingText(b, ctx.st) + saved);
  },

  async tasks(ctx) {
    const a = assistant(ctx);
    const today = a.today();
    const project = str(ctx.args.flags, "project")?.replace(/^\+/, "");
    let tasks = ctx.vault.list("tasks").filter((t) => !project || t.project === project);
    if (ctx.args.flags.all) {
      tasks = tasks.sort((x, y) => x.status.localeCompare(y.status) || x.createdAt.localeCompare(y.createdAt));
      return emit(ctx, tasks, () => tasks.map((t) => `${t.status === "done" ? ctx.st.ok("✓") : "○"} ${t.title}${ctx.st.dim(`  ${t.id}`)}`).join("\n") + "\n");
    }
    const ranked = rankTasks(tasks, today, ctx.vault.list("projects"));
    const hidden = tasks.filter((t) => t.status === "open" && t.snoozedUntil && t.snoozedUntil > today).length;
    return emit(ctx, ranked.map((r) => ({ ...r.item, score: r.score, reasons: r.reasons })), () => {
      if (!ranked.length) return `No open tasks${project ? ` in +${project}` : ""}.${hidden ? ` (${hidden} snoozed)` : ""}\n`;
      const lines = ranked.map((r, i) => {
        const t = r.item;
        const due = t.due ? relativeDay(t.due, today) : "";
        const paint = t.due && t.due < today ? ctx.st.warn : (s: string) => s;
        const meta = [due, t.dueTime, t.project ? `+${t.project}` : "", t.priority !== "normal" ? t.priority : "", t.repeat ? `↻ ${describeRepeat(t.repeat)}` : "", t.id].filter(Boolean).join(" · ");
        return `${String(i + 1).padStart(2)}. ${paint(t.title)}  ${ctx.st.dim(meta)}`;
      });
      return lines.join("\n") + (hidden ? `\n${ctx.st.dim(`   + ${hidden} snoozed`)}` : "") + "\n";
    });
  },

  async done(ctx) {
    if (!ctx.args.positionals.length) throw new UsageError("done needs a task id, e.g. jarvis done t_k3f");
    const a = assistant(ctx);
    const out: string[] = [];
    for (const ref of ctx.args.positionals) {
      const { task, result, next } = await a.completeTask(ref);
      out.push(`${ctx.st.ok("✓")} done: ${task.title}${outcomeNote(ctx, result)}${next && result.outcome === "applied" ? ctx.st.dim(`  ↻ next: ${next.due} ${next.id}`) : ""}`);
    }
    ctx.io.out(out.join("\n") + "\n");
    return 0;
  },

  async reopen(ctx) {
    const ref = ctx.args.positionals[0];
    if (!ref) throw new UsageError("reopen needs a task id");
    const r = await assistant(ctx).reopenTask(ref);
    ctx.io.out(`↺ reopened${outcomeNote(ctx, r)}\n`);
    return 0;
  },

  async snooze(ctx) {
    const [ref, ...when] = ctx.args.positionals;
    if (!ref || !when.length) throw new UsageError("snooze <id> <when>, e.g. jarvis snooze t_k3f mon");
    const a = assistant(ctx);
    const day = dayFlag(a, when.join(" "), "when")!;
    const { task, result } = await a.snoozeTask(ref, day);
    ctx.io.out(`💤 ${task.title} until ${day}${outcomeNote(ctx, result)}\n`);
    return 0;
  },

  async promises(ctx) {
    const a = assistant(ctx);
    const list = ctx.vault.list("commitments").filter((c) => ctx.args.flags.all || c.status === "open");
    return emit(ctx, list, () =>
      list.length
        ? list.map((c) => `${c.status === "open" ? "○" : c.status === "kept" ? ctx.st.ok("✓") : "✗"} ${c.to ? `To ${c.to}: ` : ""}${c.text}${ctx.st.dim(`  ${[c.due ? relativeDay(c.due, a.today()) : "", c.id].filter(Boolean).join(" · ")}`)}`).join("\n") + "\n"
        : "No open promises.\n",
    );
  },

  async kept(ctx) {
    return closePromise(ctx, "kept");
  },
  async dropped(ctx) {
    return closePromise(ctx, "dropped");
  },

  async notes(ctx) {
    assistant(ctx);
    const project = str(ctx.args.flags, "project")?.replace(/^\+/, "");
    const limit = Number(str(ctx.args.flags, "limit") ?? 20);
    const notes = ctx.vault
      .list("notes")
      .filter((n) => !project || n.project === project)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit);
    return emit(ctx, notes, () =>
      notes.length ? notes.map((n) => `${n.kind === "idea" ? "💡" : "•"} ${n.text}${ctx.st.dim(`  ${[n.project ? `+${n.project}` : "", n.createdAt.slice(0, 10), n.id].filter(Boolean).join(" · ")}`)}`).join("\n") + "\n" : "No notes yet.\n",
    );
  },

  async log(ctx) {
    const a = assistant(ctx);
    const text = ctx.args.positionals.join(" ").trim();
    if (!text) return COMMANDS.today(ctx);
    const r = await a.log(text);
    ctx.io.out(`${ctx.st.ok("✓")} logged${outcomeNote(ctx, r)}\n`);
    return 0;
  },

  async today(ctx) {
    const a = assistant(ctx);
    const page = ctx.vault.readDaily(a.today());
    ctx.io.out(page ?? `Nothing in today's page yet (${a.today()}).\n`);
    return 0;
  },

  async project(ctx) {
    const a = assistant(ctx);
    const [sub = "list", ...rest] = ctx.args.positionals;
    const f = ctx.args.flags;
    if (sub === "list") {
      const projects = ctx.vault.list("projects").filter((p) => f.all || p.status !== "done");
      const tasks = ctx.vault.list("tasks");
      return emit(ctx, projects, () =>
        projects.length
          ? projects.map((p) => {
              const open = tasks.filter((t) => t.project === p.slug && t.status === "open").length;
              return `${p.status === "active" ? "●" : p.status === "paused" ? "◌" : ctx.st.ok("✓")} ${p.name}${ctx.st.dim(`  +${p.slug} · ${open} open${p.deadline ? ` · deadline ${relativeDay(p.deadline, a.today())}` : ""}${p.area ? ` · ${p.area}` : ""}`)}`;
            }).join("\n") + "\n"
          : 'No projects yet. jarvis project add "BUS 583" --area school --deadline dec 18\n',
      );
    }
    if (sub === "add") {
      const name = rest.join(" ").trim();
      if (!name) throw new UsageError('project add "<name>"');
      const { project, result } = await a.addProject(name, {
        area: str(f, "area"),
        deadline: dayFlag(a, str(f, "deadline"), "--deadline"),
      });
      ctx.io.out(`${ctx.st.ok("✓")} project ${project.name} (+${project.slug})${outcomeNote(ctx, result)}\n`);
      return 0;
    }
    if (sub === "show") {
      const p = ctx.vault.find("projects", (rest[0] ?? "").replace(/^\+/, ""));
      const tasks = rankTasks(ctx.vault.list("tasks").filter((t) => t.project === p.slug), a.today());
      const notes = ctx.vault.list("notes").filter((n) => n.project === p.slug);
      const file = ctx.vault.projectNotesPath(p.slug);
      return emit(ctx, { project: p, tasks: tasks.map((r) => r.item), notes }, () =>
        [
          ctx.st.bold(`${p.name}  +${p.slug}`),
          ctx.st.dim([p.status, p.area, p.deadline ? `deadline ${p.deadline}` : ""].filter(Boolean).join(" · ")),
          "",
          ctx.st.accent("Next tasks"),
          ...(tasks.length ? tasks.map((r) => `  ○ ${r.item.title}${ctx.st.dim(`  ${r.item.id}`)}`) : ["  (none: add one with +" + p.slug + ")"]),
          ctx.st.accent("Notes"),
          ...(notes.length ? notes.map((n) => `  • ${n.text}`) : ["  (none)"]),
          ctx.st.dim(`Long-form notes: ${file}`),
          "",
        ].join("\n"),
      );
    }
    const statusMap: Record<string, "active" | "paused" | "done"> = { pause: "paused", resume: "active", finish: "done" };
    if (statusMap[sub]) {
      const r = await a.setProjectStatus((rest[0] ?? "").replace(/^\+/, ""), statusMap[sub]);
      ctx.io.out(`${ctx.st.ok("✓")} ${statusMap[sub]}${outcomeNote(ctx, r)}\n`);
      return 0;
    }
    throw new UsageError("project list | add | show | pause | resume | finish");
  },

  async event(ctx) {
    const a = assistant(ctx);
    const [sub = "list", ...rest] = ctx.args.positionals;
    const f = ctx.args.flags;
    if (sub === "add") {
      const title = rest.join(" ").trim();
      if (!title) throw new UsageError('event add "<title>" --on <day> [--at 15:00] [--for 90m]');
      const day = dayFlag(a, str(f, "on") ?? "today", "--on")!;
      const atRaw = str(f, "at");
      const time = atRaw ? parseTime(atRaw) : undefined;
      if (atRaw && !time) throw new UsageError(`Can't read time "${atRaw}". Try 15:00 or 3pm.`);
      const forRaw = str(f, "for") ?? "60m";
      const m = forRaw.match(/^(\d+)\s*(m|min|h|hr)?$/i);
      if (!m) throw new UsageError(`Can't read duration "${forRaw}". Try 45m or 2h.`);
      const minutes = Number(m[1]) * (m[2]?.toLowerCase().startsWith("h") ? 60 : 1);
      const r = await a.addLocalEvent(title, day, time ?? undefined, minutes, str(f, "where"));
      ctx.io.out(`${ctx.st.ok("✓")} ${title} · ${day}${time ? ` ${time}` : " all day"}${outcomeNote(ctx, r)}\n`);
      return 0;
    }
    if (sub === "list") {
      const date = dayFlag(a, str(f, "date"), "--date") ?? a.today();
      const day = DateTime.fromISO(date, { zone: a.prefs.timezone });
      const events = await a.sources.calendar.listEvents(day.toISO() as string, day.plus({ days: 1 }).toISO() as string);
      return emit(ctx, events, () =>
        events.length
          ? events.map((e) => `${e.allDay ? "all day     " : `${DateTime.fromISO(e.start).setZone(a.prefs.timezone).toFormat("HH:mm")}–${DateTime.fromISO(e.end).setZone(a.prefs.timezone).toFormat("HH:mm")} `} ${e.title}${e.location ? ctx.st.dim(`  ${e.location}`) : ""}`).join("\n") + "\n"
          : `No events on ${date}.\n`,
      );
    }
    throw new UsageError("event add | list");
  },

  async watch(ctx) {
    const a = assistant(ctx);
    const [sub = "list", ...items] = ctx.args.positionals;
    if (sub === "list") {
      const w = a.prefs.watchlist;
      return emit(ctx, w, () => `Tickers: ${w.tickers.join(", ") || "(none)"}\nTopics:  ${w.topics.join(", ") || "(none)"}\n`);
    }
    if (sub !== "add" && sub !== "remove") throw new UsageError("watch [list|add|remove] AAPL topic:ai");
    if (!items.length) throw new UsageError("watch add AAPL WMT topic:ai");
    const topics = items.filter((i) => i.startsWith("topic:")).map((i) => i.slice(6));
    const tickers = items.filter((i) => !i.startsWith("topic:"));
    const bad = tickers.find((t) => !/^[A-Za-z.^-]{1,10}$/.test(t));
    if (bad) throw new UsageError(`"${bad}" doesn't look like a ticker. Use topic:${bad} for a news topic.`);
    const r = await a.updateWatchlist({ tickers, topics }, sub === "remove");
    ctx.io.out(`${ctx.st.ok("✓")} watchlist updated${outcomeNote(ctx, r)}\n`);
    return 0;
  },

  async pending(ctx) {
    assistant(ctx);
    const list = ctx.vault.list("pending").filter((p) => ctx.args.flags.all || p.status === "pending");
    return emit(ctx, list, () =>
      list.length
        ? list.map((p) => `${p.status === "pending" ? ctx.st.warn("⏳") : "•"} ${p.summary}${ctx.st.dim(`  ${p.kind} · ${p.status} · ${p.id}`)}${p.irreversible ? ctx.st.err("  irreversible") : ""}`).join("\n") + "\n"
        : "Nothing waiting for approval.\n",
    );
  },

  async approve(ctx) {
    const ref = ctx.args.positionals[0];
    if (!ref) throw new UsageError("approve <id>");
    const { pending, result } = await assistant(ctx).approve(ref);
    ctx.io.out(result.outcome === "applied" ? `${ctx.st.ok("✓")} done: ${pending.summary}\n` : `${pending.summary}${outcomeNote(ctx, result)}\n`);
    return result.outcome === "failed" ? 1 : 0;
  },

  async reject(ctx) {
    const ref = ctx.args.positionals[0];
    if (!ref) throw new UsageError("reject <id>");
    const p = await assistant(ctx).reject(ref);
    ctx.io.out(`✗ rejected: ${p.summary}\n`);
    return 0;
  },

  async outbox(ctx) {
    const a = assistant(ctx);
    const [to, subject, ...body] = ctx.args.positionals;
    if (!to || !subject) throw new UsageError('outbox "<to>" "<subject>" ["body"]');
    if (!a.executors.get("outbox.send")) throw new UsageError("outbox is a practice connector: add --fixtures. Real email sending arrives in Phase 3.");
    const payload = { to, subject, body: body.join(" ") };
    const preview = `  To:      ${to}\n  Subject: ${subject}\n  Body:    ${payload.body || "(empty)"}`;
    const r = await a.propose("outbox.send", `send email to ${to}: "${subject}"`, payload, preview);
    ctx.io.out(r.outcome === "applied" ? `${ctx.st.ok("✓")} sent (simulated → outbox.jsonl)\n` : `Not sent${outcomeNote(ctx, r)}\n`);
    return 0;
  },

  async audit(ctx) {
    assistant(ctx);
    const limit = Number(str(ctx.args.flags, "limit") ?? 20);
    const entries = ctx.vault.audit().slice(-limit);
    return emit(ctx, entries, () =>
      entries.length
        ? entries.map((e) => `${e.at.slice(0, 16).replace("T", " ")}  ${e.outcome.padEnd(9)} ${e.risk.padEnd(11)} ${e.summary}`).join("\n") + "\n"
        : "No actions recorded yet.\n",
    );
  },

  async doctor(ctx) {
    type Check = { check: string; status: "ok" | "warn" | "fail"; detail: string };
    const checks: Check[] = [];
    const add = (check: string, status: Check["status"], detail: string) => checks.push({ check, status, detail });
    const [maj, min] = process.versions.node.split(".").map(Number);
    add("Node.js", maj > 22 || (maj === 22 && min >= 13) ? "ok" : "fail", `v${process.versions.node} (need 22.13+)`);

    const root = ctx.vault.root;
    if (!ctx.vault.exists()) {
      add("Vault", "fail", `${root} not set up. Run \`jarvis init\`.`);
    } else {
      try {
        const probe = path.join(root, `.doctor-${process.pid}.tmp`);
        fs.writeFileSync(probe, "ok");
        fs.rmSync(probe);
        add("Vault", "ok", root);
      } catch (e) {
        add("Vault", "fail", `${root} is not writable: ${(e as Error).message}`);
      }
      try {
        const prefs = ctx.vault.preferences();
        add("preferences.json", isValidZone(prefs.timezone) ? "ok" : "fail", `timezone ${prefs.timezone}, name ${prefs.name}`);
      } catch (e) {
        add("preferences.json", "fail", (e as Error).message);
      }
      for (const name of ["tasks", "notes", "commitments", "projects", "calendar", "pending"] as CollectionName[]) {
        try {
          add(`${name}.json`, "ok", `${ctx.vault.list(name).length} items`);
        } catch (e) {
          add(`${name}.json`, "fail", (e as Error).message);
        }
      }
      for (const [label, read] of [["captures.jsonl", () => ctx.vault.captures()], ["audit.jsonl", () => ctx.vault.audit()]] as const) {
        try {
          add(label, "ok", `${read().length} lines`);
        } catch (e) {
          add(label, "fail", (e as Error).message);
        }
      }
    }
    if (ctx.vault.exists()) {
      const g = googleConfig(ctx.io.env);
      add("Google (Calendar + Gmail)", g && loadTokens(ctx.vault) ? "ok" : "warn", g ? (loadTokens(ctx.vault) ? `connected${loadTokens(ctx.vault)?.email ? ` as ${loadTokens(ctx.vault)!.email}` : ""}` : "keys set; run: jarvis connect google") : "not set up; run: jarvis connect google for steps");
      add("Calendar link (iCal)", ctx.io.env.JARVIS_CALENDAR_ICS ? "ok" : "warn", ctx.io.env.JARVIS_CALENDAR_ICS ? "set" : "not set; paste it in the app: ⚙ Settings → Google Calendar link");
      add("Claude AI agents", ctx.io.env.ANTHROPIC_API_KEY ? "ok" : "warn", ctx.io.env.ANTHROPIC_API_KEY ? `key set · model ${ctx.io.env.ANTHROPIC_MODEL || "claude-sonnet-5-5"}` : `offline helper only; add ANTHROPIC_API_KEY to ${path.join(root, ".env")}`);
    }
    for (const i of INTEGRATIONS.filter((x) => x.id !== "google" && x.id !== "claude")) {
      const ready = envConfigured(i.env, ctx.io.env);
      add(`${i.label}`, ready ? "ok" : "warn", ready ? `keys set (${i.env.join(", ")}); connector arrives in Phase ${i.phase}` : `not configured: set ${i.env.join(", ")} in ${path.join(root, ".env")} (Phase ${i.phase})`);
    }
    const failed = checks.some((c) => c.status === "fail");
    ctx.io.out(
      ctx.json
        ? JSON.stringify({ ok: !failed, checks }, null, 2) + "\n"
        : checks.map((c) => `${c.status === "ok" ? ctx.st.ok("✓") : c.status === "warn" ? ctx.st.warn("!") : ctx.st.err("✗")} ${c.check.padEnd(24)} ${ctx.st.dim(c.detail)}`).join("\n") +
            `\n\n${failed ? ctx.st.err("Some checks failed.") : ctx.st.ok("Jarvis is healthy.")}\n`,
    );
    return failed ? 1 : 0;
  },

  async app(ctx) {
    const port = Number(str(ctx.args.flags, "port") ?? ctx.io.env.JARVIS_PORT ?? 4777);
    const url = `http://127.0.0.1:${port}/`;
    const open = !ctx.args.flags["no-open"];
    // Already running (e.g. started at login)? Same version: just open the window. Older version: replace it.
    const running = await fetch(`${url}api/status`, { signal: AbortSignal.timeout(800) })
      .then((r) => (r.ok ? r.json() : undefined))
      .catch(() => undefined);
    if (running?.ok && running.apiVersion === API_VERSION) {
      if (open) openAppWindow(url);
      ctx.io.out(`Jarvis is already running at ${url}\n`);
      return 0;
    }
    if (running?.ok) {
      ctx.io.out(`Replacing an older Jarvis that is still running…\n`);
      await fetch(`${url}api/shutdown`, { method: "POST", headers: { "X-Jarvis": "1" }, signal: AbortSignal.timeout(1500) }).catch(() => undefined);
      if (running.pid && running.pid !== process.pid) {
        try {
          process.kill(running.pid);
        } catch {
          /* already gone */
        }
      }
      for (let i = 0; i < 20; i++) {
        const still = await fetch(`${url}api/status`, { signal: AbortSignal.timeout(300) }).then(() => true).catch(() => false);
        if (!still) break;
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    ctx.vault.requireInit();
    let stopServer = () => {};
    const restart = () => {
      // Self-update: free the port, start the new code in the background, then exit.
      server.closeAllConnections?.();
      server.close(() => {
        const bin = fileURLToPath(new URL("../../../bin/jarvis.mjs", import.meta.url));
        const child = spawn(process.execPath, [bin, "app", "--no-open", "--port", String(port)], { detached: true, stdio: "ignore", windowsHide: true, cwd: path.dirname(path.dirname(bin)) });
        child.unref();
        setTimeout(() => process.exit(0), 300);
      });
    };
    const server = createJarvisServer({ vaultRoot: ctx.vault.root, fixtures: Boolean(ctx.args.flags.fixtures), now: str(ctx.args.flags, "now"), env: ctx.io.env, onShutdown: () => stopServer(), onRestart: restart, background: !ctx.args.flags.fixtures });
    await new Promise<void>((resolve, reject) => {
      server.once("error", (e: NodeJS.ErrnoException) =>
        reject(e.code === "EADDRINUSE" ? new Error(`Port ${port} is busy (an older Jarvis may still be running). Run \`npm run app:windows\` in the jarvis folder to restart it.`) : e),
      );
      server.listen(port, "127.0.0.1", () => resolve());
    });
    ctx.io.out(`${ctx.st.ok("●")} Jarvis app running at ${ctx.st.bold(url)}  ${ctx.st.dim("(Ctrl+C to stop)")}\n`);
    if (open) openAppWindow(url);
    await new Promise<void>((resolve) => {
      const stop = () => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      };
      stopServer = stop;
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    });
    return 0;
  },

  async habit(ctx) {
    const a = assistant(ctx);
    const [sub = "list", ...rest] = ctx.args.positionals;
    const name = rest.join(" ").trim();
    const today = a.today();
    if (sub === "list") {
      const habits = ctx.vault.list("habits").filter((h) => !h.archived);
      return emit(ctx, habits.map((h) => ({ ...h, streak: habitStreak(h, today), doneToday: h.log.includes(today), week: habitRate(h, today) })), () =>
        habits.length
          ? habits.map((h) => {
              const r = habitRate(h, today);
              const due = isScheduled(h, today);
              const mark = h.log.includes(today) ? ctx.st.ok("✓") : due ? "○" : ctx.st.dim("·");
              return `${mark} ${h.name}${ctx.st.dim(`  ${habitStreak(h, today)}🔥 · ${r.done}/${r.scheduled} this week · ${h.schedule}`)}`;
            }).join("\n") + "\n"
          : 'No habits yet. jarvis habit add "Gym" --days "mon wed fri"\n',
      );
    }
    if (sub === "add") {
      if (!name) throw new UsageError('habit add "<name>" [--days "mon wed fri"]');
      const { habit, result } = await a.addHabit(name, str(ctx.args.flags, "days"));
      ctx.io.out(`${ctx.st.ok("✓")} habit ${habit.name} (${habit.schedule})${outcomeNote(ctx, result)}\n`);
      return 0;
    }
    if (sub === "done" || sub === "undo") {
      if (!name) throw new UsageError(`habit ${sub} <name>`);
      const { habit, streak, result } = await a.checkHabit(name, sub === "done");
      ctx.io.out(`${sub === "done" ? ctx.st.ok("✓") : "↺"} ${habit.name}${sub === "done" ? `  ${streak}🔥 streak` : ""}${outcomeNote(ctx, result)}\n`);
      return 0;
    }
    if (sub === "archive") {
      const r = await a.archiveHabit(name);
      ctx.io.out(`archived${outcomeNote(ctx, r)}\n`);
      return 0;
    }
    throw new UsageError("habit list | add | done | undo | archive");
  },

  async focus(ctx) {
    const a = assistant(ctx);
    const [minArg, taskRef] = ctx.args.positionals;
    const minutes = Number(minArg ?? a.prefs.focus.defaultMinutes);
    if (!(minutes > 0 && minutes <= 300)) throw new UsageError("focus [minutes] [task-id], e.g. jarvis focus 50 t_k3f");
    const task = taskRef ? ctx.vault.find("tasks", taskRef) : undefined;
    if (ctx.args.flags.log) {
      const r = await a.logFocus(minutes, task?.id);
      ctx.io.out(`${ctx.st.ok("✓")} logged ${minutes} min${outcomeNote(ctx, r)}\n`);
      return 0;
    }
    const label = task?.title ?? "Focus";
    const started = Date.now();
    ctx.io.out(`${ctx.st.accent("◉")} Focus: ${label} for ${minutes} min. Ctrl+C to stop early (time so far is still logged).\n`);
    let stopped = false;
    const stop = () => (stopped = true);
    process.once("SIGINT", stop);
    while (!stopped && Date.now() - started < minutes * 60000) {
      const left = minutes * 60000 - (Date.now() - started);
      if (ctx.io.interactive) process.stdout.write(`\r  ${String(Math.floor(left / 60000)).padStart(2, "0")}:${String(Math.floor((left % 60000) / 1000)).padStart(2, "0")} left   `);
      await new Promise((r) => setTimeout(r, 1000));
    }
    process.removeListener("SIGINT", stop);
    const done = Math.max(1, Math.round((Date.now() - started) / 60000));
    const r = await a.logFocus(done, task?.id);
    ctx.io.out(`\n${ctx.st.ok("✓")} ${done} min of focus logged${outcomeNote(ctx, r)}. Today: ${Math.round(a.focusToday())} min.\n\x07`);
    return 0;
  },

  async spend(ctx) {
    const a = assistant(ctx);
    const [amt, ...rest] = ctx.args.positionals;
    const amount = Number(String(amt ?? "").replace(/^\$/, ""));
    if (!(amount > 0)) throw new UsageError('spend <amount> "<what>" [#category], e.g. jarvis spend 12.50 lunch');
    const tag = rest.find((r) => r.startsWith("#"));
    const note = rest.filter((r) => !r.startsWith("#")).join(" ");
    const { expense, result } = await a.addExpense(amount, note, tag?.slice(1));
    const m = a.money();
    ctx.io.out(`${ctx.st.ok("✓")} $${expense.amount.toFixed(2)} ${expense.note} · ${expense.category}${outcomeNote(ctx, result)}  ${ctx.st.dim(`month: $${m.total.toFixed(2)}${m.budget ? ` of $${m.budget}` : ""}`)}\n`);
    return 0;
  },

  async money(ctx) {
    const a = assistant(ctx);
    const b = str(ctx.args.flags, "budget");
    if (b !== undefined) {
      const n = Number(b);
      if (!(n >= 0)) throw new UsageError("--budget <monthly amount>, 0 to remove");
      await a.setBudget(n > 0 ? n : undefined);
    }
    const m = a.money();
    return emit(ctx, m, () => {
      const lines = [ctx.st.bold(`${m.month}: $${m.total.toFixed(2)} spent${m.budget ? ` of $${m.budget}` : ""}`)];
      if (m.budget) lines.push((m.projected > m.budget ? ctx.st.warn : ctx.st.ok)(`  on pace for $${m.projected.toFixed(0)}`));
      for (const c of m.byCategory) lines.push(`  ${c.category.padEnd(12)} $${c.total.toFixed(2)}`);
      if (m.recent.length) lines.push(ctx.st.dim("Recent"), ...m.recent.map((e) => ctx.st.dim(`  ${e.day}  $${e.amount.toFixed(2)}  ${e.note} · ${e.category}  ${e.id}`)));
      return lines.join("\n") + "\n";
    });
  },

  async goal(ctx) {
    const a = assistant(ctx);
    const [sub = "list", ref = "", ...rest] = ctx.args.positionals;
    if (sub === "add") {
      const r = await a.addGoal({ title: [ref, ...rest].join(" "), why: str(ctx.args.flags, "why"), area: str(ctx.args.flags, "area"), target: str(ctx.args.flags, "target"), milestones: (str(ctx.args.flags, "milestones") ?? "").split(";") });
      ctx.io.out(`${ctx.st.ok("🎯")} goal: ${r.goal.title}${r.goal.targetDay ? ` · by ${r.goal.targetDay}` : ""}${outcomeNote(ctx, r.result)}\n`);
      return 0;
    }
    if (sub === "done") {
      const g = a.goals().find((x) => x.id.startsWith(ref) || x.title.toLowerCase().includes(ref.toLowerCase()));
      const m = g?.milestones.find((x) => x.text.toLowerCase().includes(rest.join(" ").toLowerCase()));
      if (!g || !m) throw new UsageError('goal done <goal> <milestone words>');
      ctx.io.out(`${ctx.st.ok("✓")} ${m.text}${outcomeNote(ctx, await a.updateGoal(g.id, { toggleMilestone: m.id }))}\n`);
      return 0;
    }
    if (sub === "progress") {
      ctx.io.out(`${ctx.st.ok("✓")} updated${outcomeNote(ctx, await a.updateGoal(ref, { current: Number(str(ctx.args.flags, "current")) }))}\n`);
      return 0;
    }
    if (sub === "achieved") {
      ctx.io.out(`${ctx.st.ok("🎉")} achieved${outcomeNote(ctx, await a.updateGoal(ref, { status: "done" }))}\n`);
      return 0;
    }
    const goals = a.goals();
    return emit(ctx, goals, () => (goals.length ? goals.map((g) => `${bar(g.progress.pct)} ${String(g.progress.pct).padStart(3)}%  ${g.title}${g.targetDay ? ctx.st.dim(`  by ${g.targetDay}`) : ""}${g.progress.onTrack === false ? ctx.st.warn("  behind") : ""}\n      ${ctx.st.dim(g.progress.label)}`).join("\n") + "\n" : 'No goals yet. jarvis goal add "Land a summer internship" --target "apr 1" --milestones "Resume; 10 applications; 3 interviews"\n'));
  },

  async journal(ctx) {
    const a = assistant(ctx);
    const mood = Number(str(ctx.args.flags, "mood"));
    if (mood) {
      const r = await a.journal({ mood, energy: Number(str(ctx.args.flags, "energy")) || undefined, win: str(ctx.args.flags, "win"), gratitude: str(ctx.args.flags, "gratitude"), note: ctx.args.positionals.join(" ") || undefined });
      ctx.io.out(`${ctx.st.ok("📓")} saved · mood ${r.entry.mood}/5${outcomeNote(ctx, r.result)}\n`);
      return 0;
    }
    const j = a.journalSummary();
    return emit(ctx, j, () => `Mood (30 days): ${j.last30.map((d) => (d.mood ? "▁▂▄▆█"[d.mood - 1] : "·")).join("")}\nAverage ${j.avgMood ?? "–"}/5 · streak ${j.streak} · ${j.wroteToday ? "written today" : 'not yet today: jarvis journal --mood 4 --win "..."'}\n`);
  },

  async train(ctx) {
    const a = assistant(ctx);
    const minutes = Number(str(ctx.args.flags, "minutes"));
    if (minutes) {
      const kinds = ["tennis", "gym", "run", "mobility", "match", "other"];
      const kind = str(ctx.args.flags, "kind") ?? ctx.args.positionals[0];
      const r = await a.logTraining({ kind: (kinds.includes(kind ?? "") ? kind : "tennis") as "gym", minutes, rpe: Number(str(ctx.args.flags, "rpe")) || undefined, note: str(ctx.args.flags, "notes") });
      ctx.io.out(`${ctx.st.ok("💪")} ${r.session.kind} ${r.session.minutes}m @ RPE ${r.session.rpe}${outcomeNote(ctx, r.result)}\n`);
      return 0;
    }
    const t = a.training();
    return emit(ctx, t, () => `This week: ${t.thisWeek.sessions} sessions · ${t.thisWeek.minutes} min · load ${t.thisWeek.load}\nLoad ratio ${t.ratio ?? "–"} (${t.status})\n${t.weeks.map((w) => `${w.week}  ${bar(Math.min(100, w.load / 30))} ${w.minutes}m`).join("\n")}\n`);
  },

  async read(ctx) {
    const a = assistant(ctx);
    const [sub = "list", ...rest] = ctx.args.positionals;
    if (sub === "add") {
      const text = rest.join(" ");
      const isUrl = /^https?:\/\//.test(text);
      const r = await a.addReading({ title: isUrl ? "" : text, url: isUrl ? text : str(ctx.args.flags, "url"), kind: str(ctx.args.flags, "kind") as "book" | undefined });
      ctx.io.out(`${ctx.st.ok("📚")} saved: ${r.item.title}${outcomeNote(ctx, r.result)}\n`);
      return 0;
    }
    if (sub === "done") {
      const item = ctx.vault.list("reading").find((x) => x.id.startsWith(rest[0] ?? "-"));
      if (!item) throw new UsageError("read done <id>");
      ctx.io.out(`${ctx.st.ok("✓")} ${item.title}${outcomeNote(ctx, await a.markRead(item.id))}\n`);
      return 0;
    }
    const r = a.reading();
    return emit(ctx, r, () => (r.queue.length ? r.queue.map((x) => `${x.id.slice(0, 8)}  ${x.kind.padEnd(7)} ${x.title}${x.url ? ctx.st.dim(`  ${x.url}`) : ""}`).join("\n") + `\n${r.doneThisMonth} finished this month\n` : "Reading list is empty.\n"));
  },

  async week(ctx) {
    const a = assistant(ctx);
    const w = await a.week(7);
    return emit(ctx, w, () => w.map((d) => `${ctx.st.bold(DateTime.fromISO(d.day).toFormat("ccc LLL d"))}  ${ctx.st.dim(`${Math.round(d.busyMin / 6) / 10}h busy`)}\n${[...d.events.map((e) => `   ${e.allDay ? "all day" : DateTime.fromISO(e.start).setZone(a.prefs.timezone).toFormat("HH:mm")}  ${e.title}`), ...d.tasks.map((t) => `   ☐ ${t.title}${t.overdue ? ctx.st.warn(" overdue") : ""}`)].join("\n") || ctx.st.dim("   free")}`).join("\n") + "\n");
  },

  async insights(ctx) {
    const x = assistant(ctx).insights();
    return emit(ctx, x, () => [`Last 30 days: ${x.totals.tasksDone30} tasks done · ${x.totals.focus30} focus min · avg score ${x.totals.avgScore30}`, `Scores (12 weeks): ${x.heatmap.map((d) => " ░▒▓█"[Math.min(4, Math.ceil(d.score / 25))]).join("")}`, ...x.highlights.map((h) => `• ${h}`), ""].join("\n"));
  },

  async find(ctx) {
    const hits = assistant(ctx).search(ctx.args.positionals.join(" "));
    return emit(ctx, hits, () => (hits.length ? hits.map((h) => `${h.type.padEnd(11)} ${h.title}${h.detail ? ctx.st.dim(`  ${h.detail.slice(0, 60)}`) : ""}`).join("\n") + "\n" : "Nothing found.\n"));
  },

  async undo(ctx) {
    const { label, result } = await assistant(ctx).undo();
    ctx.io.out(label ? `${ctx.st.ok("↶")} undid: ${label}${outcomeNote(ctx, result)}\n` : "Nothing to undo.\n");
    return 0;
  },

  async backup(ctx) {
    const { dir, result } = await assistant(ctx).backup();
    ctx.io.out(`${ctx.st.ok("✓")} backed up${dir ? ` to ${dir}` : ""}${outcomeNote(ctx, result)}\n`);
    return result.outcome === "failed" ? 1 : 0;
  },

  async remember(ctx) {
    const r = await assistant(ctx).remember(needText(ctx, "remember"));
    ctx.io.out(`${ctx.st.ok("✓")} remembered${outcomeNote(ctx, r)}\n`);
    return 0;
  },

  async suggest(ctx) {
    const items = await assistant(ctx).suggestions();
    return emit(ctx, items, () => (items.length ? items.map((x) => `${x.icon} ${x.title}${x.detail ? ctx.st.dim(`  — ${x.detail}`) : ""}`).join("\n") + "\n" : "Nothing to suggest — you're on top of it.\n"));
  },

  async school(ctx) {
    const a = assistant(ctx);
    if (!a.canvasConfigured()) {
      ctx.io.out("Canvas isn't connected. In Canvas: Calendar → Calendar Feed → copy the link, then paste it in the app (Settings → Canvas) or add JARVIS_CANVAS_ICS=<link> to your Jarvis .env\n");
      return 0;
    }
    const items = await a.school(Number(str(ctx.args.flags, "days")) || 14);
    return emit(ctx, items, () => (items.length ? items.map((e) => `${DateTime.fromISO(e.start).setZone(a.prefs.timezone).toFormat("ccc LLL d HH:mm")}  ${e.title}`).join("\n") + "\n" : "Nothing due on Canvas. 🎉\n"));
  },

  async coach(ctx) {
    const a = assistant(ctx);
    const [sub = "list", ...rest] = ctx.args.positionals;
    if (sub === "log") {
      const players = (str(ctx.args.flags, "players") ?? "").split(",");
      const r = await a.logCoaching({ minutes: Number(str(ctx.args.flags, "minutes")) || 90, focus: str(ctx.args.flags, "focus") ?? rest.join(" "), players, notes: str(ctx.args.flags, "notes") });
      ctx.io.out(`${ctx.st.ok("🎾")} logged ${r.session.minutes} min${r.session.focus ? `: ${r.session.focus}` : ""}${outcomeNote(ctx, r.result)}\n`);
      return 0;
    }
    if (sub === "player") {
      const r = await a.addPlayer(rest.join(" "), str(ctx.args.flags, "level") ?? "", str(ctx.args.flags, "goals") ?? "");
      ctx.io.out(`${ctx.st.ok("✓")} added ${r.player.name}${outcomeNote(ctx, r.result)}\n`);
      return 0;
    }
    const c = a.coaching();
    return emit(ctx, c, () => [`This week: ${c.weekSessions} sessions · ${c.weekMinutes} min`, ...c.players.map((p) => `  ${p.name}${p.level ? ` (${p.level})` : ""} — ${p.sessions} sessions${p.lastDay ? `, last ${p.lastDay}` : ""}`), ...c.recent.map((x) => ctx.st.dim(`  ${x.day} ${x.minutes}m ${x.focus}`)), ""].join("\n"));
  },

  async stock(ctx) {
    const a = assistant(ctx);
    const [sub = "list", sym = ""] = ctx.args.positionals;
    if (sub === "add") {
      const stance = str(ctx.args.flags, "stance") as "bull" | undefined;
      const target = str(ctx.args.flags, "target");
      const r = await a.saveStock(sym, { thesis: str(ctx.args.flags, "thesis"), stance: ["watch", "bull", "bear", "hold"].includes(stance ?? "") ? stance : undefined, target: target ? Number(target) : undefined });
      ctx.io.out(`${ctx.st.ok("✓")} ${r.stock.symbol} saved${outcomeNote(ctx, r.result)}\n`);
      return 0;
    }
    if (sub === "remove") {
      ctx.io.out(`removed${outcomeNote(ctx, await a.removeStock(sym))}\n`);
      return 0;
    }
    if (sub === "digest") {
      const { marketDigest } = await import("../agents/agents");
      const text = await marketDigest(a);
      const { file, result } = await a.saveDigest(text);
      ctx.io.out(`${text}\n\n${ctx.st.ok("✓")} saved to ${file}${outcomeNote(ctx, result)}\n`);
      return 0;
    }
    const notes = ctx.vault.list("stocks");
    return emit(ctx, notes, () => (notes.length ? notes.map((n) => `${n.symbol.padEnd(6)} ${n.stance.padEnd(5)} ${n.target ? `→ ${n.target} ` : ""}${ctx.st.dim(n.thesis)}`).join("\n") + "\n" : 'No stock notes. jarvis stock add AAPL --thesis "Services growth" --stance bull --target 260\n'));
  },

  async job(ctx) {
    const a = assistant(ctx);
    const [sub = "list", ...rest] = ctx.args.positionals;
    if (sub === "add") {
      const r = await a.addApplication({ company: rest.join(" "), role: str(ctx.args.flags, "role"), deadline: str(ctx.args.flags, "deadline"), link: str(ctx.args.flags, "link"), status: (str(ctx.args.flags, "status") as "idea") || "idea" });
      ctx.io.out(`${ctx.st.ok("💼")} tracking ${r.app.company}${r.app.deadline ? ` · due ${r.app.deadline}` : ""}${outcomeNote(ctx, r.result)}\n`);
      return 0;
    }
    if (sub === "move") {
      const status = rest.pop() as "applied";
      if (!["idea", "applied", "interview", "offer", "rejected"].includes(status)) throw new UsageError("job move <company> <idea|applied|interview|offer|rejected>");
      ctx.io.out(`${ctx.st.ok("✓")} ${status}${outcomeNote(ctx, await a.updateApplication(rest.join(" "), { status }))}\n`);
      return 0;
    }
    const apps = ctx.vault.list("applications");
    return emit(ctx, apps, () => (apps.length ? apps.map((x) => `${x.status.padEnd(9)} ${x.company}${x.role ? ` — ${x.role}` : ""}${x.deadline ? ctx.st.dim(`  due ${x.deadline}`) : ""}`).join("\n") + "\n" : 'No applications. jarvis job add "Deloitte" --role "Analytics intern" --deadline jan 15\n'));
  },

  async countdown(ctx) {
    const a = assistant(ctx);
    const [sub = "list", ...rest] = ctx.args.positionals;
    if (sub === "list") {
      const items = countdownLines(ctx.vault.list("countdowns"), a.today());
      return emit(ctx, items, () => (items.length ? items.map((c) => `${String(c.days).padStart(4)} days  ${c.title}${ctx.st.dim(`  ${c.day} · ${c.id}`)}`).join("\n") + "\n" : 'No countdowns. jarvis countdown add "Graduation" --on 2027-12-12\n'));
    }
    if (sub === "add") {
      const title = rest.join(" ").trim();
      const day = dayFlag(a, str(ctx.args.flags, "on"), "--on");
      if (!title || !day) throw new UsageError('countdown add "<title>" --on <day>');
      const r = await a.addCountdown(title, day);
      ctx.io.out(`${ctx.st.ok("✓")} ${title} · ${day}${outcomeNote(ctx, r)}\n`);
      return 0;
    }
    if (sub === "remove") {
      const r = await a.removeCountdown(rest[0] ?? "");
      ctx.io.out(`removed${outcomeNote(ctx, r)}\n`);
      return 0;
    }
    throw new UsageError("countdown list | add | remove");
  },

  async review(ctx) {
    const a = assistant(ctx);
    const r = a.review(ctx.args.flags.last ? 1 : 0);
    let note = "";
    if (ctx.args.flags.save) {
      const { file, result } = await a.saveReview(r);
      note = result.outcome === "applied" ? `\n${ctx.st.dim(`Saved to ${file}`)}\n` : outcomeNote(ctx, result);
    }
    return emit(ctx, r, () => renderReviewMarkdown(r) + note);
  },

  async wrap(ctx) {
    const a = assistant(ctx);
    const w = await a.wrapUp(Boolean(ctx.args.flags.roll));
    return emit(ctx, w, () => {
      const lines = [ctx.st.bold(`Day wrap-up · ${a.today()}`)];
      lines.push(`${ctx.st.ok("✓")} Done: ${w.done.length ? w.done.map((t) => t.title).join(", ") : "nothing marked done"}`);
      lines.push(`◉ Focus: ${Math.round(w.focusMin)} min${a.prefs.focus.dailyGoalMin ? ` of ${a.prefs.focus.dailyGoalMin}` : ""}`);
      if (w.habits.length) lines.push(`🔥 Habits: ${w.habits.map((h) => `${h.done ? "✓" : "○"} ${h.name}`).join("  ")}`);
      if (w.spent) lines.push(`$ Spent today: $${w.spent.toFixed(2)}`);
      if (w.leftover.length) {
        lines.push(ctx.st.warn(`Unfinished (${w.leftover.length}): ${w.leftover.map((t) => t.title).join(", ")}`));
        lines.push(w.rolledTo ? ctx.st.ok(`→ moved to ${w.rolledTo}`) : ctx.st.dim("  jarvis wrap --roll moves them to tomorrow"));
      }
      return lines.join("\n") + "\n";
    });
  },

  async location(ctx) {
    const a = assistant(ctx);
    const place = ctx.args.positionals.join(" ").trim();
    if (!place) {
      ctx.io.out(a.prefs.location ? `${a.prefs.location.name} (${a.prefs.location.lat}, ${a.prefs.location.lon})\n` : 'Not set. jarvis location "Hickory, NC"\n');
      return 0;
    }
    const { name, result } = await a.setLocation(place);
    ctx.io.out(`${ctx.st.ok("✓")} location: ${name}${outcomeNote(ctx, result)}\n`);
    return 0;
  },

  async weather(ctx) {
    const a = assistant(ctx);
    const w = await a.sources.weather.forecast();
    if (!w) {
      ctx.io.out(`${a.sources.weather.status().detail ?? "Weather unavailable."}\n`);
      return 0;
    }
    return emit(ctx, w, () =>
      [`${ctx.st.bold(w.place)}: ${weatherWord(w.current.code)}, ${Math.round(w.current.temp)}°${w.unit}`, ...w.days.map((d) => `  ${d.day}  ${weatherWord(d.code).padEnd(14)} ${Math.round(d.max)}°/${Math.round(d.min)}°${d.rainPct !== undefined ? `  ${d.rainPct}% rain` : ""}`)].join("\n") + "\n",
    );
  },

  async news(ctx) {
    const a = assistant(ctx);
    const items = await a.sources.news.headlines(a.prefs.watchlist.topics);
    return emit(ctx, items, () =>
      items.length ? items.map((n) => `• ${n.title}${ctx.st.dim(`  ${n.outlet}${n.topic ? ` · ${n.topic}` : ""}`)}${n.url ? `\n  ${ctx.st.dim(n.url)}` : ""}`).join("\n") + "\n" : `${a.sources.news.status().detail ?? "No headlines right now."}\n`,
    );
  },

  async agents(ctx) {
    return emit(ctx, AGENTS, () => AGENTS.map((g) => `${g.emoji} ${g.name.padEnd(15)} --agent ${g.id.padEnd(9)} ${ctx.st.dim(g.tagline)}`).join("\n") + "\n");
  },

  async ask(ctx) {
    const a = assistant(ctx);
    const message = needText(ctx, "ask");
    const r = await runAgent({ assistant: a, agentId: str(ctx.args.flags, "agent"), message, env: ctx.io.env });
    const agent = AGENTS.find((g) => g.id === r.agent)!;
    return emit(ctx, r, () =>
      [
        ctx.st.accent(`${agent.emoji} ${agent.name}`) + ctx.st.dim(r.engine === "offline" ? "  (offline helper)" : "  (Claude)"),
        r.reply,
        ...(r.actions.length ? [ctx.st.dim(`Actions: ${r.actions.map((x) => x.tool).join(", ")}`)] : []),
        ...(r.sources.length ? [ctx.st.dim("Sources:"), ...r.sources.slice(0, 6).map((x) => ctx.st.dim(`  ${x.title} — ${x.url}`))] : []),
        "",
      ].join("\n"),
    );
  },

  async plan(ctx) {
    const a = assistant(ctx);
    const p = await a.plan();
    const tz = a.prefs.timezone;
    const hm = (iso: string) => DateTime.fromISO(iso).setZone(tz).toFormat("HH:mm");
    const target = str(ctx.args.flags, "apply");
    let note = "";
    if (target) {
      if (target !== "local" && target !== "google") throw new UsageError("--apply local|google");
      if (target === "google" && !a.executors.get("calendar.create")) throw new UsageError("Connect Google first: jarvis connect google");
      const res = await a.applyPlan(p.blocks, target);
      note = `\n${ctx.st.ok("✓")} ${res.filter((r) => r.outcome === "applied").length} added${res.some((r) => r.outcome === "queued") ? `, ${res.filter((r) => r.outcome === "queued").length} waiting for approval (jarvis pending)` : ""}${res.some((r) => r.outcome === "declined") ? `, ${res.filter((r) => r.outcome === "declined").length} skipped` : ""}\n`;
    }
    return emit(ctx, p, () =>
      (p.blocks.length
        ? [ctx.st.bold(`Plan for today · ${p.freeMin} free minutes`), ...p.blocks.map((b) => `  ${hm(b.start)}–${hm(b.end)}  ${b.title}${ctx.st.dim(`  ${b.why}`)}`), ...(p.unplanned.length ? [ctx.st.dim(`  not placed: ${p.unplanned.map((u) => u.title).join(", ")}`)] : []), ctx.st.dim("  jarvis plan --apply local   (or --apply google)")].join("\n") + "\n"
        : `Nothing to plan (${p.freeMin} free minutes left today).\n`) + note,
    );
  },

  async score(ctx) {
    const a = assistant(ctx);
    const p = a.productivity();
    return emit(ctx, p, () =>
      [
        ctx.st.bold(`Today ${p.today.score}/100 · ${p.today.label}`),
        ctx.st.dim(`  tasks ${p.today.parts.tasks}/40 · focus ${p.today.parts.focus}/30 · habits ${p.today.parts.habits}/20 · promises ${p.today.parts.promises}/10`),
        "  " + p.trend.map((d) => `${DateTime.fromISO(d.day).toFormat("ccc")} ${String(d.score).padStart(3)}`).join("  "),
        ctx.st.dim(`  7-day average ${p.average}`),
        "",
      ].join("\n"),
    );
  },

  async tech(ctx) {
    const a = assistant(ctx);
    const items = await a.sources.tech.headlines();
    return emit(ctx, items, () => (items.length ? items.slice(0, 15).map((n) => `• ${n.title}${ctx.st.dim(`  ${n.outlet}${n.points ? ` · ${n.points} pts` : ""}${n.topic ? ` · ${n.topic}` : ""}`)}`).join("\n") + "\n" : "No headlines right now.\n"));
  },

  async connect(ctx) {
    const what = ctx.args.positionals[0];
    if (what !== "google") throw new UsageError("connect google");
    const cfg = googleConfig(ctx.io.env);
    if (!cfg) {
      ctx.io.out(
        [
          "Google needs a one-time setup (about 10 minutes):",
          "  1. https://console.cloud.google.com → create a project",
          "  2. APIs & Services → Library → enable Google Calendar API and Gmail API",
          "  3. OAuth consent screen → External → add your Gmail as a test user",
          "  4. Credentials → Create credentials → OAuth client ID → Desktop app",
          `  5. Put these lines in ${path.join(ctx.vault.root, ".env")}:`,
          "       GOOGLE_CLIENT_ID=...",
          "       GOOGLE_CLIENT_SECRET=...",
          "  6. Restart Jarvis (npm run app:windows) and run: jarvis connect google",
          "",
        ].join("\n"),
      );
      return 1;
    }
    const port = Number(str(ctx.args.flags, "port") ?? ctx.io.env.JARVIS_PORT ?? 4777);
    const up = await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(800) }).then((r) => r.ok).catch(() => false);
    if (!up) throw new Error("Open the Jarvis app first (double-click Jarvis), then run this again.");
    const url = `http://127.0.0.1:${port}/oauth/google/start`;
    openInBrowser(url);
    ctx.io.out(`Opening Google sign-in… If nothing opens, visit ${url}\n`);
    return 0;
  },

  async disconnect(ctx) {
    if (ctx.args.positionals[0] !== "google") throw new UsageError("disconnect google");
    const had = Boolean(loadTokens(ctx.vault));
    clearTokens(ctx.vault);
    ctx.io.out(`${had ? "Disconnected" : "Wasn't connected"}. To remove access fully: https://myaccount.google.com/permissions\n`);
    return 0;
  },

  async shell(ctx) {
    assistant(ctx); // fail fast if no vault
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: ctx.st.accent("jarvis› ") });
    const ask = (q: string) => new Promise<boolean>((res) => rl.question(`${q}: `, (a) => res(a.trim().toLowerCase() === "yes")));
    const passthrough = Object.entries(ctx.args.flags).flatMap(([k, v]) => (k === "json" ? [] : v === true ? [`--${k}`] : [`--${k}`, String(v)]));
    ctx.io.out(`${ctx.st.dim("Type a command (briefing, tasks, done t_..), or just type to capture. help, exit.")}\n`);
    rl.prompt();
    for await (const line of rl) {
      const trimmed = line.trim();
      if (trimmed === "exit" || trimmed === "quit") break;
      if (trimmed) {
        const parts = splitArgs(trimmed);
        const first = ALIASES[parts[0]] ?? parts[0];
        const argv = COMMANDS[first] || first === "help" ? parts : ["capture", trimmed];
        if (first === "shell") ctx.io.out("Already in the shell.\n");
        else await run([...argv, ...passthrough], { ...ctx.io, confirm: ask });
      }
      rl.prompt();
    }
    rl.close();
    return 0;
  },
};

/** Open a URL in the normal browser. */
function openInBrowser(url: string): void {
  const child = process.platform === "win32" ? spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true }) : spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], { detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
}

/** Open the dashboard in an app-style window (Edge/Chrome --app), else the default browser. */
function openAppWindow(url: string): void {
  const run = (cmd: string, args: string[]) => {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => {});
    child.unref();
  };
  if (process.platform === "win32") run("cmd", ["/c", "start", "", "msedge", `--app=${url}`]);
  else if (process.platform === "darwin") run("open", [url]);
  else run("xdg-open", [url]);
}

async function closePromise(ctx: Ctx, status: "kept" | "dropped"): Promise<number> {
  const ref = ctx.args.positionals[0];
  if (!ref) throw new UsageError(`${status} <id>`);
  const { c, result } = await assistant(ctx).keepCommitment(ref, status);
  ctx.io.out(`${status === "kept" ? ctx.st.ok("✓") : "✗"} ${c.text}${outcomeNote(ctx, result)}\n`);
  return 0;
}

/** Example data so the first briefing isn't empty. Everything here is safe to delete. */
async function seedExample(a: Assistant): Promise<number> {
  let n = 0;
  const deadline = a.now().plus({ days: 5 }).toISODate() as string;
  if (!a.vault.list("projects").length) {
    await a.addProject("BUS 583", { area: "school", deadline });
    await a.addProject("Investment Club", { area: "club" });
    await a.addProject("Jarvis", { area: "personal" });
    n += 3;
  }
  for (const line of [
    "Submit discussion post +bus-583 due tomorrow !",
    "t: Draft weekly market digest +investment-club fri ~45m",
    "Pay phone bill due:3d",
    "I told Coach I'd send the practice plan by thursday",
    "idea: Jarvis texts me the briefing at 7am +jarvis",
    "Email professor about the project timeline +bus-583",
    "note: Professor prefers questions before Wednesday",
  ]) {
    await a.capture(line, "example");
    n++;
  }
  await a.addLocalEvent("Team practice", a.today(), "15:00", 120, "Tennis center");
  await a.addLocalEvent("BUS 583 live session", a.today(), "18:30", 90);
  await a.updateWatchlist({ tickers: ["SPY", "AAPL", "WMT"], topics: ["markets", "ai"] });
  return n + 2;
}
