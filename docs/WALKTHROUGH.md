# 60-second portfolio walkthrough (fictional data)

Open `https://<your-demo>/demo` (or `http://localhost:3000/demo`). Everything shown is fictional and labelled “Demo · fictional data · scripted answers”.

| Time | Do | What to point out |
|---|---|---|
| 0:00 | **Today** loads for Fri, Apr 17, 2026 (EDT). | Headline, source coverage chips (calendar, tasks, watch), freshness line. |
| 0:08 | Under *Changes since your last brief*, find **“Coastal State University: deadline … changed from Fri, Apr 24 to Mon, Apr 20.”** Tap **↗ Coastal State University listing**. | The drawer shows old → new deadline, the source URL, when Jarvis first saw it, and *why it matched*. |
| 0:20 | In the drawer, tap **Save reminder for the deadline**. Close the drawer. | The answer you were reading is still there; the task appears under *Open tasks*. |
| 0:28 | Go to **Ask Jarvis** and tap the first suggestion (*“What changed since yesterday…”*), then ask **“Why is this first?”** | Ranked reasons come only from deadlines, consequences you noted, free time and saved preferences. |
| 0:40 | Ask **“Move the memo and draft the follow-up.”** | One calendar proposal (what / where / when, revision number) and an editable, grounded email draft. Nothing changed yet. |
| 0:50 | Click **Approve** on the calendar card. | Receipt: *Added 1 block … and removed the original*, with **Undo (local changes only)**. |
| 0:55 | Open **Activity**. | The action receipt and timestamped history: proposed → approved → completed. |

## Initial requests

* **Demo:** “What changed since yesterday, what needs my attention, and what can you take off my plate?”
* **Your private workspace:** “Check every weekday morning for new graduate assistant tennis roles in North Carolina and nearby states.” (Preview → Enable. With `ANTHROPIC_API_KEY` set it searches the live web; otherwise add specific job-board URLs as sources.)
