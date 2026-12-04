import { DateTime } from "luxon";
import { fmtLocal, fmtRange, relativeDay } from "@/lib/time";
import { getEvent } from "@/features/calendar";
import { getDraft } from "@/features/drafts";
import { listDocuments, getPassage } from "@/features/library";
import { activeMemories, forgetMemory, allMemories } from "@/features/memory";
import { getProposal, CalendarPayload } from "@/features/proposals";
import { findDocByName, planBackward, projectUpdate, extractDeliverables } from "@/features/workflows";
import type { Briefing } from "@/features/briefing";
import type { MessageRow } from "@/features/conversations";
import { createDraft } from "@/features/drafts";
import type { RevisionView } from "@/features/research";
import { callTool, recentProposalOfKind, summarizeCalendarPayload, type ToolContext } from "./tools";
import type { AnswerItem, AnswerPayload, Citation } from "./types";

/**
 * Deterministic local engine. Powers the public demo (scripted answers) and personal mode when no
 * model key is configured. It uses exactly the same tools, validation and audit trail as the model loop.
 */
type Progress = (line: string) => void;
type Intent = (s: Scope) => Promise<AnswerPayload | null>;
interface Scope {
  tc: ToolContext;
  text: string;
  lower: string;
  history: MessageRow[];
  prev: AnswerPayload | null;
  progress: Progress;
  lines: string[];
  engine: AnswerPayload["engine"];
}

const NUM_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30 };
const ORD: Record<string, number> = { first: 1, "1st": 1, second: 2, "2nd": 2, third: 3, "3rd": 3, fourth: 4, "4th": 4, fifth: 5, "5th": 5 };

async function tool(s: Scope, name: string, input: unknown) {
  const r = await callTool(s.tc, name, input);
  s.progress(r.summary);
  s.lines.push(r.summary);
  return r;
}
function out(s: Scope, p: Omit<AnswerPayload, "progress" | "engine" | "citations"> & { citations?: Citation[] }): AnswerPayload {
  return { citations: [], ...p, progress: s.lines, engine: s.engine };
}

