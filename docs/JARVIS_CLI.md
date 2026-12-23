# Jarvis CLI: architecture and roadmap

A local-first personal assistant: daily briefings, quick capture, task and promise tracking, school and project deadlines, inbox and bill triage, news and markets, and safe automation, all built on plain files you own.

## Install (Windows, macOS, Linux)

Requires Node.js 22.13+.

```powershell
git clone https://github.com/Vadym-Rogynskyi/jarvis
cd jarvis
npm install
npm link                      # makes the `jarvis` command available everywhere
jarvis init --name Vadym      # creates C:\Users\<you>\Jarvis (or set JARVIS_VAULT)
jarvis doctor
```

Without `npm link`, use `npm run jarvis -- <command>`.

## The Jarvis app (dashboard)

![Jarvis Today](img/jarvis-today.jpg)

**v6 layout:** a **Right now** card at the top (what's happening, how long until the next thing, and the one best action
with a Start button), then tabs: **Today · Plan · Life · Money · News** and **Ask**. The look follows the time of day
(dawn, day, dusk, night) and your theme (🌗 auto follows Windows, 🌙 dark, ☀️ light). Keys: `1`–`5` tabs, `/` capture,
`T` talk mode, `F` focus, `P` plan my day, `Ctrl+Z` undo, `?` help.


`jarvis app` starts a small local server (127.0.0.1:4777, your PC only) and opens the dashboard in its own window:
an animated, clickable view of the same vault with a capture bar (live preview of how Jarvis reads your line), today's
timeline with focus blocks and a live "now" line, top priorities, tasks (tick to complete, with Undo; snooze to
tomorrow, Monday or next week), promises, projects with progress bars, deadlines, inbox/bills/markets/news, today's log,
notes and ideas, connections, and an approvals queue where external actions need a typed "yes". Click the orb to hear
your briefing read aloud. It refreshes every minute and whenever you switch back to it.

On Windows, `npm run app:windows` adds a **Jarvis** icon to the Desktop and Start menu and starts Jarvis quietly at
login so the window opens instantly (`-- -NoAutostart` to skip that; `npm run unapp:windows` removes the icons).

## AI agents, connections and productivity

**Ask Jarvis** (button bottom-right, `Ctrl+J`, or `jarvis ask "..."`) talks to seven agents that share tools over your vault and connectors:

