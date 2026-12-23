import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import type { z } from "zod";
import {
  AuditEntrySchema,
  CalendarEventSchema,
  CaptureSchema,
  CommitmentSchema,
  CountdownSchema,
  ExpenseSchema,
  FocusSessionSchema,
  HabitSchema,
  PlayerSchema,
  CoachSessionSchema,
  StockNoteSchema,
  ApplicationSchema,
  GoalSchema,
  JournalSchema,
  TrainingSchema,
  ReadingSchema, PaperTradeSchema, PriceAlertSchema, EquitySnapshotSchema, RoutineSchema,
  PHASE1_SECTIONS,
  PHASE2_SECTIONS,
  DEFAULT_SECTIONS,
  NoteSchema,
  PendingActionSchema,
  PreferencesSchema,
  ProjectSchema,
  SCHEMA_VERSION,
  TaskSchema,
  collectionSchema,
  type AuditEntry,
  type Capture,
  type FocusSession,
  type Preferences,
} from "./schemas";

/** Raised for anything wrong with a vault file. The message always names the file. */
export class VaultError extends Error {
  constructor(public readonly file: string, message: string) {
    super(`${file}: ${message}`);
    this.name = "VaultError";
  }
}

export function resolveVaultRoot(explicit?: string, env: NodeJS.ProcessEnv = process.env): string {
  const raw = explicit || env.JARVIS_VAULT || path.join(os.homedir(), "Jarvis");
  return path.resolve(raw.replace(/^~(?=$|[\\/])/, os.homedir()));
}

/** Short, readable, prefix-matchable ids like `t_k3f9qa`. */
export function newId(prefix: string): string {
  const alphabet = "abcdefghijkmnpqrstuvwxyz23456789";
  const bytes = crypto.randomBytes(6);
  let out = "";
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return `${prefix}_${out}`;
}

/** Write to a temp file in the same folder, then rename: a crash never leaves a half-written file. */
export function atomicWrite(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, content, "utf8");
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

export const FILES = {
  profile: "profile.md",
  preferences: "preferences.json",
  tasks: "tasks.json",
  notes: "notes.json",
  commitments: "commitments.json",
  projects: "projects.json",
  calendar: "calendar.json",
  pending: "pending.json",
  habits: "habits.json",
  expenses: "expenses.json",
  countdowns: "countdowns.json",
  players: "players.json",
  sessions: "coaching.json",
  stocks: "stocks.json",
  applications: "applications.json",
  goals: "goals.json",
  journal: "journal.json",
  training: "training.json",
  reading: "reading.json",
  paper: "paper.json",
  alerts: "alerts.json",
  equity: "equity.json",
  routines: "routines.json",
  focus: "focus.jsonl",
  cacheDir: ".cache",
  reviewsDir: "reviews",
  captures: "captures.jsonl",
  audit: "audit.jsonl",
  projectsDir: "projects",
  dailyDir: "daily",
} as const;

export const COLLECTIONS = {
  tasks: TaskSchema,
  notes: NoteSchema,
  commitments: CommitmentSchema,
  projects: ProjectSchema,
  calendar: CalendarEventSchema,
  pending: PendingActionSchema,
  habits: HabitSchema,
  expenses: ExpenseSchema,
  countdowns: CountdownSchema,
  players: PlayerSchema,
  sessions: CoachSessionSchema,
  stocks: StockNoteSchema,
  applications: ApplicationSchema,
  goals: GoalSchema,
  journal: JournalSchema,
  training: TrainingSchema,
  reading: ReadingSchema,
  paper: PaperTradeSchema,
  alerts: PriceAlertSchema,
  equity: EquitySnapshotSchema,
  routines: RoutineSchema,
} as const;
export type CollectionName = keyof typeof COLLECTIONS;
export type CollectionItem<N extends CollectionName> = z.infer<(typeof COLLECTIONS)[N]>;

const PROFILE_TEMPLATE = (name: string) => `# About ${name}

Plain notes Jarvis reads for context. Edit freely; nothing here is parsed strictly.

## Who I am
-

## What I'm working toward
-

## How I like help
- Short answers first, details on request.
`;

export class Vault {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  file(name: string): string {
    return path.join(this.root, name);
  }

  exists(): boolean {
    return fs.existsSync(this.file(FILES.preferences));
  }

