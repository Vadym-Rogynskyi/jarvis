import { describe, expect, it } from "vitest";
import { DateTime } from "luxon";
import { findSlots, alternativesForShortfall } from "@/features/planning";
import { nextOccurrence, localTimeToUtc } from "@/lib/time";
import { deliverAfter, inQuietHours } from "@/features/notifications";
import { breakEven, parsePortfolio, portfolioScenario, deliverablesFromChunks } from "@/features/workflows";
import { csvQuality, parseCsv, validateUpload, chunkMarkdown } from "@/features/library";
import { canonicalUrl, listingKey, matchListing, WatchSpec } from "@/features/watches";
import { memoryGuard, expiryFromScope, topicFor } from "@/features/memory";
import { assertPublicUrl } from "@/server/providers/http";
import { parseJobPostings } from "@/server/providers/listings";
import { parseMinutes, parseWindow, normalizePreference, extractActionItems, extractThreadFacts } from "@/agent/scripted";
import { payloadHash } from "@/lib/ids";
import { SYLLABUS_MD } from "@/server/demo/docs";

const TZ = "America/New_York";
const at = (hhmm: string, date = "2026-04-17") => localTimeToUtc(date, hhmm, TZ);
const local = (iso: string) => DateTime.fromISO(iso).setZone(TZ).toFormat("h:mm");

describe("planning: the Friday scenario", () => {
  const clinic = { start: at("14:00"), end: at("15:00"), label: "Clinic" };
  const base = { windowStart: at("13:00"), windowEnd: at("16:00"), requiredMinutes: 90, busy: [clinic], tz: TZ, workingStart: "09:00", workingEnd: "18:00" };
  it("offers 1–2 and 3–3:30 for 90 minutes between 1 and 4", () => {
    const r = findSlots(base);
    expect(r.slots.map((s) => `${local(s.start)}-${local(s.end)}`)).toEqual(["1:00-2:00", "3:00-3:30"]);
    expect(r.shortfallMinutes).toBe(0);
  });
  it("keeping the first half hour free revises to 1:30–2 and 3–4", () => {
    const r = findSlots({ ...base, keepFree: [{ start: at("13:00"), end: at("13:30") }] });
    expect(r.slots.map((s) => `${local(s.start)}-${local(s.end)}`)).toEqual(["1:30-2:00", "3:00-4:00"]);
  });
  it("a 3:30 event leaves a 30-minute shortfall with concrete alternatives", () => {
    const req = { ...base, keepFree: [{ start: at("13:00"), end: at("13:30") }], busy: [clinic, { start: at("15:30"), end: at("16:00") }] };
    const r = findSlots(req);
    expect(r.foundMinutes).toBe(60);
    expect(r.shortfallMinutes).toBe(30);
    const alts = alternativesForShortfall(req, r);
    expect(alts[0].label).toMatch(/Extend past 4:00 PM/);
    expect(alts[0].slots.map((s) => local(s.start))).toContain("4:00");
    expect(alts.some((a) => /Shorten to 60/.test(a.label))).toBe(true);
  });
  it("respects buffers and working hours", () => {
    const r = findSlots({ ...base, bufferMinutes: 15, windowStart: at("08:00") });
    expect(local(r.slots[0].start)).toBe("9:00");
    expect(r.free.some((f) => local(f.end) === "1:45")).toBe(true);
  });
});

describe("time: DST-safe recurrence and quiet hours", () => {
  const rule = "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=7;BYMINUTE=0";
  it("keeps 7:00 a.m. local across the spring-forward change (Mar 8, 2026)", () => {
    const a = nextOccurrence(rule, TZ, new Date("2026-03-06T13:00:00Z")); // after Fri 8am EST
    expect(a).toBe("2026-03-09T11:00:00.000Z"); // Mon 7:00 EDT = 11:00Z
    const before = nextOccurrence(rule, TZ, new Date("2026-03-05T13:00:00Z"));
    expect(before).toBe("2026-03-06T12:00:00.000Z"); // Fri 7:00 EST = 12:00Z
  });
  it("keeps 7:00 a.m. local across fall-back (Nov 1, 2026)", () => {
    expect(nextOccurrence(rule, TZ, new Date("2026-10-30T12:00:00Z"))).toBe("2026-11-02T12:00:00.000Z");
  });
  it("detects quiet hours that cross midnight and delays delivery to the end", () => {
    const prefs = { quiet_start: "22:00", quiet_end: "07:00", timezone: TZ, muted_until: null };
    expect(inQuietHours(prefs, new Date("2026-04-17T03:00:00Z"))).toBe(true); // 11pm EDT
    expect(inQuietHours(prefs, new Date("2026-04-17T15:00:00Z"))).toBe(false);
    expect(deliverAfter(prefs, new Date("2026-04-17T03:00:00Z"))).toBe("2026-04-17T11:00:00.000Z");
    expect(deliverAfter({ ...prefs, muted_until: "2026-04-17T20:00:00Z" }, new Date("2026-04-17T15:00:00Z"))).toBe("2026-04-17T20:00:00.000Z");
  });
});

