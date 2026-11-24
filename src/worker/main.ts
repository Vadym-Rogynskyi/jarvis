/**
 * Durable worker: `npm run worker`. Must stay online for scheduled watches and morning briefs.
 * Every 30 s it heartbeats, turns due occurrences into jobs, runs them, and delivers due notifications.
 * `npm run worker -- --once` runs a single tick (useful with system cron).
 */
import { systemClock } from "@/lib/clock";
import { getDb } from "@/lib/db";
import { log } from "@/lib/log";
import { tick } from "@/features/scheduler";

for (const f of [".env.local", ".env"]) {
  try {
    process.loadEnvFile(f);
  } catch {
    /* optional */
  }
}
const once = process.argv.includes("--once");
const interval = Number(process.env.WORKER_INTERVAL_SECONDS ?? 30) * 1000;
const workerId = `worker-${process.pid}`;
let stopping = false;
let running: Promise<unknown> | null = null;

async function loop() {
  getDb("personal"); // migrate before first tick
  log.info("worker started", { workerId, intervalMs: interval });
  do {
    try {
      running = tick({ workerId, kind: "worker", clock: systemClock });
      const r = (await running) as Awaited<ReturnType<typeof tick>>;
      if (r.jobs.length || r.delivered) log.info("tick", { scheduled: r.scheduled, jobs: r.jobs.map((j) => `${j.kind}:${j.ok ? "ok" : "failed"}`), delivered: r.delivered });
    } catch (e) {
      log.error("tick failed", { error: (e as Error).message });
    } finally {
      running = null;
    }
    if (once || stopping) break;
    await new Promise((r) => setTimeout(r, interval));
  } while (!stopping);
  log.info("worker stopped", { workerId });
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    if (stopping) process.exit(1);
    stopping = true;
    log.info(`received ${sig}; finishing the current tick (leases on unfinished jobs expire in 5 min and are resumed)`);
    await running;
    process.exit(0);
  });
}
loop();
