import { z } from "zod";
import { all, getDb, one, parseJson, run } from "@/lib/db";
import { newId } from "@/lib/ids";
import { log } from "@/lib/log";
import { encryptJson, hashPassword, hmac, safeEqual, verifyPassword } from "@/lib/secrets";
import { systemClock } from "@/lib/clock";
import { nowIso, type Ctx } from "./context";
import { cookieOptions, encodeSession, SESSION_COOKIE, type Session } from "./session";
import { ctxFromSession, deploymentMode, ensureDemoVisitor, ownerExists, readSession, resetDemoVisitor, startDemoVisitor } from "./auth";
import { configReport } from "./config";
import { googleAuthUrl, googleConfigured, exchangeCode, GOOGLE_SCOPES, markConnection } from "./providers/google";
import { runAgent } from "@/agent/runtime";
import { coverNoteIds, draftCoverNote, fitFor, getProfile, saveProfile } from "@/features/jobfit";
import { billDigest, getBill, lastBillScan, listBills, scanBills, setBillStatus } from "@/features/bills";
import { briefingHistory, generateBriefing, getBriefing, latestBriefing } from "@/features/briefing";
import { addLocalEvent, dayRange, getEvent, syncCalendar } from "@/features/calendar";
import { budgetState, createUser, getPrefs, listActivity, logActivity, updatePrefs } from "@/features/core";
import { deleteConversation, getConversation, getMessages, listConversations, renameConversation } from "@/features/conversations";
import { DraftEdit, editDraft, getDraft, listDrafts, proposeSend, reconcileSend } from "@/features/drafts";
import { deleteDocument, exportDocument, getChunks, getDocument, getPassage, ingestDocument, listDocuments, searchLibrary, setTags } from "@/features/library";
import { allMemories, correctMemory, exportMemories, forgetMemory, setMemoryExpiry } from "@/features/memory";
import { inbox, markRead } from "@/features/notifications";
import { approveAndCommit, CalendarPayload, describeProposal, dismissProposal, getProposal, listProposals, listReceipts, reviseProposal, TaskBatchPayload, undoReceipt, type ProposalStatus } from "@/features/proposals";
import { deleteReport, getRevision, getSource, latestRevision, listReports, listRevisions, runResearch } from "@/features/research";
import { schedulerStatus, tick } from "@/features/scheduler";
import { completeTask, createTask, deleteTask, getTask, listTasks, TaskInput, updateTask } from "@/features/tasks";
import { deleteWatch, editWatch, getWatch, listWatches, matchingRules, previewWatch, runWatch, saveWatch, setWatchStatus, watchHistory, watchListings, WatchSpec } from "@/features/watches";

