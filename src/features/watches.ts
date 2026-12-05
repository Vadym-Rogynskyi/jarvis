import { z } from "zod";
import { all, one, parseJson, run, tx } from "@/lib/db";
import { newId, stableId } from "@/lib/ids";
import { describeRule, nextOccurrence, parseWeeklyRule, weeklyRuleToString } from "@/lib/time";
import { nowIso, type Ctx } from "@/server/context";
import type { RawListing } from "@/server/providers/types";
import { logActivity, reserveBudget, getPrefs } from "./core";
import { enqueueNotification } from "./notifications";
import { fitFor } from "./jobfit";

/** " Fit 82/100 (Strong fit): …" when the owner saved a resume; empty otherwise. */
function fitLine(ctx: Ctx, c: { title: string; organization?: string; location?: string; description?: string }) {
  const f = fitFor(ctx, c);
  return f ? ` Fit ${f.score}/100 (${f.label})${f.matched.length ? `: matches ${f.matched.slice(0, 3).join(", ")}` : ""}.` : "";
}

// ---------------- Spec ----------------
export const WatchSpec = z.object({
  query: z.string().min(3).max(300),
  roleTerms: z.array(z.string()).default([]),
  keywords: z.array(z.string()).default([]),
  exclude: z.array(z.string()).default([]),
  geography: z.object({ label: z.string(), states: z.array(z.string()) }),
  sources: z.array(z.string()).min(1),
  threshold: z.enum(["new_or_changed", "new_only", "deadline_changes"]).default("new_or_changed"),
  channel: z.enum(["inbox", "email", "both"]).default("inbox"),
  alertOnExistingAfterEdit: z.boolean().default(false),
});
export type WatchSpec = z.infer<typeof WatchSpec>;

const STATE_NAMES: Record<string, string> = { NC: "North Carolina", SC: "South Carolina", VA: "Virginia", TN: "Tennessee", GA: "Georgia", FL: "Florida", AL: "Alabama", KY: "Kentucky", WV: "West Virginia", MD: "Maryland", NY: "New York", CA: "California", TX: "Texas", PA: "Pennsylvania", OH: "Ohio" };
const NEIGHBORS: Record<string, string[]> = { NC: ["SC", "VA", "TN", "GA"], SC: ["NC", "GA"], VA: ["NC", "TN", "KY", "WV", "MD"], TN: ["NC", "VA", "KY", "GA", "AL"], GA: ["NC", "SC", "TN", "AL", "FL"] };

export interface WatchPreview {
  name: string;
  spec: WatchSpec;
  scheduleRule: string;
  scheduleText: string;
  timezone: string;
  matchingRules: string[];
  paidServices: string;
  nextRunAt: string;
}

