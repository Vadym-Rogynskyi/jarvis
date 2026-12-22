# Jarvis — notes for Claude

Two surfaces share this repo:
- **Web app** (Next.js, `src/app`, `src/server`, `src/features`): SQLite, owner login, public demo on Vercel. See `CHECKPOINT.md`.
- **Local CLI** (`src/jarvis/`): local-first assistant over a plain-file vault. Plan and phases: `docs/JARVIS_CLI.md`.

## Commands
- `npm run verify:cli` — typecheck + lint + Jarvis tests + CLI smoke test (must pass before any commit touching `src/jarvis`)
- `npm run test:jarvis` — Jarvis unit + integration tests only (fast)
- `npm run smoke:cli` — runs the real `jarvis` binary in a temp vault, prints PASS/FAIL
- CI: `.github/workflows/jarvis-cli.yml` runs `verify:cli` on windows-latest + ubuntu-latest
- `npm run schedule:windows` — daily `briefing --save` via Task Scheduler (`scripts/windows/`)
- `jarvis app` — dashboard server (`src/jarvis/server/server.ts` + `ui.html`); `npm run app:windows` installs icons + login autostart
- `npm run verify` — full web-app suite (includes build + Playwright)
- `node bin/jarvis.mjs <cmd> --vault /tmp/v --now 2026-12-10T07:30` — try commands without touching the real vault

