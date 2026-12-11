import http from "node:http";
import fs from "node:fs";
import { DateTime } from "luxon";
import { Assistant } from "../app/assistant";
import { Vault, VaultError } from "../memory/vault";
import { parseDay } from "../core/dates";
import { rankTasks } from "../core/priority";
import { countdownLines, describeRepeat, habitRate, habitStreak, isScheduled } from "../core/life";
import type { ActionResult } from "../safety/actions";
import { AGENTS, runAgent, type ChatTurn, type ModelClient } from "../agents/agents";
import { applyUpdate, checkForUpdate, saveEnvValues, settingsStatus, type SettingKey } from "./settings";
import { authUrl, clearTokens, exchangeCode, googleConfig, newAuthRequest, saveTokens } from "../integrations/google";

/**
 * Local app server: the Jarvis dashboard + a small JSON API over the same vault
 * the CLI uses. Binds to 127.0.0.1 only. Every write needs the `X-Jarvis: 1`
 * header (browsers can't send it cross-site without a CORS preflight, which this
 * server never approves), so other websites can't change your data.
 */
/** Bump when the dashboard API changes shape. The page and `jarvis app` compare it to spot an old running server. */
export const API_VERSION = 5;

export interface ServerOptions {
  vaultRoot: string;
  fixtures?: boolean;
  /** Fixed clock for tests. */
  now?: string;
  env?: NodeJS.ProcessEnv;
  /** Called by POST /api/shutdown (used by `jarvis app` to replace an older running copy). */
  onShutdown?: () => void;
  /** Called after a successful self-update: restart Jarvis on the new code. */
  onRestart?: () => void;
  /** Code folder for self-update (tests point this at a temp repo). */
  repoDir?: string;
  /** Injected model client (tests). */
  modelClient?: ModelClient;
  /** Injected fetch for Google token exchange (tests). */
  fetchImpl?: typeof fetch;
}