type Handler = (a: { req: Request; ctx: Ctx; params: Record<string, string>; session: Session; url: URL }) => Promise<Response | unknown> | Response | unknown;
type PublicHandler = (a: { req: Request; params: Record<string, string>; session: Session | null; url: URL }) => Promise<Response | unknown> | Response | unknown;
interface Route {
  method: string;
  pattern: string;
  handler: Handler | PublicHandler;
  auth: "session" | "owner" | "public";
}
const routes: Route[] = [];
const r = (method: string, pattern: string, handler: Handler, auth: "session" | "owner" = "session") => routes.push({ method, pattern, handler, auth });
const pub = (method: string, pattern: string, handler: PublicHandler) => routes.push({ method, pattern, handler, auth: "public" });

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
const bad = (m: string) => new HttpError(400, m);
const notFound = (what = "Not found") => new HttpError(404, what);
async function body<S extends z.ZodTypeAny>(req: Request, schema: S): Promise<z.infer<S>> {
  let j: unknown;
  try {
    j = await req.json();
  } catch {
    throw bad("Expected a JSON body");
  }
  const p = schema.safeParse(j);
  if (!p.success) throw bad(p.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  return p.data;
}
const must = <T>(v: T | undefined | null, what?: string): T => {
  if (v === undefined || v === null) throw notFound(what);
  return v;
};
function setCookie(res: Response, value: string, days: number) {
  const o = cookieOptions(days);
  res.headers.append("Set-Cookie", `${SESSION_COOKIE}=${value}; Path=/; Max-Age=${o.maxAge}; HttpOnly; SameSite=Lax${o.secure ? "; Secure" : ""}`);
  return res;
}
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const ownerOnly = (ctx: Ctx, what: string) => {
  if (ctx.mode !== "personal") throw new HttpError(403, `${what} isn't available in the demo.`);
};

// ---------------- Session & demo ----------------
pub("POST", "demo/start", async () => {
  const v = await startDemoVisitor();
  return setCookie(json({ ok: true }), encodeSession({ kind: "demo", userId: v.userId, issuedAt: new Date().toISOString(), startedAt: v.startedAt }), 2);
});
r("POST", "demo/reset", async ({ ctx, session }) => {
  if (ctx.mode !== "demo") throw new HttpError(403, "Only demo workspaces can be reset");
  const { startedAt } = await resetDemoVisitor(ctx.userId);
  return setCookie(json({ ok: true }), encodeSession({ ...(session as Extract<Session, { kind: "demo" }>), startedAt, issuedAt: new Date().toISOString() }), 2);
});
pub("POST", "auth/login", async ({ req }) => {
  if (deploymentMode() === "demo") throw new HttpError(403, "This deployment is demo-only.");
  const b = await body(req, z.object({ email: z.string().email(), password: z.string().min(1).max(200) }));
  const u = one<{ id: string; password_hash: string }>(getDb("personal"), "SELECT id, password_hash FROM users WHERE kind = 'owner' AND email = ?", b.email.toLowerCase());
  if (!u || !verifyPassword(b.password, u.password_hash)) {
    await new Promise((res) => setTimeout(res, 400));
    throw new HttpError(401, "Email or password is incorrect.");
  }
  return setCookie(json({ ok: true }), encodeSession({ kind: "owner", userId: u.id, issuedAt: new Date().toISOString() }), 30);
});
pub("POST", "auth/setup", async ({ req }) => {
  if (deploymentMode() === "demo") throw new HttpError(403, "This deployment is demo-only.");
  if (ownerExists()) throw new HttpError(409, "An owner already exists. Sign in instead.");
  const host = new URL(req.url).hostname;
  if (!["localhost", "127.0.0.1", "::1"].includes(host) && process.env.JARVIS_ALLOW_WEB_SETUP !== "1") throw new HttpError(403, "Create the owner with `npm run owner:create` on the server, or set JARVIS_ALLOW_WEB_SETUP=1 temporarily.");
  const b = await body(req, z.object({ name: z.string().min(1).max(80), email: z.string().email(), password: z.string().min(10).max(200) }));
  const id = createUser({ db: getDb("personal"), clock: systemClock }, { kind: "owner", displayName: b.name, email: b.email.toLowerCase(), passwordHash: hashPassword(b.password) });
  return setCookie(json({ ok: true }), encodeSession({ kind: "owner", userId: id, issuedAt: new Date().toISOString() }), 30);
});
pub("POST", "auth/logout", async () => setCookie(json({ ok: true }), "", 0));
pub("GET", "session", async ({ session }) => {
  const ctx = ctxFromSession(session);
  if (!ctx) return { signedIn: false, deployment: deploymentMode(), ownerExists: deploymentMode() === "demo" ? true : ownerExists() };
  const p = getPrefs(ctx);
  return { signedIn: true, mode: ctx.mode, deployment: deploymentMode(), name: p.display_name, timezone: p.timezone, onboarded: !!p.onboarded_at, engine: ctx.providers.model ? "anthropic" : ctx.mode === "demo" ? "scripted" : "local" };
});

// ---------------- Status & settings ----------------
r("GET", "status", ({ ctx }) => {
  const sched = ctx.mode === "personal" ? schedulerStatus(ctx.db, ctx.clock.now()) : { operating: false, mode: "manual", label: "Demo: scheduled runs are simulated. Use “Run now”.", lastBeat: null, queued: 0, dead: 0 };
  const conns = all<Record<string, string>>(ctx.db, "SELECT provider, status, account_label, scopes, last_attempt_at, last_success_at, last_error FROM connections WHERE user_id = ?", ctx.userId);
  return { mode: ctx.mode, now: nowIso(ctx), timezone: ctx.tz, scheduler: sched, budgets: { interactive: budgetState({ ...ctx, lane: "interactive" }), scheduled: budgetState({ ...ctx, lane: "scheduled" }) }, integrations: integrationStatus(ctx, conns), config: ctx.mode === "personal" ? configReport().map(({ name, present, required, purpose }) => ({ name, present, required, purpose })) : [] };
});
function integrationStatus(ctx: Ctx, conns: Record<string, string>[]) {
  const g = conns.find((c) => c.provider === "google_calendar");
  const demo = ctx.mode === "demo";
  return [
    {
      id: "google_calendar",
      label: "Google Calendar",
      configured: demo ? false : googleConfigured(),
      connected: g?.status === "connected",
      status: demo ? "demo" : !googleConfigured() ? "not_configured" : (g?.status ?? "not_connected"),
      lastAttemptAt: g?.last_attempt_at ?? null,
      lastSuccessAt: g?.last_success_at ?? null,
      lastError: g?.last_error ?? null,
      account: g?.account_label ?? null,
      gmailSend: !!g?.scopes?.includes("gmail.send"),
      gmailRead: !!g?.scopes?.includes("gmail.readonly"),
      nextStep: demo ? "The demo uses a local fictional calendar." : !googleConfigured() ? "Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_REDIRECT_URI, restart, then click Connect." : g?.status === "revoked" ? "Access was revoked. Click Reconnect and approve calendar access again." : g?.status === "connected" ? null : "Click Connect Google Calendar and approve access to events.",
    },
    {
      id: "bill_watcher",
      label: "Bill & deadline watcher (Gmail, read-only, optional)",
      configured: !!ctx.providers.mailReader,
      connected: !!ctx.providers.mailReader,
      status: demo ? "demo" : ctx.providers.mailReader?.live ? "connected" : "not_configured",
      lastSuccessAt: lastBillScan(ctx)?.finished_at ?? null,
      nextStep: demo ? "The demo reads a fictional inbox." : ctx.providers.mailReader ? null : "Optional: click “Connect + watch my bills (read-only)”. Jarvis can then read bill emails but can never send, delete or pay.",
    },
    { id: "local_calendar", label: "Jarvis local calendar", configured: true, connected: true, status: "connected", lastSuccessAt: nowIso(ctx), nextStep: null },
    { id: "research", label: "Live web research (Anthropic web search)", configured: !!ctx.providers.research?.live, connected: !!ctx.providers.research?.live, status: demo ? "demo" : ctx.providers.research?.live ? "connected" : "not_configured", nextStep: demo ? "The demo uses scripted fictional sources." : ctx.providers.research?.live ? null : "Set ANTHROPIC_API_KEY and restart." },
    { id: "model", label: "Assistant model (Claude)", configured: !!ctx.providers.model, connected: !!ctx.providers.model, status: demo ? "demo" : ctx.providers.model ? "connected" : "not_configured", nextStep: ctx.providers.model ? null : demo ? "The demo uses scripted answers." : "Set ANTHROPIC_API_KEY to replace the local engine with Claude." },
    { id: "email_notifications", label: "Email notifications (Resend)", configured: !!ctx.providers.emailNotifier, connected: !!ctx.providers.emailNotifier && !!getPrefs(ctx).verified_email, status: demo ? "demo" : ctx.providers.emailNotifier ? (getPrefs(ctx).verified_email ? "connected" : "needs_email") : "not_configured", nextStep: demo ? "Demo notifications stay in the in-app inbox." : !ctx.providers.emailNotifier ? "Set RESEND_API_KEY and NOTIFY_FROM_EMAIL." : !getPrefs(ctx).verified_email ? "Add your verified email in Settings → Delivery." : null },
    { id: "email_send", label: "Send email (Gmail, optional)", configured: !!ctx.providers.mail, connected: !!ctx.providers.mail?.live, status: demo ? "demo" : ctx.providers.mail?.live ? "connected" : "not_configured", nextStep: demo ? "Demo sends go to a scripted outbox; nothing is emailed." : ctx.providers.mail?.live ? null : "Optional: reconnect Google with “Allow sending email”. Until then use Copy." },
  ];
}
r("GET", "settings", ({ ctx }) => getPrefs(ctx));
r("PATCH", "settings", async ({ req, ctx }) => {
  const b = await body(
    req,
    z.object({
      display_name: z.string().min(1).max(80).optional(),
      timezone: z.string().refine((tz) => { try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; } }, "Unknown timezone").optional(),
      working_start: z.string().regex(/^\d{2}:\d{2}$/).optional(),
      working_end: z.string().regex(/^\d{2}:\d{2}$/).optional(),
      quiet_start: z.string().regex(/^\d{2}:\d{2}$/).optional(),
      quiet_end: z.string().regex(/^\d{2}:\d{2}$/).optional(),
      buffer_minutes: z.number().int().min(0).max(60).optional(),
      briefing_time: z.string().regex(/^\d{2}:\d{2}$/).optional(),
      briefing_days: z.string().regex(/^(MO|TU|WE|TH|FR|SA|SU)(,(MO|TU|WE|TH|FR|SA|SU))*$/).optional(),
      topics: z.array(z.string().max(60)).max(12).optional(),
      answer_length: z.enum(["short", "medium", "detailed"]).optional(),
      language: z.enum(["en", "uk", "ru"]).optional(),
      notification_channel: z.enum(["inbox", "email", "both"]).optional(),
      verified_email: z.string().email().nullable().optional(),
      muted_until: z.string().datetime().nullable().optional(),
      batch_notifications: z.number().int().min(0).max(1).optional(),
      onboarded: z.boolean().optional(),
    }),
  );
  const { onboarded, ...rest } = b;
  updatePrefs(ctx, { ...rest, ...(onboarded ? { onboarded_at: nowIso(ctx) } : {}) });
  return getPrefs(ctx);
});