  /** Create any missing vault files. Never overwrites existing ones. Returns the files it created. */
  init(opts: { name?: string; timezone?: string } = {}): string[] {
    const created: string[] = [];
    const make = (rel: string, content: string) => {
      const p = this.file(rel);
      if (fs.existsSync(p)) return;
      atomicWrite(p, content);
      created.push(rel);
    };
    fs.mkdirSync(this.file(FILES.dailyDir), { recursive: true });
    fs.mkdirSync(this.file(FILES.projectsDir), { recursive: true });
    const prefs = PreferencesSchema.parse({ name: opts.name, timezone: opts.timezone });
    make(FILES.preferences, JSON.stringify(prefs, null, 2) + "\n");
    make(FILES.profile, PROFILE_TEMPLATE(prefs.name));
    for (const name of Object.keys(COLLECTIONS) as CollectionName[]) {
      make(FILES[name], JSON.stringify({ schemaVersion: SCHEMA_VERSION, items: [] }, null, 2) + "\n");
    }
    make(FILES.captures, "");
    make(FILES.audit, "");
    make(FILES.focus, "");
    make(".gitignore", "*.tmp\n.cache/\n.secrets/\n.undo/\n.env\n");
    return created;
  }

  requireInit(): void {
    if (!this.exists()) {
      throw new VaultError(this.root, "no Jarvis vault here yet. Run `jarvis init` first.");
    }
  }

  // ---------- JSON helpers ----------

  private readJson(rel: string): unknown {
    const p = this.file(rel);
    if (!fs.existsSync(p)) return undefined;
    const text = fs.readFileSync(p, "utf8").replace(/^﻿/, "");
    if (!text.trim()) return undefined;
    try {
      return JSON.parse(text);
    } catch (err) {
      throw new VaultError(rel, `invalid JSON (${(err as Error).message})`);
    }
  }

  preferences(): Preferences {
    const raw = this.readJson(FILES.preferences) ?? {};
    const parsed = PreferencesSchema.safeParse(raw);
    if (!parsed.success) throw new VaultError(FILES.preferences, formatIssues(parsed.error));
    // Vaults made before new briefing sections existed get the new default list.
    const secs = parsed.data.briefing.sections;
    for (const old of [PHASE1_SECTIONS, PHASE2_SECTIONS]) {
      if (secs.length === old.length && secs.every((s, i) => s === old[i])) parsed.data.briefing.sections = [...DEFAULT_SECTIONS];
    }
    return parsed.data;
  }

  savePreferences(prefs: Preferences): void {
    const parsed = PreferencesSchema.parse(prefs);
    atomicWrite(this.file(FILES.preferences), JSON.stringify(parsed, null, 2) + "\n");
  }

  list<N extends CollectionName>(name: N): CollectionItem<N>[] {
    const raw = this.readJson(FILES[name]);
    if (raw === undefined) return [];
    const parsed = collectionSchema(COLLECTIONS[name]).safeParse(raw);
    if (!parsed.success) throw new VaultError(FILES[name], formatIssues(parsed.error));
    return parsed.data.items as CollectionItem<N>[];
  }

  save<N extends CollectionName>(name: N, items: CollectionItem<N>[]): void {
    const schema = collectionSchema(COLLECTIONS[name]);
    const envelope = schema.parse({ schemaVersion: SCHEMA_VERSION, items });
    atomicWrite(this.file(FILES[name]), JSON.stringify(envelope, null, 2) + "\n");
  }

  /** Insert or replace by id (or slug for projects). */
  upsert<N extends CollectionName>(name: N, item: CollectionItem<N>): void {
    const key = keyOf(item);
    const items = this.list(name);
    const i = items.findIndex((x) => keyOf(x) === key);
    if (i >= 0) items[i] = item;
    else items.push(item);
    this.save(name, items);
  }

  /** Find by exact id or unique id prefix (`t_k3` finds `t_k3f9qa`). */
  find<N extends CollectionName>(name: N, ref: string): CollectionItem<N> {
    const items = this.list(name);
    const exact = items.find((x) => keyOf(x) === ref);
    if (exact) return exact;
    const matches = items.filter((x) => keyOf(x).startsWith(ref));
    if (matches.length === 1) return matches[0];
    if (matches.length === 0) throw new VaultError(FILES[name], `nothing matches "${ref}"`);
    throw new VaultError(FILES[name], `"${ref}" matches ${matches.length} items; type more of the id`);
  }

