# Jarvis — implementation checkpoint

_Last updated: 2026-11-24 by Claude Code. Read this first when resuming._

## Status by slice

| Slice | Status | Observable completion criteria (all automated) |
|---|---|---|
| 1. Seeded demo | ✅ | `tests/e2e/slice1.spec.ts`: open demo → brief → open source → make task → reload → task persists; second click says “already exists”. |
| 2. Accounts, DB, agent, research | ✅ (live model unverified) | Owner login, HMAC sessions, demo/personal DB split, `prompts/jarvis-system.v1.md`, bounded tool loop with audit (`agent_runs`, `tool_calls`), research revisions + change summary, budgets. `tests/integration/http.test.ts`, `knowledge.test.ts`. |
| 3. Watches, worker, inbox | ✅ | Baseline/new/deadline/removal-after-2/unreachable-source/total-failure, dedupe, idempotent run ids, crash recovery via leases, coalesced catch-up, quiet hours, mute, DST. `tests/integration/watches.test.ts` + live two-process check (below). |
| 4. Calendar, proposals, approvals, drafts | ✅ (live Google unverified) | Friday scenario incl. revision, stale approval rejected, conflict-at-approval recompute, concurrent double approve, partial failure + retry, undo; email revision binding, timeout → unknown → reconcile. `tests/integration/approvals.test.ts`, `adapters.test.ts`, `tests/e2e/flows.spec.ts`. |
| 5. Documents, memory, voice, workflows | ✅ | PDF pages / empty scans / Markdown sections / CSV rows; deletion purges FTS + cache; memory save/revise/expire/forget/refuse secrets; push-to-talk with disclosure; read-aloud; break-even, portfolio, deliverables, backward plan, opportunity comparison, project update from completed tasks only. |
| 7. Bill & deadline watcher | ✅ (live Gmail unverified) | Read-only `gmail.readonly` opt-in, deterministic extraction (amount / due date / renewal / past due), reminder merge, receipt → paid (never overrides the owner), stale-bill skip, revoked mailbox keeps saved bills, one digest per morning, bills in brief deadlines + coverage, `list_bills` tool + scripted intent, Today → Bills card + drawer. `tests/integration/bills.test.ts`. |
| 8. Job search agent | ✅ | Resume profile (`job_profiles`), deterministic skill vocabulary + 0–100 fit (skills 60 / role 25 / location 15) with reasons and gaps, best-fit sorting, fit in new-match alerts, cover-note drafts (model when configured, grounded template otherwise; saved as `notes` drafts, never sent), Watchlist resume card + fit column + note panel, fictional demo resume. `tests/integration/jobfit.test.ts`. |
| 6. Full exercise, a11y, docs | ✅ | Mobile + keyboard e2e, README, WALKTHROUGH, `.env.example`, config checker. |

## Exact verification commands (run from repo root)

```bash
npm install
npm run typecheck          # tsc --noEmit
npm run lint               # eslint (0 errors, 0 warnings)
npm test                   # vitest: unit + integration (fixed clock, fixtures)
npm run build              # next build
CHROME_PATH=/usr/bin/google-chrome npm run test:e2e   # Playwright: desktop + Pixel 7
```

Live two-process check used (no browser involved):
`owner:create` → `next start` → login + enable watch via API → set `next_run_at` in the past → `npm run worker -- --once` → `/api/inbox` shows 2 delivered items → second `--once` adds none → `/api/status` reports “Scheduler running”.

## Not yet verified live (needs the account owner)

0. **Gmail bill watcher**: enable the Gmail API on the OAuth client, click “Add bill watching (read-only)”, then Today → Bills → “Check email”. Confirm real bills appear with the right amount/date and that newsletters don't. Rule misses are expected on unusual formats; tune `RE_BILL` / `findDueDate` in `src/features/bills.ts`.

1. **Anthropic**: `ANTHROPIC_API_KEY` was not available. The model loop is tested with fake models (tool execution, injection containment, budget fallback, cancellation). First live check: set the key, ask “Research graduate assistant tennis stipends in detail”, confirm sources carry real URLs/dates and that `agent_runs.engine = anthropic`.
2. **Google Calendar / Gmail send**: adapter tested against fixture HTTP (pagination, 429/5xx retry, invalid_grant → revoked, deterministic event ids / 409). First live check: connect in Settings → Integrations, “Sync now”, approve a 30-minute block, confirm it appears in Google Calendar with no reminders, then revoke access at myaccount.google.com and confirm Today shows the revoked banner.
3. **Resend**: fixture-tested. Live: set keys + verified email, run a watch with a change, check `deliveries.provider_receipt`.
4. **Vercel demo deploy**: configuration documented (`DEPLOYMENT_MODE=demo`, `SESSION_SECRET`); not deployed from this session.

## Known limitations / next unfinished items

- Local engine (no model key) understands the documented request patterns in English; Ukrainian/Russian replies require the model.
- Gmail `send` scope can't read Sent mail, so after an ambiguous timeout the owner confirms “It was sent” / “Allow resend” (the UI blocks automatic resends).
- SSRF guard checks every redirect hop; DNS rebinding between check and connect remains a residual risk.
- Personal mode stores data in SQLite on local disk; not for multi-instance hosting.
- Next candidate improvements: Google Calendar multi-calendar picker; recurring task editing UI (backend supports `FREQ=WEEKLY;BYDAY=…`); task dependencies editor (backend + display exist).
