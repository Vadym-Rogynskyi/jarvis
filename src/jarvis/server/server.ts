import http from "node:http";
import fs from "node:fs";
import { DateTime } from "luxon";
import { Assistant } from "../app/assistant";
import { Vault, VaultError } from "../memory/vault";
import { parseDay } from "../core/dates";
import { rankTasks } from "../core/priority";
import type { ActionResult } from "../safety/actions";

/**
 * Local app server: the Jarvis dashboard + a small JSON API over the same vault
 * the CLI uses. Binds to 127.0.0.1 only. Every write needs the `X-Jarvis: 1`
 * header (browsers can't send it cross-site without a CORS preflight, which this
 * server never approves), so other websites can't change your data.
 */
export interface ServerOptions {
  vaultRoot: string;
  fixtures?: boolean;
  /** Fixed clock for tests. */
  now?: string;
  env?: NodeJS.ProcessEnv;
}

const UI_URL = new URL("./ui.html", import.meta.url);

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function createJarvisServer(opts: ServerOptions): http.Server {
  const vault = new Vault(opts.vaultRoot);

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
    const briefing = await a.briefing(today);
    const day = DateTime.fromISO(today, { zone: a.prefs.timezone });
    const events = await a.sources.calendar.listEvents(day.toISO() as string, day.plus({ days: 7 }).toISO() as string);
    return {
      now: a.nowIso(),
      today,
      prefs: { name: a.prefs.name, timezone: a.prefs.timezone, workday: a.prefs.workday, watchlist: a.prefs.watchlist },
      briefing,
      tasks: ranked.map((r) => ({ ...r.item, score: r.score, reasons: r.reasons })),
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
      },
    };
  }

  const reply = (r: ActionResult, message: string) => ({ ok: r.outcome === "applied", outcome: r.outcome, message: r.outcome === "applied" ? message : `${message} (${r.outcome}${r.error ? `: ${r.error}` : ""})`, pendingId: r.pendingId });

  async function api(method: string, parts: string[], body: Record<string, unknown>): Promise<unknown> {
    const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string).trim() : "");
    const route = `${method} /${parts.join("/")}`;

    if (route === "GET /status") return { ok: true, vault: vault.root, ready: vault.exists() };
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
    if (method === "POST" && parts[0] === "tasks" && parts[1]) {
      const id = parts[1];
      if (parts[2] === "done") {
        const { task, result } = await a.completeTask(id);
        return reply(result, `Done: ${task.title}`);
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
      const out = await api(method, parts, body);
      send(200, JSON.stringify(out), "application/json; charset=utf-8");
    } catch (e) {
      const status = e instanceof HttpError ? e.status : e instanceof VaultError ? 400 : 500;
      send(status, JSON.stringify({ ok: false, error: (e as Error).message }), "application/json; charset=utf-8");
    }
  });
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
