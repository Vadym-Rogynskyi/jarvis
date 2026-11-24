/** Configuration checker: reports which variables are present WITHOUT printing their values. */
export interface ConfigItem {
  name: string;
  required: "always" | "production" | "optional";
  purpose: string;
  present: boolean;
  problem?: string;
}
const ITEMS: Omit<ConfigItem, "present">[] = [
  { name: "SESSION_SECRET", required: "production", purpose: "Signs session cookies and encrypts stored OAuth tokens (≥ 32 chars). Auto-generated locally." },
  { name: "ANTHROPIC_API_KEY", required: "optional", purpose: "Claude model for conversation + live web research. Without it Jarvis uses its local engine and research is unavailable." },
  { name: "ANTHROPIC_MODEL", required: "optional", purpose: "Model id (default claude-sonnet-5-5)." },
  { name: "GOOGLE_CLIENT_ID", required: "optional", purpose: "Google Calendar OAuth client." },
  { name: "GOOGLE_CLIENT_SECRET", required: "optional", purpose: "Google Calendar OAuth secret." },
  { name: "GOOGLE_REDIRECT_URI", required: "optional", purpose: "OAuth callback, e.g. http://localhost:3000/api/integrations/google/callback" },
  { name: "RESEND_API_KEY", required: "optional", purpose: "Email notifications to your verified address." },
  { name: "NOTIFY_FROM_EMAIL", required: "optional", purpose: "Sender address on a domain verified in Resend." },
  { name: "CRON_SECRET", required: "optional", purpose: "Bearer token for POST /api/cron/tick when using an external cron instead of the worker (≥ 16 chars)." },
  { name: "DEPLOYMENT_MODE", required: "optional", purpose: "Set to “demo” for the public, demo-only deployment." },
  { name: "JARVIS_DATA_DIR", required: "optional", purpose: "Where SQLite files live (default ./data)." },
];
export function configReport(env: NodeJS.ProcessEnv = process.env): ConfigItem[] {
  return ITEMS.map((i) => {
    const v = env[i.name];
    const present = !!v && v.trim().length > 0;
    let problem: string | undefined;
    if (i.name === "SESSION_SECRET" && present && v!.length < 32) problem = "must be at least 32 characters";
    if (i.name === "CRON_SECRET" && present && v!.length < 16) problem = "must be at least 16 characters";
    if (i.name.startsWith("GOOGLE_")) {
      const all3 = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REDIRECT_URI"].every((k) => env[k]);
      const any = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REDIRECT_URI"].some((k) => env[k]);
      if (any && !all3 && !present) problem = "set all three GOOGLE_* variables together";
    }
    if (i.name === "NOTIFY_FROM_EMAIL" && env.RESEND_API_KEY && !present) problem = "required when RESEND_API_KEY is set";
    return { ...i, present, problem };
  });
}
