import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { atomicWrite, type Vault } from "../memory/vault";

/**
 * Easy setup: keys and links typed into the app are saved to <vault>/.env (on this PC only,
 * outside the code folder) and applied immediately. Values are never sent back to the page.
 */
export const SETTING_KEYS = ["ANTHROPIC_API_KEY", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "JARVIS_CALENDAR_ICS", "JARVIS_CANVAS_ICS", "JARVIS_EMAIL", "JARVIS_EMAIL_APP_PASSWORD"] as const;
export type SettingKey = (typeof SETTING_KEYS)[number];

export function saveEnvValues(vault: Vault, env: NodeJS.ProcessEnv, values: Partial<Record<SettingKey, string>>): SettingKey[] {
  const file = vault.file(".env");
  const lines = fs.existsSync(file) ? fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "").replace(/\s+$/, "").split(/\r?\n/) : [];
  const changed: SettingKey[] = [];
  for (const key of SETTING_KEYS) {
    if (!(key in values)) continue;
    const raw = (values[key] ?? "").trim();
    if (/[\r\n"]/.test(raw)) throw new Error(`${key} contains characters that aren't allowed`);
    const i = lines.findIndex((l) => l.replace(/^\s*export\s+/, "").startsWith(`${key}=`));
    if (raw) {
      const line = `${key}=${raw}`;
      if (i >= 0) lines[i] = line;
      else lines.push(line);
      env[key] = raw;
    } else {
      if (i >= 0) lines.splice(i, 1);
      delete env[key];
    }
    changed.push(key);
  }
  atomicWrite(file, lines.join("\n").replace(/^\n+/, "").replace(/\n*$/, "\n"));
  return changed;
}

export function settingsStatus(env: NodeJS.ProcessEnv): Record<SettingKey, boolean> {
  return Object.fromEntries(SETTING_KEYS.map((k) => [k, Boolean(env[k]?.trim())])) as Record<SettingKey, boolean>;
}

// ------------------------------------------------------------------ self-update

/** The Jarvis code folder (where bin/jarvis.mjs and package.json live). */
export const repoRoot = () => path.resolve(fileURLToPath(new URL("../../../", import.meta.url)));

export function runCmd(cmd: string, args: string[], cwd: string, timeoutMs = 300_000): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    let out = "";
    const child = spawn(cmd, args, { cwd, shell: process.platform === "win32", windowsHide: true, env: process.env });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout?.on("data", (d) => (out += d));
    child.stderr?.on("data", (d) => (out += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: 1, out: out + e.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, out });
    });
  });
}

export async function checkForUpdate(root = repoRoot()): Promise<{ available: boolean; behind: number; error?: string }> {
  if (!fs.existsSync(path.join(root, ".git"))) return { available: false, behind: 0, error: "Jarvis wasn't installed with git" };
  const fetchR = await runCmd("git", ["fetch", "--quiet", "origin"], root, 60_000);
  if (fetchR.code !== 0) return { available: false, behind: 0, error: "couldn't reach GitHub" };
  const r = await runCmd("git", ["rev-list", "--count", "HEAD..@{u}"], root, 20_000);
  const behind = Number(r.out.trim()) || 0;
  return { available: behind > 0, behind };
}

/** Fast-forward to the latest version on GitHub and install packages. Never discards local changes. */
export async function applyUpdate(root = repoRoot()): Promise<{ ok: boolean; log: string }> {
  // npm install rewrites package-lock.json on Windows; that local change would block the pull. It is generated, so reset it.
  await runCmd("git", ["checkout", "--", "package-lock.json"], root, 30_000);
  const pull = await runCmd("git", ["pull", "--ff-only"], root, 120_000);
  if (pull.code !== 0) return { ok: false, log: pull.out };
  const npm = await runCmd("npm", ["install", "--no-audit", "--no-fund"], root, 600_000);
  return { ok: npm.code === 0, log: `${pull.out}\n${npm.out}`.trim().slice(-4000) };
}
