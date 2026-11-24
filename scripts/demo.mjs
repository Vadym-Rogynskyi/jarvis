// One-command demo: builds once if needed, then serves the app. Open http://localhost:3000/demo
import { spawnSync, spawn } from "node:child_process";
import fs from "node:fs";
const env = { ...process.env, JARVIS_DATA_DIR: process.env.JARVIS_DATA_DIR ?? "data" };
if (!fs.existsSync(".next/BUILD_ID")) {
  console.log("Building Jarvis (first run only)…");
  const b = spawnSync("npx", ["next", "build"], { stdio: "inherit", env });
  if (b.status !== 0) process.exit(b.status ?? 1);
}
const port = process.env.PORT ?? "3000";
console.log(`\nJarvis demo: http://localhost:${port}/demo  (fictional data, no keys needed)\nPersonal mode: http://localhost:${port}/  · Ctrl+C to stop\n`);
const s = spawn("npx", ["next", "start", "-p", port], { stdio: "inherit", env });
process.on("SIGINT", () => s.kill("SIGINT"));
