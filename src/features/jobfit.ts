import { all, one, parseJson, run } from "@/lib/db";
import { log } from "@/lib/log";
import { nowIso, type Ctx } from "@/server/context";
import { logActivity, reserveBudget } from "./core";
import { createDraft, getDraft, type GroundingFact } from "./drafts";

/**
 * Job search agent, layered on top of watches.
 * - The owner pastes a resume once; Jarvis extracts skills with a fixed vocabulary (no model needed).
 * - Every watch listing gets a 0–100 fit score with plain-language reasons and gaps.
 * - "Draft cover note" writes a short, tailored note grounded only in the resume and the listing.
 *   It is saved as a draft and is never sent or submitted by Jarvis.
 */

/** Skill vocabulary: canonical label → patterns that count as evidence (in a resume or a listing). */
export const SKILLS: Record<string, RegExp> = {
  "Tennis coaching": /\b(tennis (coach|coaching|instructor|pro|professional)|on-court coaching|coach(ed|es|ing)?\b[^.\n]{0,25}\btennis|tennis lessons?)\b/i,
  "Practice planning": /\b(practice (planning|plans?)|drill (design|planning)|session plans?)\b/i,
  Recruiting: /\brecruit(ing|ment)?\b/i,
  "Video analysis": /\b(video (analysis|review)|match (film|video)|scouting)\b/i,
  "Camps & clinics": /\b(camps?|clinics?|junior programs?)\b/i,
  "Player development": /\b(player development|athlete development|development plans?)\b/i,
  "Team travel & operations": /\b(travel|operations|scheduling|equipment|logistics)\b/i,
  "Academic monitoring": /\b(academic monitoring|study hall|eligibility|academic support)\b/i,
  "Collegiate athlete": /\b(ncaa|collegiate (athlete|player)|student-athlete|all-american|all-conference|division (i|ii|iii)\b)/i,
  "Club / member services": /\b(country club|member(ship)? (services|events)|pro shop|racquet club|tennis director)\b/i,
  "Certifications (USPTA/PTR)": /\b(uspta|ptr|pta|usta (certified|safe ?play)|cpr|first aid)\b/i,
  "Data analysis": /\b(data analy(sis|tics|st)|analytics|business analytics|statistical|statistics)\b/i,
  Excel: /\b(excel|spreadsheets?|pivot tables?)\b/i,
  SQL: /\bsql\b/i,
  Python: /\bpython\b/i,
  "R / RStudio": /\b(rstudio|r programming|\bin r\b|\br\b(?= (and|or|,)))/i,
  "Power BI / Tableau": /\b(power ?bi|tableau|dashboards?)\b/i,
  "Graph databases (Neo4j)": /\b(neo4j|cypher|graph database)\b/i,
  "Financial analysis": /\b(financial (analysis|modeling|modelling)|valuation|dcf|equity research|budget(ing)?|capital budgeting)\b/i,
  "AI / machine learning": /\b(machine learning|artificial intelligence|\bai\b|llm|prompt)\b/i,
  "Project management": /\b(project management|managed (a |the )?project|led (a |the )?team)\b/i,
  Leadership: /\b(leadership|captain|led\b|lead(ing)? (a|the) team|president|committee)\b/i,
  Communication: /\b(communication|presentations?|public speaking|written and verbal)\b/i,
  "Graduate program": /\b(mba|master'?s|graduate (program|student|degree|assistant))\b/i,
  Bilingual: /\b(bilingual|ukrainian|russian|spanish|french)\b/i,
};

export interface JobProfile {
  resume_text: string;
  target_roles: string[];
  skills: string[];
  preferred_states: string[];
  updated_at: string;
}
export function extractSkills(text: string): string[] {
  return Object.entries(SKILLS)
    .filter(([, re]) => re.test(text))
    .map(([k]) => k);
}

export function getProfile(ctx: Ctx): JobProfile | null {
  const r = one<Record<string, unknown>>(ctx.db, "SELECT * FROM job_profiles WHERE user_id = ?", ctx.userId);
  if (!r) return null;
  return { resume_text: String(r.resume_text), target_roles: parseJson(r.target_roles, []), skills: parseJson(r.skills, []), preferred_states: parseJson(r.preferred_states, []), updated_at: String(r.updated_at) };
}

export function saveProfile(ctx: Ctx, p: { resumeText: string; targetRoles?: string[]; skills?: string[]; preferredStates?: string[] }): JobProfile {
  const resume = p.resumeText.trim().slice(0, 20000);
  const skills = p.skills?.length ? p.skills : extractSkills(resume);
  run(
    ctx.db,
    `INSERT INTO job_profiles (user_id, resume_text, target_roles, skills, preferred_states, updated_at) VALUES (?,?,?,?,?,?)
     ON CONFLICT(user_id) DO UPDATE SET resume_text = excluded.resume_text, target_roles = excluded.target_roles, skills = excluded.skills, preferred_states = excluded.preferred_states, updated_at = excluded.updated_at`,
    ctx.userId, resume, JSON.stringify(p.targetRoles ?? []), JSON.stringify(skills), JSON.stringify((p.preferredStates ?? []).map((s) => s.toUpperCase())), nowIso(ctx),
  );
  logActivity(ctx, { kind: "job_profile", summary: `Saved your resume for job matching (${skills.length} skills found)`, status: "completed" });
  return getProfile(ctx)!;
}

export interface ListingLike {
  title: string;
  organization?: string | null;
  location?: string | null;
  description?: string | null;
  deadline?: string | null;
}
export interface JobFit {
  score: number; // 0–100
  label: "Strong fit" | "Good fit" | "Stretch" | "Weak fit";
  matched: string[]; // skills the listing asks for that the resume shows
  gaps: string[]; // skills the listing asks for that the resume doesn't show
  reasons: string[];
}

/**
 * Deterministic fit score. Weights: skills the listing mentions that the resume shows (60),
 * target-role match in the title (25), preferred location (15). Explained line by line.
 */
export function scoreListing(profile: JobProfile, l: ListingLike): JobFit {
  const text = `${l.title}\n${l.description ?? ""}`;
  const wanted = extractSkills(text);
  const have = new Set(profile.skills);
  const matched = wanted.filter((s) => have.has(s));
  const gaps = wanted.filter((s) => !have.has(s));
  const reasons: string[] = [];
  // Skills: if the listing names none, give partial credit rather than zero.
  const skillPart = wanted.length ? (matched.length / wanted.length) * 60 : 30;
  if (matched.length) reasons.push(`Your resume shows ${matched.length} of the ${wanted.length} skills it mentions: ${matched.join(", ")}`);
  else if (wanted.length) reasons.push(`It asks for ${wanted.join(", ")}, which your resume doesn't show yet`);
  else reasons.push("The posting lists few specific skills");
  // Role
  const title = l.title.toLowerCase();
  const roleHit = profile.target_roles.find((r) => r.trim() && r.toLowerCase().split(/\s+/).filter((w) => w.length > 2).every((w) => title.includes(w)));
  const rolePart = !profile.target_roles.length ? 15 : roleHit ? 25 : profile.target_roles.some((r) => r.toLowerCase().split(/\s+/).some((w) => w.length > 3 && title.includes(w))) ? 12 : 0;
  if (roleHit) reasons.push(`Title matches your target role “${roleHit}”`);
  else if (rolePart === 12) reasons.push("Title partly matches your target roles");
  // Location
  const state = l.location?.match(/,\s*([A-Z]{2})\b/)?.[1];
  const locPart = !profile.preferred_states.length ? 8 : state && profile.preferred_states.includes(state) ? 15 : /remote/i.test(l.location ?? "") ? 12 : 0;
  if (state && profile.preferred_states.includes(state)) reasons.push(`In a state you prefer (${state})`);
  const score = Math.max(0, Math.min(100, Math.round(skillPart + rolePart + locPart)));
  const label: JobFit["label"] = score >= 75 ? "Strong fit" : score >= 55 ? "Good fit" : score >= 35 ? "Stretch" : "Weak fit";
  return { score, label, matched, gaps, reasons };
}

export function fitFor(ctx: Ctx, l: ListingLike): JobFit | null {
  const p = getProfile(ctx);
  return p ? scoreListing(p, l) : null;
}

// ---------------- Cover notes ----------------
/** Resume lines that prove a given skill — used to ground the note in things the owner actually wrote. */
function evidenceLines(resume: string, skills: string[], max = 3): { skill: string; line: string }[] {
  const lines = resume.split(/\r?\n|(?<=\.)\s+/).map((s) => s.replace(/^[\s•\-*–]+/, "").trim()).filter((s) => s.length > 12 && s.length < 220);
  const out: { skill: string; line: string }[] = [];
  for (const s of skills) {
    const line = lines.find((x) => SKILLS[s].test(x) && !out.some((o) => o.line === x));
    if (line) out.push({ skill: s, line });
    if (out.length >= max) break;
  }
  return out;
}
const firstName = (resume: string) => resume.split(/\r?\n/).map((s) => s.trim()).find((s) => s && !/[@:|]/.test(s) && s.split(/\s+/).length <= 4) ?? "";
const ACTION = /^(built|led|ran|wrote|helped|coached|designed|managed|created|organized|organised|planned|taught|trained|developed|analy[sz]ed|presented|launched|served|worked|assisted|supported|captained|competed|won|earned|completed|recruited|scheduled|mentored)\b/i;
/** Skills that describe who you are rather than what the job needs you to do; kept out of "the role's focus". */
const META = new Set(["Graduate program", "Collegiate athlete", "Bilingual", "Team travel & operations"]);
const lowerFirst = (s: string) => (/^[A-Z]{2}/.test(s) ? s : s.charAt(0).toLowerCase() + s.slice(1));
const trimEnd = (s: string) => s.replace(/[.;,\s]+$/, "");
const joinAnd = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

/** Template note: short, specific, and only says things found in the resume or the listing. */
export function templateCoverNote(profile: JobProfile, l: ListingLike, fit: JobFit): { body: string; grounding: GroundingFact[] } {
  const pool = fit.matched.length ? [...fit.matched, ...profile.skills.filter((x) => !fit.matched.includes(x))] : profile.skills;
  const ev = evidenceLines(profile.resume_text, pool, 6);
  const actions = ev.filter((e) => ACTION.test(e.line)).slice(0, 3);
  const facts = ev.filter((e) => !ACTION.test(e.line)).slice(0, 1);
  const name = firstName(profile.resume_text);
  const org = l.organization ?? "your team";
  const used = [...actions, ...facts];
  const grounding: GroundingFact[] = [{ fact: `${l.title} at ${org}${l.location ? `, ${l.location}` : ""}`, source: "Job listing" }, ...used.map((e) => ({ fact: e.line, source: `Your resume (${e.skill})` }))];
  const lead = ["I ", "I also ", "And I "];
  const proof = actions.length
    ? actions.map((e, i) => `${lead[i]}${lowerFirst(trimEnd(e.line))}.`).join(" ")
    : "My background lines up with the responsibilities you describe.";
  const background = facts.length ? `For background: ${trimEnd(facts[0].line)}.` : "";
  const focus = fit.matched.filter((m) => !META.has(m)).slice(0, 3).map((x) => x.toLowerCase());
  const asks = focus.length ? `The role's focus on ${joinAnd(focus)} matches what I've been doing.` : "";
  const body = [
    `Dear ${org} hiring team,`,
    `I'm writing to apply for the ${l.title} position${l.location ? ` in ${l.location}` : ""}. ${asks}`.trim(),
    [proof, background].filter(Boolean).join(" "),
    fit.gaps.length ? `I'm also eager to grow in ${joinAnd(fit.gaps.slice(0, 2).map((x) => x.toLowerCase()))}, and I learn quickly on the job.` : "",
    `Thank you for your time. I'd welcome the chance to talk about how I can help ${org}.`,
    name ? `Best regards,\n${name}` : "Best regards,",
  ]
    .filter(Boolean)
    .join("\n\n");
  return { body, grounding };
}

async function modelCoverNote(ctx: Ctx, profile: JobProfile, l: ListingLike, fit: JobFit): Promise<string | null> {
  const model = ctx.providers.model;
  if (!model || reserveBudget(ctx, "model") < 1) return null;
  try {
    const t = await model.turn({
      system:
        "You write short, specific cover notes (130-180 words, 3 short paragraphs, plain text, no placeholders). Use ONLY facts in the RESUME and LISTING. Never invent employers, numbers, degrees, dates or certifications. Sound like a confident, friendly student-athlete, not a template. End with the applicant's name from the resume.",
      messages: [{ role: "user", content: `LISTING\nTitle: ${l.title}\nOrganization: ${l.organization ?? ""}\nLocation: ${l.location ?? ""}\nDescription: ${l.description ?? ""}\n\nMATCHED SKILLS: ${fit.matched.join(", ") || "none"}\nGAPS: ${fit.gaps.join(", ") || "none"}\n\nRESUME\n${profile.resume_text.slice(0, 6000)}` }],
      tools: [],
      maxTokens: 600,
    });
    const text = t.content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join("\n").trim();
    return text.length > 60 ? text : null;
  } catch (e) {
    log.warn("cover note model failed; using template", { error: (e as Error).message });
    return null;
  }
}

export async function draftCoverNote(ctx: Ctx, watchId: string, listing: ListingLike & { listing_key: string }, opts: { regenerate?: boolean } = {}) {
  const profile = getProfile(ctx);
  if (!profile) throw new Error("Add your resume first (Watchlist → Your resume), so the note is based on your real experience.");
  const existing = one<{ draft_id: string }>(ctx.db, "SELECT draft_id FROM job_cover_notes WHERE user_id = ? AND watch_id = ? AND listing_key = ?", ctx.userId, watchId, listing.listing_key);
  if (existing && !opts.regenerate) {
    const d = getDraft(ctx, existing.draft_id);
    if (d) return { draft: d, fit: scoreListing(profile, listing), reused: true };
  }
  const fit = scoreListing(profile, listing);
  const tmpl = templateCoverNote(profile, listing, fit);
  const ai = await modelCoverNote(ctx, profile, listing, fit);
  const draft = createDraft(ctx, { kind: "notes", subject: `Cover note — ${listing.title}${listing.organization ? `, ${listing.organization}` : ""}`, body: ai ?? tmpl.body, grounding: tmpl.grounding });
  run(ctx.db, "INSERT INTO job_cover_notes (user_id, watch_id, listing_key, draft_id, created_at) VALUES (?,?,?,?,?) ON CONFLICT(user_id, watch_id, listing_key) DO UPDATE SET draft_id = excluded.draft_id, created_at = excluded.created_at", ctx.userId, watchId, listing.listing_key, draft.id, nowIso(ctx));
  return { draft, fit, reused: false, engine: ai ? "model" : "template" };
}

export function coverNoteIds(ctx: Ctx, watchId: string): Record<string, string> {
  return Object.fromEntries(all<{ listing_key: string; draft_id: string }>(ctx.db, "SELECT listing_key, draft_id FROM job_cover_notes WHERE user_id = ? AND watch_id = ?", ctx.userId, watchId).map((r) => [r.listing_key, r.draft_id]));
}