// ---------------- Briefing ----------------
r("GET", "briefing", async ({ ctx, url }) => {
  const id = url.searchParams.get("id");
  if (id) return must(getBriefing(ctx, id), "Briefing not found");
  const kind = z.enum(["on_demand", "morning", "weekly"]).catch("on_demand").parse(url.searchParams.get("kind"));
  // Reuse a brief from the last 15 minutes unless the user asked for a fresh one.
  const recent = url.searchParams.get("fresh") ? undefined : latestBriefing(ctx, kind, 15 * 60_000);
  return recent ?? generateBriefing(ctx, kind);
});
r("GET", "briefing/history", ({ ctx }) => briefingHistory(ctx));

// ---------------- Ask Jarvis (SSE) ----------------
r("POST", "ask", async ({ req, ctx }) => {
  const b = await body(req, z.object({ message: z.string().min(1).max(4000), conversationId: z.string().optional() }));
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: string, data: unknown) => controller.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      try {
        const out = await runAgent(ctx, { message: b.message, conversationId: b.conversationId, signal: req.signal, onProgress: (line) => send("progress", { line }) });
        send("done", out);
      } catch (e) {
        send("error", { message: (e as Error).message });
      } finally {
        try {
          controller.close();
        } catch {
          /* client went away */
        }
      }
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" } });
});
r("GET", "conversations", ({ ctx }) => listConversations(ctx));
r("GET", "conversations/:id", ({ ctx, params }) => ({ conversation: must(getConversation(ctx, params.id)), messages: getMessages(ctx, params.id) }));
r("PATCH", "conversations/:id", async ({ req, ctx, params }) => {
  must(getConversation(ctx, params.id));
  const b = await body(req, z.object({ title: z.string().min(1).max(120) }));
  renameConversation(ctx, params.id, b.title);
  return getConversation(ctx, params.id);
});
r("DELETE", "conversations/:id", ({ ctx, params }) => {
  must(getConversation(ctx, params.id));
  deleteConversation(ctx, params.id);
  return { ok: true };
});

