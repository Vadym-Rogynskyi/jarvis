import { DateTime } from "luxon";
import { all, run, tx, type Db } from "@/lib/db";
import { DEMO_REFERENCE_ISO, DEMO_TZ, fixedClock } from "@/lib/clock";
import { newId } from "@/lib/ids";
import { utcIso } from "@/lib/time";
import { makeCtx, type Ctx } from "../context";
import { fixtureListingProvider, fixtureResearchProvider } from "../providers/fixtures";
import { createUser, updatePrefs } from "@/features/core";
import { ingestDocument, setTags } from "@/features/library";
import { saveMemory } from "@/features/memory";
import { createTask } from "@/features/tasks";
import { runResearch } from "@/features/research";
import { saveWatch, runWatch, WatchSpec } from "@/features/watches";
import { saveProfile } from "@/features/jobfit";
import { deliverDue } from "@/features/notifications";
import { CLUB_NOTES_MD, PORTFOLIO_CSV, RECRUITER_THREAD_TXT, SYLLABUS_MD } from "./docs";

/** Removes every row for a user, including FTS rows (which have no foreign key). */
export function purgeUser(db: Db, userId: string) {
  tx(db, () => {
    run(db, "DELETE FROM chunk_fts WHERE user_id = ?", userId);
    run(db, "DELETE FROM jobs WHERE user_id = ?", userId);
    run(db, "DELETE FROM users WHERE id = ?", userId);
  });
}

const ref = DateTime.fromISO(DEMO_REFERENCE_ISO, { zone: "utc" }).setZone(DEMO_TZ); // Fri Apr 17, 08:00
const at = (dayOffset: number, hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number);
  return utcIso(ref.plus({ days: dayOffset }).set({ hour: h, minute: m, second: 0, millisecond: 0 }));
};