describe("workflows: calculations in code", () => {
  it("tennis break-even: $30/$5/$300 → 12 players; 10 players lose $50; flags capacity", () => {
    const r = breakEven({ fee: 30, variableCost: 5, fixedCost: 300, attendance: 10, capacity: 8 });
    expect(r.breakEvenPlayers).toBe(12);
    expect(r.profitAtAttendance).toBe(-50);
    expect(r.warnings[0]).toMatch(/above court capacity/);
    expect(breakEven({ fee: 5, variableCost: 5, fixedCost: 100 }).breakEvenPlayers).toBeNull();
  });
  it("portfolio scenario handles currency, duplicates, missing fields and cash", () => {
    const rows = parseCsv('Ticker,Shares,Price\nAAA,10,$10.00\nBBB,5,$20\nAAA,10,$10.00\nCCC,,$5\nCASH,1,"$1,000.00"\n');
    const p = parsePortfolio(rows);
    expect(p.cash).toBe(1000);
    expect(p.holdings.find((h) => h.ticker === "AAA")!.shares).toBe(20);
    expect(p.issues.join(" ")).toMatch(/duplicate AAA/);
    expect(p.issues.join(" ")).toMatch(/missing shares/);
    const s = portfolioScenario(p, { ticker: "BBB", shares: 10, price: 20 });
    expect(s.lines[0].value).toBe("$200");
    expect(s.rows.find((r) => r.ticker === "CASH")!.weightAfter).toBe("61.5%"); // 800 / 1300
    expect(s.assumption).toMatch(/Scenario only/);
    expect(portfolioScenario(p, { ticker: "BBB", shares: 100, price: 20 }).warnings[0]).toMatch(/Not enough cash/);
  });
  it("CSV quality report finds duplicates, missing values, currency and percent columns", () => {
    const q = csvQuality(parseCsv("a,b,c\n$1,5%,x\n$1,5%,x\n$2,6%,\n"));
    expect(q.duplicateRows).toEqual([3]);
    expect(q.missing).toEqual([{ row: 4, column: "c" }]);
    expect(q.currencyColumns).toEqual(["a"]);
    expect(q.percentColumns).toEqual(["b"]);
  });
  it("syllabus deliverables keep their supporting passage and parse due dates in local time", () => {
    const chunks = chunkMarkdown(SYLLABUS_MD).map((c, i) => ({ id: `c${i}`, document_id: "d", ordinal: i, ref_label: c.ref, page: null, section: c.section ?? null, row_start: null, row_end: null, text: c.text }));
    const d = deliverablesFromChunks(chunks, "syllabus.md", TZ);
    expect(d.map((x) => x.title)).toEqual(["Memo outline", "Strategy memo draft", "Peer review comments", "Final strategy memo"]);
    expect(d[0].due).toBe("2026-04-17T21:00:00.000Z"); // 5:00 PM EDT
    expect(d[0].ref).toBe("§ Deliverables");
    expect(d[0].quote).toMatch(/due Fri, Apr 17, 2026 at 5:00 PM/);
  });
});