// ---------------- Tasks ----------------
r("GET", "tasks", ({ ctx, url }) => listTasks(ctx, { status: (url.searchParams.get("status") as "open" | "done" | "all") ?? "open" }));
r("POST", "tasks", async ({ req, ctx }) => {
  const b = await body(req, TaskInput);
  return createTask(ctx, b);
});
r("GET", "tasks/:id", ({ ctx, params }) => must(getTask(ctx, params.id), "Task not found"));
r("PATCH", "tasks/:id", async ({ req, ctx, params }) => {
  must(getTask(ctx, params.id));
  const b = await body(req, z.object({ title: z.string().min(1).max(200).optional(), dueAt: z.string().datetime().nullable().optional(), durationMinutes: z.number().int().min(5).nullable().optional(), priority: z.number().int().min(1).max(3).optional(), status: z.enum(["open", "done"]).optional(), notes: z.string().max(4000).optional() }));
  return updateTask(ctx, params.id, b);
});
r("POST", "tasks/:id/complete", ({ ctx, params }) => {
  must(getTask(ctx, params.id));
  return completeTask(ctx, params.id);
});
r("DELETE", "tasks/:id", ({ ctx, params }) => {
  must(getTask(ctx, params.id));
  deleteTask(ctx, params.id);
  return { ok: true };
});

// ---------------- Calendar ----------------
r("GET", "events/:id", ({ ctx, params }) => must(getEvent(ctx, params.id), "Event not found"));
r("GET", "events", async ({ ctx, url }) => {
  const days = Number(url.searchParams.get("days") ?? 1);
  const range = dayRange(ctx, Number(url.searchParams.get("offset") ?? 0), Math.min(Math.max(days, 1), 14));
  const sync = await syncCalendar(ctx, range);
  return { range, sync, events: all(ctx.db, "SELECT * FROM events WHERE user_id = ? AND status = 'confirmed' AND end_at > ? AND start_at < ? ORDER BY start_at", ctx.userId, range.start, range.end) };
});
r("POST", "events", async ({ req, ctx }) => {
  const b = await body(req, z.object({ title: z.string().min(1).max(200), start: z.string().datetime(), end: z.string().datetime(), location: z.string().max(200).optional() }));
  if (new Date(b.end) <= new Date(b.start)) throw bad("End must be after start");
  const e = addLocalEvent(ctx, b);
  logActivity(ctx, { kind: "calendar", summary: `Added “${b.title}” to your local calendar`, status: "completed", refKind: "event", refId: e.id });
  return e;
});
r("POST", "calendar/sync", async ({ ctx }) => syncCalendar(ctx, dayRange(ctx, 0, 7)));

// ---------------- Proposals, approvals, receipts ----------------
r("GET", "proposals", ({ ctx, url }) => {
  const st = url.searchParams.get("status");
  const statuses = (st ? st.split(",") : ["pending", "partial", "unknown"]) as ProposalStatus[];
  return listProposals(ctx, statuses).map(describeProposal);
});
r("GET", "proposals/:id", ({ ctx, params }) => {
  const p = must(getProposal(ctx, params.id));
  const revisions = all(ctx.db, "SELECT revision, reason, created_at FROM proposal_revisions WHERE proposal_id = ? ORDER BY revision", p.id);
  const receipts = listReceipts(ctx, 50).filter((x) => x.proposal_id === p.id);
  return { ...describeProposal(p), revisions, receipts };
});
r("PATCH", "proposals/:id", async ({ req, ctx, params }) => {
  const p = must(getProposal(ctx, params.id));
  const b = await body(req, z.object({ payload: z.unknown(), reason: z.string().max(120).default("edited by you") }));
  let payload: unknown;
  if (p.kind === "task_batch") payload = TaskBatchPayload.parse(b.payload);
  else if (p.kind === "calendar_blocks") {
    const cur = CalendarPayload.parse(JSON.parse(p.payload));
    const next = CalendarPayload.parse({ ...cur, ...(b.payload as object) });
    payload = { ...next, calendarId: cur.calendarId, calendarLabel: cur.calendarLabel, tz: cur.tz };
  } else throw bad("This proposal can't be edited here; edit the draft instead.");
  return describeProposal(reviseProposal(ctx, p.id, payload, b.reason));
});
r("POST", "proposals/:id/approve", async ({ req, ctx, params }) => {
  const b = await body(req, z.object({ revision: z.number().int(), payloadHash: z.string().min(10), via: z.enum(["ui_click", "keyboard"]).default("ui_click") }));
  const out = await approveAndCommit(ctx, { proposalId: params.id, revision: b.revision, payloadHash: b.payloadHash, via: b.via });
  if (out.outcome === "rejected") return json(out, 409);
  return { ...out, proposal: "proposal" in out ? describeProposal(out.proposal) : undefined };
});
r("POST", "proposals/:id/dismiss", ({ ctx, params }) => {
  must(getProposal(ctx, params.id));
  dismissProposal(ctx, params.id);
  return { ok: true };
});
r("GET", "receipts", ({ ctx }) => listReceipts(ctx));
r("POST", "receipts/:id/undo", ({ ctx, params }) => undoReceipt(ctx, params.id));
r("GET", "activity", ({ ctx }) => listActivity(ctx, 100));