function event(ctx: Ctx, e: { title: string; start: string; end: string; location?: string; description?: string; attendees?: string[]; byJarvis?: boolean; previousStart?: string }) {
  const id = newId("evt");
  run(ctx.db, `INSERT INTO events (id, user_id, calendar_id, calendar_label, provider_event_id, title, start_at, end_at, timezone, location, attendees, description, created_by_jarvis, previous_start_at, updated_at) VALUES (?, ?, 'local', 'Jarvis calendar (local)', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, ctx.userId, `local_${id}`, e.title, e.start, e.end, DEMO_TZ, e.location, JSON.stringify(e.attendees ?? []), e.description, e.byJarvis ? 1 : 0, e.previousStart, ctx.clock.now().toISOString());
  return id;
}

/**
 * Seeds one fictional demo workspace as it looked on Friday 17 April 2026 at 8:00 a.m. New York time.
 * Deterministic content; independent per visitor (each visitor has their own user id).
 */
export async function seedDemoWorkspace(db: Db, userId: string) {
  const clock = fixedClock(at(-1, "07:00")); // Thursday morning: history happens first
  const base = { db, clock };
  createUser(base, { id: userId, kind: "demo_visitor", displayName: "Sam Rivera (fictional)", timezone: DEMO_TZ });
  const providers = { research: fixtureResearchProvider(), listings: fixtureListingProvider() };
  const ctx = makeCtx("demo", userId, { db, clock, providers });
  updatePrefs(ctx, { topics: ["MBA coursework", "tennis coaching", "investment club", "software projects"], onboarded_at: clock.now().toISOString(), verified_email: null, quiet_start: "22:00", quiet_end: "07:00" });

  // Calendar (Friday) — the clinic was at 11:00 yesterday; it has since moved to 2:00 p.m.
  const clinicId = event(ctx, { title: "Tennis clinic — Juniors", start: at(0, "11:00"), end: at(0, "12:00"), location: "Court 3, Riverbend Park (fictional)", description: "Junior clinic, 8 players." });
  event(ctx, { title: "FIN 610 lecture", start: at(0, "09:30"), end: at(0, "10:45"), location: "Hall B" });
  event(ctx, { title: "Investment club meeting", start: at(0, "12:00"), end: at(0, "12:45"), location: "Library room 204", description: "Decide on the Q2 rebalancing approach and the cash floor policy.", attendees: ["Priya (fictional)", "Marco (fictional)", "Dr. Hale (fictional)"] });
  event(ctx, { title: "Memo work: strategy memo outline", start: at(0, "13:30"), end: at(0, "14:30"), byJarvis: true, description: "Focus block for MGMT 620 memo outline." });
  event(ctx, { title: "Check-in with tennis director", start: at(0, "16:30"), end: at(0, "17:00"), location: "Pro shop", attendees: ["J. Alvarez (fictional)"] });
  event(ctx, { title: "MGMT 620 seminar", start: at(3, "18:00"), end: at(3, "20:30") });

  // Tasks
  createTask(ctx, { title: "Submit coaching application — Riverbend Tennis Academy", dueAt: at(0, "23:59"), durationMinutes: 45, priority: 1, consequence: "the posting closes tonight", sourceKind: "manual" });
  createTask(ctx, { title: "Memo outline (MGMT 620)", dueAt: at(0, "17:00"), durationMinutes: 60, priority: 2, consequence: "5% of the course grade" });
  createTask(ctx, { title: "Follow up with recruiter Dana Lee", dueAt: at(4, "12:00"), durationMinutes: 15, priority: 2 });
  createTask(ctx, { title: "Draft Q2 rebalancing proposal for investment club", dueAt: at(6, "17:00"), durationMinutes: 90, priority: 3 });
  createTask(ctx, { title: "Book court for Saturday practice", durationMinutes: 10, priority: 3 });
  const shipped = createTask(ctx, { title: "Ship watch-comparison engine for Jarvis", priority: 2 }).task;
  const dash = createTask(ctx, { title: "Publish portfolio risk dashboard to GitHub", priority: 2 }).task;
  run(db, "UPDATE tasks SET status = 'done', completed_at = ? WHERE id = ?", at(-2, "19:00"), shipped.id);
  run(db, "UPDATE tasks SET status = 'done', completed_at = ? WHERE id = ?", at(-7, "21:00"), dash.id);

  // Library
  const docs = [
    { filename: "MGMT620-syllabus (fictional).md", mime: "text/markdown", text: SYLLABUS_MD, tags: ["mba", "mgmt620"] },
    { filename: "Investment-club-portfolio (fictional).csv", mime: "text/csv", text: PORTFOLIO_CSV, tags: ["investment club", "finance"] },
    { filename: "Investment-club-meeting-notes (fictional).md", mime: "text/markdown", text: CLUB_NOTES_MD, tags: ["investment club", "notes"] },
    { filename: "Recruiter thread — Dana Lee (fictional).txt", mime: "text/plain", text: RECRUITER_THREAD_TXT, tags: ["email", "career"] },
  ];
  for (const d of docs) {
    const r = await ingestDocument(ctx, { filename: d.filename, mime: d.mime, bytes: new TextEncoder().encode(d.text), tags: d.tags });
    if (r.ok) setTags(ctx, r.document.id, d.tags);
  }

  // Memory
  clock.set(at(-15, "10:00"));
  saveMemory(ctx, { value: "Prefers morning practice", source: "You said: “Remember that I prefer morning practice.”", explicit: true });
  saveMemory(ctx, { value: "MBA classes are Monday and Wednesday evenings", topic: "mba schedule", source: "You said: “Remember my MBA classes are Monday and Wednesday evenings.”", explicit: true });

  // Watch: baseline Thursday 7:00, scheduled run Friday 7:00 found a deadline change + a new listing.
  clock.set(at(-1, "07:00"));
  const spec: WatchSpec = WatchSpec.parse({ query: "graduate assistant tennis roles in North Carolina and nearby states", roleTerms: ["graduate assistant"], keywords: ["tennis"], geography: { label: "North Carolina and nearby states", states: ["NC", "SC", "VA", "TN", "GA"] }, sources: ["board", "conf"], threshold: "new_or_changed", channel: "inbox" });
  // Fictional resume so the job agent can score listings and draft cover notes in the demo.
  saveProfile(ctx, { resumeText: DEMO_RESUME, targetRoles: ["Graduate Assistant Tennis Coach", "Assistant Tennis Pro"], preferredStates: ["NC", "SC", "VA"] });
  const w = saveWatch(ctx, { name: "Graduate assistant · Tennis — NC and nearby states", spec, scheduleRule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=7;BYMINUTE=0", enable: true });
  await runWatch(ctx, w.id, { trigger: "schedule", scheduledFor: at(-1, "07:00") });

  // Research saved Thursday.
  clock.set(at(-1, "18:20"));
  await runResearch(ctx, { question: "Graduate assistant tennis coaching stipends in the Southeast", depth: "detailed" });

  // Thursday 7:30 brief (what Jarvis knew then): clinic at 11:00, Coastal State deadline Apr 24.
  clock.set(at(-1, "07:30"));
  const { generateBriefing } = await import("@/features/briefing");
  await generateBriefing(ctx, "morning");

  // Overnight: the clinic moved to 2:00 p.m.
  run(db, "UPDATE events SET previous_start_at = start_at, start_at = ?, end_at = ? WHERE id = ?", at(0, "14:00"), at(0, "15:00"), clinicId);

  // Friday 7:00 scheduled watch run.
  clock.set(at(0, "07:00"));
  await runWatch(ctx, w.id, { trigger: "schedule", scheduledFor: at(0, "07:00") });
  clock.set(at(0, "07:05"));
  await deliverDue(ctx);
  return { userId, watchId: w.id };
}

export function demoVisitorCount(db: Db) {
  return all(db, "SELECT id FROM users WHERE kind = 'demo_visitor'").length;
}

/** Drop demo visitors whose session started more than maxAgeHours ago (keeps the demo database small). */
export function pruneDemoVisitors(db: Db, maxAgeHours = 48) {
  const cutoff = new Date(Date.now() - maxAgeHours * 3600_000).toISOString();
  const stale = all<{ user_id: string }>(db, "SELECT user_id FROM demo_sessions WHERE started_at < ?", cutoff);
  for (const s of stale) purgeUser(db, s.user_id);
  return stale.length;
}

const DEMO_RESUME = `Sam Rivera
sam.rivera@example.com | Riverbend, NC (fictional)

EDUCATION
MBA candidate, Business Analytics — Riverbend University (fictional), expected 2027
BA, Management & Finance — Riverbend University (fictional), 2026

TENNIS
Four-year NCAA Division II student-athlete; All-Conference selection.
Coached junior tennis clinics of 8–12 players at Riverbend Park every weekend.
Built weekly practice plans and drills for the junior program.
Helped run summer tennis camps for 60+ kids, including scheduling and equipment.
Scouted opponents with match video analysis for the team.

EXPERIENCE
Investment club research team: wrote equity research memos and a portfolio risk dashboard.
Built data analysis projects in Python, Excel and SQL; presented results to the club.
Led a student committee that planned social events for 300 student-athletes.

SKILLS
Python, R, Excel, SQL, Power BI, data analytics, financial analysis, public speaking. Bilingual (English/Spanish).`;
