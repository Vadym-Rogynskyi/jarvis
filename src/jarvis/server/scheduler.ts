import { DateTime } from "luxon";
import type { Assistant } from "../app/assistant";
import { renderBriefingMarkdown, type Briefing } from "../core/briefing";
import type { Notifier } from "../integrations/notify";
import { marketSession } from "../core/markets";
import { routineDue } from "../core/routines";

/**
 * Proactive Jarvis: runs every minute while the app is open (it starts with Windows).
 *  - Windows notifications 10 min before events and 15 min before timed tasks
 *  - morning briefing at 7:00 (saved to today's page, a notification, and an email to your own
 *    address if you switched that on in Settings); catches up until noon if the PC was asleep
 *  - an evening wrap-up nudge, and a weekly folder backup
 *  - price/RSI alerts every 5 min during US market hours; a recap + practice-portfolio snapshot after the close
 *  - user routines ("when X, do Y"), each at most once a day
 * Each nudge fires once (remembered in the vault cache).
 */
export interface SchedulerDeps {
  assistant: () => Assistant;
  notifier: Notifier;
  /** Lets "agent" routines ask an agent (the server owns the model client and env). */
  askAgent?: (agent: string, message: string) => Promise<string>;
}

const SENT = "scheduler-sent";

export function createScheduler(deps: SchedulerDeps) {
  async function tick(): Promise<string[]> {
    const a = deps.assistant();
    const fired: string[] = [];
    const sent = a.vault.readCache<Record<string, string>>(SENT, 30 * 864e5) ?? {};
    const now = a.now();
    for (const [k, at] of Object.entries(sent)) if (now.diff(DateTime.fromISO(at), "days").days > 3) delete sent[k];
    const once = async (key: string, fn: () => Promise<void>) => {
      if (sent[key]) return;
      sent[key] = a.nowIso();
      try {
        await fn();
        fired.push(key);
      } catch (e) {
        fired.push(`${key}:error:${(e as Error).message}`);
      }
    };
    const n = a.prefs.notify;
    const toast = (title: string, body: string) => (n.toasts ? deps.notifier.toast(title, body) : Promise.resolve());
    const today = a.today();
    const zone = a.prefs.timezone;
    const at = (hhmm: string) => DateTime.fromISO(`${today}T${hhmm}`, { zone });

    // Upcoming events (10 min) and timed tasks (15 min).
    const events = await a.sources.calendar.listEvents(now.toISO()!, now.plus({ minutes: 16 }).toISO()!).catch(() => []);
    for (const e of events.filter((e) => !e.allDay)) {
      const mins = Math.round(DateTime.fromISO(e.start).diff(now, "minutes").minutes);
      if (mins >= 0 && mins <= 10) await once(`ev:${e.id}:${e.start}`, () => toast(`In ${mins} min: ${e.title}`, e.location ? `📍 ${e.location}` : "Starting soon"));
    }
    for (const t of a.vault.list("tasks").filter((t) => t.status === "open" && t.due === today && t.dueTime)) {
      const mins = Math.round(at(t.dueTime!).diff(now, "minutes").minutes);
      if (mins >= 0 && mins <= 15) await once(`task:${t.id}:${t.due}`, () => toast(`Due at ${t.dueTime}: ${t.title}`, "Tap Jarvis to mark it done or snooze"));
    }

    // Morning briefing (catch up until noon).
    if (now >= at(n.morningTime) && now.hour < 12) {
      await once(`morning:${today}`, async () => {
        const b = await a.briefing(today);
        await a.saveBriefing(b);
        await toast(b.greeting, b.headline);
        if (n.morningEmail && n.email && deps.notifier.canEmail()) await emailBriefing(a, deps.notifier, b, n.email);
      });
    }

    // Evening wrap-up nudge.
    if (now >= at(n.wrapTime)) {
      await once(`wrap:${today}`, async () => {
        const doneToday = a.vault.list("tasks").filter((t) => t.completedAt && DateTime.fromISO(t.completedAt).setZone(zone).toISODate() === today).length;
        const left = a.vault.list("tasks").filter((t) => t.status === "open" && t.due && t.due <= today).length;
        await toast("🌙 Time to wrap up", `${doneToday} done today${left ? ` · ${left} still due` : ""}. Open Jarvis → Wrap up day.`);
      });
    }

    // Markets (v10): alerts every 5 min while the US market is open or in after-hours, then an
    // end-of-day recap + practice-portfolio snapshot after the 4:00 pm ET close. Reminders only; never trades.
    const sess = marketSession(now);
    const nyDay = now.setZone("America/New_York").toISODate();
    if ((sess.state === "open" || sess.state === "after") && now.minute % 5 === 0 && a.vault.list("alerts").some((x) => x.active)) {
      const r = await a.checkAlerts().catch(() => ({ fired: [] as { message: string }[] }));
      for (const f of r.fired) {
        await toast("🔔 Jarvis price alert", f.message);
        fired.push(`alert:${f.message}`);
      }
    }
    const ny = now.setZone("America/New_York");
    if (ny.weekday <= 5 && (ny.hour > 16 || (ny.hour === 16 && ny.minute >= 5)) && a.tickers().length) {
      await once(`close:${nyDay}`, async () => {
        await a.snapshotEquity();
        const { lines } = await a.saveMarketRecap();
        await toast("📊 Market close", lines[0] ?? "Recap saved to today's page");
      });
    }

    // Routines (v11): user automations, each at most once a day; local actions only.
    const routines = a.vault.list("routines").filter((r) => r.enabled);
    if (routines.length) {
      const ctx = await a.routineContext(Boolean(sent[`close:${nyDay}`]) && ny.weekday <= 5);
      for (const r of routines) {
        const why = routineDue(r, ctx);
        if (!why) continue;
        await once(`routine:${r.id}:${a.today()}`, async () => {
          const { message } = await a.runRoutine(r.id, why, deps.askAgent);
          await toast(`${r.icon ?? "⚙"} ${r.name}`, message);
        });
      }
    }

    // Weekly backup.
    const week = now.toFormat("kkkk-'W'WW");
    await once(`backup:${week}`, async () => {
      const r = await a.backup();
      if (r.result.outcome === "failed") throw new Error(r.result.error);
    });

    a.vault.writeCache(SENT, sent);
    return fired;
  }

  let timer: NodeJS.Timeout | undefined;
  return {
    tick,
    start(everyMs = 60_000) {
      const run = () => tick().catch(() => []);
      setTimeout(run, 5_000).unref();
      timer = setInterval(run, everyMs);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
    },
  };
}