describe("parsing and normalization", () => {
  it("reads minutes and windows from plain language", () => {
    expect(parseMinutes("90 minutes of memo work")).toBe(90);
    expect(parseMinutes("1.5 hours")).toBe(90);
    expect(parseMinutes("an hour")).toBe(60);
    expect(parseWindow("between 1 and 4")).toEqual({ start: "13:00", end: "16:00" });
    expect(parseWindow("from 9:30am to 11")).toEqual({ start: "09:30", end: "11:00" });
  });
  it("normalizes preferences and detects revisions by topic", () => {
    expect(normalizePreference("I prefer morning practice")).toBe("Prefers morning practice");
    expect(normalizePreference("afternoon practice works better this semester")).toBe("Prefers afternoon practice this semester");
    expect(topicFor("Prefers afternoon practice")).toBe(topicFor("Prefers morning practice"));
    const e = expiryFromScope("this semester", new Date("2026-04-17T12:00:00Z"), TZ);
    expect(e.scope).toBe("this semester");
    expect(e.expiresAt!.startsWith("2026-05-16")).toBe(true);
  });
  it("refuses credentials and third-party private details in memory", () => {
    expect(memoryGuard("my password is hunter2").ok).toBe(false);
    expect(memoryGuard("API key sk-ant-abcdefghijklmnop").ok).toBe(false);
    expect(memoryGuard("my friend's medical diagnosis is X").ok).toBe(false);
    expect(memoryGuard("Prefers morning practice").ok).toBe(true);
  });
  it("extracts action items and thread facts without inventing anything", () => {
    expect(extractActionItems("- Sam to draft the proposal by Apr 23\n- Nice weather\n- Priya will update the sheet")).toEqual(["Sam to draft the proposal by Apr 23", "Priya will update the sheet"]);
    const f = extractThreadFacts("From: Dana Lee <dana@x.example>\nSubject: Next steps\nDate: Tue, Apr 14\nCould you share your availability?");
    expect(f.email).toBe("dana@x.example");
    expect(f.asks).toEqual(["share your availability"]);
    expect(f.attachmentMentioned).toBeUndefined();
  });
  it("dedupes listings by organization, title and city; strips tracking params", () => {
    const a = { url: "https://x.example/a?utm_source=f&id=3", title: "GA Tennis", organization: "Uni", location: "Boone, NC" };
    expect(canonicalUrl(a.url)).toBe("https://x.example/a?id=3");
    expect(listingKey(a)).toBe(listingKey({ ...a, url: "https://other.example/b" }));
    const spec = WatchSpec.parse({ query: "ga tennis", roleTerms: ["graduate assistant"], keywords: ["tennis"], geography: { label: "NC", states: ["NC"] }, sources: ["board"] });
    expect(matchListing(spec, { ...a, title: "Graduate Assistant Tennis" }).ok).toBe(true);
    expect(matchListing(spec, { ...a, title: "Graduate Assistant Golf" }).ok).toBe(false);
    expect(matchListing(spec, { ...a, title: "Graduate Assistant Tennis", location: "Austin, TX" }).ok).toBe(false);
  });
  it("parses schema.org JobPosting JSON-LD", () => {
    const html = `<script type="application/ld+json">{"@type":"JobPosting","title":"GA","url":"https://u.example/1","validThrough":"2026-05-01T00:00","hiringOrganization":{"name":"U"},"jobLocation":{"address":{"addressLocality":"Boone","addressRegion":"NC"}}}</script>`;
    expect(parseJobPostings(html, "https://u.example")[0]).toMatchObject({ title: "GA", organization: "U", location: "Boone, NC", deadline: "2026-05-01" });
  });
  it("payload hashes are key-order independent", () => {
    expect(payloadHash({ a: 1, b: [1, { c: 2, d: 3 }] })).toBe(payloadHash({ b: [1, { d: 3, c: 2 }], a: 1 }));
  });
});

describe("security: uploads and URL fetching", () => {
  it("validates upload type and size", () => {
    expect(validateUpload("a.exe", "application/octet-stream", 10).ok).toBe(false);
    expect(validateUpload("a.pdf", "application/pdf", 11 * 1024 * 1024).ok).toBe(false);
    expect(validateUpload("a.pdf", "text/html", 100).ok).toBe(false);
    expect(validateUpload("notes.md", "text/markdown", 100).ok).toBe(true);
  });
  it("blocks private, metadata and credentialed URLs", async () => {
    const pub = async () => [{ address: "93.184.216.34" }];
    const priv = async () => [{ address: "10.0.0.5" }];
    await expect(assertPublicUrl("http://169.254.169.254/latest/meta-data", pub)).rejects.toThrow();
    await expect(assertPublicUrl("http://localhost:3000/api", pub)).rejects.toThrow();
    await expect(assertPublicUrl("https://internal.example", priv)).rejects.toThrow(/private/);
    await expect(assertPublicUrl("https://user:pw@site.example", pub)).rejects.toThrow();
    await expect(assertPublicUrl("file:///etc/passwd", pub)).rejects.toThrow();
    await expect(assertPublicUrl("http://[::1]/", pub)).rejects.toThrow();
    await expect(assertPublicUrl("https://jobs.example/list", pub)).resolves.toBeInstanceOf(URL);
  });
});
