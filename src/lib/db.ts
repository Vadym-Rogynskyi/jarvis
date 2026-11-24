import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

/**
 * Thin wrapper over node:sqlite (built into Node >= 22.13, no native build).
 * Personal and demo data live in DIFFERENT database files, so a demo request
 * physically cannot read personal rows: the separation is at the data layer.
 */
export type Db = DatabaseSync;
export type Row = Record<string, unknown>;
export type DbKind = "personal" | "demo";

const root = process.cwd();
export const MIGRATIONS_DIR = path.join(root, "migrations");

export function dataDir(): string {
  const dir = process.env.JARVIS_DATA_DIR || (process.env.VERCEL ? "/tmp/jarvis" : path.join(root, "data"));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function dbPath(kind: DbKind): string {
  if (kind === "personal" && process.env.JARVIS_DB) return process.env.JARVIS_DB;
  if (kind === "demo" && process.env.JARVIS_DEMO_DB) return process.env.JARVIS_DEMO_DB;
  return path.join(dataDir(), kind === "personal" ? "jarvis.db" : "demo.db");
}

// Silence the one-time ExperimentalWarning for node:sqlite only.
const origEmit = process.emitWarning;
process.emitWarning = function (warning: string | Error, ...rest: unknown[]) {
  const msg = typeof warning === "string" ? warning : warning?.message;
  if (msg && msg.includes("SQLite is an experimental feature")) return;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (origEmit as any).call(process, warning, ...rest);
} as typeof process.emitWarning;

export function openDb(file: string): Db {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  migrate(db);
  return db;
}

const g = globalThis as unknown as { __jarvisDbs?: Map<string, Db> };
export function getDb(kind: DbKind): Db {
  g.__jarvisDbs ??= new Map();
  const file = dbPath(kind);
  let db = g.__jarvisDbs.get(file);
  if (!db) {
    db = openDb(file);
    g.__jarvisDbs.set(file, db);
  }
  return db;
}

export function migrate(db: Db): string[] {
  db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
  const applied = new Set((db.prepare("SELECT name FROM schema_migrations").all() as Row[]).map((r) => String(r.name)));
  const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
  const ran: string[] = [];
  for (const f of files) {
    if (applied.has(f)) continue;
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, f), "utf8");
    tx(db, () => {
      db.exec(sql);
      db.prepare("INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)").run(f, new Date().toISOString());
    });
    ran.push(f);
  }
  return ran;
}

/** Run fn in a transaction. Nested calls join the outer transaction via savepoints. */
let depth = 0;
export function tx<T>(db: Db, fn: () => T): T {
  const sp = `sp${depth}`;
  db.exec(depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${sp}`);
  depth++;
  try {
    const out = fn();
    depth--;
    db.exec(depth === 0 ? "COMMIT" : `RELEASE ${sp}`);
    return out;
  } catch (e) {
    depth--;
    db.exec(depth === 0 ? "ROLLBACK" : `ROLLBACK TO ${sp}; RELEASE ${sp}`);
    throw e;
  }
}

type P = SQLInputValue | undefined | boolean;
const norm = (params: P[]) => params.map((p) => (p === undefined ? null : typeof p === "boolean" ? (p ? 1 : 0) : p)) as SQLInputValue[];

export function all<T = Row>(db: Db, sql: string, ...params: P[]): T[] {
  return db.prepare(sql).all(...norm(params)) as T[];
}
export function one<T = Row>(db: Db, sql: string, ...params: P[]): T | undefined {
  return db.prepare(sql).get(...norm(params)) as T | undefined;
}
export function run(db: Db, sql: string, ...params: P[]) {
  return db.prepare(sql).run(...norm(params));
}

export function parseJson<T>(v: unknown, fallback: T): T {
  if (typeof v !== "string" || !v) return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
}
