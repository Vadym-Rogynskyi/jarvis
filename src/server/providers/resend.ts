import { fetchWithPolicy } from "./http";
import { providerError } from "./types";

/** Notification email via Resend (only to the owner's verified address). */
export const resendConfigured = () => !!(process.env.RESEND_API_KEY && process.env.NOTIFY_FROM_EMAIL);

export function resendNotifier(fetchImpl: typeof fetch = fetch) {
  return {
    async send(to: string, subject: string, text: string, idempotencyKey: string) {
      const res = await fetchWithPolicy("https://api.resend.com/emails", {
        method: "POST",
        fetchImpl,
        timeoutMs: 10_000,
        headers: { authorization: `Bearer ${process.env.RESEND_API_KEY}`, "content-type": "application/json", "Idempotency-Key": idempotencyKey },
        body: JSON.stringify({ from: process.env.NOTIFY_FROM_EMAIL, to: [to], subject, text }),
      });
      if (!res.ok) throw providerError(res.status >= 500 ? "unavailable" : "bad_response", `Resend ${res.status}`, res.status >= 500);
      const j = (await res.json()) as { id: string };
      return { id: j.id };
    },
  };
}