| Agent | Good for |
|---|---|
| 🧭 Chief of Staff | Anything: "what should I focus on now?" (can search the web) |
| 🗓️ Planner | Time-blocking around your calendar; adds blocks to Jarvis or Google Calendar (with approval) |
| ✉️ Inbox | What needs a reply in Gmail, draft replies to copy, turn emails into tasks (can't send) |
| 🔎 Researcher | Web research with sources, AI/tech news, Investment Club stock notes and the weekly digest |
| 🏆 Coach | Habits, focus, productivity score, weekly review, tennis practices and the coaching log |
| 💼 Career | Internship/job applications, Canvas deadlines, application prep (can search the web) |
| 💵 Money | Spending vs budget, bills, logging expenses (never moves money) |

With `ANTHROPIC_API_KEY` in `<vault>\.env` the agents run on Claude (`ANTHROPIC_MODEL`, default `claude-sonnet-5-5`; daily cap `JARVIS_DAILY_AI_CALLS`, default 150). Without it, an offline helper answers common requests (plan my day, spending, habits, score, news, inbox, "add …") from your data.

**Memory (About me):** everything in `<vault>\profile.md` is given to every agent as background (never as instructions). Edit it in ⚙ Settings → About me, the Life tab, or say "remember that …" (`jarvis remember "…"`).

**Talk mode:** press `T` (or 🗣 Talk) for a hands-free conversation: Jarvis listens, answers out loud, and listens again. Say "stop" to end.

**Speech to text:** 🎙 in the capture bar and in Ask Jarvis (Edge's built-in speech recognition). 🔈 makes Jarvis read answers aloud.

**Productivity:** a 0–100 score (tasks 40, focus 30, habits 20, promises 10) with a 7-day trend. **Plan my day** places your most important tasks into today's free time; save the plan to the Jarvis calendar, or to Google Calendar after approving each block (red, no reminders). CLI: `jarvis score`, `jarvis plan [--apply local|google]`.

**AI & Tech:** Hacker News top stories + AI and technology headlines (`jarvis tech`). **Markets:** live quotes for your watchlist (`jarvis watch add SPY AAPL NVDA`).

### Easiest setup: ⚙ Settings in the app

Open Jarvis, click ⚙ (or a **Set up** button in "Finish setting up Jarvis") and paste:
- **City** for weather.
- **Google Calendar link**: Google Calendar → Settings → your calendar → Integrate calendar → *Secret address in iCal format*. Read-only, no Google Cloud project needed. Several links can be separated by spaces.
- **Claude API key** from console.anthropic.com for AI agents.
- **News topics, stocks, monthly budget.**

Values are saved to `<vault>\.env` and take effect immediately; keys are never shown again. **Updates:** Jarvis checks GitHub every few hours and shows "Update now"; one click pulls the new version, installs it and restarts (or ⟳ *Check for updates* in the footer).

### Gmail (advanced): Google OAuth client (one-time, about 10 minutes)

1. Go to https://console.cloud.google.com and create a project (e.g. "Jarvis").
2. APIs & Services → Library → enable **Google Calendar API** and **Gmail API**.
3. OAuth consent screen → External → add your own Gmail address under **Test users**.
4. Credentials → Create credentials → **OAuth client ID** → application type **Desktop app**.
5. Create `C:\Users\<you>\Jarvis\.env` with:
   ```
   GOOGLE_CLIENT_ID=...
   GOOGLE_CLIENT_SECRET=...
   ANTHROPIC_API_KEY=...   (optional, for Claude-powered agents)
   ```
6. Run `npm run app:windows`, then in the app: Connections → **Connect Google**.

Jarvis asks only for `calendar.events` and `gmail.readonly`: it can read your calendar and mail, never send, delete or change mail, and every calendar change waits for your approval. Tokens stay in `<vault>\.secrets\google.json` on your PC. Disconnect any time in the app, with `jarvis disconnect google`, or at https://myaccount.google.com/permissions.

## v12: living sky, Weekly Wrapped, auto-plan

- **Living sky** behind the Today hero, drawn on a canvas from the real time and weather:
  - Sky colours follow dawn, day, golden hour and night, with the sun or moon moving along an arc between today's sunrise and sunset.
  - Stars twinkle at night; clouds drift; rain, snow, fog and storm flashes show up as they happen.
  - A label shows the phase and conditions. It keeps text readable in light and dark themes and respects reduced motion.
- **Weekly Wrapped** (🎬 in the Level card or the HUD): an 8-slide animated story of the last 7 days.
  - A persona (The Machine, Deep Diver, Early Riser, Night Owl, Athlete Mode, Market Mind, The Closer…) and tasks finished vs last week, with a per-day chart.
  - Your best day and peak hour; XP, focus, habits, journal and training; money and the practice portfolio; and your wins.
  - **Save image** downloads a shareable 1080×1350 PNG; **Save to today's page** writes the summary. Navigate with the arrow keys, Space and Esc, or tap. Pure maths in `core/wrapped.ts`.
- **New routine actions**: `plan_day` (runs the existing day planner and writes the plan to today's page) and `wrapped` (saves the Weekly Wrapped). New templates: "Morning auto-plan" (weekdays 7:45) and "Sunday Wrapped" (Sun 8 pm).
- The Planner can show `weekly_wrapped`; `/api/wrapped`, `POST /api/wrapped/save`.

## v11: HUD, routines, levels

- **J.A.R.V.I.S. HUD** (◉ in the header, or press **H**; Esc closes): full-screen animated arc reactor. Its rings show the day elapsed, tasks done, habits and level progress; there's a live clock with a seconds ring and a typed greeting. Panels show next up (live countdown), priorities, autopilot, weather, markets and money. 🔊 reads it aloud. Respects reduced motion.
- **Routines** (Plan tab, or ask the Planner "every Sunday at 6 pm, save my weekly review"): "when X, do Y" automations run by `jarvis app`, each at most once a day.
  - Triggers: every day, weekdays, weekly, after market close, rain tomorrow ≥ N%, N+ overdue tasks.
  - Actions: add a task (kept verbatim, due today), write on today's page, Windows notification, save weekly review, save briefing, ask an agent (answer saved to today's page).
  - Seven one-click templates. Local actions only: a routine can never email, book, buy or delete.
- **Autopilot feed** (Today): everything Jarvis did by itself (routines, alerts, recaps, snapshots, backups).
- **Level & streak** (Today) and **Achievements** (Insights): XP from real, applied actions (finishing tasks, habits, journal, training, focus, reviews, practice trades…), levels with titles, day streaks, a 7-day XP chart and 18 achievements with progress bars. Pure maths in `core/xp.ts`.

## v10: 3D/4D views and market autopilot

- **Market galaxy · 4D** (Markets tab): every ticker is a planet in a 3D box. x = return over the range, y = RSI, z = volatility, and the 4th dimension is time: ▶ Play replays the whole range with trails. Drag to rotate, ＋/－ to zoom, hover for details, click a planet to open its chart. Pure maths in `core/markets.ts#trajectory`.
- **Your day in 3D** (Today): a 24-hour dial with events as walls (height = length), timed tasks as beacons, to-dos orbiting a core that fills as you finish them, daylight from sunrise to sunset, and a live "now" hand.
- **Autopilot** (runs from `jarvis app`): price / daily-move / RSI alerts checked every 5 minutes while the US market is open (Windows notification + a line in today's page, at most once a day per alert); after the 4:00 pm ET close, a recap is saved to today's page and the practice portfolio's value is recorded, so a value-over-time chart grows by itself. Market status pill shows open / pre-market / after hours and the countdown.
- Alerts can also be set by the Researcher ("alert me if NVDA drops below 170"). Alerts never trade.
- Tiny dependency-free 3D engine in `ui.html` (`scene3d`): canvas projection, drag/zoom, pauses off-screen, respects reduced motion.

## v9: Markets tab, trading charts, practice portfolio

- **Markets tab** (key 5): heat map of every followed ticker (watchlist + club notes + practice holdings) coloured by today's move with sparklines; market breadth, best/worst mover; a performance comparison rebased to 0% (toggle tickers); a watchlist table with trend, RSI, 52-week position and a signal score.
- **Trading charts** (Markets tab and every stock's detail panel): candlesticks or line, 1M–5Y (weekly bars for 2Y/5Y), SMA 20/50/200, Bollinger bands, recent support/resistance, volume, RSI(14) and MACD(12/26/9) panes, a crosshair with OHLC, volume, RSI and SMA readout. Toggles are remembered.
- **Technical read**: plain-English description of trend, 50 vs 200, RSI zone, MACD cross, Bollinger %B, volume vs average and ATR, with a -N..+N score. Descriptive only, never buy/sell advice. Pure maths in `core/indicators.ts`.
- **Practice portfolio**: simulated paper trading with a virtual $10,000. No real money and no broker. Buys/sells at the live quote or a price you type, average-cost P&L (realized and unrealized), allocation donut, today's P&L, trade log. Refuses oversells and trades beyond practice cash. Stored in `paper.json`; `paper.*` is a local write and can be undone.
- Agents: Researcher gets `markets_overview` and `practice_portfolio`; Money gets `practice_portfolio`.

## v8: details everywhere

- **Detail panel**: click any task, goal, project, application, stock or player. Tasks get steps (subtasks) with a progress bar, notes, priority, due day/time, estimate, tags, focus time spent, related goals, other tasks in the project and the full history of changes. "✦ Break it down" lets the Planner add the steps.
- **Weather card** (Today): feels-like, wind and gusts, humidity, UV, sunrise/sunset with a sun arc and daylight length, the next 24 hours, and 7 days with temperature ranges and rain chance.
- **Stocks**: click a ticker for a 1mo/3mo/6mo/1y price chart, day range, previous close, volume, annualized volatility, range return, position in the 52-week range, the club thesis/target and headlines.
- **Money**: daily average, money left per day, change vs last month at the same point, last 6 months, biggest purchases, spending by weekday and repeat spending.
- **Plan**: "Your workload" (open, overdue, due in 7 days, no date, average age, estimated hours, by priority, by project, created vs finished) and a **month calendar** with events, tasks, Canvas items, deadlines, goal targets, bills and countdowns.
- **History tab**: every change Jarvis recorded, filter by area, search, activity per day.
- **Insights → Time**: today, week, month and year progress, day of year, week number.

## v7: goals, journal, training, reading, week planner, insights

| Feature | CLI | In the app |
|---|---|---|
| Goals | `jarvis goal add "Land a summer internship" --target "apr 1" --milestones "Resume; 10 applications; 3 interviews"`, `jarvis goal done intern resume` | Life → Goals: progress ring, milestones, "on track / behind" against the target date, ✦ ask the Coach |
| Journal | `jarvis journal --mood 4 --energy 3 --win "…" --gratitude "…"` | Life → Journal: mood faces, energy, 30-day mood strip, streak; evening suggestion if you haven't written |
| Training | `jarvis train --minutes 75 --kind tennis --rpe 7` | Life → Training: 8-week load (minutes × effort), acute:chronic ratio (0.8–1.3 = sweet spot) |
| Read later | `jarvis read add <link or title>`, `jarvis read done <id>` | Life → Read later |
| Week planner | `jarvis week` | Plan → Your week: 7 days of events and tasks — **drag a task to another day** to move it |
| Insights | `jarvis insights` | 📊 Insights tab: 12-week day-score heatmap, focus and tasks per day, training load, mood, habit grid, spending donut, highlights |
| Search | `jarvis find "<words>"` | **Ctrl+K** command palette: search everything and run any command |

Desktop navigation is a side rail; phones keep the bottom bar. The Right now card shows a ribbon of your day
(6 am – midnight). Focus sounds (brown noise, rain, waves) are generated in the browser, nothing downloaded.

## School, coaching, Investment Club, career

| Module | CLI | In the app |
|---|---|---|
| Canvas (school) | `jarvis school` — paste the Canvas *Calendar Feed* link in Settings (`JARVIS_CANVAS_ICS`) | Plan → School: assignments + quizzes, "+ Task"; also in Deadlines, the briefing and suggestions |
| Tennis coaching | `jarvis coach player "Name" --level L --goals G`, `jarvis coach log --minutes 90 --focus "serve" --players "A, B"` | Life → Tennis coaching: players, sessions, minutes this week, ✦ Plan a practice |
| Investment Club | `jarvis stock add WMT --thesis "…" --stance bull --target 120`, `jarvis stock digest` | Money → Stocks: price, day move, distance to target; ✦ Write weekly digest (saved to `digests/`) |
| Career | `jarvis job add "Deloitte" --role "Analytics intern" --deadline jan 15`, `jarvis job move Deloitte applied` | Life → Career: pipeline idea → applied → interview → offer; deadlines feed the briefing |

**Suggestions** (`jarvis suggest`): free time + your top task, things starting soon (with a rain warning for outdoor
plans), overdue tasks, promises due, streaks at risk in the evening, focus goal, budget pace, bills due, Canvas items not on
your list, application deadlines, Sunday review and the evening wrap-up — each with a one-click action.

## Safety net: undo and backups

Every local change can be undone: `Ctrl+Z` / ↶ Undo in the app or `jarvis undo` (30 steps). Jarvis backs up your vault
every week to `Documents\Jarvis Backups` (OneDrive Documents if you use it; `JARVIS_BACKUP_DIR` to change it), keeping
the last 8 copies. Secrets (`.env`, `.secrets`) are never copied. `jarvis backup` or Settings → Back up now.

## Proactive Jarvis and your phone

While the app runs (it starts with Windows), a background loop every minute:
- shows **Windows notifications** 10 min before events and 15 min before timed tasks, at 7:00 with your briefing (it also
  saves the briefing to today's page; catches up until noon), and at 9 pm for the wrap-up;
- optionally **emails your briefing** at 7:00 to your own address — Settings → Notifications: switch on, add your Gmail
  address and a Gmail [app password](https://myaccount.google.com/apppasswords). This is the only thing Jarvis sends
  without asking each time, because you switched it on; it can only go to the address you saved, and every send is in
  the audit log. Turn it off any time.

**Phone:** Settings → Phone → switch on, then scan the QR code (same Wi-Fi). The link contains a secret key; without it
the phone gets nothing. Keys, settings, updates and Google sign-in stay computer-only. Windows Firewall will ask once —
allow Node.js on *private* networks. Voice input on the phone needs a secure (https) link, so type there.

## Life features

| Feature | CLI | In the app |
|---|---|---|
| Repeating tasks | `jarvis c "Pay rent every month on the 1st"`, `every mon and thu`, `daily`, `every 3 days` | ↻ tag; finishing one schedules the next |
| Habits + streaks | `jarvis habit add "Gym" --days mon wed fri`, `habit done gym` | Habits card: tap to check, 🔥 streak, last-7-days dots |
| Focus timer | `jarvis focus 50 t_k3f` (terminal timer) or `--log` | Focus ring with 15/25/50/90, task picker, chime, daily goal |
| Money | `jarvis spend 12.50 lunch`, `jarvis c "$9 coffee"`, `jarvis money --budget 600` | Money card: month total, budget pace, categories |
| Countdowns | `jarvis countdown add "Winter break" --on dec 19` | Countdowns card |
| Weather (Open-Meteo, free) | `jarvis location "Hickory, NC"`, `jarvis weather` | Header widget; umbrella warning in the briefing |
| News (Google News RSS, free) | `jarvis watch add topic:ai topic:markets`, `jarvis news` | Clickable headlines |
| Weekly review | `jarvis review [--last] [--save]` → `reviews/2026-W50.md` | "This week" card → Full review |
| Evening wrap-up | `jarvis wrap [--roll]` | "Wrap up day" button; moves leftovers to tomorrow |
| Reminders | | Windows notifications from the background Jarvis (see Proactive Jarvis) |

Weather and news are cached in `<vault>/.cache` (30 and 60 minutes) and fall back to the last good data when offline. `JARVIS_OFFLINE=1` turns off all network use.

## Automation

- **Weekly review:** the same script also schedules `jarvis review --save` every Sunday at 18:00.
- **Morning briefing on your PC:** `npm run schedule:windows` (optionally `-- -Time 06:30`) registers a Windows scheduled task that runs `jarvis briefing --save` every day and writes it to `<vault>\daily\<date>.md`. If the PC was off, it runs when you next log in. `npm run unschedule:windows` removes it. The task only writes to your vault; anything external still waits in `jarvis pending`.
- **Checks on GitHub:** `.github/workflows/jarvis-cli.yml` runs `npm run verify:cli` on Windows and Linux for every push and pull request.

## Daily use

```text
jarvis briefing                         # morning overview
jarvis briefing --save                  # also store it in daily/<date>.md
jarvis c "Submit Project II +bus-511 by fri at 5pm !"
jarvis c "I told Craig I'd send the slides tomorrow"
jarvis c "idea: stock pitch night for the club"
jarvis c "l: finished the case study draft"
jarvis tasks                            # best first, with reasons
jarvis done t_k3f                       # any unique id prefix works
jarvis snooze t_k3f mon
jarvis promises / kept c_x / dropped c_x
jarvis project add "BUS 583" --area school --deadline "dec 18"
jarvis event add "Team practice" --on today --at 3pm --for 2h --where "Tennis center"
jarvis watch add SPY AAPL WMT topic:ai topic:markets
jarvis shell                            # interactive; plain lines are captured
```

Capture markers: `t:` `n:` `i:` `c:` `l:` force task, note, idea, promise or log. `+project`, `#tag`, `@person`, `!` high, `!!` urgent, `!low`, `due:fri`, `by dec 15`, `tomorrow`, `at 3pm`, `~45m`. Use `--explain` to see how a line was read without saving it.

Global flags: `--dry-run` (shows what would change and writes nothing), `--json`, `--fixtures` (sample calendar, mail and news data), `--now <ISO>`, `--vault <path>`, `--no-color`.

## The vault (`~/Jarvis`)

| File | What it holds |
|---|---|
| `profile.md` | Free-form notes about you (context for the Phase 4 AI layer) |
| `preferences.json` | Name, timezone, workday, briefing sections/order, watchlist |
| `tasks.json`, `commitments.json`, `notes.json` | Typed records with `id`, `createdAt`, `updatedAt`, `source` |
| `projects.json` + `projects/<slug>.md` | Project metadata + long-form notes |
| `calendar.json` | Your local events (Google Calendar joins in Phase 2) |
| `daily/YYYY-MM-DD.md` | Captured, Done, Log and Briefing sections per day |
| `captures.jsonl` | Every raw capture, append-only. Nothing typed is ever lost |
| `audit.jsonl` | Every action: risk, mode, outcome, payload |
| `pending.json` | External actions waiting for `jarvis approve` |
| `.env` | Your API keys (outside the repo; never printed) |

The vault is safe to back up or put in a private git repo. If you hand-edit a file and break it, `jarvis doctor` names the file and the field.

## Architecture

```
src/jarvis/
  core/          pure logic: dates, capture parser, priority scoring, briefing composer
  memory/        zod schemas + vault (atomic JSON/JSONL/Markdown)
  integrations/  source interfaces, live/disconnected/fixture implementations, env config
  safety/        Action pipeline, risk policy, executor registry
  app/           Assistant: the one API every interface uses (CLI now; chat, voice, web later)
  cli/           argument parsing, rendering, commands, REPL
bin/jarvis.mjs   cross-platform entry (npm link)
```

### Risk levels

| Level | Examples | Behavior |
|---|---|---|
| L0 read | briefing, lists, search | Runs freely |
| L1 local write | capture, done, project add, local events | Runs and is audited; simulated with `--dry-run` |
| L2 external | send email/message, change Google Calendar, Notion writes, payments, deletes | Shows the exact payload, needs a typed `yes`; irreversible ones need it twice; queued when no one is at the keyboard; there is no `--yes` |

The minimum risk per action kind is fixed in `safety/actions.ts` (`POLICY`); a connector can raise it but never lower it, and unknown kinds count as external.

## Roadmap

**Phase 1 (done):** core, vault, CLI, safety pipeline, fixtures, tests, smoke test, CI on Windows and Linux, and a scheduled daily briefing on Windows.

**Phase 2: read-only connectors**
- Google Calendar: today's and the week's events into Schedule and free blocks. Reuse the OAuth/token code in `src/server/providers/google.ts`.
- Gmail (`gmail.readonly`): needs-reply detection and bill/deadline extraction. Port `src/features/bills.ts`.
- Notion: pull tasks or projects from chosen databases, and search pages for `jarvis ask`.
- Granola: recent meeting notes turned into action items and promises (review before saving).
- News and markets: headlines for your topics and quotes for the watchlist.
- Each connector gets a fixture twin and a `doctor` check.

**Phase 3: approvals and writes**
- Time blocks on Google Calendar with notifications off; done tasks yellow, open tasks red.
- Gmail drafts, and sending only after a typed `yes`.
- Notion page updates.
- `jarvis inbox`: a triage session that goes through each item (reply draft, task, archive suggestion).

**Phase 4: Claude layer**
- `jarvis ask` with tool use over the vault and connectors, plus research with sources.
- An MCP client so Claude can use your connected apps, with the same risk policy on every tool.

**Phase 5: everywhere**
- Scheduled morning brief by email to vadymclaude@gmail.com (Windows Task Scheduler or a worker).
- A Telegram or SMS bridge and a voice loop.
- The web app reads the same vault.

## v13 — Jarvis noticed, Mission Map, skins
- **Jarvis noticed** (Today): Jarvis spots problems (overdue tasks, too much due today, a habit streak about to break, spending pace over budget, goals behind schedule, stale tasks, free time to focus) and offers a one-tap fix for each.
- **Morning tidy-up** routine: every morning overdue tasks move to today automatically.
- **Mission Map** (Insights): goals, projects and tasks as a 3D constellation around you, grouped by area; goals show a progress ring, tasks orbit their project. Drag to rotate, click to open.
- **Skins** (🎨 in the header): Jarvis, Arc Reactor, Aurora, Neon Tokyo, Sunset, Stark Gold, Matrix (with digital rain). Remembered per browser.

## v14 — Year Rewind, Zen mode, monthly automation
- **Year Rewind** (🎆 in the Level card, key R, or the banner that appears in December and early January): your whole year as a story: persona, tasks month by month, a 365-day "year in pixels", a 3D helix of every active day, peak month/weekday/hour, the grind, money, wins. Save it to today's page.
- **Monthly Rewind** routine: on the 1st of each month Jarvis saves your year-so-far Rewind on its own. New routine trigger "every month on day N".
- **Zen mode** (🧘 next to the focus timer, or key Z): full-screen calm focus with an aurora sky, a breathing orb (4 s in, 4 s out), your timer and task, and focus sounds. Space starts or pauses, Esc exits.

## v15 — Evening shutdown, celebrations, ambient screen
- **Evening shutdown** (banner after 6 pm, key N, or the "Evening shutdown" routine at 9 pm): shows what you finished today, moves anything unfinished to tomorrow, picks tomorrow's top 3, and writes it all to today's page.
- **Celebrations**: confetti when you clear everything due today, and a Level Up screen when you reach a new level.
- **Ambient screen** (key A, or automatically after 4 minutes idle): a calm full-screen clock with the date, weather, your next event and your top task over slowly drifting light. Move the mouse to come back. Turn the automatic part off from the command palette.

## v16 — Habit garden, seasons, Sunday week plan
- **Habit garden** (Habits card): every habit is a plant. It grows taller and leafier with your streak, blooms when you've done it today, and glows with fireflies at night. Click a plant to check it off.
- **Seasons**: gentle snow in winter, petals in spring, fireflies in summer and falling leaves in autumn drift over the dashboard, plus twinkling holiday lights from Dec 15 to Jan 1. Turn them off from the command palette.
- **Sunday week plan** routine: every Sunday evening Jarvis writes your week ahead to the page (each day's tasks and events, the heaviest and the lightest day).

## v17 — Showcase mode
- **Showcase** (▶ in the header, key S, or open `http://127.0.0.1:4777/?show=1`): a cinematic, narrated tour of Jarvis for showing it to people. Black cinema bars, a spotlight that glides to each feature (your day, Jarvis noticed, the habit garden, focus, your level, routines, the 3D market galaxy, the Mission Map, skins, the HUD) and an outro card with your live stats.
- Arrow keys step through it, Space pauses, Esc exits, 🔊 turns narration on or off.
- **Kiosk**: `?show=loop` (or "Showcase on loop" in the palette) plays it on repeat, for a TV or a second screen.

## v18 — Cinematic morning briefing
- The first time you open Jarvis each morning (4 am to noon), it plays a short full-screen briefing over an animated sunrise: your greeting and the day's headline, the weather with what to wear, your schedule, your top 3 tasks and today's habits, and what Jarvis did while you were away. Then "Let's go" drops you into the dashboard.
- Press **M** to replay it any time. Turn the automatic part off from the command palette. Narration uses the same 🔊 setting as Showcase mode.
