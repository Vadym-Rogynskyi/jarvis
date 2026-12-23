import { HIST_RANGES, type HistRange } from "../memory/schemas";
import { ROUTINE_TEMPLATES } from "../core/routines";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import crypto from "node:crypto";
import QRCode from "qrcode";
import { DateTime } from "luxon";
import { Assistant } from "../app/assistant";
import { Vault, VaultError } from "../memory/vault";
import { parseDay } from "../core/dates";
import { rankTasks } from "../core/priority";
import { countdownLines, describeRepeat, habitRate, habitStreak, isScheduled } from "../core/life";
import type { ActionResult } from "../safety/actions";
import { AGENTS, runAgent, type ChatTurn, type ModelClient } from "../agents/agents";
import { applyUpdate, checkForUpdate, saveEnvValues, settingsStatus, type SettingKey } from "./settings";
import { createScheduler, emailBriefing } from "./scheduler";
import { systemNotifier, type Notifier } from "../integrations/notify";
import { marketDigest } from "../agents/agents";
import { authUrl, clearTokens, exchangeCode, googleConfig, newAuthRequest, saveTokens } from "../integrations/google";

/**
 * Local app server: the Jarvis dashboard + a small JSON API over the same vault
 * the CLI uses. Binds to 127.0.0.1 only. Every write needs the `X-Jarvis: 1`
 * header (browsers can't send it cross-site without a CORS preflight, which this
 * server never approves), so other websites can't change your data.
 */
/** Bump when the dashboard API changes shape. The page and `jarvis app` compare it to spot an old running server. */
export const API_VERSION = 15;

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
  /** Run the background scheduler (reminders, morning briefing, backups). `jarvis app` turns it on. */
  background?: boolean;
  /** Notifications (Windows toasts, email). Tests inject a fake. */
  notifier?: Notifier;
  /** Address the phone listener binds to (default 0.0.0.0, i.e. your Wi-Fi). Tests use 127.0.0.1. */
  phoneBind?: string;
}

const UI_URL = new URL("./ui.html", import.meta.url);

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export type JarvisServer = http.Server & { jarvis: { tick: () => Promise<string[]>; phone: () => http.Server | undefined } };