// ---------------- Drafts ----------------
r("GET", "drafts", ({ ctx }) => listDrafts(ctx));
r("GET", "drafts/:id", ({ ctx, params }) => must(getDraft(ctx, params.id), "Draft not found"));
r("PATCH", "drafts/:id", async ({ req, ctx, params }) => {
  must(getDraft(ctx, params.id));
  return editDraft(ctx, params.id, await body(req, DraftEdit), "edited by you");
});
r("POST", "drafts/:id/request-send", ({ ctx, params }) => {
  must(getDraft(ctx, params.id));
  try {
    return describeProposal(proposeSend(ctx, params.id));
  } catch (e) {
    throw bad((e as Error).message);
  }
});
r("POST", "drafts/:id/reconcile", async ({ req, ctx, params }) => {
  must(getDraft(ctx, params.id));
  const b = await body(req, z.object({ decision: z.enum(["check", "confirm_sent", "allow_resend"]).default("check") }));
  return reconcileSend(ctx, params.id, b.decision === "check" ? undefined : b.decision);
});

// ---------------- Watches & inbox ----------------
r("GET", "watches", ({ ctx }) => listWatches(ctx).map((w) => ({ ...w, rules: matchingRules(w.spec) })));
r("POST", "watches/preview", async ({ req, ctx }) => previewWatch(ctx, (await body(req, z.object({ text: z.string().min(5).max(500) }))).text));
r("POST", "watches", async ({ req, ctx }) => {
  const b = await body(req, z.object({ name: z.string().min(1).max(120), spec: WatchSpec, scheduleRule: z.string(), enable: z.boolean() }));
  const w = saveWatch(ctx, b);
  const baseline = b.enable ? await runWatch(ctx, w.id, { trigger: "baseline" }) : null;
  return { watch: getWatch(ctx, w.id), baseline };
});
r("GET", "watches/:id", ({ ctx, params }) => {
  const w = must(getWatch(ctx, params.id));
  const notes = coverNoteIds(ctx, w.id);
  const listings = watchListings(ctx, w.id).map((l) => ({ ...l, state: String(l.state), fit: fitFor(ctx, l as never), cover_draft_id: notes[l.listing_key] ?? null }));
  // Best fit first among active listings; inactive ones keep their place at the end.
  listings.sort((a, b) => (a.state === "active" ? 0 : 1) - (b.state === "active" ? 0 : 1) || (b.fit?.score ?? 0) - (a.fit?.score ?? 0));
  return { watch: { ...w, rules: matchingRules(w.spec) }, listings, history: watchHistory(ctx, w.id), hasProfile: !!getProfile(ctx) };
});
r("PATCH", "watches/:id", async ({ req, ctx, params }) => {
  must(getWatch(ctx, params.id));
  const b = await body(req, z.object({ name: z.string().min(1).max(120).optional(), spec: WatchSpec.partial().optional(), scheduleRule: z.string().optional() }));
  return editWatch(ctx, params.id, b);
});
r("POST", "watches/:id/listings/:key/cover-note", async ({ req, ctx, params }) => {
  const b = await body(req, z.object({ regenerate: z.boolean().default(false) }));
  must(getWatch(ctx, params.id));
  const l = must(watchListings(ctx, params.id).find((x) => x.listing_key === params.key), "Listing not found");
  try {
    return await draftCoverNote(ctx, params.id, l as never, { regenerate: b.regenerate });
  } catch (e) {
    throw bad((e as Error).message);
  }
});
// ---------------- Job profile (resume for job matching) ----------------
r("GET", "jobs/profile", ({ ctx }) => ({ profile: getProfile(ctx) }));
r("PUT", "jobs/profile", async ({ req, ctx }) => {
  const b = await body(req, z.object({ resumeText: z.string().min(40, "Paste at least a few lines of your resume.").max(20000), targetRoles: z.array(z.string().max(80)).max(10).default([]), preferredStates: z.array(z.string().length(2)).max(20).default([]), skills: z.array(z.string()).max(40).optional() }));
  return { profile: saveProfile(ctx, b) };
});
r("POST", "watches/:id/run", async ({ ctx, params }) => {
  must(getWatch(ctx, params.id));
  return runWatch(ctx, params.id, { trigger: "manual" });
});
r("POST", "watches/:id/pause", ({ ctx, params }) => (setWatchStatus(ctx, params.id, "paused"), getWatch(ctx, params.id)));
r("POST", "watches/:id/resume", ({ ctx, params }) => (setWatchStatus(ctx, params.id, "active"), getWatch(ctx, params.id)));
r("DELETE", "watches/:id", ({ ctx, params }) => (deleteWatch(ctx, params.id), { ok: true }));
r("GET", "inbox", ({ ctx }) => inbox(ctx));
r("POST", "inbox/read", async ({ req, ctx }) => {
  const b = await body(req, z.object({ id: z.string() }));
  markRead(ctx, b.id);
  return { ok: true };
});

