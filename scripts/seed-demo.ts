/** Seeds one fictional demo workspace into the DEMO database (never the personal one) and prints its id. */
import { getDb } from "@/lib/db";
import { seedDemoWorkspace } from "@/server/demo/seed";
const id = `vis_cli_${Date.now()}`;
await seedDemoWorkspace(getDb("demo"), id);
console.log(`Seeded fictional demo workspace ${id}. Visitors normally get their own via /demo.`);
