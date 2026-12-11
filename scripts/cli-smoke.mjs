// End-to-end smoke test of the real `jarvis` command in a throwaway vault.
// Prints PASS/FAIL per step and exits 1 on any failure. Works on Windows, macOS, Linux.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bin = path.join(root, "bin", "jarvis.mjs");
const vault = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-smoke-"));
const env = { ...process.env, JARVIS_VAULT: vault, JARVIS_NOW: "2026-12-10T07:30", NO_COLOR: "1", JARVIS_OFFLINE: "1" };
let failures = 0;

function jarvis(...args) {
  const r = spawnSync(process.execPath, [bin, ...args], { env, encoding: "utf8", cwd: os.tmpdir(), timeout: 60_000 });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

function step(name, args, check) {
  const r = jarvis(...args);
  let ok = false;
  let why = "";
  try {
    ok = check(r);
  } catch (e) {
    why = e.message;
  }
  if (ok) console.log(`PASS  ${name}`);
  else {
    failures++;
    console.log(`FAIL  ${name}  (exit ${r.code}) ${why}\n${r.out}${r.err}`.trimEnd());
  }
  return r;
}

step("help", ["help"], (r) => r.code === 0 && r.out.includes("jarvis <command>"));
step("init with example data", ["init", "--name", "Smoke", "--example"], (r) => r.code === 0 && r.out.includes("Vault ready"));
step("doctor", ["doctor"], (r) => r.code === 0 && r.out.includes("Jarvis is healthy"));
const cap = step("capture a task", ["capture", "Call the bank tomorrow at 10am !", "--json"], (r) => {
  const j = JSON.parse(r.out);
  return r.code === 0 && j.parsed.kind === "task" && j.parsed.due === "2026-12-11" && j.parsed.dueTime === "10:00";
});
step("tasks lists it", ["tasks"], (r) => r.code === 0 && r.out.includes("Call the bank"));
step("briefing (json)", ["briefing", "--json", "--fixtures"], (r) => {
  const b = JSON.parse(r.out);
  return r.code === 0 && b.sections.length === 15 && b.sections.find((s) => s.id === "priorities").lines.length === 3;
});
step("briefing --save", ["briefing", "--save"], (r) => r.code === 0 && fs.readFileSync(path.join(vault, "daily", "2026-12-10.md"), "utf8").includes("## Briefing"));
const id = JSON.parse(cap.out || "{}").id ?? "missing";
step("done", ["done", id], (r) => r.code === 0 && r.out.includes("done: Call the bank"));
step("dry-run writes nothing", ["capture", "Should not be saved", "--dry-run"], (r) => r.code === 0 && !fs.readFileSync(path.join(vault, "notes.json"), "utf8").includes("Should not"));
step("external action queues when non-interactive", ["outbox", "a@b.c", "Hello", "--fixtures"], (r) => r.code === 0 && r.out.includes("waiting for approval"));
step("pending shows it", ["pending", "--json"], (r) => JSON.parse(r.out).length === 1);
step("audit recorded", ["audit"], (r) => r.code === 0 && r.out.includes("queued"));
step("capture then undo", ["capture", "Smoke undo check"], (r) => r.code === 0);
step("undo removes it", ["undo"], (r) => r.code === 0 && r.out.includes("undid") && !fs.readFileSync(path.join(vault, "tasks.json"), "utf8").includes("Smoke undo check"));
step("track an application", ["job", "add", "Smoke Co", "--role", "Intern", "--deadline", "dec 15"], (r) => r.code === 0 && r.out.includes("2026-12-15"));
step("suggestions", ["suggest", "--fixtures"], (r) => r.code === 0 && r.out.includes("Smoke Co"));
step("set a goal", ["goal", "add", "Smoke goal", "--milestones", "one; two"], (r) => r.code === 0 && r.out.includes("goal: Smoke goal"));
step("journal", ["journal", "--mood", "4", "--win", "smoke"], (r) => r.code === 0 && r.out.includes("mood 4/5"));
step("insights", ["insights"], (r) => r.code === 0 && r.out.includes("Last 30 days"));
step("unknown command exits 2", ["nope"], (r) => r.code === 2);

// The dashboard app: start the server, read the dashboard over HTTP, stop it.
{
  const port = 4700 + Math.floor(Math.random() * 200);
  const child = spawn(process.execPath, [bin, "app", "--no-open", "--port", String(port)], { env, cwd: os.tmpdir(), stdio: "ignore" });
  let ok = false;
  let why = "";
  for (let i = 0; i < 40 && !ok; i++) {
    await new Promise((r) => setTimeout(r, 250));
    try {
      const d = await (await fetch(`http://127.0.0.1:${port}/api/dashboard`)).json();
      const page = await (await fetch(`http://127.0.0.1:${port}/`)).text();
      ok = d.prefs?.name === "Smoke" && Array.isArray(d.tasks) && page.includes("<title>Jarvis</title>");
      why = ok ? "" : JSON.stringify(d).slice(0, 200);
    } catch (e) {
      why = e.message;
    }
  }
  child.kill();
  if (ok) console.log("PASS  app server serves dashboard");
  else {
    failures++;
    console.log(`FAIL  app server serves dashboard  ${why}`);
  }
}

fs.rmSync(vault, { recursive: true, force: true });
console.log(failures ? `\nSMOKE FAILED: ${failures} step(s)` : "\nSMOKE PASSED");
process.exit(failures ? 1 : 0);