// ---------------- Library ----------------
// ---------------- Bills (read-only email watcher) ----------------
r("GET", "bills", async ({ ctx, url }) => {
  // The demo's fictional inbox is checked automatically the first time a visitor opens it.
  if (ctx.mode === "demo" && !lastBillScan(ctx)) await scanBills(ctx, { trigger: "manual" });
  const status = z.enum(["open", "paid", "dismissed", "all"]).catch("open").parse(url.searchParams.get("status") ?? "open");
  return { connected: !!ctx.providers.mailReader, source: ctx.providers.mailReader?.label ?? null, lastScan: lastBillScan(ctx) ?? null, digest: billDigest(ctx), items: listBills(ctx, { status }) };
});
r("POST", "bills/scan", async ({ ctx }) => scanBills(ctx, { trigger: "manual" }));
r("GET", "bills/:id", ({ ctx, params }) => must(getBill(ctx, params.id), "Bill not found"));
r("POST", "bills/:id/status", async ({ req, ctx, params }) => {
  const b = await body(req, z.object({ status: z.enum(["open", "paid", "dismissed"]) }));
  must(getBill(ctx, params.id), "Bill not found");
  return setBillStatus(ctx, params.id, b.status);
});

r("GET", "library", ({ ctx, url }) => listDocuments(ctx, { tag: url.searchParams.get("tag") ?? undefined, q: url.searchParams.get("q") ?? undefined }));
r("POST", "library", async ({ req, ctx }) => {
  const len = Number(req.headers.get("content-length") ?? 0);
  if (len > 11 * 1024 * 1024) throw new HttpError(413, "File is larger than the 10 MB limit.");
  const form = await req.formData().catch(() => null);
  const f = form?.get("file");
  if (!f || typeof f === "string") throw bad("Attach a file in the “file” field");
  const tags = String(form?.get("tags") ?? "").split(",").map((t) => t.trim()).filter(Boolean);
  const out = await ingestDocument(ctx, { filename: f.name, mime: f.type, bytes: new Uint8Array(await f.arrayBuffer()), tags });
  return json(out, out.ok ? 200 : 422);
});
r("GET", "library/search", ({ ctx, url }) => searchLibrary(ctx, url.searchParams.get("q") ?? "", 10));
r("GET", "library/:id", ({ ctx, params }) => ({ document: must(getDocument(ctx, params.id)), chunks: getChunks(ctx, params.id) }));
r("PATCH", "library/:id", async ({ req, ctx, params }) => {
  must(getDocument(ctx, params.id));
  const b = await body(req, z.object({ tags: z.array(z.string().max(40)).max(12) }));
  setTags(ctx, params.id, b.tags);
  return getDocument(ctx, params.id);
});
r("DELETE", "library/:id", ({ ctx, params }) => {
  must(getDocument(ctx, params.id));
  return deleteDocument(ctx, params.id);
});
r("GET", "library/:id/export", ({ ctx, params }) => {
  must(getDocument(ctx, params.id));
  return new Response(JSON.stringify(exportDocument(ctx, params.id), null, 2), { headers: { "content-type": "application/json", "content-disposition": `attachment; filename="document-${params.id}.json"` } });
});
r("GET", "passages/:id", ({ ctx, params }) => {
  const p = must(getPassage(ctx, params.id), "This passage no longer exists (the file may have been deleted).");
  const siblings = getChunks(ctx, p.document_id).map((c) => ({ id: c.id, ref: c.ref_label }));
  return { passage: p, document: getDocument(ctx, p.document_id), siblings };
});

