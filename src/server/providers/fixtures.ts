import type { ListingProvider, ListingSourceResult, RawListing, ResearchProvider, ResearchResult } from "./types";

/**
 * Deterministic fixture data. Every organization, person and URL here is FICTIONAL
 * (".example" domains are reserved and never resolve). Used by the public demo and tests.
 */

// ---------- Watch listing snapshots (advance one step per successful run) ----------
const A = (deadline: string, url = "https://jobs.coastalstate.example/athletics/ga-womens-tennis"): RawListing => ({
  url,
  title: "Graduate Assistant Coach, Women's Tennis",
  organization: "Coastal State University",
  location: "Wilmington, NC",
  deadline,
  publishedAt: "2026-04-02",
  description: "Graduate assistantship with tuition waiver and $14,000 stipend. Assist with practice planning, recruiting and travel. Must be admitted to a graduate program.",
});
const B = (url = "https://careers.piedmontcollege.example/ga-tennis"): RawListing => ({
  url,
  title: "Graduate Assistant - Men's & Women's Tennis",
  organization: "Piedmont College",
  location: "Greenville, SC",
  deadline: "2026-05-01",
  publishedAt: "2026-03-28",
  description: "Two-year graduate assistant role supporting both tennis programs. Tuition remission. Duties include video analysis and camp operations.",
});
const C: RawListing = {
  url: "https://hr.blueridge.example/postings/4471",
  title: "Graduate Assistant, Tennis Operations",
  organization: "Blue Ridge University",
  location: "Boone, NC",
  publishedAt: "2026-03-15",
  description: "Part-time graduate assistant for tennis operations. Benefits not listed. Duties: scheduling, equipment, academic monitoring.",
};
const D: RawListing = {
  url: "https://tidewater.example/jobs/athletics/ga-tennis-2026",
  title: "Graduate Assistant Tennis Coach",
  organization: "Tidewater University",
  location: "Norfolk, VA",
  deadline: "2026-05-08",
  publishedAt: "2026-04-16",
  description: "Graduate assistant coach. Full tuition and a $12,500 stipend. On-court coaching, scouting, and community clinics.",
};
const OFFTOPIC: RawListing = {
  url: "https://jobs.coastalstate.example/athletics/ga-golf",
  title: "Graduate Assistant Coach, Golf",
  organization: "Coastal State University",
  location: "Wilmington, NC",
  deadline: "2026-04-30",
  description: "Golf program graduate assistant.",
};

type Snap = { board: RawListing[] | null; conf: RawListing[] | null };
export const LISTING_SNAPSHOTS: Snap[] = [
  // 0 baseline
  { board: [A("2026-04-24"), B(), C, OFFTOPIC], conf: [B("https://conference-jobs.example/listing/ga-tennis-piedmont")] },
  // 1 deadline moved for A; D is new; B reposted with tracking params (duplicate)
  {
    board: [A("2026-04-20"), B("https://careers.piedmontcollege.example/ga-tennis?utm_source=feed&ref=repost"), C, D, OFFTOPIC],
    conf: [B("https://conference-jobs.example/listing/ga-tennis-piedmont"), D],
  },
  // 2 unchanged, conference board temporarily inaccessible
  { board: [A("2026-04-20"), B(), C, D, OFFTOPIC], conf: null },
  // 3 C missing once (kept as "missing", no alert)
  { board: [A("2026-04-20"), B(), D, OFFTOPIC], conf: [B("https://conference-jobs.example/listing/ga-tennis-piedmont"), D] },
  // 4 C missing twice -> removed
  { board: [A("2026-04-20"), B(), D, OFFTOPIC], conf: [B("https://conference-jobs.example/listing/ga-tennis-piedmont"), D] },
  // 5 total network failure
  { board: null, conf: null },
];

export function fixtureListingProvider(stepFor: (meta?: { priorRuns: number }) => number = (m) => m?.priorRuns ?? 0): ListingProvider {
  return {
    id: "fixture_listings",
    live: false,
    async fetch(_spec, _signal, meta) {
      const snap = LISTING_SNAPSHOTS[Math.min(stepFor(meta), LISTING_SNAPSHOTS.length - 1)];
      const out: ListingSourceResult[] = [
        { sourceId: "board", sourceLabel: "Coastal & Carolinas Athletics Jobs (fictional)", ok: !!snap.board, listings: snap.board ?? [], error: snap.board ? undefined : "Connection timed out" },
        { sourceId: "conf", sourceLabel: "Conference Job Board (fictional)", ok: !!snap.conf, listings: snap.conf ?? [], error: snap.conf ? undefined : "HTTP 503 from source" },
      ];
      return out;
    },
  };
}

