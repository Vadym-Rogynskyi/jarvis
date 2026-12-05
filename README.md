# Jarvis — a personal assistant you can check

Jarvis answers questions, prepares briefings, researches topics with citations, watches for opportunities, and organizes your work. Every statement links to its source (a calendar event, a task, a document passage, or a public page), and nothing consequential — calendar changes, sending email, saving tasks in bulk — happens until you approve the exact version shown.

It runs in two modes that are separated at the server **and** data layers:

| | Personal mode | Public demo |
|---|---|---|
| Who | You (owner login) | Anyone, instantly at `/demo` |
| Data | `data/jarvis.db` | `data/demo.db` (a different file), one fictional workspace per visitor |
| AI / search | Claude + web search if `ANTHROPIC_API_KEY` is set; otherwise the local engine | Scripted, labelled “scripted”; never calls paid services |
| Calendar / email | Google Calendar (optional), Gmail send (optional), Gmail read-only bill watcher (optional) | Local fictional calendar; “sends” go to a scripted outbox |
| Scheduler | Worker process or cron endpoint | “Run now” only |

---

## Quick start (fresh machine)

Requirements: **Node.js 22.13+** (Jarvis uses the built-in `node:sqlite`; no database server or native builds) and npm.

```bash
npm install
npm run demo            # builds once, then serves on http://localhost:3000
```

Open **http://localhost:3000/demo** — a fictional workspace dated Friday, April 17, 2026 opens immediately. No keys needed.

### Personal mode

```bash
cp .env.example .env.local          # optional: fill in only what you want
npm run owner:create -- --email you@example.com --name Vadym   # prompts for a password (10+ chars)
npm run build && npm start          # http://localhost:3000  → sign in → onboarding
npm run worker                      # second terminal: scheduled watches + morning briefs
```

On `localhost` you can also create the owner in the browser (“Set up your private workspace”). Onboarding lets you set name, timezone (default America/New_York), working and quiet hours, brief schedule, topics, answer length, language and notification channel; every connection is skippable, and it ends by showing a brief you can use.

### What runs where

| Process | Command | Must stay online for |
|---|---|---|
| Web app | `npm start` | the UI and API |
| Worker | `npm run worker` | scheduled watches, morning briefs, delayed (quiet-hours) delivery |

The worker ticks every 30 s. If it was down, on return each watch runs **once** for its most recent missed occurrence (older missed runs are skipped, not replayed). With no worker or cron, the UI says **“Manual runs only”** and never promises a time it can't keep. Stop background work with Ctrl+C on the worker (it finishes the current tick; unfinished job leases expire after 5 minutes and are resumed). Settings → Privacy → “Stop all notifications” pauses every watch.

Alternative to the worker: call `POST /api/cron/tick` with `Authorization: Bearer $CRON_SECRET` from any cron (e.g. every 15 minutes). Runs are then only as punctual as that interval.

---

## Commands

| Command | What it does |
|---|---|
| `npm run demo` | One-command demo (build if needed, then serve) |
| `npm run dev` | Development server |
| `npm run build` / `npm start` | Production build / serve |
| `npm run worker` (`-- --once`) | Durable scheduler loop (or a single tick) |
| `npm run watch:run -- "<watch name or id>"` | Run a watch immediately from the terminal |
| `npm run owner:create -- --email … --name …` | Create the owner or reset the password |
| `npm run config:check` | Lists which settings are present/missing — never prints values |
| `npm run db:migrate` | Apply SQL migrations to both databases (also automatic on start) |
| `npm run db:seed-demo` | Seed one fictional workspace into the demo DB |
| `npm run typecheck` · `lint` · `test` · `test:e2e` | Checks; `npm run verify` runs all of them plus the build |

E2E tests use Playwright with your installed Chrome: set `CHROME_PATH` (e.g. `/usr/bin/google-chrome`) or run `npx playwright install chromium` once.

---

## Connecting accounts (all optional)

Run `npm run config:check` after editing `.env.local`. Settings → Integrations shows, for each integration, **configured / connected / last succeeded** and the exact next step.

* **Claude (model + live web research)** — set `ANTHROPIC_API_KEY` (optional `ANTHROPIC_MODEL`, default `claude-sonnet-5-5`). Without it, Jarvis uses its deterministic local engine (same tools, same approvals) and research reports “not configured”.
* **Google Calendar** — Google Cloud Console → APIs & Services → enable *Google Calendar API* (and *Gmail API* if you want sending) → OAuth consent screen (External, add yourself as test user) → Credentials → OAuth client ID (Web) with redirect URI `http://localhost:3000/api/integrations/google/callback`. Put the three `GOOGLE_*` values in `.env.local`, restart, then Settings → Integrations → **Connect Google Calendar** (scope `calendar.events`) or **Connect + allow sending email** (adds `gmail.send` only — Jarvis cannot read your mail). Tokens are AES-GCM encrypted with `SESSION_SECRET`. Disconnect removes tokens; cached events stay readable.
* **Bill & deadline watcher (optional, read-only)** — needs the *Gmail API* enabled on the same OAuth client. Settings → Integrations → **Connect + watch my bills (read-only)** (or **Add bill watching** if Google is already connected). This adds the `gmail.readonly` scope only: Jarvis can search for bill-like emails but can never send, label, archive, delete or pay anything. Each morning (with the brief) it checks the last 45 days of mail, pulls out vendor / amount / due date with local rules (no email text is sent to a model), merges reminder emails for the same bill, marks a bill paid when a payment-confirmation email arrives, and sends **one** digest notification when something is overdue or due within 7 days. Only a 200-character snippet and the extracted fields are stored. Today → **Bills** lists them; “Paid” and “Not a bill” are labels you set. Disconnect Google to stop it. The demo reads a fictional inbox.
* **Job search agent (built on watches)** — Watchlist → **Your resume**: paste your resume once, plus target roles and preferred states. Every listing your job watches find gets a 0–100 **fit score** with reasons and gaps (fixed skill rules, no model), listings sort best-fit first, and new-match alerts include the score. **Cover note** drafts a short note for one listing using only facts from your resume and the listing (written by the model when `ANTHROPIC_API_KEY` is set, otherwise by a template), shows what it was based on, and saves it as a draft. Jarvis never submits applications or sends the note. Job boards that need a login (e.g. Handshake) can't be watched directly; add a public careers page with a `url:` source or use web search.
* **Email alerts** — `RESEND_API_KEY` + `NOTIFY_FROM_EMAIL` (a sender on a domain verified in Resend), then add your address in Settings → Delivery.