export function createJarvisServer(opts: ServerOptions): JarvisServer {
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
      fetchImpl: opts.fetchImpl,
    });
  };
  const notifier = opts.notifier ?? systemNotifier(env);
  const askAgent = async (agent: string, message: string) => (await runAgent({ assistant: assistant(), agentId: agent, message, client: opts.modelClient, env })).reply;
  const scheduler = createScheduler({ assistant: () => assistant(), notifier, askAgent });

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
    const stockNotes = vault.list("stocks");
    const allTickers = [...new Set([...a.prefs.watchlist.tickers, ...stockNotes.map((x) => x.symbol)])];
    const [quotes, suggestions, school] = await Promise.all([
      a.sources.news.quotes(allTickers).catch(() => []),
      a.suggestions().catch(() => []),
      a.school(14).catch(() => []),
    ]);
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
      quotes,
      suggestions,
      school: { configured: a.canvasConfigured(), items: school },
      coaching: a.coaching(),
      stocks: stockNotes.map((n) => ({ ...n, quote: quotes.find((q) => q.symbol === n.symbol) })).sort((x, y) => x.symbol.localeCompare(y.symbol)),
      digest: a.latestDigest()?.day,
      applications: vault.list("applications").sort((x, y) => (x.deadline ?? "9999").localeCompare(y.deadline ?? "9999")),
      undo: vault.lastUndoLabel(),
      goals: a.goals(),
      nudges: a.nudges({ habits: habits.map((h) => ({ id: h.id, name: h.name, today: isScheduled(h, today), done: h.log.includes(today), streak: habitStreak(h, today) })), events: events.filter((e) => DateTime.fromISO(e.start).setZone(a.prefs.timezone).toISODate() === today) }),
      moneyDepth: a.moneyDepth(), xp: a.xp(), autopilot: a.autopilotFeed(8), routinesCount: a.vault.list("routines").filter((r) => r.enabled).length,
      taskStats: a.taskStats(),
      time: a.timeProgress(),
      journal: a.journalSummary(),
      training: a.training(),
      reading: a.reading(),
      week: await a.week(7).catch(() => []),
      backup: { last: a.lastBackup(), dir: a.backupDir() },
      notify: { ...a.prefs.notify, canEmail: notifier.canEmail() },
      phone: { enabled: a.prefs.phone.enabled, port: a.prefs.phone.port, running: Boolean(phone) },
      theme: a.prefs.theme,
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

  // ------------------------------------------------------------------ phone access (same Wi-Fi)

  let phone: http.Server | undefined;
  const servers: { main?: http.Server } = {};
  const lanAddresses = () =>
    Object.values(os.networkInterfaces())
      .flat()
      .filter((i): i is os.NetworkInterfaceInfo => Boolean(i && i.family === "IPv4" && !i.internal))
      .map((i) => i.address);
  async function syncPhone(): Promise<void> {
    const p = vault.exists() ? vault.preferences().phone : undefined;
    const want = Boolean(p?.enabled && p.key && servers.main?.listening);
    if (!want && phone) {
      phone.close();
      phone.closeAllConnections?.();
      phone = undefined;
    }
    if (want && !phone) {
      const s = http.createServer(handler(true));
      await new Promise<void>((resolve) => {
        s.once("error", () => resolve());
        s.listen(p!.port, opts.phoneBind ?? "0.0.0.0", () => {
          phone = s;
          resolve();
        });
      });
    }
  }
  async function phoneInfo() {
    const p = vault.preferences().phone;
    const ip = lanAddresses()[0];
    const url = p.enabled && p.key && ip ? `http://${ip}:${p.port}/?key=${p.key}` : undefined;
    return { enabled: p.enabled, running: Boolean(phone), port: p.port, url, addresses: lanAddresses(), qr: url ? await QRCode.toDataURL(url, { margin: 1, width: 240, color: { dark: "#0b1220", light: "#ffffff" } }) : undefined };
  }

  const reply = (r: ActionResult, message: string) => ({ ok: r.outcome === "applied", outcome: r.outcome, message: r.outcome === "applied" ? message : `${message} (${r.outcome}${r.error ? `: ${r.error}` : ""})`, pendingId: r.pendingId });

  /** Routes a phone may not use: they change keys, code or this PC. */
  const LOCAL_ONLY = new Set(["POST /shutdown", "POST /update", "POST /settings", "POST /google/disconnect", "POST /phone", "POST /notify/test", "POST /backup", "GET /profile", "POST /profile"]);

  async function api(method: string, parts: string[], body: Record<string, unknown>, remote = false): Promise<unknown> {
    const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string).trim() : "");
    const route = `${method} /${parts.join("/")}`;
    if (remote && LOCAL_ONLY.has(route)) throw new HttpError(403, "Do this on your computer (it's turned off for phone access).");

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
      const map: Record<string, SettingKey> = { anthropicKey: "ANTHROPIC_API_KEY", googleClientId: "GOOGLE_CLIENT_ID", googleClientSecret: "GOOGLE_CLIENT_SECRET", calendarLink: "JARVIS_CALENDAR_ICS", canvasLink: "JARVIS_CANVAS_ICS", emailFrom: "JARVIS_EMAIL", emailAppPassword: "JARVIS_EMAIL_APP_PASSWORD" };
      const values: Partial<Record<SettingKey, string>> = {};
      for (const [field, key] of Object.entries(map)) if (typeof body[field] === "string") values[key] = body[field] as string;
      if (values.JARVIS_CALENDAR_ICS && !/^(https|webcal):\/\//i.test(values.JARVIS_CALENDAR_ICS.trim())) throw new HttpError(400, "The calendar link should start with https:// (Google Calendar → Settings → your calendar → Secret address in iCal format).");
      if (values.JARVIS_CANVAS_ICS && !/^(https|webcal):\/\//i.test(values.JARVIS_CANVAS_ICS.trim())) throw new HttpError(400, "The Canvas link should start with https:// (Canvas → Calendar → Calendar Feed).");
      if (values.JARVIS_EMAIL && !/^[^\s@]+@gmail\.com$/i.test(values.JARVIS_EMAIL.trim())) throw new HttpError(400, "Use the Gmail address the app password belongs to (…@gmail.com).");
      if (values.JARVIS_EMAIL_APP_PASSWORD && !/^[a-z]{4}\s?[a-z]{4}\s?[a-z]{4}\s?[a-z]{4}$/i.test(values.JARVIS_EMAIL_APP_PASSWORD.trim())) throw new HttpError(400, "A Google app password is 16 letters (like abcd efgh ijkl mnop).");
      if (values.ANTHROPIC_API_KEY && !/^sk-ant-/.test(values.ANTHROPIC_API_KEY.trim())) throw new HttpError(400, "That doesn't look like a Claude API key (it starts with sk-ant-).");
      if (Object.keys(values).length) {
        const changed = saveEnvValues(vault, env, values);
        await a.run({ kind: "prefs.keys", risk: "local_write", summary: `saved settings: ${changed.join(", ")}`, payload: { keys: changed }, apply: () => undefined });
        done.push(...changed.map((k) => ({ ANTHROPIC_API_KEY: "Claude key", GOOGLE_CLIENT_ID: "Google client ID", GOOGLE_CLIENT_SECRET: "Google client secret", JARVIS_CALENDAR_ICS: "calendar link", JARVIS_CANVAS_ICS: "Canvas link", JARVIS_EMAIL: "Gmail address", JARVIS_EMAIL_APP_PASSWORD: "app password" })[k]));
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
    if (route === "POST /notify") {
      const patch: Record<string, unknown> = {};
      for (const k of ["morningEmail", "toasts"] as const) if (typeof body[k] === "boolean") patch[k] = body[k];
      for (const k of ["morningTime", "wrapTime"] as const) if (str(k)) {
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(str(k))) throw new HttpError(400, "Times look like 07:00");
        patch[k] = str(k);
      }
      if (typeof body.email === "string") {
        const e = str("email");
        if (e && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new HttpError(400, "That email doesn't look right.");
        patch.email = e;
      }
      if (patch.morningEmail === true && !(patch.email ?? a.prefs.notify.email)) throw new HttpError(400, "Add the email address to send it to first.");
      return reply(await a.setNotify(patch), "Notification settings saved");
    }
    if (route === "POST /notify/test") {
      const kind = str("kind") || "toast";
      if (kind === "email") {
        const to = a.prefs.notify.email;
        if (!to) throw new HttpError(400, "Add your email first.");
        if (!notifier.canEmail()) throw new HttpError(400, "Add your Gmail address and app password first.");
        await emailBriefing(a, notifier, await a.briefing(), to);
        return { ok: true, message: `Test briefing sent to ${to}` };
      }
      await notifier.toast("Jarvis is on it ✓", "Notifications are working. You'll get reminders before events.");
      return { ok: true, message: process.platform === "win32" ? "Sent a test notification" : "Notifications only show on Windows" };
    }
    if (route === "GET /phone") return phoneInfo();
    if (route === "POST /phone") {
      const enabled = body.enabled === true;
      const key = body.newKey === true || !a.prefs.phone.key ? crypto.randomBytes(18).toString("base64url") : a.prefs.phone.key;
      await a.setPhone({ enabled, key });
      await syncPhone();
      const info = await phoneInfo();
      return { ok: true, message: enabled ? (info.running ? "Phone access is on — scan the code" : `Couldn't open port ${info.port} (in use?)`) : "Phone access is off", ...info };
    }
    if (route === "POST /theme") {
      const t = str("theme");
      if (!["auto", "dark", "light"].includes(t)) throw new HttpError(400, "theme is auto, dark or light");
      return reply(await a.setTheme(t as "auto"), `Theme: ${t}`);
    }
    if (route === "POST /undo") {
      const { label, result } = await a.undo();
      return { ok: result.outcome === "applied", message: label ? (result.outcome === "applied" ? `Undid: ${label}` : `Couldn't undo (${result.outcome})`) : "Nothing to undo" };
    }
    if (route === "POST /backup") {
      const { dir, result } = await a.backup();
      return reply(result, `Backed up to ${dir}`);
    }
    if (route === "GET /profile") return { text: a.profile() };
    if (route === "POST /profile") return reply(await a.saveProfile(typeof body.text === "string" ? body.text : ""), "About me saved — every agent will use it");
    if (route === "POST /remember") return reply(await a.remember(str("fact")), "Remembered");
    if (route === "GET /suggestions") return a.suggestions();

    // ----- coaching
    if (route === "POST /players") {
      const { player, result } = await a.addPlayer(str("name"), str("level"), str("goals"));
      return reply(result, `Added ${player.name}`);
    }
    if (method === "POST" && parts[0] === "players" && parts[1] && parts[2] === "archive") return reply(await a.updatePlayer(parts[1], { archived: true }), "Player archived");
    if (method === "POST" && parts[0] === "players" && parts[1] && parts[2] === "update") {
      const patch: Record<string, string> = {};
      for (const k of ["level", "goals", "notes"]) if (typeof body[k] === "string") patch[k] = str(k);
      return reply(await a.updatePlayer(parts[1], patch), "Player updated");
    }
    if (route === "POST /coaching") {
      const players = Array.isArray(body.players) ? (body.players as unknown[]).map(String) : str("players").split(",");
      const { session, result } = await a.logCoaching({ minutes: Number(body.minutes) || 90, focus: str("focus"), players, notes: str("notes") });
      return reply(result, `Logged ${session.minutes} min of coaching 🎾`);
    }

    // ----- stocks (Investment Club)
    if (route === "POST /stocks") {
      const target = body.target === "" || body.target === null ? null : body.target !== undefined ? Number(body.target) : undefined;
      const stance = ["watch", "bull", "bear", "hold"].includes(str("stance")) ? (str("stance") as "watch") : undefined;
      const { stock, result } = await a.saveStock(str("symbol"), { thesis: typeof body.thesis === "string" ? str("thesis") : undefined, stance, target });
      return reply(result, `Saved ${stock.symbol}`);
    }
    if (method === "POST" && parts[0] === "stocks" && parts[1] && parts[2] === "remove") return reply(await a.removeStock(parts[1]), `Removed ${parts[1]}`);
    if (route === "POST /digest") {
      let text: string;
      let engine = "offline";
      const aiOn = Boolean(env.ANTHROPIC_API_KEY?.trim()) || Boolean(opts.modelClient);
      if (aiOn) {
        const notes = vault.list("stocks").map((n) => `${n.symbol} (${n.stance}${n.target ? `, target ${n.target}` : ""}): ${n.thesis}`).join("\n") || "(no stock notes yet; use the watchlist)";
        const r = await runAgent({ assistant: a, agentId: "research", client: opts.modelClient, env, message: `Write this week's Investment Club market digest in Markdown: start with "# Weekly market digest — <date>", then a 3-bullet market summary, then one short section per stock below with this week's move, the key news (with links) and whether the thesis still holds, then 2-3 things to watch next week. Educational, not investment advice.\n\nStock notes:\n${notes}` });
        text = r.reply;
        engine = r.engine;
        if (r.sources.length) text += `\n\n## Sources\n${r.sources.map((x) => `- [${x.title}](${x.url})`).join("\n")}`;
      } else text = await marketDigest(a);
      const { file, result } = await a.saveDigest(text);
      return { ...reply(result, `Digest saved to ${file}`), text, engine };
    }
    if (route === "GET /digest") return a.latestDigest() ?? { text: "" };

    // ----- career
    if (route === "POST /applications") {
      const status = ["idea", "applied", "interview", "offer", "rejected"].includes(str("status")) ? (str("status") as "idea") : "idea";
      const { app, result } = await a.addApplication({ company: str("company"), role: str("role"), status, deadline: str("deadline") || undefined, link: str("link") || undefined, notes: str("notes") });
      return reply(result, `Tracking ${app.company}${app.deadline ? ` · due ${app.deadline}` : ""}`);
    }
    if (method === "POST" && parts[0] === "applications" && parts[1] && parts[2] === "update") {
      const status = ["idea", "applied", "interview", "offer", "rejected"].includes(str("status")) ? (str("status") as "idea") : undefined;
      return reply(await a.updateApplication(parts[1], { status, notes: typeof body.notes === "string" ? str("notes") : undefined, deadline: str("deadline") || undefined }), status ? `Moved to ${status}` : "Updated");
    }
    if (method === "POST" && parts[0] === "applications" && parts[1] && parts[2] === "remove") return reply(await a.removeApplication(parts[1]), "Removed");

    // ----- v8 details
    if (method === "GET" && parts[0] === "item" && parts[1] && parts[2]) return a.itemDetail(parts[1], decodeURIComponent(parts[2]));
    if (method === "GET" && parts[0] === "stock" && parts[1]) {
      const range = (HIST_RANGES as readonly string[]).includes(str("range")) ? (str("range") as HistRange) : "6mo";
      return a.stockDetail(decodeURIComponent(parts[1]), range);
    }
    if (route === "GET /activity") return a.activity({ group: str("group") || undefined, q: str("q") || undefined, limit: Number(body.limit) || 200 });
    if (route === "GET /month") {
      const m = str("m");
      if (m && !/^\d{4}-\d{2}$/.test(m)) throw new HttpError(400, "month is yyyy-mm");
      return a.month(m || undefined);
    }
    if (method === "POST" && parts[0] === "tasks" && parts[1] && parts[2] === "update") {
      const pr = ["low", "normal", "high", "urgent"].includes(str("priority")) ? (str("priority") as "high") : undefined;
      return reply(await a.updateTask(parts[1], {
        title: str("title") || undefined, notes: typeof body.notes === "string" ? body.notes : undefined, priority: pr,
        estimateMin: body.estimateMin === null || body.estimateMin === "" ? null : body.estimateMin !== undefined ? Number(body.estimateMin) : undefined,
        tags: Array.isArray(body.tags) ? (body.tags as unknown[]).map(String) : undefined,
        addSubtask: str("addSubtask") || undefined, toggleSubtask: str("toggleSubtask") || undefined, removeSubtask: str("removeSubtask") || undefined,
        dueTime: body.dueTime === null ? null : str("dueTime") || undefined,
      }), "Saved");
    }

    // ----- goals, journal, training, reading, week, insights, search
    if (route === "GET /insights") return a.insights();
    if (route === "GET /search") return a.search(str("q"));
    if (route === "POST /search") return a.search(str("q"));
    if (route === "POST /goals") {
      if (!str("title")) throw new HttpError(400, "A goal needs a title.");
      const milestones = Array.isArray(body.milestones) ? (body.milestones as unknown[]).map(String) : str("milestones").split(/\n|;/);
      const target = Number(body.metricTarget);
      const { goal, result } = await a.addGoal({ title: str("title"), why: str("why"), area: str("area"), target: str("target") || undefined, milestones, metric: target > 0 ? { target, current: Number(body.metricCurrent) || 0, unit: str("unit") } : undefined, project: str("project") || undefined, habit: str("habit") || undefined });
      return reply(result, `Goal set: ${goal.title} 🎯`);
    }
    if (method === "POST" && parts[0] === "goals" && parts[1] && parts[2] === "update") {
      const status = ["active", "done", "dropped"].includes(str("status")) ? (str("status") as "done") : undefined;
      return reply(await a.updateGoal(parts[1], { toggleMilestone: str("toggle") || undefined, addMilestone: str("milestone") || undefined, current: body.current !== undefined && body.current !== "" ? Number(body.current) : undefined, status }), status === "done" ? "Goal achieved! 🎉" : "Goal updated");
    }
    if (method === "POST" && parts[0] === "goals" && parts[1] && parts[2] === "remove") return reply(await a.removeGoal(parts[1]), "Goal removed");
    if (route === "POST /journal") {
      if (![1, 2, 3, 4, 5].includes(Number(body.mood))) throw new HttpError(400, "Mood is 1 to 5.");
      const { entry, result } = await a.journal({ mood: Number(body.mood), energy: body.energy ? Number(body.energy) : undefined, win: typeof body.win === "string" ? body.win : undefined, gratitude: typeof body.gratitude === "string" ? body.gratitude : undefined, note: typeof body.note === "string" ? body.note : undefined });
      return reply(result, `Journal saved · mood ${entry.mood}/5 📓`);
    }
    if (route === "POST /training") {
      if (!(Number(body.minutes) > 0)) throw new HttpError(400, "How many minutes?");
      const kinds = ["tennis", "gym", "run", "mobility", "match", "other"];
      const { session, result } = await a.logTraining({ kind: kinds.includes(str("kind")) ? (str("kind") as "gym") : "tennis", minutes: Number(body.minutes), rpe: body.rpe ? Number(body.rpe) : undefined, note: str("note") });
      return reply(result, `Logged ${session.kind} ${session.minutes} min 💪`);
    }
    if (method === "POST" && parts[0] === "training" && parts[1] && parts[2] === "remove") return reply(await a.removeTraining(parts[1]), "Removed");
    if (route === "POST /reading") {
      const kinds = ["article", "video", "book", "paper", "podcast", "course"];
      const { item, result } = await a.addReading({ title: str("title"), url: str("url") || undefined, kind: kinds.includes(str("kind")) ? (str("kind") as "book") : undefined });
      return reply(result, `Saved for later: ${item.title}`);
    }
    if (method === "POST" && parts[0] === "reading" && parts[1] && parts[2] === "done") return reply(await a.markRead(parts[1], body.done !== false), body.done === false ? "Back in the queue" : "Finished 📚");
    if (method === "POST" && parts[0] === "reading" && parts[1] && parts[2] === "remove") return reply(await a.removeReading(parts[1]), "Removed");

    // ----- v9 markets & practice portfolio (simulated: no real money, no broker)
    if (route === "GET /markets") return a.markets((HIST_RANGES as readonly string[]).includes(str("range")) ? (str("range") as HistRange) : "3mo");
    if (route === "GET /portfolio") return a.portfolio();
    if (route === "POST /paper") {
      const { trade, result } = await a.paperTrade({ symbol: str("symbol"), side: str("side"), qty: Number(body.qty), price: body.price === undefined || body.price === "" ? undefined : Number(body.price), note: str("note") || undefined });
      return reply(result, `Practice ${trade.side} · ${trade.qty} ${trade.symbol} @ $${trade.price}`);
    }
    if (method === "POST" && parts[0] === "paper" && parts[1] && parts[2] === "remove") return reply(await a.paperRemove(parts[1]), "Practice trade removed");
    // ----- v10 alerts, equity history, recap
    if (route === "GET /alerts") return a.alerts();
    if (route === "POST /alerts") {
      const { alert, result } = await a.addAlert({ symbol: str("symbol"), kind: str("kind"), value: Number(body.value), note: str("note") || undefined });
      return reply(result, `Alert set · ${alert.symbol}`);
    }
    if (method === "POST" && parts[0] === "alerts" && parts[1] && parts[2] === "toggle") return reply(await a.toggleAlert(parts[1]), "Alert updated");
    if (method === "POST" && parts[0] === "alerts" && parts[1] && parts[2] === "remove") return reply(await a.removeAlert(parts[1]), "Alert removed");
    if (route === "POST /alerts/check") return a.checkAlerts();
    if (route === "GET /equity") return a.equityHistory();
    // ----- v11 routines, XP, autopilot feed
    if (route === "GET /routines") return { routines: a.routines(), templates: ROUTINE_TEMPLATES };
    if (route === "POST /routines") {
      const { routine, result } = await a.addRoutine({ name: str("name"), icon: str("icon") || undefined, trigger: body.trigger as never, action: body.action as never });
      return reply(result, `Routine added · ${routine.name}`);
    }
    if (method === "POST" && parts[0] === "routines" && parts[1] && parts[2] === "toggle") return reply(await a.toggleRoutine(parts[1]), "Routine updated");
    if (method === "POST" && parts[0] === "routines" && parts[1] && parts[2] === "remove") return reply(await a.removeRoutine(parts[1]), "Routine removed");
    if (method === "POST" && parts[0] === "routines" && parts[1] && parts[2] === "run") {
      const { message, result } = await a.runRoutine(parts[1], "manual", askAgent);
      return reply(result, message);
    }
    if (route === "GET /xp") return a.xp();
    if (route === "GET /wrapped") return a.wrapped();
    if (route === "GET /day/shutdown") return a.shutdown();
    if (route === "POST /day/shutdown") {
      const { lines, moved, result } = await a.runShutdown();
      return { ...reply(result, moved ? `Good night: ${moved} task${moved === 1 ? "" : "s"} moved to tomorrow 🌙` : "Good night: all clear 🌙"), lines, moved };
    }
    if (route === "GET /wrapped/year") return a.yearWrapped(Number(str("year")) || undefined);
    if (route === "POST /wrapped/year/save") {
      const { lines, result } = await a.saveYear(Number(str("year")) || undefined);
      return { ...reply(result, "Rewind saved to today's page"), lines };
    }
    if (route === "POST /nudges/reschedule") {
      const to: "today" | "tomorrow" | "next week" = str("to") === "tomorrow" ? "tomorrow" : str("to") === "next week" ? "next week" : "today";
      const ids = Array.isArray(body.ids) ? (body.ids as unknown[]).map(String) : [];
      if (!ids.length) throw new HttpError(400, "No tasks given.");
      const { moved, day } = await a.rescheduleTasks(ids, to);
      return { ok: true, message: moved ? `Moved ${moved} task${moved === 1 ? "" : "s"} to ${to === "next week" ? day : to}` : "Already there", moved };
    }
    if (route === "POST /wrapped/save") {
      const { lines, result } = await a.saveWrapped();
      return { ...reply(result, "Wrapped saved to today's page"), lines };
    }
    if (route === "GET /autopilot") return a.autopilotFeed();
    if (route === "POST /markets/recap") {
      const { lines, result } = await a.saveMarketRecap();
      await a.snapshotEquity();
      return { ...(await reply(result, "Recap saved to today's page")), lines };
    }
    if (method === "POST" && parts[0] === "tasks" && parts[1] && parts[2] === "move") return reply(await a.moveTask(parts[1], str("day")), `Moved to ${str("day")}`);

    // ----- school
    if (route === "GET /school") return { configured: a.canvasConfigured(), items: await a.school(Number(body.days) || 14) };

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

  const PHONE_COOKIE = "jarvis_key";
  const keyOk = (given: string | undefined) => {
    const key = vault.exists() ? vault.preferences().phone.key : undefined;
    if (!key || !given) return false;
    const a = Buffer.from(given);
    const b = Buffer.from(key);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };
  const cookieKey = (req: http.IncomingMessage) => (req.headers.cookie ?? "").split(/;\s*/).find((c) => c.startsWith(`${PHONE_COOKIE}=`))?.slice(PHONE_COOKIE.length + 1);

  const handler = (remote: boolean) => async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const send = (status: number, body: string, type: string) => {
      res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" });
      res.end(body);
    };
    try {
      if (remote) {
        // Phone access: a secret key from the QR code, kept in a cookie. Without it, nothing.
        const qKey = url.searchParams.get("key") ?? undefined;
        if (req.method === "GET" && url.pathname === "/" && qKey && keyOk(qKey)) {
          res.writeHead(302, { Location: "/", "Set-Cookie": `${PHONE_COOKIE}=${qKey}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000`, "Cache-Control": "no-store" });
          return res.end();
        }
        if (!keyOk(cookieKey(req))) return send(401, page("Jarvis is locked", "Scan the QR code in Jarvis → Settings → Phone on your computer to open Jarvis on this phone."), "text/html; charset=utf-8");
        if (url.pathname.startsWith("/oauth/")) return send(403, "Use your computer for this", "text/plain");
      }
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
        const sameHost = remote && origin === `http://${req.headers.host}`;
        if (origin && !sameHost && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) throw new HttpError(403, "Cross-site request refused");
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
      const out = await api(method, parts, body, remote);
      send(200, JSON.stringify(out), "application/json; charset=utf-8");
    } catch (e) {
      const status = e instanceof HttpError ? e.status : e instanceof VaultError ? 400 : 500;
      send(status, JSON.stringify({ ok: false, error: (e as Error).message }), "application/json; charset=utf-8");
    }
  };

  const mainServer = http.createServer(handler(false));
  servers.main = mainServer;
  mainServer.on("listening", () => {
    void syncPhone();
    if (opts.background) scheduler.start();
  });
  mainServer.on("close", () => {
    scheduler.stop();
    phone?.close();
    phone?.closeAllConnections?.();
    phone = undefined;
  });
  return Object.assign(mainServer, { jarvis: { tick: scheduler.tick, phone: () => phone } });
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
