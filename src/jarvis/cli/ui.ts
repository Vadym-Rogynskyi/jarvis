import type { Styler } from "../core/briefing";

/** ANSI colors; off when NO_COLOR is set, with --no-color, or when output is not a terminal. */
export function makeStyler(enabled: boolean): Styler & { err(s: string): string } {
  const wrap = (open: number, close: number) => (s: string) => (enabled ? `\x1b[${open}m${s}\x1b[${close}m` : s);
  return {
    bold: wrap(1, 22),
    dim: wrap(2, 22),
    warn: wrap(33, 39),
    ok: wrap(32, 39),
    accent: wrap(36, 39),
    err: wrap(31, 39),
  };
}

/** Split a REPL line into args, honoring "double" and 'single' quotes. */
export function splitArgs(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let has = false;
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur) out.push(cur);
      cur = "";
      has = false;
    } else {
      cur += ch;
      has = true;
    }
  }
  if (has || cur) out.push(cur);
  return out;
}

export interface ParsedArgs {
  command?: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

const VALUE_FLAGS = new Set([
  "vault", "now", "date", "name", "timezone", "project", "area", "deadline", "on", "at", "for", "where",
  "limit", "to", "subject", "body", "status", "port", "days", "budget", "agent", "apply",
  "minutes", "players", "focus", "target", "stance", "thesis", "role", "link", "level", "goals", "notes",
  "mood", "energy", "win", "gratitude", "rpe", "kind", "why", "area", "milestones", "url", "unit", "current",
]);

const GREEDY = new Set(["on", "deadline", "date", "days"]);

/** Tiny argv parser: `--flag`, `--flag value`, `--flag=value`, `--` ends flags. */
export function parseArgv(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  let rest = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (rest || !a.startsWith("--") || a === "--") {
      if (a === "--" && !rest) {
        rest = true;
        continue;
      }
      positionals.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const key = a.slice(2, eq > 0 ? eq : undefined);
    if (eq > 0) flags[key] = a.slice(eq + 1);
    else if (VALUE_FLAGS.has(key)) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) throw new UsageError(`--${key} needs a value`);
      flags[key] = v;
      i++;
      // Day phrases may be several words without quotes: --on dec 19, --deadline next fri.
      while (GREEDY.has(key) && argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) flags[key] += ` ${argv[++i]}`;
    } else flags[key] = true;
  }
  if (argv.includes("-h")) flags.help = true;
  const filtered = positionals.filter((p) => p !== "-h");
  return { command: filtered[0], positionals: filtered.slice(1), flags };
}

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export function str(flags: ParsedArgs["flags"], key: string): string | undefined {
  const v = flags[key];
  return typeof v === "string" ? v : undefined;
}