## Decisions
- Vault files are the source of truth (`~/Jarvis` or `JARVIS_VAULT`). Every file has a zod schema in `src/jarvis/memory/schemas.ts`; collections are `{schemaVersion, items}`. Writes are atomic (tmp + rename). SQLite may only ever be a rebuildable index.
- `src/jarvis/core` is pure (no fs, no network, clock injected). I/O lives in `memory/`, `integrations/`, `app/assistant.ts`. `cli/` only parses args and prints.
- Every state change is an `Action` run through `safety/actions.ts#runAction`. `POLICY` sets the minimum risk per kind; actions can't under-declare. Unknown kinds = external. Add new kinds to `POLICY` and to the built-in list in `tests/unit/jarvis/briefing-safety.test.ts`.
- External (L2) actions: typed "yes", irreversible ones twice, queued to `pending.json` when non-interactive. There is no `--yes` flag on purpose.
- Connectors implement read interfaces in `integrations/types.ts`; writes register an executor in `ExecutorRegistry`. Each needs a fixture twin so tests never hit the network.
- Life features live in `core/life.ts` (recurrence, habits, money, review: pure). Live web connectors in `integrations/web.ts` (Open-Meteo, Google News RSS) cache in `<vault>/.cache`; tests and smoke set `JARVIS_OFFLINE=1`.
- Agents: `src/jarvis/agents/agents.ts` (AGENTS + TOOLS + runAgent with injectable ModelClient; offline fallback). Google: `integrations/google.ts` (PKCE loopback OAuth via the app server, tokens in `<vault>/.secrets`, `calendar.create` executor = no reminders, colorId 11 red / 5 yellow). Bump `API_VERSION` in server.ts and `UI_API_VERSION` in ui.html together when the dashboard shape changes.
- Undo: `Assistant.run` snapshots vault JSON + today's page to `<vault>/.undo` before each live local_write (30 kept). Backups (`Vault.backup`) skip `.env`, `.secrets`, `.cache`, `.undo`.
- Proactive: `server/scheduler.ts` (minute loop, `background: true` only from `jarvis app`), dedup in cache `scheduler-sent`. Notifier (`integrations/notify.ts`) is injectable. The only external action without a per-send "yes" is `notify.self.*` with `standingApproval` (user toggle; own address only); `runAction` refuses standing approval for any other kind or anything irreversible.
- Phone: second listener on 0.0.0.0:`prefs.phone.port` only when enabled; `?key=` → HttpOnly cookie; `LOCAL_ONLY` routes (settings, update, shutdown, profile, phone, backup) are 403 from the phone.
- Agents get `profile.md` inside `<about_me>` as data. New modules: players/coaching, stocks (+ digests/), applications, Canvas (`JARVIS_CANVAS_ICS`).
- v7 modules: goals, journal, training, reading (collections in vault). Pure analytics in `core/insights.ts` (goalProgress, trainingSummary, journalSummary, insights, weekPlan, search); `/api/insights`, `/api/search`, `POST /api/tasks/:id/move`. Charts are built with createElementNS (no innerHTML).
- v8: `core/details.ts` (moneyDepth, taskStats, timeProgress, activity, historyFor, monthGrid); Task.subtasks; Weather.hours + sunrise/uv; quotes carry 52w/volume and `NewsSource.history()`. Routes `/api/item/:type/:id`, `/api/stock/:sym`, `/api/activity`, `/api/month`, `POST /api/tasks/:id/update`. UI: top-level function names must be unique (a later `function x` silently replaces an earlier one).
- v9: `core/indicators.ts` (sma/ema/rsi/macd/bollinger/atr/levels/technicals/chartSeries, null-padded to bar length) and `core/portfolio.ts` (paper trading replay, avg cost; same-day trades keep vault order). PriceHistory points carry optional OHLC+volume; ranges `HIST_RANGES` (2y/5y weekly). Routes `/api/markets`, `/api/portfolio`, `POST /api/paper`, `POST /api/paper/:id/remove`. `paper.*` = local_write (simulated, no money). UI CSS class names must not reuse existing ones (`.heat`, `.dots` clashed once).
- v10: `core/markets.ts` (checkAlert/describeAlert, marketSession in America/New_York, trajectory starts after the 20-bar warm-up, marketRecap). Collections `alerts`, `equity`. Scheduler: alerts every 5 min while open/after-hours; `close:<nyDay>` after 16:05 ET → snapshotEquity + saveMarketRecap. Routes `/api/alerts` (+ `/:id/toggle|remove`, `/check`), `/api/equity`, `POST /api/markets/recap`. UI `scene3d()` canvas engine (galaxy, day orbit).
- v11: `core/routines.ts` (routineDue: once per day via lastRunAt, triggers daily/weekdays/weekly/market_close/rain_tomorrow/overdue; ROUTINE_TEMPLATES) + collection `routines`; scheduler runs due routines every tick (`routine:<id>:<day>`), `askAgent` injected by server.ts for agent actions. `core/xp.ts` (XP_TABLE by audit kind, levelOf, xpSummary with streaks + badges). Dashboard adds `xp`, `autopilot`, `routinesCount`. Routes `/api/routines` (+ `/:id/toggle|remove|run`), `/api/xp`, `/api/autopilot`. UI: HUD overlay (`openHud`, key H). Existing UI names to avoid: renderBadges (tab counters), .hbar, .hrow, .tl.
- v12: `core/wrapped.ts` (weeklyWrapped from audit + expenses + equity; wrappedLines). Routine actions `plan_day` (uses existing `planDay` via `Assistant.plan`) and `wrapped`; kind `wrapped.save`. UI: `#skyCv` living sky (drawSky, weather code + sunrise/sunset), Wrapped story overlay (`openWrapped`). More names already taken: countUp (stat counters), .wl (watchlist table), .wbar (weight bar).
- v13: `core/nudges.ts` (pure "Jarvis noticed": overdue, overload, habit streak at risk, budget pace, goals behind, stale tasks, focus-now; each with a one-tap action reschedule/habit_check/start_focus/open). Dashboard adds `nudges`; `POST /api/nudges/reschedule` {ids, to: today|tomorrow|next week}. Routine action `tidy` (moves overdue tasks to today) + "Morning tidy-up" template. UI: Jarvis noticed card (`renderNudges`), 3D Mission Map on Insights (`renderMissionMap`, MM state), skins (`SKINS`, `applySkin`, `body.skin-*`, localStorage `jarvis.skin`, Matrix rain `#mxCv`). More names taken: .nudge, .skinmenu, .skinopt, .mxcv.
- v14: `yearWrapped`/`yearLines` in `core/wrapped.ts` (365-day grid, months, streaks, peaks, top categories); kind `wrapped.year`; routes `GET /wrapped/year?year=`, `POST /wrapped/year/save`; agent tool `year_rewind`. Routine trigger `monthly` (`monthday` 1-28) and action `rewind`; template "Monthly Rewind". UI: Year Rewind story reuses the `#wrap` overlay (`openRewind`, `buildRewind`, `rwHeat`, `rwHelix` 3D helix; a slide's inner `_onShow` runs when shown), December/early-January banner `#rwBan`, Zen mode overlay `#zen` (`openZen`/`closeZen`/`drawZen`, keys Z and R). More names taken: MON (month view state), .rwban, .rwcell, .zenov, .zbtn.
- Weekday names mean the next one after today ("thursday" on a Thursday = next week).
- Windows is the main target: use `path.join`, read with `/\r?\n/`, strip BOM, no shell-specific npm scripts.

## Gotchas
- The app server binds 127.0.0.1 only; every POST needs `X-Jarvis: 1` and a localhost Origin (CSRF guard). The UI builds DOM with textContent only (no innerHTML).
- Imports inside `src/jarvis` are relative (the `bin/` entry runs through tsx, not Next). Tests may use `@/`.
- `run()` takes an injectable IO (`out`, `err`, `confirm`, `env`, `interactive`); tests pass `env: {}` so the real `.env` never leaks in.
- `.env` values are loaded into the IO env without overriding existing ones; never print values (doctor prints names only).
