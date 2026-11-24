import { all, one, run, tx } from "@/lib/db";
import { newId } from "@/lib/ids";
import { nowIso, type Ctx } from "@/server/context";
import { isProviderError } from "@/server/providers/types";
import { logActivity, refundBudget, reserveBudget } from "./core";

export interface ReportClaim {
  text: string;
  sourceIds: string[];
}
export interface SourceRow {
  id: string;
  publisher: string | null;
  title: string;
  url: string;
  published_at: string | null;
  retrieved_at: string;
  excerpt: string | null;
  is_official: number;
}
export interface RevisionView {
  id: string;
  reportId: string;
  question: string;
  depth: "quick" | "detailed";
  revision: number;
  status: "complete" | "partial" | "failed";
  claims: ReportClaim[];
  unanswered: string[];
  gapNote: string | null;
  changeSummary: string | null;
  provider: string;
  live: boolean;
  createdAt: string;
  sources: SourceRow[];
}

/**
 * Runs research through the configured provider, under the daily search budget.
 * Saves a dated revision with its sources; re-running a report produces revision N+1 and a change summary.
 */
export async function runResearch(ctx: Ctx, args: { question: string; depth: "quick" | "detailed"; reportId?: string; signal?: AbortSignal }): Promise<RevisionView> {
  const provider = ctx.providers.research;
  const now = nowIso(ctx);
  let reportId = args.reportId;
  if (reportId) {
    const r = one<{ question: string; depth: string }>(ctx.db, "SELECT question, depth FROM research_reports WHERE id = ? AND user_id = ?", reportId, ctx.userId);
    if (!r) throw new Error("Report not found");
    args = { ...args, question: r.question, depth: r.depth as "quick" | "detailed" };
  } else {
    reportId = newId("rpt");
    run(ctx.db, "INSERT INTO research_reports (id, user_id, question, depth, created_at, updated_at) VALUES (?,?,?,?,?,?)", reportId, ctx.userId, args.question.slice(0, 500), args.depth, now, now);
  }
  const planned = args.depth === "detailed" ? 6 : 2;
  let result;
  let gap: string | undefined;
  if (!provider) {
    result = { claims: [], sources: [], unanswered: [args.question], partial: true, searchesUsed: 0 };
    gap = "Live search isn't configured (set ANTHROPIC_API_KEY). Nothing was verified.";
  } else {
    const granted = reserveBudget(ctx, "search", planned);
    if (granted === 0) {
      result = { claims: [], sources: [], unanswered: [args.question], partial: true, searchesUsed: 0 };
      gap = "Today's search budget is used up, so nothing new was checked. It resets at midnight in your timezone.";
    } else {
      try {
        result = await provider.research(args.question, { depth: args.depth, maxSearches: granted, signal: args.signal });
        refundBudget(ctx, "search", granted - result.searchesUsed);
        gap = result.gapNote ?? (granted < planned ? `Search budget allowed ${granted} of ${planned} planned searches.` : undefined);
      } catch (e) {
        refundBudget(ctx, "search", granted);
        result = { claims: [], sources: [], unanswered: [args.question], partial: true, searchesUsed: 0 };
        gap = isProviderError(e) && e.code === "timeout" ? "The search provider timed out. Nothing was verified; try again." : `Search failed: ${(e as Error).message}`;
      }
    }
  }
  const prev = latestRevision(ctx, reportId);
  const revision = (prev?.revision ?? 0) + 1;
  const revId = newId("rev");
  const status = result.claims.length === 0 ? "failed" : result.partial ? "partial" : "complete";
  const urlToId = new Map<string, string>();
  tx(ctx.db, () => {
    for (const s of result.sources) urlToId.set(s.url, newId("src"));
    const claims: ReportClaim[] = result.claims.map((c) => ({ text: c.text, sourceIds: c.sourceUrls.map((u) => urlToId.get(u)!).filter(Boolean) })).filter((c) => c.sourceIds.length > 0);
    const summary = prev ? summarizeChange(prev, result.sources.map((s) => s.url), claims.map((c) => c.text)) : null;
    run(ctx.db, "INSERT INTO research_revisions (id, report_id, user_id, revision, status, answer, unanswered, gap_note, change_summary, provider, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      revId, reportId, ctx.userId, revision, status, JSON.stringify(claims), JSON.stringify(result.unanswered), gap ?? null, summary, provider?.id ?? "none", now);
    for (const s of result.sources) {
      run(ctx.db, "INSERT INTO research_sources (id, revision_id, user_id, publisher, title, url, published_at, retrieved_at, excerpt, is_official) VALUES (?,?,?,?,?,?,?,?,?,?)",
        urlToId.get(s.url)!, revId, ctx.userId, s.publisher, s.title, s.url, s.publishedAt, now, s.excerpt, s.isOfficial ? 1 : 0);
    }
    run(ctx.db, "UPDATE research_reports SET updated_at = ? WHERE id = ?", now, reportId);
  });
  logActivity(ctx, { kind: "research", summary: `${prev ? "Re-ran" : "Researched"} “${args.question.slice(0, 80)}” (revision ${revision}, ${status})`, status, refKind: "report", refId: reportId });
  return getRevision(ctx, revId)!;
}

function summarizeChange(prev: RevisionView, urls: string[], claims: string[]): string {
  const prevUrls = new Set(prev.sources.map((s) => s.url));
  const added = urls.filter((u) => !prevUrls.has(u));
  const removed = [...prevUrls].filter((u) => !urls.includes(u));
  const prevClaims = new Set(prev.claims.map((c) => c.text));
  const newClaims = claims.filter((c) => !prevClaims.has(c));
  const droppedClaims = prev.claims.filter((c) => !claims.includes(c.text));
  if (!added.length && !removed.length && !newClaims.length && !droppedClaims.length) return `No changes since revision ${prev.revision} (${prev.createdAt.slice(0, 10)}).`;
  const parts = [] as string[];
  if (newClaims.length) parts.push(`${newClaims.length} new or changed finding${newClaims.length === 1 ? "" : "s"}`);
  if (droppedClaims.length) parts.push(`${droppedClaims.length} earlier finding${droppedClaims.length === 1 ? "" : "s"} no longer supported`);
  if (added.length) parts.push(`${added.length} new source${added.length === 1 ? "" : "s"}`);
  if (removed.length) parts.push(`${removed.length} source${removed.length === 1 ? "" : "s"} no longer cited`);
  return `Since revision ${prev.revision} (${prev.createdAt.slice(0, 10)}): ${parts.join(", ")}.`;
}

export function getRevision(ctx: Ctx, revId: string): RevisionView | undefined {
  const r = one<Record<string, string | number>>(ctx.db, "SELECT v.*, r.question, r.depth FROM research_revisions v JOIN research_reports r ON r.id = v.report_id WHERE v.id = ? AND v.user_id = ?", revId, ctx.userId);
  if (!r) return undefined;
  return {
    id: String(r.id),
    reportId: String(r.report_id),
    question: String(r.question),
    depth: r.depth as "quick" | "detailed",
    revision: Number(r.revision),
    status: r.status as RevisionView["status"],
    claims: JSON.parse(String(r.answer)),
    unanswered: JSON.parse(String(r.unanswered)),
    gapNote: (r.gap_note as string) ?? null,
    changeSummary: (r.change_summary as string) ?? null,
    provider: String(r.provider),
    live: !String(r.provider).startsWith("fixture"),
    createdAt: String(r.created_at),
    sources: all<SourceRow>(ctx.db, "SELECT * FROM research_sources WHERE revision_id = ? AND user_id = ?", revId, ctx.userId),
  };
}
export function latestRevision(ctx: Ctx, reportId: string) {
  const r = one<{ id: string }>(ctx.db, "SELECT id FROM research_revisions WHERE report_id = ? AND user_id = ? ORDER BY revision DESC LIMIT 1", reportId, ctx.userId);
  return r ? getRevision(ctx, r.id) : undefined;
}
export function listReports(ctx: Ctx) {
  return all<{ id: string; question: string; depth: string; updated_at: string; revisions: number; status: string }>(
    ctx.db,
    "SELECT r.id, r.question, r.depth, r.updated_at, (SELECT COUNT(*) FROM research_revisions v WHERE v.report_id = r.id) AS revisions, (SELECT status FROM research_revisions v WHERE v.report_id = r.id ORDER BY revision DESC LIMIT 1) AS status FROM research_reports r WHERE r.user_id = ? ORDER BY r.updated_at DESC",
    ctx.userId,
  );
}
export const listRevisions = (ctx: Ctx, reportId: string) =>
  all<{ id: string; revision: number; status: string; created_at: string; change_summary: string | null }>(ctx.db, "SELECT id, revision, status, created_at, change_summary FROM research_revisions WHERE report_id = ? AND user_id = ? ORDER BY revision DESC", reportId, ctx.userId);
export const getSource = (ctx: Ctx, id: string) =>
  one<SourceRow & { revision_id: string }>(ctx.db, "SELECT * FROM research_sources WHERE id = ? AND user_id = ?", id, ctx.userId);
export function deleteReport(ctx: Ctx, id: string) {
  run(ctx.db, "DELETE FROM research_reports WHERE id = ? AND user_id = ?", id, ctx.userId);
}