  // ---------- JSONL (append-only) ----------

  private appendJsonl(rel: string, obj: unknown): void {
    fs.mkdirSync(this.root, { recursive: true });
    fs.appendFileSync(this.file(rel), JSON.stringify(obj) + "\n", "utf8");
  }

  private readJsonl<T>(rel: string, schema: z.ZodType<T>): T[] {
    const p = this.file(rel);
    if (!fs.existsSync(p)) return [];
    const out: T[] = [];
    const lines = fs.readFileSync(p, "utf8").split(/\r?\n/);
    lines.forEach((line, i) => {
      if (!line.trim()) return;
      let json: unknown;
      try {
        json = JSON.parse(line);
      } catch {
        throw new VaultError(rel, `line ${i + 1} is not valid JSON`);
      }
      const parsed = schema.safeParse(json);
      if (!parsed.success) throw new VaultError(rel, `line ${i + 1}: ${formatIssues(parsed.error)}`);
      out.push(parsed.data);
    });
    return out;
  }

  appendCapture(c: Capture): void {
    this.appendJsonl(FILES.captures, CaptureSchema.parse(c));
  }
  captures(): Capture[] {
    return this.readJsonl(FILES.captures, CaptureSchema);
  }
  // ---------- undo (snapshots of small vault files before each local change) ----------

  private undoFiles(): string[] {
    const files = [FILES.preferences, ...Object.keys(COLLECTIONS).map((n) => FILES[n as CollectionName])];
    return files;
  }

