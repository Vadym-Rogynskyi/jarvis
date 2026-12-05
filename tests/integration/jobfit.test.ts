import { describe, expect, it } from "vitest";
import { all } from "@/lib/db";
import { personalCtx, demoCtx } from "../helpers/env";
import { saveWatch, runWatch, WatchSpec, watchListings } from "@/features/watches";
import { draftCoverNote, extractSkills, getProfile, saveProfile, scoreListing, templateCoverNote, type JobProfile } from "@/features/jobfit";
import { updatePrefs } from "@/features/core";
import type { ModelClient } from "@/server/providers/types";

const RESUME = `Alex Kim
alex@example.com | Hickory, NC

Four-year NCAA Division II tennis player, All-Conference.
Coached junior tennis clinics of 10 players every Saturday.
Designed weekly practice plans and drills for juniors.
Ran video analysis of match film for teammates.
Built Excel and Python dashboards for the investment club.`;

const profile = (over: Partial<JobProfile> = {}): JobProfile => ({ resume_text: RESUME, target_roles: ["Graduate Assistant Tennis Coach"], skills: extractSkills(RESUME), preferred_states: ["NC", "VA"], updated_at: "", ...over });

describe("job fit scoring", () => {
  it("finds skills in a resume with the fixed vocabulary", () => {
    expect(extractSkills(RESUME)).toEqual(expect.arrayContaining(["Tennis coaching", "Practice planning", "Video analysis", "Camps & clinics", "Collegiate athlete", "Excel", "Python"]));
    expect(extractSkills(RESUME)).not.toContain("SQL");
  });

  it("scores a strong match high and explains why", () => {
    const f = scoreListing(profile(), { title: "Graduate Assistant Tennis Coach", location: "Norfolk, VA", description: "On-court coaching, scouting, practice planning and community clinics." });
    expect(f.score).toBeGreaterThanOrEqual(80);
    expect(f.label).toBe("Strong fit");
    // "Graduate Assistant" implies a graduate program, which this resume doesn't mention: an honest gap.
    expect(f.gaps).toEqual(["Graduate program"]);
    expect(f.matched).toEqual(expect.arrayContaining(["Tennis coaching", "Video analysis", "Practice planning", "Camps & clinics"]));
    expect(f.reasons.join(" ")).toMatch(/Title matches your target role/);
    expect(f.reasons.join(" ")).toMatch(/In a state you prefer \(VA\)/);
  });

  it("scores an off-target role low and lists the gaps", () => {
    const f = scoreListing(profile(), { title: "Senior SQL Data Engineer", location: "Austin, TX", description: "SQL, Power BI dashboards and statistical modeling required." });
    expect(f.score).toBeLessThan(35);
    expect(f.label).toBe("Weak fit");
    expect(f.gaps).toEqual(expect.arrayContaining(["SQL"]));
  });

  it("writes a template note that only uses resume and listing facts", () => {
    const p = profile();
    const l = { title: "Graduate Assistant Tennis Coach", organization: "Tidewater University", location: "Norfolk, VA", description: "On-court coaching, scouting and clinics." };
    const { body, grounding } = templateCoverNote(p, l, scoreListing(p, l));
    expect(body).toMatch(/^Dear Tidewater University hiring team,/);
    expect(body).toMatch(/Graduate Assistant Tennis Coach position in Norfolk, VA/);
    expect(body).toMatch(/coached junior tennis clinics of 10 players/i);
    expect(body).toMatch(/Best regards,\nAlex Kim$/);
    expect(grounding[0]).toMatchObject({ source: "Job listing" });
    expect(grounding.slice(1).every((g) => g.source.startsWith("Your resume"))).toBe(true);
  });
});