// ---------- Research fixtures ----------
const RETRIEVED = "2026-04-17T11:52:00.000Z";
export const RESEARCH_FIXTURES: { match: RegExp; result: ResearchResult }[] = [
  {
    match: /stipend|graduate assistant|GA (role|coach)|tennis (coach|role)/i,
    result: {
      claims: [
        { text: "Coastal State University's women's tennis graduate assistantship lists a $14,000 stipend plus a tuition waiver.", sourceUrls: ["https://jobs.coastalstate.example/athletics/ga-womens-tennis"] },
        { text: "Its application deadline was moved from April 24 to April 20, 2026.", sourceUrls: ["https://jobs.coastalstate.example/athletics/ga-womens-tennis"] },
        { text: "Tidewater University lists a $12,500 stipend with full tuition for its graduate assistant tennis coach.", sourceUrls: ["https://tidewater.example/jobs/athletics/ga-tennis-2026"] },
        {
          text: "A regional coaches' association survey reports graduate assistant tennis stipends commonly between $9,000 and $15,000 a year; the survey is older than the listings and may be out of date.",
          sourceUrls: ["https://coachesassoc.example/reports/ga-compensation-2025"],
        },
      ],
      sources: [
        { url: "https://jobs.coastalstate.example/athletics/ga-womens-tennis", title: "Graduate Assistant Coach, Women's Tennis", publisher: "Coastal State University (fictional)", publishedAt: "2026-04-02", isOfficial: true, excerpt: "Graduate assistantship with tuition waiver and $14,000 stipend. Applications due April 20, 2026 (updated)." },
        { url: "https://tidewater.example/jobs/athletics/ga-tennis-2026", title: "Graduate Assistant Tennis Coach", publisher: "Tidewater University (fictional)", publishedAt: "2026-04-16", isOfficial: true, excerpt: "Full tuition and a $12,500 stipend." },
        { url: "https://coachesassoc.example/reports/ga-compensation-2025", title: "2025 Graduate Assistant Compensation Survey", publisher: "Regional Coaches Association (fictional)", publishedAt: "2025-09-10", isOfficial: false, excerpt: "Median stipend reported by respondents: $11,800; range $9,000–$15,000." },
      ],
      unanswered: ["Whether Piedmont College's role includes a stipend (its posting lists tuition remission only)."],
      partial: false,
      searchesUsed: 3,
    },
  },
  {
    match: /break.?even|clinic pricing|court fee/i,
    result: {
      claims: [{ text: "The city's public courts charge $8 per court-hour for organized clinics.", sourceUrls: ["https://parks.cityofriverbend.example/tennis/fees"] }],
      sources: [{ url: "https://parks.cityofriverbend.example/tennis/fees", title: "Tennis court reservations and fees", publisher: "City of Riverbend Parks (fictional)", publishedAt: "2026-01-05", isOfficial: true, excerpt: "Organized clinics: $8 per court-hour." }],
      unanswered: [],
      partial: false,
      searchesUsed: 1,
    },
  },
];

export function fixtureResearchProvider(opts: { failAfter?: number } = {}): ResearchProvider {
  return {
    id: "fixture_research",
    live: false,
    async research(question, { maxSearches }) {
      const hit = RESEARCH_FIXTURES.find((f) => f.match.test(question));
      if (!hit) {
        return { claims: [], sources: [], unanswered: [question], partial: true, gapNote: "The demo only has scripted sources for a few topics (try “graduate assistant tennis stipends”).", searchesUsed: 1 };
      }
      const limit = Math.min(maxSearches, opts.failAfter ?? Infinity);
      if (limit < hit.result.searchesUsed) {
        // Budget cut: keep only what the permitted searches verified.
        const allowed = new Set(hit.result.sources.slice(0, Math.max(limit, 0)).map((s) => s.url));
        return {
          claims: hit.result.claims.filter((c) => c.sourceUrls.every((u) => allowed.has(u))),
          sources: hit.result.sources.filter((s) => allowed.has(s.url)),
          unanswered: [...hit.result.unanswered, "Remaining sources were not checked because the search budget ran out."],
          partial: true,
          gapNote: `Stopped after ${Math.max(limit, 0)} of ${hit.result.searchesUsed} planned searches (daily search budget reached).`,
          searchesUsed: Math.max(limit, 0),
        };
      }
      return structuredClone(hit.result);
    },
  };
}
export const FIXTURE_RETRIEVED_AT = RETRIEVED;