Messages for drafting: Jarvis reads threads you import into the Library tagged `email` (`.txt`). It never invents a prior conversation, attachment, or commitment.

---

## Deploying the public demo to Vercel

The demo is designed to run with no secrets except the session key:

1. Push the repo to GitHub, import it in Vercel (framework: Next.js, Node 22).
2. Environment variables: `DEPLOYMENT_MODE=demo` and `SESSION_SECRET=<64 random hex chars>` (`openssl rand -hex 32`). Do **not** add your Anthropic, Google or Resend keys to the demo project.
3. Deploy, then share `https://<your-app>.vercel.app/demo`.

In demo-only mode there is no owner login, no personal database, and the cron/worker endpoints return 404. Vercel functions use local `/tmp` storage per instance: a visitor's edits persist while they stay on a warm instance; if Vercel recycles it, their fictional workspace is transparently re-seeded. That's acceptable for a demo; it is **not** suitable for personal data.

**Personal mode hosting:** run it on an always-on machine with a persistent disk (your computer, a home server, or a small VM/Render/Fly instance with a volume) and keep `npm run worker` running beside `npm start`. Put it behind HTTPS before exposing it to the internet.

### Costs that depend on usage

* Anthropic: each interactive request uses 1–6 model calls (bounded loop); “Detailed research” uses up to 6 web searches, quick up to 2; a search-based watch uses about 4 searches per run. Daily caps (defaults: 150 model / 40 search interactive; 40 / 30 scheduled) are configurable and shown in Settings → Costs. When a cap is reached Jarvis stops that kind of call, says what stopped, and falls back to the local engine.
* Resend: one email per alert you choose to receive by email.
* Google APIs: free within normal personal quotas. Vercel Hobby is free for the demo.

### Credentials only you can supply

`ANTHROPIC_API_KEY`, the Google OAuth client (and your consent), a Resend API key + verified domain, and `SESSION_SECRET` for any deployment.

---

## Architecture

```
src/
  app/                 Next.js routes; one authenticated API dispatcher at /api/[...path]
  server/
    api.ts             every HTTP route: session → Ctx → feature call (CSRF header, zod validation)
    auth.ts session.ts owner + demo sessions (HMAC cookies), demo seeding/reset
    context.ts         Ctx = { mode, userId, db, clock, tz, providers, lane }
    providers/         adapters: anthropic (model + web search), google (calendar, gmail send),
                       resend, listings (JSON-LD + search), local calendar, fixtures, SSRF-guarded fetch
    demo/              fictional documents + deterministic seed
  features/            briefing, bills (read-only email bill watcher), jobfit (resume fit scores + cover notes), calendar, planning (slot math), proposals (approvals + commit handlers),
                       drafts, tasks, watches, notifications, scheduler, library, memory, research,
                       workflows (calculators), conversations, core (prefs, activity, budgets)
  agent/               versioned prompt loader + bounded tool loop (runtime.ts), typed tools (tools.ts),
                       deterministic local engine (scripted.ts)
  worker/main.ts       durable scheduler process
migrations/            SQL migrations (applied automatically)
prompts/               jarvis-system.v1.md — the versioned system prompt
tests/unit|integration|e2e
```

Key rules the code enforces (not the model):

* **Reads vs commits.** Model tools only read or *propose*. The only path that writes to a calendar, sends email, creates task batches or saves suggested memories is `approveAndCommit`, reachable only from the owner clicking Approve.
* **Approval binding.** An approval carries the proposal id, revision and canonical payload hash and expires in 15 minutes (proposals in 24 h). Any revision — including editing a draft's recipients, text or attachments — invalidates earlier approvals. Commits use idempotency keys, so double clicks and retries write once; provider partial failures are recorded per item with “Retry remaining”.
* **Recheck before writing.** Calendar commits re-sync and recompute; a conflicting event turns into a new revision instead of a write.
* **Ownership.** `userId` comes only from the signed session; every query filters by it. Demo and personal data are different files.
* **Untrusted evidence.** Pages, uploads and messages are labelled untrusted in tool results; there is no tool that could act on an injected instruction (tested with a deliberately gullible fake model).
* **Time and arithmetic in code.** Slot finding, DST-safe recurrence (`luxon`), break-even and portfolio math are pure functions with tests.
* **Watch invariants.** Stable run ids per (watch, occurrence); listing identity = organization + title + city with tracking parameters stripped; an unreachable source never removes listings; a listing must be missing in two consecutive successful checks before “removed”; notification dedupe keys are unique per user; broadening a watch re-baselines quietly.

Logs redact tokens and never include document contents. Uploads are type/size checked (PDF with text, Markdown, text, CSV; 10 MB). URL fetching blocks private, loopback, link-local and metadata addresses on every redirect (residual risk: DNS rebinding between check and connect).

---

## Verification status

See **CHECKPOINT.md** for the exact commands, results, and what still needs the account owner for live verification.

## 60-second portfolio walkthrough

See **docs/WALKTHROUGH.md**.
