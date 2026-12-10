// Claude Code PostToolUse hook: lint the file that was just edited.
// Exit 2 sends the lint errors back to Claude so it fixes them right away.
import { spawnSync } from "node:child_process";
import path from "node:path";

let input = "";
for await (const chunk of process.stdin) input += chunk;
let file;
try {
  file = JSON.parse(input).tool_input?.file_path;
} catch {
  process.exit(0);
}
if (!file || !/\.(ts|tsx|mjs)$/.test(file) || file.includes("node_modules")) process.exit(0);

const eslint = path.join(process.cwd(), "node_modules", "eslint", "bin", "eslint.js");
const r = spawnSync(process.execPath, [eslint, "--max-warnings", "0", file], { encoding: "utf8" });
if (r.status !== 0) {
  process.stderr.write(`eslint found problems in ${file}:\n${r.stdout}${r.stderr}`);
  process.exit(2);
}
