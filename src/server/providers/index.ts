import { one } from "@/lib/db";
import { sha256 } from "@/lib/ids";
import type { Ctx, Providers } from "../context";
import { anthropicConfigured, anthropicModel, anthropicResearch } from "./anthropic";
import { fixtureListingProvider, fixtureMailReader, fixtureResearchProvider } from "./fixtures";
import { googleCalendar, googleConfigured, gmailReader, gmailSender } from "./google";
import { liveListingProvider } from "./listings";
import { localCalendar } from "./local-calendar";
import { resendConfigured, resendNotifier } from "./resend";
import type { MailSender } from "./types";

/** Demo "outbox": records a scripted send without contacting anyone. */
export function demoOutbox(): MailSender {
  return {
    id: "demo_outbox",
    live: false,
    async send(m) {
      return { providerMessageId: `demo-outbox-${sha256(m.idempotencyKey).slice(0, 12)}` };
    },
    async findSent() {
      return null;
    },
  };
}

/**
 * Chooses adapters by mode. The demo branch can only ever return fixture/local adapters,
 * so a demo visitor cannot spend model or search credits or send real email.
 */
export function buildProviders(ctx: Ctx): Providers {
  const now = () => ctx.clock.now();
  const local = localCalendar(ctx.db, ctx.userId, now);
  if (ctx.mode === "demo") {
    return { model: null, research: fixtureResearchProvider(), listings: fixtureListingProvider(), calendar: local, mail: demoOutbox(), mailReader: fixtureMailReader(now), emailNotifier: null };
  }
  if (process.env.JARVIS_FIXTURE_PROVIDERS === "1") {
    return { model: null, research: fixtureResearchProvider(), listings: fixtureListingProvider(), calendar: local, mail: demoOutbox(), mailReader: fixtureMailReader(now), emailNotifier: null };
  }
  const research = anthropicConfigured() ? anthropicResearch() : null;
  const conn = one<{ status: string; scopes: string | null }>(ctx.db, "SELECT status, scopes FROM connections WHERE user_id = ? AND provider = 'google_calendar'", ctx.userId);
  const googleOk = googleConfigured() && conn?.status === "connected";
  return {
    model: anthropicConfigured() ? anthropicModel() : null,
    research,
    listings: liveListingProvider(research),
    calendar: googleOk ? googleCalendar({ db: ctx.db, userId: ctx.userId, now }) : local,
    mail: googleOk && conn?.scopes?.includes("gmail.send") ? gmailSender({ db: ctx.db, userId: ctx.userId, now }) : null,
    mailReader: googleOk && conn?.scopes?.includes("gmail.readonly") ? gmailReader({ db: ctx.db, userId: ctx.userId, now }) : null,
    emailNotifier: resendConfigured() ? resendNotifier() : null,
  };
}