/** Turns a plain-language request into an editable preview. Nothing is saved until enabled. */
export function previewWatch(ctx: Ctx, text: string): WatchPreview {
  const t = text.toLowerCase();
  // Schedule
  let days = [1, 2, 3, 4, 5, 6, 7];
  if (/weekday/.test(t)) days = [1, 2, 3, 4, 5];
  else if (/weekly|every (week|monday)/.test(t)) days = [1];
  let hour = /evening/.test(t) ? 18 : /afternoon/.test(t) ? 13 : 7;
  let minute = 0;
  const at = t.match(/at (\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?/);
  if (at) {
    hour = Number(at[1]) % 12 + (at[3]?.startsWith("p") ? 12 : 0);
    if (!at[3] && Number(at[1]) === 12) hour = 12;
    minute = Number(at[2] ?? 0);
  }
  const scheduleRule = weeklyRuleToString({ days, hour, minute });
  // Geography
  const states: string[] = [];
  for (const [code, name] of Object.entries(STATE_NAMES)) if (t.includes(name.toLowerCase()) || new RegExp(`\\b${code.toLowerCase()}\\b`).test(t)) states.push(code);
  const nearby = /nearby|neighbo|surrounding|adjacent/.test(t);
  const allStates = [...new Set(nearby ? states.flatMap((s) => [s, ...(NEIGHBORS[s] ?? [])]) : states)];
  const geoLabel = states.length ? `${states.map((s) => STATE_NAMES[s]).join(", ")}${nearby ? " and nearby states" : ""}` : "Anywhere";
  // Terms
  const roleTerms = [/graduate assistant/.test(t) ? "graduate assistant" : null, /assistant coach/.test(t) ? "assistant coach" : null, /internship/.test(t) ? "intern" : null, /coach/.test(t) && !/assistant coach|graduate assistant/.test(t) ? "coach" : null].filter(Boolean) as string[];
  const keywords = ["tennis", "golf", "analytics", "finance", "data"].filter((k) => t.includes(k));
  const q = text.replace(/^(please\s+)?(check|watch|monitor|look)\s+(for\s+)?/i, "").replace(/every .*?(morning|day|evening|week)\s*(for)?/i, "").trim();
  const spec: WatchSpec = WatchSpec.parse({
    query: q.length >= 3 ? q : text,
    roleTerms,
    keywords,
    exclude: [],
    geography: { label: geoLabel, states: allStates },
    sources:
      ctx.mode === "demo" || process.env.JARVIS_FIXTURE_PROVIDERS === "1"
        ? ["board", "conf"]
        : [...(text.match(/https?:\/\/[^\s,]+/g) ?? []).map((u) => `url:${u}`), ...(ctx.providers.research ? ["search"] : [])].concat(ctx.providers.research || /https?:\/\//.test(text) ? [] : ["search"]),
    threshold: "new_or_changed",
    channel: getPrefs(ctx).notification_channel,
  });
  const name = `${roleTerms[0] ? cap(roleTerms[0]) : "Listings"}${keywords.length ? ` · ${keywords.map(cap).join(", ")}` : ""} — ${states.length ? geoLabel : "anywhere"}`;
  return { name, spec, scheduleRule, scheduleText: describeRule(scheduleRule, ctx.tz), timezone: ctx.tz, matchingRules: matchingRules(spec), paidServices: paidText(ctx, spec), nextRunAt: nextOccurrence(scheduleRule, ctx.tz, ctx.clock.now()) };
}
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function matchingRules(spec: WatchSpec): string[] {
  const r: string[] = [];
  if (spec.roleTerms.length) r.push(`Title or description mentions ${spec.roleTerms.map((x) => `“${x}”`).join(" or ")}`);
  if (spec.keywords.length) r.push(`Mentions ${spec.keywords.map((x) => `“${x}”`).join(" and ")}`);
  if (spec.geography.states.length) r.push(`Located in ${spec.geography.states.map((s) => STATE_NAMES[s] ?? s).join(", ")}`);
  if (spec.exclude.length) r.push(`Excludes ${spec.exclude.join(", ")}`);
  r.push(spec.threshold === "new_only" ? "Alert on new listings only" : spec.threshold === "deadline_changes" ? "Alert only when a deadline changes" : "Alert on new listings, changed deadlines and removals (after 2 consecutive misses)");
  return r;
}
function paidText(ctx: Ctx, spec: WatchSpec) {
  if (ctx.mode === "demo") return "None — the demo uses scripted fictional sources.";
  const searches = spec.sources.includes("search") ? 4 : 0;
  return searches ? `About ${searches} web searches + 1 model call per run via your Anthropic key (counted against the scheduled budget).` : "None — reads public pages directly.";
}

// ---------------- Persistence ----------------
export interface WatchRow {
  id: string;
  name: string;
  spec: WatchSpec;
  schedule_rule: string;
  timezone: string;
  status: "draft" | "active" | "paused";
  spec_version: number;
  next_run_at: string | null;
  last_attempt_at: string | null;
  last_success_at: string | null;
  last_error: string | null;
  created_at: string;
}
const hydrate = (r: Record<string, unknown>): WatchRow => ({ ...(r as unknown as WatchRow), spec: WatchSpec.parse(parseJson(r.spec, {})) });

export function saveWatch(ctx: Ctx, p: { name: string; spec: WatchSpec; scheduleRule: string; enable: boolean }) {
  parseWeeklyRule(p.scheduleRule);
  const id = newId("wch");
  const now = nowIso(ctx);
  run(ctx.db, "INSERT INTO watches (id, user_id, name, spec, schedule_rule, timezone, status, next_run_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
    id, ctx.userId, p.name.slice(0, 120), JSON.stringify(WatchSpec.parse(p.spec)), p.scheduleRule, ctx.tz, p.enable ? "active" : "draft", p.enable ? nextOccurrence(p.scheduleRule, ctx.tz, ctx.clock.now()) : null, now, now);
  logActivity(ctx, { kind: "watch", summary: `${p.enable ? "Enabled" : "Saved"} watch “${p.name}”. This authorizes scheduled checks and in-app/email alerts only.`, status: "completed", refKind: "watch", refId: id });
  return getWatch(ctx, id)!;
}
export function getWatch(ctx: Ctx, id: string) {
  const r = one<Record<string, unknown>>(ctx.db, "SELECT * FROM watches WHERE id = ? AND user_id = ?", id, ctx.userId);
  return r ? hydrate(r) : undefined;
}
export const listWatches = (ctx: Ctx) => all<Record<string, unknown>>(ctx.db, "SELECT * FROM watches WHERE user_id = ? ORDER BY created_at DESC", ctx.userId).map(hydrate);

export function setWatchStatus(ctx: Ctx, id: string, status: "active" | "paused") {
  const w = getWatch(ctx, id);
  if (!w) throw new Error("Watch not found");
  run(ctx.db, "UPDATE watches SET status = ?, next_run_at = ?, updated_at = ? WHERE id = ? AND user_id = ?", status, status === "active" ? nextOccurrence(w.schedule_rule, w.timezone, ctx.clock.now()) : null, nowIso(ctx), id, ctx.userId);
  logActivity(ctx, { kind: "watch", summary: `${status === "active" ? "Resumed" : "Paused"} watch “${w.name}”`, status: "completed", refKind: "watch", refId: id });
}

/** Editing bumps spec_version; the next run re-baselines new matches without alerting (unless asked). */
export function editWatch(ctx: Ctx, id: string, patch: { name?: string; spec?: Partial<WatchSpec>; scheduleRule?: string }) {
  const w = getWatch(ctx, id);
  if (!w) throw new Error("Watch not found");
  const spec = WatchSpec.parse({ ...w.spec, ...(patch.spec ?? {}), geography: { ...w.spec.geography, ...(patch.spec?.geography ?? {}) } });
  const rule = patch.scheduleRule ?? w.schedule_rule;
  parseWeeklyRule(rule);
  const scopeChanged = JSON.stringify(spec) !== JSON.stringify(w.spec);
  run(ctx.db, "UPDATE watches SET name = ?, spec = ?, schedule_rule = ?, spec_version = spec_version + ?, next_run_at = CASE WHEN status = 'active' THEN ? ELSE next_run_at END, updated_at = ? WHERE id = ? AND user_id = ?",
    patch.name ?? w.name, JSON.stringify(spec), rule, scopeChanged ? 1 : 0, nextOccurrence(rule, w.timezone, ctx.clock.now()), nowIso(ctx), id, ctx.userId);
  logActivity(ctx, { kind: "watch", summary: `Edited watch “${w.name}”${scopeChanged ? " (scope changed — existing matches will be added quietly)" : ""}`, status: "completed", refKind: "watch", refId: id });
  return getWatch(ctx, id)!;
}
export function deleteWatch(ctx: Ctx, id: string) {
  const w = getWatch(ctx, id);
  if (!w) throw new Error("Watch not found");
  run(ctx.db, "DELETE FROM watches WHERE id = ? AND user_id = ?", id, ctx.userId);
  run(ctx.db, "DELETE FROM jobs WHERE subject_id = ? AND user_id = ? AND status = 'queued'", id, ctx.userId);
  logActivity(ctx, { kind: "watch", summary: `Deleted watch “${w.name}”`, status: "completed" });
}

// ---------------- Matching & normalization ----------------
export function canonicalUrl(u: string): string {
  try {
    const x = new URL(u);
    x.hash = "";
    for (const k of [...x.searchParams.keys()]) if (/^utm_|^ref$|^source$|^fbclid$|^gclid$/i.test(k)) x.searchParams.delete(k);
    x.hostname = x.hostname.replace(/^www\./, "");
    return x.toString().replace(/\/$/, "");
  } catch {
    return u;
  }
}
const norm = (s?: string) => (s ?? "").toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, " ").trim();
export const listingKey = (l: RawListing) => stableId("lst", norm(l.organization), norm(l.title), norm(l.location?.split(",")[0]));

export function matchListing(spec: WatchSpec, l: RawListing): { ok: boolean; reasons: string[] } {
  const hay = `${l.title} ${l.description ?? ""}`.toLowerCase();
  const reasons: string[] = [];
  if (spec.roleTerms.length) {
    const hit = spec.roleTerms.find((r) => hay.includes(r.toLowerCase()));
    if (!hit) return { ok: false, reasons };
    reasons.push(`Mentions “${hit}”`);
  }
  for (const k of spec.keywords) {
    if (!hay.includes(k.toLowerCase())) return { ok: false, reasons };
    reasons.push(`Mentions “${k}”`);
  }
  if (spec.exclude.some((x) => hay.includes(x.toLowerCase()))) return { ok: false, reasons };
  if (spec.geography.states.length) {
    const loc = l.location ?? "";
    const st = spec.geography.states.find((s) => new RegExp(`\\b${s}\\b`).test(loc) || loc.toLowerCase().includes((STATE_NAMES[s] ?? "@@").toLowerCase()));
    if (!st) return { ok: false, reasons };
    reasons.push(`Location ${loc} is in ${STATE_NAMES[st] ?? st}`);
  }
  return { ok: true, reasons };
}

// ---------------- Runs ----------------
export interface RunOutcome {
  runId: string;
  status: "succeeded" | "partial" | "failed";
  alreadyRan: boolean;
  summary: string;
  changes: { type: string; title: string; organization?: string; location?: string; description?: string; old?: string | null; new?: string | null; url?: string; reasons?: string[] }[];
  notificationsCreated: number;
  sourcesOk: number;
  sourcesFailed: number;
}

/**
 * Compare a fresh observation with the last known state.
 * Invariants: an unreachable source never removes listings; a listing must be missing in 2 consecutive
 * runs from a reachable source before it is reported removed; same org+title+city = one listing.
 */
export async function runWatch(ctx: Ctx, watchId: string, opts: { trigger: "schedule" | "manual" | "baseline"; scheduledFor?: string; signal?: AbortSignal }): Promise<RunOutcome> {
  const w = getWatch(ctx, watchId);
  if (!w) throw new Error("Watch not found");
  const scheduledFor = opts.scheduledFor ?? nowIso(ctx);
  const runId = stableId("run", w.id, opts.trigger, scheduledFor);
  const existing = one<{ status: string; summary: string; sources_ok: number; sources_failed: number }>(ctx.db, "SELECT status, summary, sources_ok, sources_failed FROM watch_runs WHERE id = ?", runId);
  if (existing && existing.status !== "running") {
    return { runId, status: existing.status as RunOutcome["status"], alreadyRan: true, summary: existing.summary, changes: [], notificationsCreated: 0, sourcesOk: existing.sources_ok, sourcesFailed: existing.sources_failed };
  }
  const startedAt = nowIso(ctx);
  // A 'running' row means a previous worker crashed mid-run: discard its partial observations and redo.
  tx(ctx.db, () => {
    run(ctx.db, "DELETE FROM watch_observations WHERE run_id = ?", runId);
    run(ctx.db, "INSERT OR REPLACE INTO watch_runs (id, watch_id, user_id, scheduled_for, trigger, status, spec_version, started_at) VALUES (?,?,?,?,?, 'running', ?, ?)", runId, w.id, ctx.userId, scheduledFor, opts.trigger, w.spec_version, startedAt);
    run(ctx.db, "UPDATE watches SET last_attempt_at = ? WHERE id = ?", startedAt, w.id);
  });

  const prior = all<{ status: string; spec_version: number }>(ctx.db, "SELECT status, spec_version FROM watch_runs WHERE watch_id = ? AND id <> ? AND status IN ('succeeded','partial') ORDER BY started_at", w.id, runId);
  const priorFinished = Number(one<{ c: number }>(ctx.db, "SELECT COUNT(*) c FROM watch_runs WHERE watch_id = ? AND id <> ? AND status <> 'running'", w.id, runId)?.c ?? 0);
  const isBaseline = prior.length === 0 || opts.trigger === "baseline";
  const rebaseline = !isBaseline && prior[prior.length - 1].spec_version !== w.spec_version && !w.spec.alertOnExistingAfterEdit;

  const usesSearch = w.spec.sources.includes("search") && ctx.providers.listings?.live;
  if (usesSearch && reserveBudget(ctx, "search", 4) === 0) {
    return finishFailed(ctx, w, runId, "Scheduled search budget reached for today; nothing was checked. Previous listings are unchanged.");
  }
  if (!ctx.providers.listings) return finishFailed(ctx, w, runId, "No listing source is configured.");

  let results;
  try {
    results = await ctx.providers.listings.fetch({ query: w.spec.query, geography: w.spec.geography.states, sources: w.spec.sources }, opts.signal, { priorRuns: priorFinished });
  } catch (e) {
    return finishFailed(ctx, w, runId, `Sources unreachable (${(e as Error).message}). Previous listings are unchanged.`);
  }
  const okSources = new Set(results.filter((r) => r.ok).map((r) => r.sourceId));
  const failedSources = results.filter((r) => !r.ok);
  if (okSources.size === 0) {
    return finishFailed(ctx, w, runId, `All ${results.length} sources were unreachable (${failedSources.map((f) => `${f.sourceLabel}: ${f.error}`).join("; ")}). Previous listings are unchanged.`, results.length);
  }

  // Normalize, filter, dedupe within this run.
  const seen = new Map<string, { l: RawListing; urls: Set<string>; sourceId: string; reasons: string[] }>();
  for (const r of results.filter((x) => x.ok)) {
    for (const l of r.listings) {
      const m = matchListing(w.spec, l);
      if (!m.ok) continue;
      const key = listingKey(l);
      const url = canonicalUrl(l.url);
      const cur = seen.get(key);
      if (cur) {
        cur.urls.add(url);
        if (!cur.l.deadline && l.deadline) cur.l.deadline = l.deadline;
      } else seen.set(key, { l: { ...l, url }, urls: new Set([url]), sourceId: r.sourceId, reasons: m.reasons });
    }
  }

  const known = all<{ listing_key: string; title: string; organization: string; deadline: string | null; source_id: string; alt_urls: string; url: string; state: string; missed_runs: number }>(ctx.db, "SELECT * FROM watch_listings WHERE watch_id = ?", w.id);
  const knownMap = new Map(known.map((k) => [k.listing_key, k]));
  const changes: RunOutcome["changes"] = [];
  const now = nowIso(ctx);
  let created = 0;
  const obs = (key: string, type: string, old: string | null, nw: string | null, url: string | undefined, detail: string) =>
    run(ctx.db, "INSERT OR IGNORE INTO watch_observations (id, run_id, watch_id, user_id, listing_key, change_type, old_value, new_value, source_url, detail, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      stableId("obs", runId, key, type), runId, w.id, ctx.userId, key, type, old, nw, url, detail, now);

  const status: RunOutcome["status"] = failedSources.length ? "partial" : "succeeded";
  let summary = "";
  tx(ctx.db, () => {
    for (const [key, s] of seen) {
      const k = knownMap.get(key);
      const urls = JSON.stringify([...s.urls]);
      if (!k) {
        run(ctx.db, "INSERT INTO watch_listings (watch_id, user_id, listing_key, title, organization, location, description, url, alt_urls, source_id, deadline, published_at, first_seen_at, last_seen_at, state, match_reasons) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'active', ?)",
          w.id, ctx.userId, key, s.l.title, s.l.organization, s.l.location, s.l.description, s.l.url, urls, s.sourceId, s.l.deadline, s.l.publishedAt, now, now, JSON.stringify(s.reasons));
        if (isBaseline || rebaseline) obs(key, "baseline", null, s.l.deadline ?? null, s.l.url, rebaseline ? "Added quietly after the watch was broadened" : "Baseline");
        else {
          obs(key, "new", null, s.l.deadline ?? null, s.l.url, s.reasons.join("; "));
          changes.push({ type: "new", title: s.l.title, organization: s.l.organization, location: s.l.location, description: s.l.description, new: s.l.deadline ?? null, url: s.l.url, reasons: s.reasons });
        }
        continue;
      }
      if (k.state === "removed") {
        obs(key, "repost", null, s.l.deadline ?? null, s.l.url, "Listed again after removal");
        changes.push({ type: "repost", title: s.l.title, organization: s.l.organization, new: s.l.deadline ?? null, url: s.l.url, reasons: s.reasons });
      } else if (s.l.deadline && k.deadline !== s.l.deadline) {
        obs(key, "deadline_changed", k.deadline, s.l.deadline, s.l.url, `Deadline changed`);
        changes.push({ type: "deadline_changed", title: s.l.title, organization: s.l.organization, old: k.deadline, new: s.l.deadline, url: s.l.url, reasons: s.reasons });
      } else obs(key, "unchanged", k.deadline, s.l.deadline ?? k.deadline, s.l.url, "");
      run(ctx.db, "UPDATE watch_listings SET deadline = COALESCE(?, deadline), description = COALESCE(?, description), url = ?, alt_urls = ?, last_seen_at = ?, missed_runs = 0, state = 'active', match_reasons = ? WHERE watch_id = ? AND listing_key = ?",
        s.l.deadline, s.l.description, k.url, JSON.stringify([...new Set([...parseJson<string[]>(k.alt_urls, []), ...s.urls])]), now, JSON.stringify(s.reasons), w.id, key);
    }
    // Listings not seen: only count a miss if their source was reachable this run.
    for (const k of known) {
      if (seen.has(k.listing_key) || k.state === "removed") continue;
      if (!okSources.has(k.source_id)) continue;
      const missed = k.missed_runs + 1;
      if (missed >= 2) {
        run(ctx.db, "UPDATE watch_listings SET missed_runs = ?, state = 'removed' WHERE watch_id = ? AND listing_key = ?", missed, w.id, k.listing_key);
        obs(k.listing_key, "removed", k.deadline, null, k.url, `Not found in ${missed} consecutive checks`);
        changes.push({ type: "removed", title: k.title, organization: k.organization, old: k.deadline, url: k.url });
      } else {
        run(ctx.db, "UPDATE watch_listings SET missed_runs = ?, state = 'missing' WHERE watch_id = ? AND listing_key = ?", missed, w.id, k.listing_key);
      }
    }
    // Threshold filter -> notifications (one per change; deduped by key so retries never duplicate).
    const alertable = changes.filter((c) => w.spec.threshold === "new_or_changed" || (w.spec.threshold === "new_only" && (c.type === "new" || c.type === "repost")) || (w.spec.threshold === "deadline_changes" && c.type === "deadline_changed"));
    for (const c of alertable) {
      const title =
        c.type === "deadline_changed" ? `Deadline moved: ${c.organization} — ${c.title}` : c.type === "new" ? `New match: ${c.organization} — ${c.title}` : c.type === "removed" ? `No longer listed: ${c.organization} — ${c.title}` : `Relisted: ${c.organization} — ${c.title}`;
      const body =
        c.type === "deadline_changed"
          ? `Deadline changed from ${c.old ?? "unlisted"} to ${c.new}. Source: ${c.url}`
          : c.type === "new"
            ? `${c.reasons?.join("; ")}. Deadline: ${c.new ?? "unlisted"}.${fitLine(ctx, c)} ${c.url}`
            : c.type === "removed"
              ? `Not found in 2 consecutive successful checks. Last known deadline: ${c.old ?? "unlisted"}. ${c.url}`
              : `Listed again. ${c.url}`;
      const r = enqueueNotification(ctx, { dedupeKey: `watch:${w.id}:${listingKeyFor(c)}:${c.type}:${c.new ?? ""}`, kind: "watch_change", title, body, link: `/watchlist?watch=${w.id}`, payload: { watchId: w.id, runId, change: c } });
      if (r.created) created++;
    }
    const base = isBaseline ? `Baseline: ${seen.size} matching listing${seen.size === 1 ? "" : "s"} recorded (no alerts).` : rebaseline ? `Re-baselined after edit: ${[...seen.keys()].filter((k) => !knownMap.has(k)).length} newly in-scope listings added quietly.` : alertable.length ? `${alertable.length} change${alertable.length === 1 ? "" : "s"}: ${summarizeChanges(alertable)}.` : "No changes.";
    summary = `${base}${failedSources.length ? ` ${failedSources.length} source${failedSources.length === 1 ? "" : "s"} unreachable (${failedSources.map((f) => f.sourceLabel).join(", ")}); their listings were kept as-is.` : ""}`;
    run(ctx.db, "UPDATE watch_runs SET status = ?, finished_at = ?, sources_ok = ?, sources_failed = ?, summary = ? WHERE id = ?", status, nowIso(ctx), okSources.size, failedSources.length, summary, runId);
    run(ctx.db, "UPDATE watches SET last_success_at = ?, last_error = ?, next_run_at = CASE WHEN status = 'active' THEN ? ELSE next_run_at END WHERE id = ?",
      nowIso(ctx), failedSources.length ? summary : null, nextOccurrence(w.schedule_rule, w.timezone, ctx.clock.now()), w.id);
  });
  logActivity(ctx, { kind: "watch_run", summary: `Watch “${w.name}”: ${summary}`, status, refKind: "watch", refId: w.id });
  return { runId, status, alreadyRan: false, summary, changes, notificationsCreated: created, sourcesOk: okSources.size, sourcesFailed: failedSources.length };
}
const listingKeyFor = (c: { title: string; organization?: string }) => stableId("lk", norm(c.organization), norm(c.title));
function summarizeChanges(c: RunOutcome["changes"]) {
  const n = (t: string) => c.filter((x) => x.type === t).length;
  return [n("new") && `${n("new")} new`, n("deadline_changed") && `${n("deadline_changed")} deadline change${n("deadline_changed") > 1 ? "s" : ""}`, n("removed") && `${n("removed")} removed`, n("repost") && `${n("repost")} relisted`].filter(Boolean).join(", ");
}

function finishFailed(ctx: Ctx, w: WatchRow, runId: string, error: string, failed = 0): RunOutcome {
  tx(ctx.db, () => {
    run(ctx.db, "UPDATE watch_runs SET status = 'failed', finished_at = ?, error = ?, summary = ?, sources_failed = ? WHERE id = ?", nowIso(ctx), error, error, failed, runId);
    run(ctx.db, "UPDATE watches SET last_error = ?, next_run_at = CASE WHEN status = 'active' THEN ? ELSE next_run_at END WHERE id = ?", error, nextOccurrence(w.schedule_rule, w.timezone, ctx.clock.now()), w.id);
  });
  logActivity(ctx, { kind: "watch_run", summary: `Watch “${w.name}” failed: ${error}`, status: "failed", refKind: "watch", refId: w.id });
  return { runId, status: "failed", alreadyRan: false, summary: error, changes: [], notificationsCreated: 0, sourcesOk: 0, sourcesFailed: failed };
}

export function watchHistory(ctx: Ctx, watchId: string) {
  const runs = all<Record<string, unknown>>(ctx.db, "SELECT * FROM watch_runs WHERE watch_id = ? AND user_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 30", watchId, ctx.userId);
  return runs.map((r) => ({ ...r, observations: all(ctx.db, "SELECT o.*, l.title, l.organization FROM watch_observations o LEFT JOIN watch_listings l ON l.watch_id = o.watch_id AND l.listing_key = o.listing_key WHERE o.run_id = ? AND o.change_type <> 'unchanged'", r.id as string) }));
}
export function watchListings(ctx: Ctx, watchId: string): (Record<string, unknown> & { listing_key: string; alt_urls: string[]; match_reasons: string[] })[] {
  return all<Record<string, unknown>>(ctx.db, "SELECT * FROM watch_listings WHERE watch_id = ? AND user_id = ? ORDER BY state, deadline", watchId, ctx.userId).map((l) => ({ ...l, listing_key: String(l.listing_key), alt_urls: parseJson<string[]>(l.alt_urls, []), match_reasons: parseJson<string[]>(l.match_reasons, []) }));
}