  /** Copy the editable JSON files (and today's page) so the next change can be undone. */
  snapshot(label: string, dailyFile?: string): string {
    const id = `${Date.now()}`;
    const dir = this.file(path.join(".undo", id));
    fs.mkdirSync(dir, { recursive: true });
    const files = [...this.undoFiles(), ...(dailyFile ? [dailyFile] : [])];
    const manifest: Record<string, boolean> = {};
    for (const rel of files) {
      const src = this.file(rel);
      const exists = fs.existsSync(src);
      manifest[rel] = exists;
      if (exists) {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.copyFileSync(src, path.join(dir, rel));
      }
    }
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ label, files: manifest }));
    // Keep the last 30 snapshots.
    const all = fs.readdirSync(this.file(".undo")).sort();
    for (const old of all.slice(0, Math.max(0, all.length - 30))) fs.rmSync(this.file(path.join(".undo", old)), { recursive: true, force: true });
    return id;
  }

  /** Restore the most recent snapshot. Returns its label, or undefined when there is nothing to undo. */
  undoLast(): string | undefined {
    const root = this.file(".undo");
    if (!fs.existsSync(root)) return undefined;
    const last = fs.readdirSync(root).sort().pop();
    if (!last) return undefined;
    const dir = path.join(root, last);
    const m = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")) as { label: string; files: Record<string, boolean> };
    for (const [rel, existed] of Object.entries(m.files)) {
      if (existed) atomicWrite(this.file(rel), fs.readFileSync(path.join(dir, rel), "utf8"));
      else fs.rmSync(this.file(rel), { force: true });
    }
    fs.rmSync(dir, { recursive: true, force: true });
    return m.label;
  }

  lastUndoLabel(): string | undefined {
    const root = this.file(".undo");
    if (!fs.existsSync(root)) return undefined;
    const last = fs.readdirSync(root).sort().pop();
    if (!last) return undefined;
    try {
      return (JSON.parse(fs.readFileSync(path.join(root, last, "manifest.json"), "utf8")) as { label: string }).label;
    } catch {
      return undefined;
    }
  }

  /** Copy the vault (minus caches, secrets and undo history) to a dated backup folder; keep the newest `keep`. */
  backup(destRoot: string, stamp: string, keep = 8): string {
    const dest = path.join(destRoot, `Jarvis-${stamp}`);
    const skip = new Set([".cache", ".secrets", ".undo", ".env"]);
    fs.mkdirSync(destRoot, { recursive: true });
    fs.cpSync(this.root, dest, { recursive: true, filter: (src) => !skip.has(path.relative(this.root, src).split(path.sep)[0]) || path.relative(this.root, src) === "" });
    const all = fs.readdirSync(destRoot).filter((n) => n.startsWith("Jarvis-")).sort();
    for (const old of all.slice(0, Math.max(0, all.length - keep))) fs.rmSync(path.join(destRoot, old), { recursive: true, force: true });
    return dest;
  }

  appendFocus(f: FocusSession): void {
    this.appendJsonl(FILES.focus, FocusSessionSchema.parse(f));
  }
  focusSessions(): FocusSession[] {
    return this.readJsonl(FILES.focus, FocusSessionSchema);
  }

  /** Small JSON cache for connector responses (weather, news). Never the source of truth. */
  readCache<T>(key: string, maxAgeMs: number): T | undefined {
    const p = this.file(path.join(FILES.cacheDir, `${key}.json`));
    try {
      const st = fs.statSync(p);
      if (Date.now() - st.mtimeMs > maxAgeMs) return undefined;
      return JSON.parse(fs.readFileSync(p, "utf8")) as T;
    } catch {
      return undefined;
    }
  }
  writeCache(key: string, value: unknown): void {
    try {
      atomicWrite(this.file(path.join(FILES.cacheDir, `${key}.json`)), JSON.stringify(value));
    } catch {
      /* cache is best-effort */
    }
  }

  appendAudit(e: AuditEntry): void {
    this.appendJsonl(FILES.audit, AuditEntrySchema.parse(e));
  }
  audit(): AuditEntry[] {
    return this.readJsonl(FILES.audit, AuditEntrySchema);
  }

  // ---------- Daily log (Markdown) ----------

  dailyPath(date: string): string {
    return this.file(path.join(FILES.dailyDir, `${date}.md`));
  }

  readDaily(date: string): string | undefined {
    const p = this.dailyPath(date);
    return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : undefined;
  }

  /** Lines under a `## Section` heading of a day's log, without the bullet. */
  dailySection(date: string, section: string): string[] {
    const text = this.readDaily(date);
    if (!text) return [];
    const { start, end, lines } = locateSection(text, section);
    if (start < 0) return [];
    return lines
      .slice(start + 1, end)
      .map((l) => l.trim())
      .filter((l) => l.startsWith("- "))
      .map((l) => l.slice(2));
  }

  appendDaily(date: string, heading: string, section: string, line: string): void {
    const text = this.readDaily(date) ?? `# ${heading}\n`;
    const { start, end, lines } = locateSection(text, section);
    if (start < 0) {
      const trimmed = lines.join("\n").replace(/\s+$/, "");
      atomicWrite(this.dailyPath(date), `${trimmed}\n\n## ${section}\n- ${line}\n`);
      return;
    }
    let insertAt = end;
    while (insertAt > start + 1 && lines[insertAt - 1].trim() === "") insertAt--;
    lines.splice(insertAt, 0, `- ${line}`);
    atomicWrite(this.dailyPath(date), lines.join("\n").replace(/\s*$/, "\n"));
  }

  /** Replace a whole section (used to store the day's briefing). */
  replaceDailySection(date: string, heading: string, section: string, body: string): void {
    const text = this.readDaily(date) ?? `# ${heading}\n`;
    const { start, end, lines } = locateSection(text, section);
    const block = [`## ${section}`, ...body.replace(/\s+$/, "").split("\n"), ""];
    if (start < 0) {
      const trimmed = lines.join("\n").replace(/\s+$/, "");
      atomicWrite(this.dailyPath(date), `${trimmed}\n\n${block.join("\n")}`);
      return;
    }
    lines.splice(start, end - start, ...block);
    atomicWrite(this.dailyPath(date), lines.join("\n").replace(/\s*$/, "\n"));
  }

  projectNotesPath(slug: string): string {
    return this.file(path.join(FILES.projectsDir, `${slug}.md`));
  }
}

function keyOf(item: unknown): string {
  const o = item as { id?: string; slug?: string };
  return (o.id ?? o.slug) as string;
}

function locateSection(text: string, section: string) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((l) => l.trim().toLowerCase() === `## ${section}`.toLowerCase());
  if (start < 0) return { start, end: -1, lines };
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^#{1,2} /.test(lines[i])) {
      end = i;
      break;
    }
  }
  return { start, end, lines };
}

export function formatIssues(err: z.ZodError): string {
  return err.issues
    .slice(0, 3)
    .map((i) => `${i.path.length ? i.path.join(".") : "(root)"}: ${i.message}`)
    .join("; ");
}