// ---------------- Research ----------------
r("GET", "research", ({ ctx }) => listReports(ctx));
r("POST", "research", async ({ req, ctx }) => {
  const b = await body(req, z.object({ question: z.string().min(3).max(500), depth: z.enum(["quick", "detailed"]).default("detailed") }));
  return runResearch(ctx, { ...b, signal: req.signal });
});
r("GET", "research/:id", ({ ctx, params, url }) => {
  const rev = url.searchParams.get("revision");
  const latest = must(latestRevision(ctx, params.id), "Report not found");
  return { revision: rev ? must(getRevision(ctx, rev)) : latest, revisions: listRevisions(ctx, params.id) };
});
r("POST", "research/:id/rerun", async ({ req, ctx, params }) => {
  must(latestRevision(ctx, params.id), "Report not found");
  return runResearch(ctx, { question: "", depth: "detailed", reportId: params.id, signal: req.signal });
});
r("DELETE", "research/:id", ({ ctx, params }) => (deleteReport(ctx, params.id), { ok: true }));
r("GET", "sources/:id", ({ ctx, params }) => must(getSource(ctx, params.id), "Source not found"));
r("GET", "listings/:watchId/:key", ({ ctx, params }) => {
  must(getWatch(ctx, params.watchId));
  const l = must(watchListings(ctx, params.watchId).find((x) => x.listing_key === params.key), "Listing not found");
  const obs = all(ctx.db, "SELECT * FROM watch_observations WHERE watch_id = ? AND listing_key = ? AND user_id = ? AND change_type <> 'unchanged' ORDER BY created_at DESC", params.watchId, params.key, ctx.userId);
  const note = coverNoteIds(ctx, params.watchId)[params.key];
  return { listing: l, observations: obs, fit: fitFor(ctx, l as never), coverDraftId: note ?? null, hasProfile: !!getProfile(ctx) };
});

// ---------------- Memory ----------------
r("GET", "memory", ({ ctx }) => allMemories(ctx));
r("PATCH", "memory/:id", async ({ req, ctx, params }) => {
  const b = await body(req, z.object({ value: z.string().min(2).max(300).optional(), expiresAt: z.string().datetime().nullable().optional(), scope: z.string().max(80).nullable().optional() }));
  if (b.value) {
    const res = correctMemory(ctx, params.id, b.value);
    if (!res.saved) throw bad(res.reason);
    return res.memory;
  }
  setMemoryExpiry(ctx, params.id, b.expiresAt ?? null, b.scope ?? null);
  return { ok: true };
});
r("DELETE", "memory/:id", ({ ctx, params }) => (forgetMemory(ctx, params.id), { ok: true }));
r("GET", "memory/export", ({ ctx }) => new Response(JSON.stringify(exportMemories(ctx), null, 2), { headers: { "content-type": "application/json", "content-disposition": 'attachment; filename="jarvis-memories.json"' } }));

// ---------------- Privacy ----------------
r("GET", "export", ({ ctx }) => {
  const tables = ["tasks", "events", "memories", "watches", "watch_listings", "bill_items", "job_profiles", "notifications", "drafts", "proposals", "action_receipts", "activity", "research_reports", "conversations"];
  const data: Record<string, unknown> = { exportedAt: nowIso(ctx), preferences: getPrefs(ctx) };
  for (const t of tables) data[t] = all(ctx.db, `SELECT * FROM ${t} WHERE user_id = ?`, ctx.userId);
  data.documents = listDocuments(ctx).map((d) => exportDocument(ctx, d.id));
  return new Response(JSON.stringify(data, null, 2), { headers: { "content-type": "application/json", "content-disposition": 'attachment; filename="jarvis-export.json"' } });
});
r("POST", "privacy/stop-notifications", ({ ctx }) => {
  updatePrefs(ctx, { muted_until: "9999-12-31T00:00:00.000Z" });
  run(ctx.db, "UPDATE watches SET status = 'paused', next_run_at = NULL WHERE user_id = ?", ctx.userId);
  logActivity(ctx, { kind: "privacy", summary: "Stopped all notifications and paused every watch", status: "completed" });
  return { ok: true };
});
r("POST", "privacy/delete-all", async ({ req, ctx }) => {
  ownerOnly(ctx, "Deleting all data");
  const b = await body(req, z.object({ confirm: z.literal("DELETE MY DATA") }));
  void b;
  const tables = ["chunk_fts", "retrieval_cache", "document_chunks", "documents", "messages", "conversations", "memories", "tasks", "events", "watches", "bill_items", "bill_scans", "job_profiles", "notifications", "drafts", "proposals", "action_receipts", "activity", "research_reports", "briefings", "connections", "jobs", "agent_runs"];
  for (const t of tables) run(ctx.db, `DELETE FROM ${t} WHERE user_id = ?`, ctx.userId);
  return { ok: true };
});