// ---------------- parsing helpers ----------------
export function parseMinutes(t: string): number | null {
  const m = t.match(/(\d+(?:\.\d+)?)\s*(minutes?|mins?|hours?|hrs?|h)\b/i);
  if (m) return Math.round(Number(m[1]) * (/^h/i.test(m[2]) ? 60 : 1));
  if (/\ban hour and a half\b/i.test(t)) return 90;
  if (/\b(an|one) hour\b/i.test(t)) return 60;
  if (/\bhalf (an )?hour\b/i.test(t)) return 30;
  const w = t.match(/\b(\w+)\s+(minutes|hours)\b/i);
  if (w && NUM_WORDS[w[1].toLowerCase()]) return NUM_WORDS[w[1].toLowerCase()] * (/hour/i.test(w[2]) ? 60 : 1);
  return null;
}
export function parseWindow(t: string): { start: string; end: string } | null {
  const m = t.match(/\b(?:between|from)\s+(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?\s*(?:and|to|-|–)\s*(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?/i);
  if (!m) return null;
  const conv = (h: string, mm: string | undefined, ap: string | undefined, other?: string) => {
    let hh = Number(h);
    const mer = (ap ?? other ?? "").toLowerCase();
    if (mer.startsWith("p") && hh < 12) hh += 12;
    else if (mer.startsWith("a") && hh === 12) hh = 0;
    else if (!mer && hh < 8) hh += 12; // "between 1 and 4" means afternoon
    return `${String(hh).padStart(2, "0")}:${mm ?? "00"}`;
  };
  return { start: conv(m[1], m[2], m[3], m[6]), end: conv(m[4], m[5], m[6]) };
}
export function resolveDay(t: string, now: Date, tz: string): string {
  const d = DateTime.fromJSDate(now).setZone(tz);
  if (/\btomorrow\b/i.test(t)) return d.plus({ days: 1 }).toISODate()!;
  const days = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
  const hit = days.findIndex((x) => new RegExp(`\\b${x}\\b`, "i").test(t));
  if (hit >= 0) {
    const diff = (hit + 1 - d.weekday + 7) % 7;
    return d.plus({ days: diff }).toISODate()!;
  }
  return d.toISODate()!;
}
function money(t: string, re: RegExp): number | undefined {
  const m = t.match(re);
  return m ? Number(m[1].replace(/,/g, "")) : undefined;
}
function numberish(v: string) {
  return NUM_WORDS[v.toLowerCase()] ?? Number(v);
}
const sentenceCase = (v: string) => v.charAt(0).toUpperCase() + v.slice(1);

// ---------------- follow-ups on the previous answer ----------------
const followShorter: Intent = async (s) => {
  if (!/^(shorter|make (it|that) shorter|tl;?dr|shorter please|summari[sz]e( that)?)\.?$/i.test(s.text.trim()) || !s.prev) return null;
  const short = s.prev.short ?? firstSentence(s.prev.text);
  return out(s, { text: short, citations: s.prev.citations, items: s.prev.items, numbers: s.prev.numbers, intent: "shorter" });
};
const followNumbers: Intent = async (s) => {
  if (!/show (me )?the (numbers|math|calculation)|how did you (get|calculate)|show your work/i.test(s.lower)) return null;
  if (!s.prev?.numbers?.length && !s.prev?.table) return out(s, { text: "The previous answer didn't involve a calculation, so there are no numbers to show.", intent: "numbers" });
  const lines = (s.prev.numbers ?? []).map((n) => `• ${n.label}: ${n.value}${n.formula ? ` (${n.formula})` : ""}`).join("\n");
  return out(s, { text: `Here's the calculation behind that answer:\n${lines}`, numbers: s.prev.numbers, table: s.prev.table, citations: s.prev.citations, intent: "numbers", warnings: s.prev.warnings });
};
const followSource: Intent = async (s) => {
  if (!/(give|show) me the sources?|what('s| is| are) the sources?|where did (you|that) (get|come)|cite (it|that)|^sources?\??$/i.test(s.lower)) return null;
  if (!s.prev) return null;
  if (!s.prev.citations.length) return out(s, { text: "That answer wasn't based on a specific source (it was general guidance), so there's nothing to cite.", intent: "sources" });
  const ws = s.prev.citations.filter((c) => c.scope === "workspace");
  const pub = s.prev.citations.filter((c) => c.scope === "public");
  const text = [ws.length ? `From your workspace: ${ws.map((c) => c.label).join("; ")}.` : "", pub.length ? `From public sources: ${pub.map((c) => `${c.publisher ?? ""} “${c.label}”${c.publishedAt ? ` (published ${c.publishedAt})` : ""}`).join("; ")}.` : ""].filter(Boolean).join(" ");
  return out(s, { text, citations: s.prev.citations, intent: "sources" });
};
const followTask: Intent = async (s) => {
  const deliverables = /make (those|these|the|them) (deliverables )?(into )?tasks|(those|these) deliverables.*tasks|turn (those|these|them) into tasks/i.test(s.lower);
  const single = /(turn|make|add|save) (this|that|it) (into |as )?(a )?(task|reminder|to-?do)|remind me (about|of) (this|that|it)/i.test(s.lower);
  if (!deliverables && !single) return null;
  if (!s.prev) return out(s, { text: "There's no earlier answer in this conversation to turn into a task. Tell me what the task is.", intent: "task" });
  let tasks = s.prev.taskSuggestion;
  if (!tasks?.length && s.prev.items?.length) tasks = [{ title: s.prev.items[0].label, sourceKind: s.prev.items[0].kind, sourceRef: s.prev.items[0].ref }];
  if (!tasks?.length) tasks = [{ title: firstSentence(s.prev.text).replace(/[.]$/, "").slice(0, 120), sourceKind: "conversation" }];
  if (single && tasks.length > 1 && !deliverables) tasks = tasks.slice(0, 1);
  const r = await tool(s, "propose_tasks", { tasks });
  const list = tasks.map((t) => `• ${t.title}${t.dueAt ? ` — due ${relativeDay(t.dueAt, s.tc.ctx.clock.now(), s.tc.ctx.tz)}` : ""}`).join("\n");
  return out(s, { text: `Here ${tasks.length === 1 ? "is the task" : `are ${tasks.length} tasks`} I'd create. Edit anything, then approve:\n${list}`, proposals: r.proposals, citations: s.prev.citations, intent: "task" });
};
const followOrdinal: Intent = async (s) => {
  const m = s.lower.match(/\b(first|second|third|fourth|fifth|1st|2nd|3rd|4th|5th|last|other) (one|item|option|listing|priority|task)\b|\b(?:number|#)\s?(\d)\b/);
  const vague = /^(what about|tell me (more )?about|and) (that|this) one\??$/i.test(s.text.trim());
  if (!m && !vague) return null;
  const withItems = [...s.history].reverse().filter((h) => h.role === "assistant" && h.payload?.items?.length);
  if (!withItems.length) return out(s, { text: "I'm not sure which list you mean. There's no earlier list in this conversation.", intent: "ordinal" });
  const items = withItems[0].payload!.items!;
  if (vague || m?.[1] === "other") {
    if (items.length === 2 && m?.[1] === "other") {
      const discussed = s.prev?.intent === "ordinal" ? s.prev.items?.[0]?.ref : items[0].ref;
      const other = items.find((i) => i.ref !== discussed) ?? items[1];
      return describeItem(s, other);
    }
    return out(s, { text: `Which one do you mean?`, clarify: { question: "Which one do you mean?", options: items.slice(0, 6).map((i) => i.label) }, items, intent: "clarify" });
  }
  const n = m![3] ? Number(m![3]) : m![1] === "last" ? items.length : ORD[m![1]];
  if (n > items.length) return out(s, { text: `The last list only had ${items.length} item${items.length === 1 ? "" : "s"}: ${items.map((i) => i.label).join("; ")}.`, items, intent: "ordinal" });
  return describeItem(s, items[n - 1]);
};
async function describeItem(s: Scope, item: AnswerItem): Promise<AnswerPayload> {
  const ctx = s.tc.ctx;
  if (item.kind === "priority" || item.kind === "task") {
    const b = s.history.map((h) => h.payload).reverse().find((p) => p?.briefingId);
    const r = await tool(s, "get_briefing", { kind: "on_demand" });
    const brief = r.extra?.briefing as Briefing;
    const pr = brief.priorities.find((p) => p.taskId === item.ref);
    const text = pr ? `**${pr.text}** is #${pr.rank} because:\n${pr.reasons.map((x) => `• ${x}`).join("\n")}` : `**${item.label}**${item.detail ? ` — ${item.detail}` : ""}. It isn't in today's top three.`;
    void b;
    return out(s, { text, citations: [{ id: `task:${item.ref}`, kind: "task", scope: "workspace", label: item.label, ref: item.ref }], items: [item], taskSuggestion: [{ title: item.label, sourceKind: "task", sourceRef: item.ref }], intent: "ordinal" });
  }
  if (item.kind === "deliverable") {
    const p = getPassage(ctx, item.ref);
    return out(s, { text: `**${item.label}** — ${item.detail ?? ""}${p ? `\n\nFrom ${p.filename}, ${p.ref_label}.` : ""}`, citations: p ? [{ id: `passage:${p.id}`, kind: "passage", scope: "workspace", label: `${p.filename} · ${p.ref_label}`, ref: p.id, excerpt: p.text.slice(0, 400) }] : [], items: [item], intent: "ordinal" });
  }
  if (item.kind === "event") {
    const e = getEvent(ctx, item.ref);
    return out(s, { text: e ? `**${e.title}** — ${fmtRange(e.start_at, e.end_at, ctx.tz)}${e.location ? ` at ${e.location}` : ""} (${e.calendar_label}).` : `I can't find that event anymore.`, citations: e ? [{ id: `event:${e.id}`, kind: "event", scope: "workspace", label: e.title, ref: e.id }] : [], items: [item], intent: "ordinal" });
  }
  return out(s, { text: `**${item.label}**${item.detail ? ` — ${item.detail}` : ""}`, items: [item], citations: s.prev?.citations.filter((c) => c.ref === item.ref) ?? [], taskSuggestion: [{ title: item.label, sourceKind: item.kind, sourceRef: item.ref }], intent: "ordinal" });
}

// ---------------- memory ----------------
const memoryIntent: Intent = async (s) => {
  const ctx = s.tc.ctx;
  const remember = s.text.match(/^\s*(?:please\s+)?remember(?: that)?\s+(.+?)\.?$/i);
  const actually = s.text.match(/^\s*actually,?\s+(.+?)\.?$/i);
  const forget = s.text.match(/^\s*forget (?:that |about |what i said about )?(.+?)\.?$/i);
  if (/what do you remember|what (memories|preferences) do you have|what have you saved/i.test(s.lower)) {
    const m = activeMemories(ctx);
    return out(s, { text: m.length ? `I have ${m.length} saved preference${m.length === 1 ? "" : "s"}:\n${m.map((x) => `• ${x.topic}: ${x.value} (saved ${x.created_at.slice(0, 10)}${x.expires_at ? `, until ${x.expires_at.slice(0, 10)}` : ""})`).join("\n")}\nYou can correct, export or forget them in Settings → Memory.` : "I haven't saved any lasting preferences yet. Say “Remember that …” to add one.", intent: "memory_list" });
  }
  if (forget) {
    const target = forget[1].toLowerCase();
    const m = allMemories(ctx).filter((x) => x.status === "active").find((x) => target.includes(x.topic.split(" ")[0]) || x.value.toLowerCase().includes(target.split(" ")[0]));
    if (!m) return out(s, { text: `I don't have a saved memory about “${forget[1]}”.`, intent: "memory_forget" });
    forgetMemory(ctx, m.id);
    s.lines.push("Forgot a saved preference");
    return out(s, { text: `Forgotten: “${m.topic}”. It won't influence future answers.`, intent: "memory_forget" });
  }
  let value: string | null = null;
  if (remember) value = normalizePreference(remember[1]);
  else if (actually) {
    const existing = activeMemories(ctx);
    const v = normalizePreference(actually[1]);
    const { topicFor } = await import("@/features/memory");
    if (existing.some((m) => m.topic === topicFor(v))) value = v;
  }
  if (!value) return null;
  const r = await tool(s, "save_memory", { value, scopeText: s.text });
  const d = r.data as { saved?: boolean; unchanged?: boolean; reason?: string; memory?: { id: string; topic: string; value: string; source: string; created_at: string; scope: string | null; expires_at: string | null }; previous?: string | null };
  if (!d?.saved || !d.memory) return out(s, { text: d?.reason ?? "I couldn't save that.", intent: "memory_save" });
  const m = d.memory;
  if (d.unchanged) return out(s, { text: `Already saved: **${m.value}** (since ${m.created_at.slice(0, 10)}).`, citations: [{ id: `memory:${m.id}`, kind: "memory", scope: "workspace", label: `Memory: ${m.topic}`, ref: m.id, excerpt: `${m.value} — saved ${m.created_at.slice(0, 10)}` }], intent: "memory_save" });
  const scopeTxt = m.expires_at ? ` It applies ${m.scope ?? "until"} (until ${fmtLocal(m.expires_at, ctx.tz)}), then stops influencing answers.` : "";
  return out(s, {
    text: d.previous ? `Updated your “${m.topic}” preference: **${m.value}** (was: ${d.previous}).${scopeTxt}` : `Saved: **${m.value}**.${scopeTxt}`,
    memorySaved: { id: m.id, topic: m.topic, value: m.value, source: m.source, created_at: m.created_at, previous: d.previous, scope: m.scope, expires_at: m.expires_at },
    citations: [{ id: `memory:${m.id}`, kind: "memory", scope: "workspace", label: `Memory: ${m.topic}`, ref: m.id, excerpt: `${m.value} — saved ${m.created_at.slice(0, 10)}` }],
    intent: "memory_save",
  });
};
export function normalizePreference(v: string): string {
  let x = v.trim().replace(/[.!]+$/, "");
  x = x.replace(/^i prefer\s+/i, "Prefers ").replace(/^i like\s+/i, "Likes ").replace(/^i (don't|do not) like\s+/i, "Dislikes ").replace(/^my\s+/i, "");
  const better = x.match(/^(.+?)\s+works better(.*)$/i);
  if (better) x = `Prefers ${better[1]}${better[2]}`;
  return sentenceCase(x);
}

// ---------------- briefing & priorities ----------------
const whyFirst: Intent = async (s) => {
  if (!/why is (this|that|it|.+?) (first|#?1|number one|on top|top)\b|why (first|that order)/i.test(s.lower)) return null;
  const r = await tool(s, "explain_priority", { rank: 1 });
  const d = r.data as { title: string; reasons: string[]; comparedWith: string[] } | null;
  if (!d) return out(s, { text: "There are no open priorities today, so nothing is ranked first.", intent: "why" });
  return out(s, {
    text: `**${d.title}** is first because:\n${d.reasons.map((x) => `• ${x}`).join("\n")}${d.comparedWith.length ? `\n\nIt ranks above ${d.comparedWith.join(" and ")} on those factors. I only use deadlines, consequences you noted, your free time and preferences you saved.` : ""}`,
    short: `${d.title}: ${d.reasons[0] ?? "highest score"}`,
    citations: r.citations,
    intent: "why",
  });
};

const briefingIntent: Intent = async (s) => {
  if (!/what changed|needs? my attention|off my plate|\bbrief(ing)?\b|my day|what'?s (on|up|next)|today\b|this morning|weekly (review|brief)|what('s| is) going on/i.test(s.lower)) return null;
  const kind = /week/i.test(s.lower) ? "weekly" : "on_demand";
  const r = await tool(s, "get_briefing", { kind });
  const b = r.extra!.briefing as Briefing;
  const ctx = s.tc.ctx;
  const cal = b.coverage[0];
  const parts: string[] = [];
  if (cal.state === "revoked") parts.push(`⚠ ${cal.message}`);
  else if (cal.state === "stale") parts.push(`⚠ ${cal.message}`);
  else if (cal.state === "empty") parts.push("Your calendar is clear today (synced successfully).");
  if (b.changes.length) parts.push(`**What changed:** ${b.changes.map((c) => c.text).join(" ")}`);
  else if (b.sinceLabel) parts.push("Nothing changed since your last brief.");
  if (b.next) parts.push(`**Next:** ${b.next.text}.`);
  if (b.priorities.length) parts.push(`**Needs attention:**\n${b.priorities.map((p) => `${p.rank}. ${p.text} — ${p.reasons[0] ?? ""}`).join("\n")}`);
  if (b.overload) parts.push(`You have about ${b.overload.freeMinutes} free minutes but ${b.overload.requiredMinutes} minutes of work due today. ${b.canWait.length ? `These can wait: ${b.canWait.map((c) => c.text).join("; ")}.` : ""}`);
  const offers: string[] = [];
  const conflict = b.changes.find((c) => /overlaps/.test(c.text));
  if (conflict) {
    const evs = conflict.refs.map((r) => getEvent(ctx, r.id)).filter(Boolean) as NonNullable<ReturnType<typeof getEvent>>[];
    const block = evs.find((e) => e.created_by_jarvis) ?? evs[evs.length - 1];
    const dur = block ? (new Date(block.end_at).getTime() - new Date(block.start_at).getTime()) / 60000 : 30;
    const later = b.openings.filter((o) => block && new Date(o.start) >= new Date(block.start_at) && (new Date(o.end).getTime() - new Date(o.start).getTime()) / 60000 >= dur);
    if (block && later.length) {
      parts.push(`I found ${later.length === 1 ? "one opening" : `${later.length} openings`} later today that fit the ${dur}-minute “${block.title}” block: ${later.map((o) => o.label.split(" · ")[1]).join(" and ")}.`);
      offers.push(`move “${block.title}” to ${later[0].label.split(" · ")[1]}`);
    }
  }
  const followTask = b.priorities.find((p) => /follow.?up|email|reply/i.test(p.text)) ?? b.canWait.find((c) => /follow.?up|email|reply/i.test(c.text));
  if (followTask) offers.push(`draft “${followTask.text}”`);
  if (/off my plate/i.test(s.lower) || offers.length) parts.push(offers.length ? `**I can take off your plate:** ${offers.join("; ")}. Say “Move the memo and draft the follow-up” to see both proposals; nothing changes until you approve.` : "Nothing here needs an action I can take for you.");
  parts.push(`_${b.dateLabel} · ${b.tzLabel}. ${b.freshness}_`);
  const items: AnswerItem[] = b.priorities.map((p) => ({ label: p.text, kind: "priority", ref: p.taskId, detail: p.reasons.join(" ") }));
  const shortText = [b.changes[0]?.text, b.priorities[0] ? `Top priority: ${b.priorities[0].text}.` : null].filter(Boolean).join(" ") || b.headline;
  return out(s, { text: parts.join("\n\n"), short: shortText, items, itemsLabel: "priorities", citations: r.citations, briefingId: b.id, intent: "briefing", taskSuggestion: b.priorities[0] ? [{ title: b.priorities[0].text, sourceKind: "task", sourceRef: b.priorities[0].taskId }] : undefined });
};

// ---------------- scheduling ----------------
const scheduleIntent: Intent = async (s) => {
  const ctx = s.tc.ctx;
  const minutes = parseMinutes(s.text);
  const win = parseWindow(s.text);
  if (!(minutes && win && /(schedule|block|find|need|want|ask|give me|book|plan|fit|of .+ work|for .+)/i.test(s.lower))) return null;
  const date = resolveDay(s.text, ctx.clock.now(), ctx.tz);
  const titleM = s.text.match(/\bof\s+([a-z][\w\s-]{2,40}?)\s+(?:work|time|practice|study)?\s*(?:between|from|on)\b/i) ?? s.text.match(/\bfor\s+([a-z][\w\s-]{2,40}?)\s+(?:between|from|on)\b/i);
  const title = titleM ? sentenceCase(`${titleM[1].trim()}${/work|time|practice|study/i.test(s.text.slice(titleM.index! + titleM[0].length - 20)) && !/work$/i.test(titleM[1].trim()) ? " work" : ""}`) : "Focus block";
  const dayEvents = await tool(s, "calendar_events", { date });
  const kw = title.toLowerCase().split(" ")[0];
  const existing = ((dayEvents.data as { id: string; title: string }[]) ?? []).map((e) => getEvent(ctx, e.id)!).find((e) => e.created_by_jarvis && kw.length > 2 && e.title.toLowerCase().includes(kw));
  const r = await tool(s, "propose_calendar_blocks", { title, date, windowStart: win.start, windowEnd: win.end, minutes, moveEventId: existing?.id });
  const ans = calendarAnswer(s, r.data as ReturnType<typeof summarizeCalendarPayload>, r.proposals ?? [], { title, minutes, date, citations: dayEvents.citations ?? [] });
  if (existing) ans.text += `\n\nThis replaces your existing “${existing.title}” block (${fmtRange(existing.start_at, existing.end_at, ctx.tz).split(" · ")[1]}); it's removed only if you approve.`;
  return ans;
};

function calendarAnswer(s: Scope, d: ReturnType<typeof summarizeCalendarPayload>, proposals: string[], o: { title: string; minutes: number; date: string; citations: Citation[]; revised?: number; conflictNote?: string }): AnswerPayload {
  const day = DateTime.fromISO(o.date).toFormat("cccc, LLL d");
  const win = d.window;
  const around = o.citations
    .filter((c) => c.kind === "event")
    .map((c) => getEvent(s.tc.ctx, c.ref))
    .filter((e): e is NonNullable<typeof e> => !!e && e.id !== d.replacesEventId && e.end_at > win.start && e.start_at < win.end)
    .map((e) => `${e.title} (${fmtRange(e.start_at, e.end_at, s.tc.ctx.tz).split(" · ")[1]})`);
  let text: string;
  if (d.blocks.length && d.shortfallMinutes === 0) {
    text = `${o.revised ? `Revised (revision ${o.revised}): ` : ""}I can fit ${o.minutes} minutes of ${o.title.toLowerCase()} on ${day}: **${d.blocks.map((b) => b.split(" · ")[1]).join(" and ")}**${around.length ? `, around ${around.join("; ")}` : ""}.`;
  } else {
    const found = o.minutes - d.shortfallMinutes;
    text = `Only ${found} of the ${o.minutes} minutes fit on ${day}${d.blocks.length ? ` (${d.blocks.map((b) => b.split(" · ")[1]).join(" and ")})` : ""} — you're **short by ${d.shortfallMinutes} minutes**${around.length ? ` because of ${around.join("; ")}` : ""}.`;
    if (d.alternatives.length) text += `\n\nOptions:\n${d.alternatives.map((a, i) => `${i + 1}. ${a.label}: ${a.blocks.map((b) => b.split(" · ")[1]).join(", ")} — ${a.note}`).join("\n")}`;
  }
  if (o.conflictNote) text = `${o.conflictNote}\n\n${text}`;
  text += `\n\nCalendar: ${d.calendar}. Nothing changes until you approve${o.revised ? "; the earlier version can no longer be approved" : ""}.`;
  return out(s, { text, short: d.blocks.map((b) => b.split(" · ")[1]).join(" and ") || `Short by ${d.shortfallMinutes} min`, proposals, citations: o.citations, intent: "schedule", items: d.alternatives.map((a) => ({ label: a.label, kind: "alternative", ref: a.label, detail: a.blocks.join(", ") })) });
}

const reviseScheduleIntent: Intent = async (s) => {
  const m = s.lower.match(/keep (the )?(first|last) (half (an )?hour|(\d+) ?min(ute)?s?|hour) free/);
  const longer = s.lower.match(/make it (\d+) ?min/);
  if (!m && !longer) return null;
  const ctx = s.tc.ctx;
  const fromHistory = [...s.history].reverse().filter((h) => h.payload?.intent?.startsWith("schedule")).flatMap((h) => h.payload!.proposals ?? []).find((id) => { const p = getProposal(ctx, id); return p?.kind === "calendar_blocks" && ["pending", "partial"].includes(p.status); });
  const pid = fromHistory ?? recentProposalOfKind(ctx, "calendar_blocks", s.tc.conversationId);
  if (!pid) return out(s, { text: "There's no pending calendar proposal in this conversation to revise.", intent: "schedule_revise" });
  const amount = m ? (m[3].startsWith("half") ? 30 : m[5] ? Number(m[5]) : 60) : 0;
  const input = { proposalId: pid, ...(m?.[2] === "first" ? { keepFreeAtStartMinutes: amount } : m ? { keepFreeAtEndMinutes: amount } : {}), ...(longer ? { minutes: Number(longer[1]) } : {}) };
  const r = await tool(s, "revise_calendar_proposal", input);
  if (!r.ok) return out(s, { text: `I couldn't revise it: ${r.error}`, intent: "schedule_revise" });
  const p = getProposal(ctx, pid)!;
  const pl = CalendarPayload.parse(JSON.parse(p.payload));
  const date = DateTime.fromISO(pl.window.start, { zone: "utc" }).setZone(ctx.tz).toISODate()!;
  const ev = await tool(s, "calendar_events", { date });
  const ans = calendarAnswer(s, r.data as ReturnType<typeof summarizeCalendarPayload>, [pid], { title: pl.title, minutes: pl.requiredMinutes, date, citations: ev.citations ?? [], revised: p.revision });
  return { ...ans, intent: "schedule_revise" };
};

const moveIntent: Intent = async (s) => {
  const m = s.lower.match(/\bmove (?:the |my )?([a-z][a-z\s-]{1,30}?)(?: block)?(?: to .+?)?(?:\s+and\s+|[.,]|$)/);
  if (!m) return null;
  const ctx = s.tc.ctx;
  const key = m[1].trim().split(" ")[0];
  const date = resolveDay(s.text, ctx.clock.now(), ctx.tz);
  const evs = await tool(s, "calendar_events", { date });
  const list = (evs.data as { id: string; title: string }[]) ?? [];
  const hits = list.filter((e) => e.title.toLowerCase().includes(key));
  const results: AnswerPayload[] = [];
  if (!hits.length) results.push(out(s, { text: `I couldn't find an event matching “${m[1].trim()}” on ${DateTime.fromISO(date).toFormat("ccc, LLL d")}.`, intent: "move" }));
  else if (hits.length > 1) results.push(out(s, { text: "Which event should I move?", clarify: { question: "Which event should I move?", options: hits.map((h) => h.title) }, intent: "clarify" }));
  else {
    const e = getEvent(ctx, hits[0].id)!;
    const dur = Math.round((new Date(e.end_at).getTime() - new Date(e.start_at).getTime()) / 60000);
    const local = DateTime.fromISO(e.end_at, { zone: "utc" }).setZone(ctx.tz);
    const now = DateTime.fromJSDate(ctx.clock.now()).setZone(ctx.tz);
    const from = (local > now ? local : now).toFormat("HH:mm");
    const r = await tool(s, "propose_calendar_blocks", { title: e.title, date, windowStart: from, windowEnd: "18:00", minutes: dur, moveEventId: e.id });
    const d = r.data as ReturnType<typeof summarizeCalendarPayload>;
    results.push(out(s, {
      text: d.blocks.length && !d.shortfallMinutes ? `Move **${e.title}** from ${fmtRange(e.start_at, e.end_at, ctx.tz).split(" · ")[1]} to **${d.blocks.map((b) => b.split(" · ")[1]).join(" + ")}** (${d.calendar}). The original block is removed only after you approve.` : `There isn't a ${dur}-minute opening left today for ${e.title}; short by ${d.shortfallMinutes} minutes.`,
      proposals: r.proposals,
      citations: evs.citations,
      intent: "move",
    }));
  }
  if (/\bdraft\b/i.test(s.lower)) {
    const sub = { ...s, text: s.text.slice(s.lower.indexOf("draft")), lower: s.lower.slice(s.lower.indexOf("draft")) };
    const dr = await draftIntent(sub);
    if (dr) results.push(dr);
  }
  return merge(s, results);
};

function merge(s: Scope, rs: AnswerPayload[]): AnswerPayload {
  if (rs.length === 1) return rs[0];
  return out(s, {
    text: rs.map((r) => r.text).join("\n\n"),
    proposals: rs.flatMap((r) => r.proposals ?? []),
    citations: rs.flatMap((r) => r.citations),
    draftId: rs.find((r) => r.draftId)?.draftId,
    intent: rs.map((r) => r.intent).join("+"),
    warnings: rs.flatMap((r) => r.warnings ?? []),
  });
}

// ---------------- drafts ----------------
const draftIntent: Intent = async (s) => {
  const revise = s.lower.match(/make (it|this|the draft) (.+)/);
  if (revise && s.prev?.draftId) return reviseDraftIntent(s, s.prev.draftId, revise[2]);
  if (revise && !s.prev?.draftId) {
    const last = [...s.history].reverse().find((h) => h.payload?.draftId);
    if (last && /warmer|shorter|formal|friendlier|concise|polite/.test(revise[2])) return reviseDraftIntent(s, last.payload!.draftId!, revise[2]);
  }
  const m = s.lower.match(/draft (?:a |an )?(?:follow[- ]?up|reply|email|message|note)(?: email)? (?:to|for) (?:the |my )?([a-z][a-z\s.'-]{1,40}?)(?:\s+about.*)?[.?!]?$/) ?? s.lower.match(/draft (?:the |a )?follow[- ]?up/);
  if (!m) return null;
  const who = (m[1] ?? "recruiter").trim();
  const th = await tool(s, "get_email_thread", { query: who });
  const hits = th.data as { chunkId: string; file: string; text: string }[];
  if (!hits?.length) {
    return out(s, { text: `I couldn't find a message thread with “${who}” in your connected messages, so I won't guess what was said. Paste the thread here or import it (Library → upload a .txt and tag it “email”), and I'll draft from it.`, intent: "draft", clarify: { question: "How should I proceed?", options: ["I'll paste the thread", "Start a blank draft"] } });
  }
  const thread = hits.map((h) => h.text).join("\n");
  const facts = extractThreadFacts(thread);
  const body = buildFollowUp(facts, {});
  const r = await tool(s, "draft_email", {
    to: facts.email ? [facts.email] : [],
    subject: facts.subject ? (facts.subject.toLowerCase().startsWith("re:") ? facts.subject : `Re: ${facts.subject}`) : "Following up",
    body,
    grounding: facts.grounding.map((g) => ({ fact: g, source: hits[0].file })),
  });
  return out(s, {
    text: `Here's a follow-up to ${facts.name ?? who}, using only what's in the thread. Review the recipients, subject and body; you can copy it or ask me to change the tone.${facts.attachmentMentioned ? `\n\nNote: the thread mentions ${facts.attachmentMentioned}. Nothing is attached — add it yourself if you want to send it.` : ""}`,
    draftId: r.draftId,
    citations: th.citations,
    intent: "draft",
  });
};

async function reviseDraftIntent(s: Scope, draftId: string, how: string): Promise<AnswerPayload> {
  const d = getDraft(s.tc.ctx, draftId);
  if (!d) return out(s, { text: "That draft no longer exists.", intent: "draft_revise" });
  let body = d.body;
  const warm = /warm|friendl/.test(how);
  const short = /short|concise|brief/.test(how);
  const formal = /formal/.test(how);
  const lines = body.split("\n");
  const greetIdx = lines.findIndex((l) => /^(hi|hello|dear)\b/i.test(l.trim()));
  const signIdx = lines.findIndex((l, i) => i > greetIdx && /^(best|thanks|thank you|regards|sincerely|cheers)/i.test(l.trim()));
  const greet = greetIdx >= 0 ? lines[greetIdx] : "";
  const name = greet.replace(/^(hi|hello|dear)\s+/i, "").replace(/[,!]$/, "");
  let core = lines.slice(greetIdx + 1, signIdx > 0 ? signIdx : undefined).join("\n").trim();
  const sign = signIdx > 0 ? lines.slice(signIdx).join("\n") : "";
  if (short) {
    const sentences = core.replace(/\n+/g, " ").match(/[^.!?]+[.!?]+/g) ?? [core];
    core = sentences.filter((x) => !/^\s*(i wanted to|just|as you know|i hope this)/i.test(x)).slice(0, 3).join(" ").trim();
  }
  let g = greet;
  let closing = sign;
  if (warm) {
    g = `Hi ${name || "there"},`;
    core = `I hope your week is going well! ${core.replace(/^thank you for/i, "Thanks so much for")}`;
    closing = sign.replace(/^(best|regards|sincerely)[^\n]*/i, "Thanks again — I really appreciate it,");
  }
  if (formal) {
    g = `Dear ${name || "Sir or Madam"},`;
    closing = sign.replace(/^[^\n]*/, "Kind regards,");
  }
  body = [g, "", core, "", closing].filter((x, i, a) => !(x === "" && a[i - 1] === "")).join("\n").trim();
  const r = await tool(s, "revise_draft", { draftId, body, reason: how.slice(0, 60) });
  return out(s, { text: `Revised the draft (${how}). Because the text changed, it needs a fresh review before it can be sent.`, draftId: r.draftId, intent: "draft_revise" });
}

export function extractThreadFacts(thread: string) {
  const from = thread.match(/From:\s*([^<\n]+?)\s*<([^>]+)>/i);
  const subject = thread.match(/Subject:\s*(.+)/i)?.[1]?.trim();
  const date = thread.match(/Date:\s*(.+)/i)?.[1]?.trim();
  const role = thread.match(/\b(?:for|about) the ([A-Z][\w\s,'-]{3,60}?(?:role|position|opening))/)?.[1];
  const ask = [...thread.matchAll(/(?:could you|can you|please|would you)\s+([^.?\n]+)[.?]/gi)].map((m) => m[1].trim());
  const attachmentMentioned = thread.match(/\b(copy of (?:your |the )?[\w\s]+?(?:certification|certificate|resume|transcript|reference(?:s)?))\b/i)?.[1];
  const grounding = [
    from ? `Sender: ${from[1].trim()} <${from[2]}>` : null,
    subject ? `Subject: ${subject}` : null,
    date ? `Last message date: ${date}` : null,
    role ? `Role mentioned: ${role}` : null,
    ...ask.map((a) => `They asked: ${a}`),
  ].filter(Boolean) as string[];
  return { name: from?.[1]?.trim().split(" ")[0], fullName: from?.[1]?.trim(), email: from?.[2], subject, date, role, asks: ask, attachmentMentioned, grounding };
}
export function buildFollowUp(f: ReturnType<typeof extractThreadFacts>, _o: object) {
  const asks = f.asks.map((a) => a.replace(/^(send|share)\s+(me\s+)?/i, "").replace(/\byour\b/gi, "my"));
  const lines = [
    `Hi ${f.name ?? "there"},`,
    "",
    `Thank you for your message${f.date ? ` on ${f.date.split(",").slice(0, 2).join(",")}` : ""}${f.role ? ` about the ${f.role}` : ""}. I'm still very interested and wanted to follow up.`,
    asks.length ? `You asked about ${asks.join(" and ")}. [Add your answer here: for example, two or three times that work for you.]` : "Is there anything else you need from me at this stage?",
    "I look forward to hearing from you.",
    "",
    "Best,",
    "[Your name]",
  ];
  return lines.join("\n");
}

// ---------------- meeting prep & notes ----------------
const meetingPrepIntent: Intent = async (s) => {
  if (!/prep(are)? me for|meeting prep|get me ready for/i.test(s.lower)) return null;
  const ctx = s.tc.ctx;
  const date = resolveDay(s.text, ctx.clock.now(), ctx.tz);
  const evs = await tool(s, "calendar_events", { date });
  const list = (evs.data as { id: string; title: string }[]) ?? [];
  const named = s.lower.match(/meeting (?:with|about) (?:the )?([a-z\s]+?)[.?]?$/)?.[1];
  const now = ctx.clock.now();
  const candidates = list.map((e) => getEvent(ctx, e.id)!).filter((e) => new Date(e.end_at) > now && (!named || e.title.toLowerCase().includes(named.split(" ")[0])));
  const ev = candidates.find((e) => /meet|check-in|call|review|interview|club/i.test(e.title)) ?? candidates[0];
  if (!ev) return out(s, { text: "I don't see an upcoming meeting today. Which meeting should I prepare you for?", intent: "meeting_prep" });
  const lib = await tool(s, "search_library", { query: ev.title });
  const hits = lib.data as { chunkId: string; file: string; ref: string; text: string }[];
  const notes = hits.map((h) => h.text).join("\n");
  const decisions = [...new Set(notes.split("\n").filter((l) => /decide|decision|\?|tbd|open question|pending/i.test(l)).map((l) => l.replace(/^[-*•\s]+/, "").trim()))].slice(0, 4);
  const attendees = ev.attendees ? (JSON.parse(ev.attendees) as string[]) : [];
  const qs = [
    decisions[0] ? `What do we need to decide today about “${decisions[0].replace(/\?$/, "")}”?` : `What is the single most important outcome for “${ev.title}”?`,
    decisions[1] ? `Who owns “${decisions[1].replace(/\?$/, "")}”, and by when?` : "What would make this meeting unnecessary next time?",
    "What's blocked, and what do you need from me?",
  ];
  const text = [
    `**${ev.title}** — ${fmtRange(ev.start_at, ev.end_at, ctx.tz)}${ev.location ? ` · ${ev.location}` : ""}`,
    `**Purpose:** ${ev.description ?? "Not stated on the invite."}`,
    `**Attendees:** ${attendees.length ? attendees.join(", ") : "Not listed on the invite."}`,
    `**Open decisions:** ${decisions.length ? `\n${decisions.map((d) => `• ${d}`).join("\n")}` : "None found in your notes."}`,
    `**Relevant notes:** ${hits.length ? hits.map((h) => `${h.file} (${h.ref})`).join("; ") : "No matching notes in your library."}`,
    `**Three questions worth asking:**\n${qs.map((q, i) => `${i + 1}. ${q}`).join("\n")}`,
  ].join("\n\n");
  return out(s, { text, citations: [...(evs.citations ?? []).filter((c) => c.ref === ev.id), ...(lib.citations ?? [])], intent: "meeting_prep", items: decisions.map((d) => ({ label: d, kind: "decision", ref: d })), taskSuggestion: decisions.map((d) => ({ title: `Decide: ${d.replace(/\?$/, "")}`, sourceKind: "event", sourceRef: ev.id })) });
};

const notesIntent: Intent = async (s) => {
  if (!/(turn|convert|make) (these|this|my|the) notes? into (action items|tasks|to-?dos)|action items from/i.test(s.lower)) return null;
  const ctx = s.tc.ctx;
  let notes = s.text.split(/action items:?|tasks:?|to-?dos:?/i).slice(1).join(" ").trim();
  let source = "your message";
  let cits: Citation[] = [];
  if (notes.length < 15) {
    const doc = findDocByName(ctx, /note|minutes|meeting/i);
    if (doc) {
      const lib = await tool(s, "search_library", { query: `${doc.filename} action follow decide` });
      const hits = (lib.data as { file: string; text: string; ref: string }[]).filter((h) => h.file === doc.filename);
      const action = hits.filter((h) => /action items?|next steps|to-?dos?/i.test(h.ref));
      notes = (action.length ? action : hits).map((h) => h.text).join("\n");
      source = doc.filename;
      cits = (lib.citations ?? []).filter((c) => c.label.startsWith(doc.filename) && (!action.length || /action items?|next steps|to-?dos?/i.test(c.label)));
    }
  }
  if (!notes) return out(s, { text: "Paste the notes after “action items:” or upload them to the Library, and I'll extract the action items.", intent: "notes" });
  const items = extractActionItems(notes);
  if (!items.length) return out(s, { text: `I didn't find clear action items in ${source}. Lines with a verb and an owner or date work best (for example, “Sam to send budget by Friday”).`, intent: "notes", citations: cits });
  const r = await tool(s, "propose_tasks", { tasks: items.map((i) => ({ title: i, sourceKind: "notes", sourceRef: source })) });
  return out(s, { text: `I found ${items.length} action item${items.length === 1 ? "" : "s"} in ${source}:\n${items.map((i) => `• ${i}`).join("\n")}\n\nEdit or remove any before approving.`, proposals: r.proposals, citations: cits, intent: "notes", items: items.map((i) => ({ label: i, kind: "action", ref: i })) });
};
export function extractActionItems(notes: string): string[] {
  return [
    ...new Set(
      notes
        .split(/\n|;/)
        .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)]|\[ ?\])\s*/, "").trim())
        .filter((l) => /^(todo|action|ai)\s*:|\b(will|to|needs? to|should|must|follow up|send|draft|book|schedule|email|call|review|prepare|update|submit|finalize|confirm)\b/i.test(l) && l.length > 6 && l.length < 200 && !/^(attendees|date|agenda)\b/i.test(l))
        .map((l) => sentenceCase(l.replace(/^(todo|action|ai)\s*:\s*/i, "").replace(/\.$/, ""))),
    ),
  ].slice(0, 12);
}

// ---------------- library & MBA ----------------
const libraryIntent: Intent = async (s) => {
  const ctx = s.tc.ctx;
  const req = /what does (this|the|my) (assignment|syllabus|project|case|document|file|reading) (require|say|ask|need)|requirements? (for|of)|according to (my|the) (notes|syllabus|file|document)|in my (notes|files|library)|deliverables/i.test(s.lower);
  if (!req) return null;
  const syl = findDocByName(ctx, /syllab|assignment|mgmt|course|project/i);
  const lib = await tool(s, "search_library", { query: /deliverable|require/i.test(s.lower) ? "deliverables requirements due submit" : s.text });
  const hits = lib.data as { chunkId: string; file: string; ref: string; text: string }[];
  if (!hits.length) return out(s, { text: "I couldn't find that in your library. Upload the assignment or syllabus (PDF with selectable text, Markdown, or text) and ask again.", intent: "library" });
  const top = hits[0];
  const reqLines = top.text.split("\n").filter((l) => /^\s*[-*•\d]/.test(l)).map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").trim()).slice(0, 8);
  let deliverables: ReturnType<typeof extractDeliverables> = [];
  if (syl) {
    const dr = await tool(s, "extract_deliverables", { documentId: syl.id });
    deliverables = dr.data as typeof deliverables;
  }
  const text = `${reqLines.length ? `According to **${top.file}** (${top.ref}), the assignment requires:\n${reqLines.map((l) => `• ${l}`).join("\n")}` : `From **${top.file}** (${top.ref}): ${firstSentence(top.text)}`}${deliverables.length ? `\n\nDated deliverables I found: ${deliverables.map((d) => `${d.title} (due ${d.dueText}, ${d.ref})`).join("; ")}. Say “Make those deliverables tasks” to review them as tasks.` : ""}`;
  return out(s, {
    text,
    short: reqLines.slice(0, 3).join("; ") || firstSentence(top.text),
    citations: [...(lib.citations ?? []).slice(0, 3)],
    items: deliverables.map((d) => ({ label: d.title, kind: "deliverable", ref: d.chunkId, detail: `Due ${d.dueText} — “${d.quote}”` })),
    taskSuggestion: deliverables.map((d) => ({ title: d.title, dueAt: d.due, sourceKind: "document", sourceRef: d.chunkId, notes: `From ${d.filename}, ${d.ref}: “${d.quote}”` })),
    intent: "library",
  });
};

const backwardPlanIntent: Intent = async (s) => {
  const m = s.lower.match(/plan (?:the |my )?(.+?) backward|work backward from/);
  if (!m) return null;
  const ctx = s.tc.ctx;
  const prevDel = [...s.history].reverse().find((h) => h.payload?.taskSuggestion?.some((t) => t.dueAt))?.payload?.taskSuggestion?.filter((t) => t.dueAt);
  const target = prevDel?.find((t) => m[1] && t.title.toLowerCase().includes(m[1].split(" ")[0])) ?? prevDel?.[0];
  if (!target?.dueAt) return out(s, { text: "Which deliverable and due date should I plan backward from?", intent: "plan_backward" });
  const steps = planBackward(ctx, target.title, target.dueAt, parseMinutes(s.text) ?? 360);
  const r = await tool(s, "propose_tasks", { tasks: steps.map((x) => ({ ...x, sourceKind: target.sourceKind, sourceRef: target.sourceRef })) });
  return out(s, { text: `Working backward from **${target.title}** (due ${relativeDay(target.dueAt, ctx.clock.now(), ctx.tz)}):\n${steps.map((x) => `• ${x.title} — by ${fmtLocal(x.dueAt, ctx.tz)} (~${x.durationMinutes} min)`).join("\n")}`, proposals: r.proposals, intent: "plan_backward" });
};

// ---------------- calculators ----------------
const breakEvenIntent: Intent = async (s) => {
  if (!/break.?even|clinic.*(profit|loss|fee)|how many players/i.test(s.lower)) return null;
  const t = s.text;
  const fee = money(t, /\$\s?([\d,.]+)\s*(?:per[- ]player\s*)?(?:fee|per player fee|entry|registration)/i) ?? money(t, /fee (?:of |is |at )?\$\s?([\d,.]+)/i);
  const variable = money(t, /\$\s?([\d,.]+)\s*(?:variable|per[- ]player cost|per player cost|cost per player)/i) ?? money(t, /variable cost (?:of |is )?\$\s?([\d,.]+)/i);
  const fixed = money(t, /\$\s?([\d,.]+)\s*(?:in )?fixed/i) ?? money(t, /fixed costs? (?:of |are |is )?\$\s?([\d,.]+)/i);
  const capM = t.match(/capacity (?:of |is )?(\w+)|(\w+)[- ]player capacity|(\w+) (?:spots|players max|max players)/i);
  const capacity = capM ? numberish(capM[1] ?? capM[2] ?? capM[3]) : undefined;
  const attM = t.match(/(?:with|at|if|and) (\w+) players(?! max)|(\w+) players (?:sign up|attend|show)/i);
  const attendance = attM ? numberish(attM[1] ?? attM[2]) : undefined;
  if (fee === undefined || variable === undefined || fixed === undefined) return out(s, { text: "To estimate break-even I need the fee per player, the cost per player, and the fixed cost (for example: “$30 fee, $5 per-player cost, $300 fixed, capacity 16”).", intent: "break_even" });
  const r = await tool(s, "calculate", { kind: "break_even", fee, variableCost: variable, fixedCost: fixed, capacity: Number.isFinite(capacity) ? capacity : undefined, attendance: Number.isFinite(attendance) ? attendance : undefined });
  const d = r.data as ReturnType<typeof import("@/features/workflows").breakEven>;
  const text = d.breakEvenPlayers === null ? "This clinic never breaks even: the fee doesn't cover the per-player cost." : `You need **${d.breakEvenPlayers} players** to break even.${d.profitAtAttendance !== null ? ` With ${attendance} players you'd ${d.profitAtAttendance < 0 ? `lose **$${Math.abs(d.profitAtAttendance)}**` : `make **$${d.profitAtAttendance}**`}.` : ""}${d.warnings.length ? `\n\n⚠ ${d.warnings.join(" ")}` : ""}`;
  return out(s, { text: `${text}\n\nSay “show the numbers” for the calculation.`, short: text.split("\n")[0], numbers: d.lines, warnings: d.warnings, intent: "break_even" });
};

const portfolioIntent: Intent = async (s) => {
  const m = s.text.match(/buy(?:s|ing)?\s+(\w+)\s+shares?\s+(?:of\s+)?([A-Za-z.]{1,6})\s+(?:at|for|@)\s+\$?\s?([\d,.]+)/i);
  if (!m) return null;
  const ctx = s.tc.ctx;
  const csvs = listDocuments(ctx).filter((d) => d.kind === "csv" && d.status === "ready");
  const doc = csvs.find((d) => /portfolio|holdings/i.test(d.filename)) ?? csvs[0];
  if (!doc) return out(s, { text: "Upload the portfolio CSV (columns: Ticker, Shares, Price, plus a CASH row) to the Library, then ask again.", intent: "portfolio" });
  const shares = numberish(m[1]);
  const price = Number(m[3].replace(/,/g, ""));
  const r = await tool(s, "calculate", { kind: "portfolio", documentId: doc.id, ticker: m[2].toUpperCase(), shares, price });
  if (!r.ok) return out(s, { text: `I couldn't run the scenario: ${r.error}`, intent: "portfolio" });
  const d = r.data as ReturnType<typeof import("@/features/workflows").portfolioScenario> & { issues: string[]; columns: string[]; rowsUsed: number };
  const cashLine = d.lines.find((l) => l.label.startsWith("Cash"))!;
  const tgt = d.rows.find((x) => x.ticker === m[2].toUpperCase())!;
  return out(s, {
    text: `**Scenario:** buying ${shares} shares of ${m[2].toUpperCase()} at $${price} costs ${d.lines[0].value}. Cash goes ${cashLine.value}; ${m[2].toUpperCase()} moves from ${tgt.weightBefore} to ${tgt.weightAfter} of the portfolio.${d.warnings.length ? `\n\n⚠ ${d.warnings.join(" ")}` : ""}\n\n_${d.assumption}_ Based on ${d.rowsUsed} rows of ${doc.filename} (columns: ${d.columns.join(", ")}).${d.issues.length ? ` Data notes: ${d.issues.join(" ")}` : ""}`,
    numbers: d.lines,
    table: { columns: ["Ticker", "Weight before", "Weight after", "Value after"], rows: d.rows.map((x) => [x.ticker, x.weightBefore, x.weightAfter, x.valueAfter]), caption: `Rows used from ${doc.filename}` },
    citations: [{ id: `doc:${doc.id}`, kind: "passage", scope: "workspace", label: `${doc.filename} (${d.rowsUsed} rows)`, ref: doc.id, fictional: ctx.mode === "demo" }],
    warnings: d.warnings,
    intent: "portfolio",
  });
};

// ---------------- watches, research, career, projects ----------------
const watchIntent: Intent = async (s) => {
  if (!/^(please )?(check|watch|monitor|keep an eye|alert me|notify me|track)\b.*\b(every|each|daily|weekly|weekday|morning|new)\b/i.test(s.lower)) return null;
  const r = await tool(s, "preview_watch", { request: s.text });
  const p = r.extra!.watchPreview as import("@/features/watches").WatchPreview;
  return out(s, { text: `Here's the watch I'd set up. Nothing is saved until you enable it, and enabling it only authorizes these checks and alerts — not contacting anyone or changing your calendar.`, watchPreview: p, intent: "watch_preview" });
};

const researchIntent: Intent = async (s) => {
  if (!/\b(research|look up|find out|search (for|the web)|latest|what('s| is| are) the (typical|average|current)|stipend|how much (do|does)|compare sources)\b/i.test(s.lower)) return null;
  const depth = /\(quick\)|quick answer/i.test(s.lower) ? "quick" : /detailed|in[- ]depth|thorough|deep|\bresearch\b/i.test(s.lower) ? "detailed" : "quick";
  const r = await tool(s, "research", { question: s.text, depth });
  const rev = r.extra!.revision as RevisionView;
  const idFor = (srcId: string) => `web:${srcId}`;
  const claims = rev.claims.map((c) => ({ text: c.text, citationIds: c.sourceIds.map(idFor) }));
  const text = rev.claims.length
    ? `${rev.claims.map((c) => c.text).join(" ")}${rev.unanswered.length ? `\n\n**Still unanswered:** ${rev.unanswered.join(" ")}` : ""}${rev.gapNote ? `\n\n_${rev.gapNote}_` : ""}`
    : `I couldn't verify an answer. ${rev.gapNote ?? ""}`;
  return out(s, {
    text,
    short: rev.claims[0]?.text ?? text,
    claims,
    citations: r.citations,
    unanswered: rev.unanswered,
    reportId: rev.reportId,
    reportRevisionId: rev.id,
    intent: depth === "detailed" ? "research_detailed" : "research_quick",
    notice: rev.live ? undefined : "Scripted demo research: sources are fictional captures, not live web results.",
    items: rev.sources.map((src) => ({ label: `${src.publisher ?? ""} — ${src.title}`, kind: "source", ref: src.id, detail: src.excerpt ?? undefined })),
  });
};

const compareIntent: Intent = async (s) => {
  if (!/compare (the |my )?(coaching|graduate assistant|ga |opportunit|listings|roles|jobs|positions|options)/i.test(s.lower)) return null;
  const r = await tool(s, "compare_opportunities", {});
  const rows = r.data as ReturnType<typeof import("@/features/workflows").compareOpportunities>;
  if (!rows.length) return out(s, { text: "You don't have any watched or saved opportunities yet. Set up a watch first (e.g. “Check every weekday morning for graduate assistant tennis roles in North Carolina”).", intent: "compare" });
  const mem = activeMemories(s.tc.ctx).find((m) => /mba|class|schedule/i.test(m.value));
  return out(s, {
    text: `Here are ${rows.length} opportunities side by side. Missing details are marked “unlisted” rather than guessed.${mem ? ` For MBA scheduling fit I used your saved preference: “${mem.value}”.` : " MBA scheduling fit needs your class schedule; add it to memory (e.g. “Remember that my MBA classes are Tue/Thu evenings”)."}`,
    table: { columns: ["Organization", "Role", "Location", "Benefits", "Duties", "Deadline", "Link"], rows: rows.map((x) => [x.organization, x.title, x.location, x.benefits, x.duties, x.deadline, x.url]) },
    items: rows.map((x) => ({ label: `${x.organization} — ${x.title}`, kind: "listing", ref: x.ref, detail: `${x.location}; deadline ${x.deadline}; ${x.benefits}` })),
    citations: r.citations,
    intent: "compare",
  });
};

const projectUpdateIntent: Intent = async (s) => {
  if (!/(linkedin|handshake).*(update|post)|(update|post).*(linkedin|handshake)|summari[sz]e (my )?completed work/i.test(s.lower)) return null;
  const ctx = s.tc.ctx;
  const u = projectUpdate(ctx, { sinceDays: 30 });
  s.lines.push("Reviewed your completed task records");
  if (!u.done.length) return out(s, { text: `${u.note} Mark tasks complete as you finish them and I'll draft from those records.`, intent: "project_update" });
  const body = `This month I finished:\n${u.done.map((t) => `• ${t.title}`).join("\n")}\n\nNext up: ${u.open.slice(0, 2).map((t) => t.title).join(" and ") || "planning the next milestone"}.\n\n[Edit before posting]`;
  const d = createDraft(ctx, { kind: "post", body, grounding: u.done.map((t) => ({ fact: `Completed: ${t.title}`, source: `Task completed ${t.completed_at?.slice(0, 10)}`, ref: t.id })) });
  s.lines.push("Drafted a post from completed tasks only");
  return out(s, { text: `Draft update based only on tasks marked complete (plans aren't claimed as shipped). Edit and copy it into LinkedIn or Handshake.`, draftId: d.id, citations: u.done.map((t) => ({ id: `task:${t.id}`, kind: "task", scope: "workspace", label: `${t.title} (done ${t.completed_at?.slice(0, 10)})`, ref: t.id })), intent: "project_update" });
};

const helpIntent: Intent = async (s) =>
  out(s, {
    text: `I can help with:\n• “What changed since yesterday and what needs my attention?”\n• “I need 90 minutes of memo work between 1 and 4 on Friday”\n• “Research graduate assistant tennis stipends in detail”\n• “Check every weekday morning for graduate assistant tennis roles in North Carolina and nearby states”\n• “What does this assignment require?” then “Make those deliverables tasks”\n• “Draft a follow-up to the recruiter”, “Prepare me for my meeting”\n• “Break-even at $30 fee, $5 per-player cost, $300 fixed costs, capacity 16”\n• “Remember that I prefer morning practice”${s.engine !== "anthropic" ? "\n\n_This is Jarvis's local engine (no model connected), so I match requests to these workflows rather than chatting freely._" : ""}`,
    intent: "help",
  });

const firstSentence = (t: string) => (t.replace(/\*\*/g, "").match(/^[\s\S]*?[.!?](\s|$)/)?.[0] ?? t).trim();

async function billsIntent(s: Scope): Promise<AnswerPayload | null> {
  if (!/\b(bills?|invoices?|what do i owe|payments? (are )?due|renewals?|subscriptions? (renew|due)|overdue)\b/i.test(s.lower)) return null;
  const r = await tool(s, "list_bills", {});
  const d = r.data as { connected: boolean; headline: string; overdue: { id: string; line: string }[]; dueSoon: { id: string; line: string }[]; later: { id: string; line: string }[]; noDate: { id: string; line: string }[] };
  if (!d.connected) return out(s, { text: "Bill watching isn't connected yet. In Settings → Integrations, choose **Connect + watch my bills (read-only)**. Jarvis will then read bill emails each morning but can never send, delete or pay anything.", intent: "bills" });
  const sec = (title: string, xs: { line: string }[]) => (xs.length ? `**${title}**\n${xs.map((x) => `- ${x.line}`).join("\n")}` : null);
  const parts = [`${d.headline}.`, sec("Overdue", d.overdue), sec("Due in the next 7 days", d.dueSoon), sec("Later", d.later), sec("No due date in the email", d.noDate)].filter(Boolean);
  parts.push("I can't pay bills. Mark them paid in Today → Bills, or say “turn the first one into a task” for a reminder.");
  const items = [...d.overdue, ...d.dueSoon, ...d.later, ...d.noDate].map((x) => ({ label: x.line, kind: "bill", ref: x.id }));
  return out(s, { text: parts.join("\n\n"), short: d.headline, items, citations: r.citations ?? [], intent: "bills" });
}

const INTENTS: Intent[] = [followShorter, followNumbers, followSource, followTask, followOrdinal, memoryIntent, whyFirst, billsIntent, reviseScheduleIntent, moveIntent, scheduleIntent, draftIntent, meetingPrepIntent, notesIntent, backwardPlanIntent, libraryIntent, breakEvenIntent, portfolioIntent, watchIntent, compareIntent, projectUpdateIntent, researchIntent, briefingIntent];

export async function runScripted(tc: ToolContext, history: MessageRow[], progress: Progress, engine: AnswerPayload["engine"]): Promise<AnswerPayload> {
  const prev = [...history].reverse().find((h) => h.role === "assistant" && h.payload)?.payload ?? null;
  const s: Scope = { tc, text: tc.userMessage, lower: tc.userMessage.toLowerCase(), history, prev, progress, lines: [], engine };
  const cyrillic = /[Ѐ-ӿ]/.test(tc.userMessage);
  for (const i of INTENTS) {
    if (tc.signal?.aborted) throw new Error("cancelled");
    const r = await i(s);
    if (r) return cyrillic ? { ...r, notice: "The local engine replies in English. Connect a model (ANTHROPIC_API_KEY) for Ukrainian or Russian replies and drafts; names, links and dates stay as written." } : r;
  }
  const r = await helpIntent(s);
  return cyrillic ? { ...r!, notice: "The local engine understands English requests only. Connect a model (ANTHROPIC_API_KEY) to ask in Ukrainian or Russian." } : r!;
}