describe("job agent on watches", () => {
  const spec = WatchSpec.parse({ query: "graduate assistant tennis roles", roleTerms: ["graduate assistant"], keywords: ["tennis"], geography: { label: "NC+", states: ["NC", "SC", "VA"] }, sources: ["board", "conf"] });
  const setup = async (model?: ModelClient) => {
    const env = personalCtx({ iso: "2026-04-16T11:00:00Z", providers: model ? { model } : {} });
    updatePrefs(env.ctx, { onboarded_at: "2026-04-01T00:00:00Z" });
    const w = saveWatch(env.ctx, { name: "GA tennis", spec, scheduleRule: "FREQ=WEEKLY;BYDAY=MO;BYHOUR=7;BYMINUTE=0", enable: true });
    await runWatch(env.ctx, w.id, { trigger: "baseline" });
    return { ...env, w };
  };

  it("refuses to draft before a resume exists, then drafts once and reuses it", async () => {
    const { ctx, db, userId, w } = await setup();
    const l = watchListings(ctx, w.id)[0];
    await expect(draftCoverNote(ctx, w.id, l as never)).rejects.toThrow(/Add your resume first/);
    saveProfile(ctx, { resumeText: RESUME, targetRoles: ["Graduate Assistant Tennis Coach"], preferredStates: ["NC"] });
    expect(getProfile(ctx)!.skills.length).toBeGreaterThan(4);
    const a = await draftCoverNote(ctx, w.id, l as never);
    expect(a.reused).toBe(false);
    expect(a.engine).toBe("template");
    expect(a.draft.kind).toBe("notes");
    expect(a.draft.send_status).toBe("draft");
    const b = await draftCoverNote(ctx, w.id, l as never);
    expect(b.reused).toBe(true);
    expect(b.draft.id).toBe(a.draft.id);
    const c = await draftCoverNote(ctx, w.id, l as never, { regenerate: true });
    expect(c.draft.id).not.toBe(a.draft.id);
    // Nothing is ever proposed for sending.
    expect(all(db, "SELECT id FROM proposals WHERE user_id = ?", userId)).toHaveLength(0);
  });

  it("uses the model when configured and falls back to the template if it fails", async () => {
    const good: ModelClient = { id: "fake", live: true, turn: async () => ({ stopReason: "end_turn", content: [{ type: "text", text: "Dear team,\n\nI coached junior clinics and planned practices, and I would love to bring that to your program.\n\nAlex Kim" }] }) };
    const env = await setup(good);
    saveProfile(env.ctx, { resumeText: RESUME });
    const r = await draftCoverNote(env.ctx, env.w.id, watchListings(env.ctx, env.w.id)[0] as never);
    expect(r.engine).toBe("model");
    expect(r.draft.body).toMatch(/^Dear team/);

    const bad: ModelClient = { id: "fake", live: true, turn: async () => { throw new Error("overloaded"); } };
    const env2 = await setup(bad);
    saveProfile(env2.ctx, { resumeText: RESUME });
    const r2 = await draftCoverNote(env2.ctx, env2.w.id, watchListings(env2.ctx, env2.w.id)[0] as never);
    expect(r2.engine).toBe("template");
    expect(r2.draft.body).toMatch(/hiring team/);
  });

  it("adds the fit score to new-match alerts", async () => {
    const { ctx, db, clock, userId, w } = await setup();
    saveProfile(ctx, { resumeText: RESUME, targetRoles: ["Graduate Assistant Tennis Coach"], preferredStates: ["NC", "VA"] });
    clock.advance(86400_000);
    await runWatch(ctx, w.id, { trigger: "manual" });
    const n = all<{ title: string; body: string }>(db, "SELECT title, body FROM notifications WHERE user_id = ? AND title LIKE 'New match%'", userId)[0];
    expect(n.title).toMatch(/Tidewater University/);
    expect(n.body).toMatch(/Fit \d+\/100 \(Strong fit\): matches Tennis coaching/);
  });

  it("the demo ships a fictional resume, so listings are scored out of the box", async () => {
    const { ctx } = await demoCtx();
    const p = getProfile(ctx)!;
    expect(p.resume_text).toMatch(/Sam Rivera/);
    expect(p.preferred_states).toEqual(["NC", "SC", "VA"]);
  });
});
