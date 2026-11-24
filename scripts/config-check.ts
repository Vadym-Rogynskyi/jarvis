/** Reports which settings are present without printing any values. Exit code 1 if something is misconfigured. */
import fs from "node:fs";
import { configReport } from "@/server/config";
for (const f of [".env.local", ".env"]) if (fs.existsSync(f)) process.loadEnvFile?.(f);
let bad = false;
console.log("Jarvis configuration (values are never printed)\n");
for (const c of configReport()) {
  const mark = c.problem ? "✗" : c.present ? "✓" : c.required === "always" ? "✗" : "·";
  if (c.problem || (!c.present && c.required === "always")) bad = true;
  if (!c.present && c.required === "production" && (process.env.NODE_ENV === "production" || process.env.VERCEL)) bad = true;
  console.log(`${mark} ${c.name.padEnd(22)} ${c.present ? "set    " : "missing"}  ${c.problem ? `PROBLEM: ${c.problem}` : c.purpose}`);
}
console.log("\nOptional items can stay missing: Jarvis shows the exact connection step in Settings → Integrations.");
process.exit(bad ? 1 : 0);