const UI_URL = new URL("./ui.html", import.meta.url);

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function createJarvisServer(opts: ServerOptions): http.Server {
  const vault = new Vault(opts.vaultRoot);
  const env = opts.env ?? process.env;
  /** Pending Google sign-ins: state → PKCE verifier (10-minute life). */
  const oauth = new Map<string, { verifier: string; port: number; at: number }>();

  const assistant = (confirmText?: string[]) => {
    const answers = [...(confirmText ?? [])];
    return new Assistant({
      vault,
      mode: "live",
      fixtures: opts.fixtures,
      now: opts.now ?? opts.env?.JARVIS_NOW,
      // The browser collects typed confirmations up front for external actions.
      interactive: confirmText !== undefined,
      confirm: async () => (answers.shift() ?? "").trim().toLowerCase() === "yes",
      show: () => {},
      env: opts.env ?? process.env,
    });
  };

  async function dashboard() {
    const a = assistant();
    const today = a.today();
    const tasks = vault.list("tasks");
    const projects = vault.list("projects");
    const ranked = rankTasks(tasks, today, projects);
    const doneToday = tasks.filter((t) => t.completedAt && DateTime.fromISO(t.completedAt).setZone(a.prefs.timezone).toISODate() === today);
    const snoozed = tasks.filter((t) => t.status === "open" && t.snoozedUntil && t.snoozedUntil > today);
    const day = DateTime.fromISO(today, { zone: a.prefs.timezone });
    const briefing = await a.briefing(today);
    const weather = await a.sources.weather.forecast().catch(() => undefined); // cached by the briefing call
    const news = await a.sources.news.headlines(a.prefs.watchlist.topics).catch(() => []);
    const habits = vault.list("habits").filter((h) => !h.archived);
    const events = await a.sources.calendar.listEvents(day.toISO() as string, day.plus({ days: 7 }).toISO() as string);
    return {
      apiVersion: API_VERSION,
      now: a.nowIso(),
      today,
      prefs: { name: a.prefs.name, timezone: a.prefs.timezone, workday: a.prefs.workday, watchlist: a.prefs.watchlist },
      briefing,
      tasks: ranked.map((r) => ({ ...r.item, score: r.score, reasons: r.reasons, repeatText: r.item.repeat ? describeRepeat(r.item.repeat) : undefined })),
      weather,
      news,
      habits: habits.map((h) => ({ id: h.id, name: h.name, schedule: h.schedule, today: isScheduled(h, today), done: h.log.includes(today), streak: habitStreak(h, today), week: habitRate(h, today), last7: [6, 5, 4, 3, 2, 1, 0].map((i) => { const d = day.minus({ days: i }).toISODate() as string; return { day: d, done: h.log.includes(d), scheduled: isScheduled(h, d) }; }) })),
      money: { ...a.money(), currency: a.prefs.money.currency },
      focus: { today: a.focusToday(), goal: a.prefs.focus.dailyGoalMin, defaultMinutes: a.prefs.focus.defaultMinutes, sessions: vault.focusSessions().filter((f) => DateTime.fromISO(f.at).setZone(a.prefs.timezone).toISODate() === today) },
      countdowns: countdownLines(vault.list("countdowns"), today),
      location: a.prefs.location?.name,
      productivity: a.productivity(),
      tech: await a.sources.tech.headlines().catch(() => []),
      quotes: await a.sources.news.quotes(a.prefs.watchlist.tickers).catch(() => []),
      google: a.googleStatus(),
      settings: { ...settingsStatus(env), city: a.prefs.location?.name, topics: a.prefs.watchlist.topics, tickers: a.prefs.watchlist.tickers, budget: a.prefs.money.monthlyBudget, name: a.prefs.name },
      ai: { enabled: Boolean(env.ANTHROPIC_API_KEY?.trim()) || Boolean(opts.modelClient), model: env.ANTHROPIC_MODEL || "claude-sonnet-5-5" },
      agents: AGENTS.map(({ id, name, emoji, tagline, starters }) => ({ id, name, emoji, tagline, starters })),
      doneToday,
      snoozed,
      commitments: vault.list("commitments").filter((c) => c.status === "open"),
      projects: projects
        .filter((p) => p.status !== "done")
        .map((p) => {
          const mine = tasks.filter((t) => t.project === p.slug);
          return { ...p, open: mine.filter((t) => t.status === "open").length, done: mine.filter((t) => t.status === "done").length };
        }),
      notes: vault.list("notes").sort((x, y) => y.createdAt.localeCompare(x.createdAt)).slice(0, 12),
      pending: vault.list("pending").filter((p) => p.status === "pending"),
      events,
      log: {
        captured: vault.dailySection(today, "Captured"),
        done: vault.dailySection(today, "Done"),
        log: vault.dailySection(today, "Log"),
      },
      sources: a.sourceStatuses(),
      stats: {
        open: ranked.length,
        overdue: ranked.filter((r) => r.item.due && r.item.due < today).length,
        dueToday: ranked.filter((r) => r.item.due === today).length,
        doneToday: doneToday.length,
        promises: vault.list("commitments").filter((c) => c.status === "open").length,
        focusMin: Math.round(a.focusToday()),
        habitsDone: habits.filter((h) => isScheduled(h, today) && h.log.includes(today)).length,
        habitsToday: habits.filter((h) => isScheduled(h, today)).length,
      },
    };
  }

  const reply = (r: ActionResult, message: string) => ({ ok: r.outcome === "applied", outcome: r.outcome, message: r.outcome === "applied" ? message : `${message} (${r.outcome}${r.error ? `: ${r.error}` : ""})`, pendingId: r.pendingId });

  async function api(method: string, parts: string[], body: Record<string, unknown>): Promise<unknown> {
    const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string).trim() : "");
    const route = `${method} /${parts.join("/")}`;

    if (route === "GET /status") return { ok: true, vault: vault.root, ready: vault.exists(), apiVersion: API_VERSION, pid: process.pid };
    if (route === "POST /shutdown") {
      setTimeout(() => opts.onShutdown?.(), 50);
      return { ok: true, message: "Shutting down" };
    }
    if (!vault.exists()) throw new HttpError(409, `No Jarvis vault at ${vault.root}. Run \`jarvis init\` first.`);
    if (route === "GET /dashboard") return dashboard();

    const a = assistant();
    if (route === "POST /parse") return a.parse(str("text"));
    if (route === "POST /capture") {
      if (!str("text")) throw new HttpError(400, "Type something to capture.");
      const r = await a.capture(str("text"), "app");
      return { ...reply(r.result, `Saved ${r.parsed.kind}: ${r.parsed.text}`), parsed: r.parsed, id: r.id };
    }
    if (route === "POST /log") {
      if (!str("text")) throw new HttpError(400, "Type something to log.");
      return reply(await a.log(str("text")), "Logged");
    }
    // ----- easy setup + self-update
    if (route === "GET /settings") return { ...settingsStatus(env), name: a.prefs.name, city: a.prefs.location?.name, topics: a.prefs.watchlist.topics, tickers: a.prefs.watchlist.tickers, budget: a.prefs.money.monthlyBudget };
    if (route === "POST /settings") {
      const done: string[] = [];
      const map: Record<string, SettingKey> = { anthropicKey: "ANTHROPIC_API_KEY", googleClientId: "GOOGLE_CLIENT_ID", googleClientSecret: "GOOGLE_CLIENT_SECRET", calendarLink: "JARVIS_CALENDAR_ICS" };
      const values: Partial<Record<SettingKey, string>> = {};
      for (const [field, key] of Object.entries(map)) if (typeof body[field] === "string") values[key] = body[field] as string;
      if (values.JARVIS_CALENDAR_ICS && !/^(https|webcal):\/\//i.test(values.JARVIS_CALENDAR_ICS.trim())) throw new HttpError(400, "The calendar link should start with https:// (Google Calendar → Settings → your calendar → Secret address in iCal format).");
      if (values.ANTHROPIC_API_KEY && !/^sk-ant-/.test(values.ANTHROPIC_API_KEY.trim())) throw new HttpError(400, "That doesn't look like a Claude API key (it starts with sk-ant-).");
      if (Object.keys(values).length) {
        const changed = saveEnvValues(vault, env, values);
        await a.run({ kind: "prefs.keys", risk: "local_write", summary: `saved settings: ${changed.join(", ")}`, payload: { keys: changed }, apply: () => undefined });
        done.push(...changed.map((k) => ({ ANTHROPIC_API_KEY: "Claude key", GOOGLE_CLIENT_ID: "Google client ID", GOOGLE_CLIENT_SECRET: "Google client secret", JARVIS_CALENDAR_ICS: "calendar link" })[k]));
      }
      if (str("name")) {
        await a.setName(str("name"));
        done.push("name");
      }
      if (str("city")) {
        const { name } = await a.setLocation(str("city"));
        done.push(`city (${name})`);
      }
      if (Array.isArray(body.topics) || Array.isArray(body.tickers)) {
        const topics = (Array.isArray(body.topics) ? body.topics : []).map(String).map((x) => x.trim().toLowerCase()).filter(Boolean);
        const tickers = (Array.isArray(body.tickers) ? body.tickers : []).map(String).map((x) => x.trim().toUpperCase()).filter((x) => /^[A-Z.^=-]{1,10}$/.test(x));
        const next = { ...a.prefs, watchlist: { topics, tickers } };
        await a.run({ kind: "watch.update", risk: "local_write", summary: "set watchlist", payload: next.watchlist, apply: () => { vault.savePreferences(next); a.prefs.watchlist = next.watchlist; } });
        done.push("news topics and stocks");
      }
      if (body.budget !== undefined && body.budget !== "") {
        const n = Number(body.budget);
        await a.setBudget(n > 0 ? n : undefined);
        done.push("budget");
      }
      return { ok: true, message: done.length ? `Saved: ${done.join(", ")}` : "Nothing to change" };
    }
    if (route === "GET /update") return checkForUpdate(opts.repoDir);
    if (route === "POST /update") {
      const r = await applyUpdate(opts.repoDir);
      if (r.ok) setTimeout(() => opts.onRestart?.(), 300);
      return { ok: r.ok, restarting: r.ok && Boolean(opts.onRestart), message: r.ok ? "Updated! Restarting Jarvis…" : "Update didn't finish", log: r.log };
    }

    // ----- agents + planning
    if (route === "POST /ask") {
      if (!str("message")) throw new HttpError(400, "Ask something.");
      const history = Array.isArray(body.history) ? (body.history as ChatTurn[]).filter((t) => t && (t.role === "user" || t.role === "assistant") && typeof t.text === "string") : [];
      return runAgent({ assistant: a, agentId: str("agent") || undefined, message: str("message"), history, client: opts.modelClient, env });
    }
    if (route === "GET /plan") return a.plan();
    if (route === "POST /plan/apply") {
      const p = await a.plan();
      const target = str("target") === "google" ? "google" : "local";
      if (target === "google" && !a.executors.get("calendar.create")) throw new HttpError(400, "Connect Google first (Connections → Connect Google).");
      const results = await a.applyPlan(p.blocks, target);
      const queued = results.filter((r) => r.outcome === "queued").length;
      return { ok: true, message: target === "google" ? `${queued} block(s) waiting for your approval (Needs approval)` : `Added ${results.length} focus block(s) to your Jarvis calendar` };
    }
    if (route === "POST /google/disconnect") {
      clearTokens(vault);
      return { ok: true, message: "Google disconnected. Remove access fully at myaccount.google.com/permissions" };
    }

    // ----- life features
    if (route === "GET /review") return a.review(body.last ? 1 : 0);
    if (route === "POST /review") {
      const r = a.review(body.last ? 1 : 0);
      const { file, result } = await a.saveReview(r);
      return { ...reply(result, `Review saved to ${file}`), review: r };
    }
    if (route === "POST /wrap") {
      const w = await a.wrapUp(Boolean(body.roll));
      return { ok: true, message: w.rolledTo ? `Moved ${w.leftover.length} task(s) to ${w.rolledTo}` : "Day wrapped", wrap: w };
    }
    if (route === "POST /habits") {
      const { habit, result } = await a.addHabit(str("name"), str("days") || undefined);
      return reply(result, `New habit: ${habit.name}`);
    }
    if (method === "POST" && parts[0] === "habits" && parts[1] && (parts[2] === "check" || parts[2] === "uncheck")) {
      const { habit, streak, result } = await a.checkHabit(parts[1], parts[2] === "check");
      return reply(result, parts[2] === "check" ? `${habit.name} ✓ ${streak}-day streak` : `${habit.name} unchecked`);
    }
    if (method === "POST" && parts[0] === "habits" && parts[1] && parts[2] === "archive") return reply(await a.archiveHabit(parts[1]), "Habit archived");
    if (route === "POST /expenses") {
      const { expense, result } = await a.addExpense(Number(body.amount), str("note"), str("category") || undefined);
      return reply(result, `Logged $${expense.amount.toFixed(2)} ${expense.note}`);
    }
    if (method === "POST" && parts[0] === "expenses" && parts[1] && parts[2] === "remove") return reply(await a.deleteExpense(parts[1]), "Expense removed");
    if (route === "POST /budget") {
      const n = Number(body.amount);
      return reply(await a.setBudget(n > 0 ? n : undefined), n > 0 ? `Budget set to ${n}` : "Budget removed");
    }
    if (route === "POST /focus") {
      const taskId = str("taskId") || undefined;
      return reply(await a.logFocus(Number(body.minutes), taskId, str("label")), `Logged ${Math.round(Number(body.minutes))} min of focus`);
    }
    if (route === "POST /countdowns") {
      const d = parseDay(str("on"), a.now());
      if (!d) throw new HttpError(400, `Can't read day "${str("on")}"`);
      return reply(await a.addCountdown(str("title") || "Countdown", d), "Countdown added");
    }
    if (method === "POST" && parts[0] === "countdowns" && parts[1] && parts[2] === "remove") return reply(await a.removeCountdown(parts[1]), "Countdown removed");
    if (route === "POST /location") {
      const { name, result } = await a.setLocation(str("place"));
      return reply(result, `Location set to ${name}`);
    }
    if (route === "POST /watch") {
      const topics = Array.isArray(body.topics) ? (body.topics as unknown[]).map(String).filter(Boolean) : [];
      const tickers = Array.isArray(body.tickers) ? (body.tickers as unknown[]).map(String).filter(Boolean) : [];
      return reply(await a.updateWatchlist({ topics, tickers }, Boolean(body.remove)), "Watchlist updated");
    }

    if (method === "POST" && parts[0] === "tasks" && parts[1]) {
      const id = parts[1];
      if (parts[2] === "done") {
        const { task, result, next } = await a.completeTask(id);
        return reply(result, `Done: ${task.title}${next ? ` · next ${next.due}` : ""}`);
      }
      if (parts[2] === "reopen") return reply(await a.reopenTask(id), "Reopened");
      if (parts[2] === "snooze") {
        const day = parseDay(str("when") || "tomorrow", a.now());
        if (!day) throw new HttpError(400, `Can't read "${str("when")}"`);
        const { task, result } = await a.snoozeTask(id, day);
        return reply(result, `Snoozed "${task.title}" until ${day}`);
      }
    }
    if (method === "POST" && parts[0] === "commitments" && parts[1] && (parts[2] === "kept" || parts[2] === "dropped")) {
      const { c, result } = await a.keepCommitment(parts[1], parts[2]);
      return reply(result, `${parts[2] === "kept" ? "Kept" : "Dropped"}: ${c.text}`);
    }
    if (route === "POST /projects") {
      const deadline = str("deadline") ? parseDay(str("deadline"), a.now()) : undefined;
      if (str("deadline") && !deadline) throw new HttpError(400, `Can't read deadline "${str("deadline")}"`);
      const { project, result } = await a.addProject(str("name"), { area: str("area") || undefined, deadline: deadline ?? undefined });
      return reply(result, `Project ${project.name} created`);
    }
    if (method === "POST" && parts[0] === "projects" && parts[1] && ["pause", "resume", "finish"].includes(parts[2])) {
      const status = { pause: "paused", resume: "active", finish: "done" }[parts[2]] as "paused" | "active" | "done";
      return reply(await a.setProjectStatus(parts[1], status), `Project ${status}`);
    }
    if (route === "POST /events") {
      const day = parseDay(str("on") || "today", a.now());
      if (!day) throw new HttpError(400, `Can't read day "${str("on")}"`);
      const time = str("at") || undefined;
      if (time && !/^\d{2}:\d{2}$/.test(time)) throw new HttpError(400, "Time must look like 15:00");
      const minutes = Number(body.minutes ?? 60);
      return reply(await a.addLocalEvent(str("title") || "Event", day, time, Number.isFinite(minutes) && minutes > 0 ? minutes : 60, str("where") || undefined), "Added to calendar");
    }
    if (method === "POST" && parts[0] === "pending" && parts[1] === "reject" && parts[2]) {
      const p = await a.reject(parts[2]);
      return { ok: true, message: `Rejected: ${p.summary}` };
    }
    if (method === "POST" && parts[0] === "pending" && parts[1] === "approve" && parts[2]) {
      // Typed confirmations collected by the app's dialog ("yes", and "yes" again if irreversible).
      const confirmations = Array.isArray(body.confirm) ? (body.confirm as unknown[]).map(String) : [];
      const { pending, result } = await assistant(confirmations).approve(parts[2]);
      return reply(result, `Done: ${pending.summary}`);
    }
    throw new HttpError(404, `Unknown route ${route}`);
  }

  async function googleOAuth(url: URL, req: http.IncomingMessage, res: http.ServerResponse) {
    const html = (status: number, title: string, body: string) => {
      res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(page(title, body));
    };
    const cfg = googleConfig(env);
    if (!cfg) return html(400, "Google isn't set up yet", "Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to the .env file in your Jarvis folder, restart Jarvis, then click Connect Google again.");
    const port = Number((req.headers.host ?? "").split(":")[1] ?? 4777) || 4777;
    if (url.pathname === "/oauth/google/start") {
      const r = newAuthRequest();
      for (const [k, v] of oauth) if (Date.now() - v.at > 600_000) oauth.delete(k);
      oauth.set(r.state, { verifier: r.verifier, port, at: Date.now() });
      res.writeHead(302, { Location: authUrl(cfg, port, r) });
      return res.end();
    }
    if (url.pathname === "/oauth/google/callback") {
      const state = url.searchParams.get("state") ?? "";
      const pending = oauth.get(state);
      oauth.delete(state);
      if (url.searchParams.get("error")) return html(400, "Google sign-in was cancelled", url.searchParams.get("error") ?? "");
      if (!pending) return html(400, "Sign-in expired", "Please click Connect Google again.");
      try {
        const tokens = await exchangeCode(cfg, pending.port, url.searchParams.get("code") ?? "", pending.verifier, opts.fetchImpl);
        saveTokens(vault, tokens);
        return html(200, "Google connected ✓", `Jarvis can now read your calendar and email${tokens.email ? ` (${tokens.email})` : ""}. Calendar changes always wait for your approval. You can close this tab.`);
      } catch (e) {
        return html(400, "Google sign-in failed", (e as Error).message);
      }
    }
    return html(404, "Not found", "");
  }

  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const send = (status: number, body: string, type: string) => {
      res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" });
      res.end(body);
    };
    try {
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        return send(200, fs.readFileSync(UI_URL, "utf8"), "text/html; charset=utf-8");
      }
      if (req.method === "GET" && url.pathname === "/manifest.webmanifest") {
        return send(200, JSON.stringify({ name: "Jarvis", short_name: "Jarvis", start_url: "/", display: "standalone", background_color: "#070b14", theme_color: "#070b14" }), "application/manifest+json");
      }
      if (req.method === "GET" && url.pathname.startsWith("/oauth/google/")) return googleOAuth(url, req, res);
      if (!url.pathname.startsWith("/api/")) return send(404, "Not found", "text/plain");

      const method = req.method ?? "GET";
      if (method !== "GET") {
        if (req.headers["x-jarvis"] !== "1") throw new HttpError(403, "Missing X-Jarvis header");
        const origin = req.headers.origin;
        if (origin && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) throw new HttpError(403, "Cross-site request refused");
      }
      let body: Record<string, unknown> = {};
      if (method === "POST") {
        const raw = await readBody(req);
        if (raw) {
          try {
            body = JSON.parse(raw);
          } catch {
            throw new HttpError(400, "Body must be JSON");
          }
        }
      }
      const parts = url.pathname.slice(5).split("/").filter(Boolean).map(decodeURIComponent);
      if (method === "GET") for (const [k, v] of url.searchParams) body[k] = v;
      const out = await api(method, parts, body);
      send(200, JSON.stringify(out), "application/json; charset=utf-8");
    } catch (e) {
      const status = e instanceof HttpError ? e.status : e instanceof VaultError ? 400 : 500;
      send(status, JSON.stringify({ ok: false, error: (e as Error).message }), "application/json; charset=utf-8");
    }
  });
}

function page(title: string, body: string): string {
  const esc = (x: string) => x.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  return `<!DOCTYPE html><meta charset="utf-8"><title>${esc(title)}</title><body style="background:#070b14;color:#e6edf7;font:16px system-ui;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center;max-width:520px"><h1>${esc(title)}</h1><p style="color:#8fa0b8">${esc(body)}</p><p><a style="color:#22d3ee" href="/">Back to Jarvis</a></p></div>`;
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > 64 * 1024) {
        reject(new HttpError(413, "Too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
