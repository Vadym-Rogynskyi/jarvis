import type { DateTime } from "luxon";
import { parseDay, parseTime } from "./dates";
import { guessCategory, nextOccurrence, parseExpense, parseRepeat } from "./life";
import type { Priority } from "../memory/schemas";

export type CaptureKind = "task" | "note" | "idea" | "commitment" | "log" | "expense";

export interface ParsedCapture {
  kind: CaptureKind;
  /** Clean text with all markers removed. */
  text: string;
  project?: string;
  tags: string[];
  people: string[];
  priority: Priority;
  due?: string;
  dueTime?: string;
  estimateMin?: number;
  /** For commitments: who you promised. */
  to?: string;
  /** Recurrence rule for repeating tasks ("daily", "weekly:mon", "monthly:1", ...). */
  repeat?: string;
  /** For expenses. */
  amount?: number;
  category?: string;
  /** Why it was classified this way, for `--explain` and tests. */
  reason: string;
}

const PREFIXES: [RegExp, CaptureKind][] = [
  [/^(?:t|todo|task)\s*:\s*/i, "task"],
  [/^(?:n|note)\s*:\s*/i, "note"],
  [/^(?:i|idea)\s*:\s*/i, "idea"],
  [/^(?:c|commit|promise|owe)\s*:\s*/i, "commitment"],
  [/^(?:l|log|done)\s*:\s*/i, "log"],
  [/^(?:\$|spent|expense)\s*:\s*/i, "expense"],
];

/** Verbs that almost always start something to do. */
const TASK_VERBS = new Set(
  (
    "apply ask book buy call cancel check clean confirm contact draft email submit finish fix follow " +
    "pay prepare print read register remind renew reply research review schedule send sign study text " +
    "update upload write plan practice order pick return file meet message call email book get start " +
    "complete grade post publish make set install deploy push merge test outline edit draft collect"
  ).split(" "),
);

const DAY_WORD = "today|tonight|tomorrow|tmrw|tmr|eod|eow|eom|next week";
const DAY_PHRASE =
  "next\\s+[a-z]+|in\\s+\\d{1,3}\\s*[a-z]+|\\d{1,3}\\s*(?:d|w)|[a-z]+\\s+\\d{1,2}(?:st|nd|rd|th)?(?:\\s+\\d{4})?|" +
  "\\d{1,2}(?:st|nd|rd|th)?\\s+[a-z]{3,9}|\\d{1,2}\\/\\d{1,2}(?:\\/\\d{2,4})?|\\d{4}-\\d{2}-\\d{2}|[a-z]+";

export function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

/**
 * Parse one quick capture line. Markers (all optional, any order):
 *   t: / n: / i: / c: / l:   force task, note, idea, commitment, log
 *   +project                 file under a project (slug)
 *   #tag  @person            tags and people
 *   ! / !! / !low            high / urgent / low priority ("asap", "urgent" also work)
 *   due:fri, "by friday", "due dec 15", "tomorrow", "in 3 days"
 *   at 3pm / 15:30           time of day
 *   ~30m / ~2h               estimate
 * `knownProjects` lets "#bus-511" double as the project when it matches one.
 */
