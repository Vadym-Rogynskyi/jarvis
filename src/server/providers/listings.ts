import { fetchPublicPage } from "./http";
import type { ListingProvider, ListingSourceResult, RawListing, ResearchProvider } from "./types";

/**
 * Live listing provider.
 *  - "url:<https://...>" sources: fetch the public page (SSRF-guarded) and read schema.org JobPosting JSON-LD.
 *  - "search" source: ask the research provider for current postings (requires ANTHROPIC_API_KEY).
 */
export function liveListingProvider(research: ResearchProvider | null): ListingProvider {
  return {
    id: "live_listings",
    live: true,
    async fetch(spec, signal) {
      const out: ListingSourceResult[] = [];
      for (const src of spec.sources) {
        if (src.startsWith("url:")) {
          const url = src.slice(4);
          try {
            const page = await fetchPublicPage(url, signal);
            out.push({ sourceId: src, sourceLabel: new URL(url).hostname, ok: true, listings: parseJobPostings(page.html, page.url) });
          } catch (e) {
            out.push({ sourceId: src, sourceLabel: url, ok: false, error: (e as Error).message, listings: [] });
          }
        } else if (src === "search") {
          if (!research) {
            out.push({ sourceId: src, sourceLabel: "Web search", ok: false, error: "Research provider not configured", listings: [] });
            continue;
          }
          try {
            const r = await research.research(`Current job postings: ${spec.query} in ${spec.geography.join(", ")}. List each posting's organization, title, location, application deadline and official URL.`, {
              depth: "detailed",
              maxSearches: 4,
              signal,
            });
            out.push({
              sourceId: src,
              sourceLabel: "Web search",
              ok: !r.partial || r.sources.length > 0,
              listings: r.sources.map((s) => ({ url: s.url, title: s.title, organization: s.publisher, publishedAt: s.publishedAt, description: s.excerpt })),
            });
          } catch (e) {
            out.push({ sourceId: src, sourceLabel: "Web search", ok: false, error: (e as Error).message, listings: [] });
          }
        }
      }
      return out;
    },
  };
}

export function parseJobPostings(html: string, pageUrl: string): RawListing[] {
  const out: RawListing[] = [];
  const re = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    let data: unknown;
    try {
      data = JSON.parse(m[1].trim());
    } catch {
      continue;
    }
    const nodes = (Array.isArray(data) ? data : [data]).flatMap((d) => (d && typeof d === "object" && "@graph" in d ? (d as { "@graph": unknown[] })["@graph"] : [d]));
    for (const n of nodes as Record<string, unknown>[]) {
      if (!n || (n["@type"] !== "JobPosting" && !(Array.isArray(n["@type"]) && (n["@type"] as string[]).includes("JobPosting")))) continue;
      const org = n.hiringOrganization as { name?: string } | undefined;
      const loc = (Array.isArray(n.jobLocation) ? n.jobLocation[0] : n.jobLocation) as { address?: { addressLocality?: string; addressRegion?: string } } | undefined;
      out.push({
        url: String(n.url ?? pageUrl),
        title: String(n.title ?? "Untitled posting"),
        organization: org?.name,
        location: [loc?.address?.addressLocality, loc?.address?.addressRegion].filter(Boolean).join(", ") || undefined,
        deadline: typeof n.validThrough === "string" ? n.validThrough.slice(0, 10) : undefined,
        publishedAt: typeof n.datePosted === "string" ? n.datePosted.slice(0, 10) : undefined,
        description: typeof n.description === "string" ? n.description.replace(/<[^>]+>/g, " ").slice(0, 600) : undefined,
      });
    }
  }
  return out;
}
