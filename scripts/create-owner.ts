/** npm run owner:create -- --email you@example.com --name Vadym   (prompts for the password) */
import readline from "node:readline";
import { getDb, one, run } from "@/lib/db";
import { systemClock } from "@/lib/clock";
import { hashPassword } from "@/lib/secrets";
import { createUser } from "@/features/core";

const arg = (k: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : undefined; };
const email = (arg("email") ?? "").toLowerCase();
const name = arg("name") ?? "Vadym";
if (!email.includes("@")) { console.error("Usage: npm run owner:create -- --email you@example.com [--name Vadym]"); process.exit(1); }
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const password: string = process.env.OWNER_PASSWORD ?? (await new Promise((r) => rl.question("Password (10+ chars): ", r)));
rl.close();
if (password.length < 10) { console.error("Password must be at least 10 characters."); process.exit(1); }
const db = getDb("personal");
const existing = one<{ id: string }>(db, "SELECT id FROM users WHERE email = ?", email);
if (existing) { run(db, "UPDATE users SET password_hash = ? WHERE id = ?", hashPassword(password), existing.id); console.log(`Updated password for ${email}.`); }
else { createUser({ db, clock: systemClock }, { kind: "owner", displayName: name, email, passwordHash: hashPassword(password) }); console.log(`Created owner ${name} <${email}>. Sign in at /, then finish onboarding.`); }