export function parseCapture(raw: string, now: DateTime, knownProjects: string[] = []): ParsedCapture {
  let text = raw.trim();
  let forced: CaptureKind | undefined;
  for (const [re, kind] of PREFIXES) {
    if (re.test(text)) {
      forced = kind;
      text = text.replace(re, "");
      break;
    }
  }

  const tags: string[] = [];
  const people: string[] = [];
  let project: string | undefined;
  let priority: Priority = "normal";
  let due: string | undefined;
  let dueTime: string | undefined;
  let estimateMin: number | undefined;

  const kept: string[] = [];
  for (const tok of text.split(/\s+/)) {
    const bare = tok.replace(/[,;.]+$/, "");
    let m: RegExpMatchArray | null;
    if ((m = bare.match(/^\+([\w-]+)$/))) project = slugify(m[1]);
    else if ((m = bare.match(/^#([\w-]+)$/))) tags.push(m[1].toLowerCase());
    else if ((m = bare.match(/^@([\w.-]+)$/))) people.push(m[1]);
    else if (bare === "!!" || /^!urgent$/i.test(bare)) priority = "urgent";
    else if (bare === "!" || /^!high$/i.test(bare)) priority = priority === "urgent" ? priority : "high";
    else if (/^!low$/i.test(bare)) priority = "low";
    else if ((m = bare.match(/^due:(.+)$/i))) {
      const d = parseDay(m[1], now) ?? parseDay(m[1].replace(/[-_]/g, " "), now);
      if (d) due = d;
      else kept.push(tok);
    } else if ((m = bare.match(/^~(\d+)(m|min|h|hr)$/i))) {
      estimateMin = Number(m[1]) * (m[2].toLowerCase().startsWith("h") ? 60 : 1);
    } else kept.push(tok);
  }
  text = kept.join(" ");

  // Money first: "$12.50 lunch #food" / "spent 30 on gas".
  const money = forced === undefined || forced === "expense" ? parseExpense(forced === "expense" && /^\d/.test(text) ? `$${text}` : text) : null;
  if (money) {
    const note = money.note ? money.note[0].toUpperCase() + money.note.slice(1) : "Expense";
    return { kind: "expense", text: note, tags, people, priority: "normal", amount: money.amount, category: guessCategory(money.note, tags), project, reason: "starts with an amount" };
  }

  // Repeats: "every monday", "daily", "every month on the 1st".
  let repeat: string | undefined;
  if (!forced || forced === "task") {
    // "every …" anywhere; bare daily/weekly/monthly/weekdays only as the last word ("Draft weekly digest" is a name).
    const rep =
      text.match(/\b(every (?:day|weekday|workday|week|month(?: on the \d{1,2}(?:st|nd|rd|th)?)?|\d{1,2} ?(?:days?|weeks?|d|w)|(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*(?:(?:, ?| and |, and | )(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*)*))\b/i) ??
      text.match(/\b(daily|weekdays|weekly|monthly)\s*$/i);
    if (rep) {
      const rule = parseRepeat(rep[1], now);
      if (rule) {
        repeat = rule;
        text = text.replace(rep[0], "");
      }
    }
  }

  if (/\b(asap|urgent)\b/i.test(text)) {
    priority = "urgent";
    text = text.replace(/\s*\b(asap|urgent)\b/gi, "");
  }

  // Notes, ideas and log lines keep their words: "idea: brief me at 7am" stays intact.
  const extractDates = !forced || forced === "task" || forced === "commitment";

  if (!due && extractDates) {
    const phrase = new RegExp(`\\b(?:due|by|on|before)\\s+(?:this\\s+)?(${DAY_PHRASE})\\b`, "i");
    const m = text.match(phrase);
    if (m) {
      const d = parseDay(m[1], now);
      if (d) {
        due = d;
        text = text.replace(m[0], "");
      }
    }
  }
  if (!due && extractDates) {
    const m = text.match(new RegExp(`\\b(?:this\\s+)?(${DAY_WORD})\\b`, "i"));
    if (m) {
      const d = parseDay(m[1], now);
      if (d) {
        due = d;
        text = text.replace(m[0], "");
      }
    }
  }

  if (!due && extractDates) {
    // A date phrase at the very end counts even without "due"/"by": "Draft digest fri".
    const m = text.match(/\s((?:next\s+)?[a-z]+(?:\s+\d{1,2}(?:st|nd|rd|th)?)?|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)$/i);
    const d = m && (/^next\s/i.test(m[1]) || /\d/.test(m[1]) || /^[a-z]+$/i.test(m[1])) ? parseDay(m[1], now) : null;
    if (m && d && !/^\d+$/.test(m[1])) {
      due = d;
      text = text.slice(0, -m[0].length);
    }
  }

  const timeRe = /\b(?:at\s+)?(noon|\d{1,2}(?::\d{2})?\s*(?:am|pm)|\d{1,2}:\d{2})\b/i;
  const tm = extractDates ? text.match(timeRe) : null;
  if (tm) {
    const t = parseTime(tm[1]);
    if (t) {
      dueTime = t;
      text = text.replace(tm[0], "");
    }
  }

  // First occurrence: today if the rule allows it ("every 3 days" starts today), else the next matching day.
  if (repeat && !due) due = repeat.startsWith("every:") ? (now.toISODate() as string) : (nextOccurrence(repeat, now.minus({ days: 1 }).toISODate() as string) ?? undefined);

  if (!project) {
    const hit = tags.find((t) => knownProjects.includes(t));
    if (hit) project = hit;
  }

  let to: string | undefined;
  let kind: CaptureKind;
  let reason: string;
  const promise =
    text.match(/^(?:i\s+)?(?:told|promised)\s+@?([\w.-]+)\s+(?:that\s+)?(?:i'?d|i\s+would|i'?ll|i\s+will|to)\s+(.+)$/i) ??
    text.match(/^(?:i\s+)?owe\s+@?([\w.-]+)\s+(.+)$/i) ??
    // "promised @Craig to review the model": the @person was already pulled out above.
    (people.length ? text.match(/^(?:i\s+)?(?:told|promised)()\s+(?:that\s+)?(?:i'?d|i\s+would|i'?ll|i\s+will|to)\s+(.+)$/i) : null);

  if (promise && !promise[1]) promise[1] = people[0];
  if (forced) {
    kind = forced;
    reason = `prefix "${forced}"`;
    if (kind === "commitment" && people.length) to = people[0];
    if (kind === "commitment" && promise) {
      to = promise[1];
      text = promise[2];
    }
  } else if (promise) {
    kind = "commitment";
    to = promise[1];
    text = promise[2];
    reason = "promise phrasing";
  } else if (repeat || due || dueTime || priority !== "normal" || estimateMin) {
    kind = "task";
    reason = "has a date, time, priority or estimate";
  } else if (TASK_VERBS.has(text.split(/\s+/)[0]?.toLowerCase() ?? "")) {
    kind = "task";
    reason = "starts with an action verb";
  } else if (/\?$/.test(text) || /^(what if|maybe|idea)\b/i.test(text)) {
    kind = "idea";
    reason = "reads like an idea or question";
  } else {
    kind = "note";
    reason = "no action signals";
  }

  text = text
    .replace(/\s+/g, " ")
    .replace(/\s+([,.;:!?])/g, "$1")
    .replace(/^[\s,;:-]+|[\s,;:-]+$/g, "")
    .trim();
  if (text) text = text[0].toUpperCase() + text.slice(1);
  if (!text) text = raw.trim();

  return { kind, text, project, tags, people, priority, due, dueTime, estimateMin, to, repeat, reason };
}