// ---------------- Integrations ----------------
r("POST", "integrations/google/start", async ({ req, ctx }) => {
  ownerOnly(ctx, "Connecting Google");
  if (!googleConfigured()) throw bad("Google OAuth isn't configured. Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_REDIRECT_URI.");
  const b = await body(req, z.object({ allowSend: z.boolean().default(false), allowBills: z.boolean().default(false) }));
  const nonce = newId("st");
  // Flags: first digit = send, second = read-only bill watching. Signed with the nonce below.
  const flags = `${b.allowSend ? 1 : 0}${b.allowBills ? 1 : 0}`;
  const state = `${nonce}.${flags}.${hmac(`${ctx.userId}:${nonce}:${flags}`)}`;
  return { url: googleAuthUrl(state, [...GOOGLE_SCOPES.calendar, ...(b.allowSend ? GOOGLE_SCOPES.gmailSend : []), ...(b.allowBills ? GOOGLE_SCOPES.gmailRead : [])]) };
});
r("GET", "integrations/google/callback", async ({ ctx, url }) => {
  ownerOnly(ctx, "Connecting Google");
  const [nonce, flags = "", sig] = (url.searchParams.get("state") ?? "").split(".");
  if (!nonce || !sig || !safeEqual(sig, hmac(`${ctx.userId}:${nonce}:${flags}`))) throw bad("OAuth state mismatch; start the connection again.");
  const send = flags[0];
  const bills = flags[1] === "1";
  const err = url.searchParams.get("error");
  if (err) return Response.redirect(new URL(`/settings?tab=integrations&error=${encodeURIComponent(err)}`, url), 303);
  const tokens = await exchangeCode(must(url.searchParams.get("code"), "Missing code"));
  markConnection(ctx.db, ctx.userId, "google_calendar", { status: "connected", now: nowIso(ctx), error: null });
  run(ctx.db, "UPDATE connections SET token_ciphertext = ?, scopes = ?, account_label = ? WHERE user_id = ? AND provider = 'google_calendar'", encryptJson(tokens), tokens.scope ?? ["calendar.events", send === "1" ? "gmail.send" : null, bills ? "gmail.readonly" : null].filter(Boolean).join(" "), "Google account", ctx.userId);
  logActivity(ctx, { kind: "integration", summary: `Connected Google Calendar${bills ? " with read-only bill watching" : ""}`, status: "completed" });
  return Response.redirect(new URL("/settings?tab=integrations&connected=google", url), 303);
});
r("POST", "integrations/:provider/disconnect", ({ ctx, params }) => {
  ownerOnly(ctx, "Disconnecting integrations");
  run(ctx.db, "UPDATE connections SET status = 'not_connected', token_ciphertext = NULL, updated_at = ? WHERE user_id = ? AND provider = ?", nowIso(ctx), ctx.userId, params.provider);
  logActivity(ctx, { kind: "integration", summary: `Disconnected ${params.provider}. Cached events stay available offline.`, status: "completed" });
  return { ok: true };
});

// ---------------- Worker endpoint (cron) ----------------
pub("POST", "cron/tick", async ({ req }) => {
  if (deploymentMode() === "demo") throw new HttpError(404, "Not found");
  const secret = process.env.CRON_SECRET;
  const auth = req.headers.get("authorization") ?? "";
  if (!secret || secret.length < 16 || !safeEqual(auth, `Bearer ${secret}`)) throw new HttpError(401, "Unauthorized");
  return tick({ workerId: "cron", kind: "cron", clock: systemClock, maxJobs: 3 });
});

// ---------------- Dispatcher ----------------
function match(pattern: string, path: string): Record<string, string> | null {
  const a = pattern.split("/");
  const b = path.split("/");
  if (a.length !== b.length) return null;
  const out: Record<string, string> = {};
  for (let i = 0; i < a.length; i++) {
    if (a[i].startsWith(":")) out[a[i].slice(1)] = decodeURIComponent(b[i]);
    else if (a[i] !== b[i]) return null;
  }
  return out;
}

export async function dispatch(req: Request, segments: string[]): Promise<Response> {
  const path = segments.join("/");
  const url = new URL(req.url);
  const method = req.method.toUpperCase();
  // CSRF: state-changing requests must be same-origin fetches carrying our header.
  if (method !== "GET" && path !== "cron/tick" && req.headers.get("x-jarvis") !== "1") return json({ error: "Missing X-Jarvis header" }, 403);
  let found: Route | undefined;
  let params: Record<string, string> = {};
  for (const rt of routes) {
    if (rt.method !== method) continue;
    const m = match(rt.pattern, path);
    if (m) {
      found = rt;
      params = m;
      break;
    }
  }
  if (!found) return json({ error: "Not found" }, 404);
  try {
    const session = readSession(req);
    await ensureDemoVisitor(session);
    let result: unknown;
    if (found.auth === "public") result = await (found.handler as PublicHandler)({ req, params, session, url });
    else {
      const ctx = ctxFromSession(session);
      if (!ctx || !session) return json({ error: "Sign in or open the demo first." }, 401);
      if (found.auth === "owner" && ctx.mode !== "personal") return json({ error: "Owner only" }, 403);
      result = await (found.handler as Handler)({ req, ctx, params, session, url });
    }
    return result instanceof Response ? result : json(result ?? { ok: true });
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    if (e instanceof z.ZodError) return json({ error: e.issues.map((i) => i.message).join("; ") }, 400);
    log.error("api error", { path, method, error: (e as Error).message });
    return json({ error: (e as Error).message || "Internal error" }, 500);
  }
}
export { parseJson };