/** Email the briefing to the user's own address. Goes through the safety pipeline with the Settings opt-in as a standing approval. */
export async function emailBriefing(a: Assistant, notifier: Notifier, b: Briefing, to: string) {
  const md = renderBriefingMarkdown(b);
  const subject = `☀️ Jarvis · ${DateTime.fromISO(b.date).toFormat("cccc, LLL d")} — ${b.headline}`.slice(0, 160);
  const r = await a.run({
    kind: "notify.self.briefing-email",
    risk: "external",
    summary: `email today's briefing to ${to} (your own address)`,
    payload: { to, subject },
    standingApproval: "Settings → Morning email is switched on",
    apply: () => notifier.email(to, subject, md, briefingHtml(md)),
  });
  if (r.outcome !== "applied") throw new Error(r.error ?? r.outcome);
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** Tiny markdown → email-safe HTML (headings, bullets, bold). Everything is escaped first. */
export function briefingHtml(md: string): string {
  const out: string[] = [];
  let list = false;
  for (const raw of md.split(/\r?\n/)) {
    const line = esc(raw).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/`([^`]+)`/g, "<code>$1</code>");
    const li = line.match(/^\s*[-*] (.*)/);
    if (li) {
      if (!list) out.push('<ul style="margin:4px 0 12px;padding-left:20px">');
      list = true;
      out.push(`<li style="margin:3px 0">${li[1]}</li>`);
      continue;
    }
    if (list) out.push("</ul>");
    list = false;
    const h = line.match(/^(#{1,3}) (.*)/);
    if (h) out.push(`<h${h[1].length + 1} style="margin:16px 0 6px;color:#0e7490">${h[2]}</h${h[1].length + 1}>`);
    else if (line.trim()) out.push(`<p style="margin:6px 0">${line}</p>`);
  }
  if (list) out.push("</ul>");
  return `<div style="font:15px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;color:#0f172a;max-width:640px">${out.join("")}<p style="color:#64748b;font-size:12px;margin-top:20px">Sent by your Jarvis because Morning email is on. Turn it off in Jarvis → Settings.</p></div>`;
}
