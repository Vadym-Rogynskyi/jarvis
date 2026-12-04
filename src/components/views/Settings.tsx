"use client";
import React from "react";
import { api, fmtTime } from "../client";
import { useApp } from "../AppContext";
import { Pill, useAsync } from "../ui";

/* eslint-disable @typescript-eslint/no-explicit-any */
const TABS = ["profile", "integrations", "memory", "delivery", "privacy", "costs"] as const;
type Tab = (typeof TABS)[number];

export function SettingsView() {
  const [tab, setTab] = React.useState<Tab>("profile");
  React.useEffect(() => {
    const t = new URLSearchParams(location.search).get("tab") as Tab | null;
    if (t && TABS.includes(t)) setTab(t);
  }, []);
  return (
    <div>
      <div className="tabs" role="tablist" aria-label="Settings sections">
        {TABS.map((t) => (
          <button key={t} role="tab" aria-selected={tab === t} onClick={() => { setTab(t); history.replaceState(null, "", `/settings?tab=${t}`); }}>
            {t[0].toUpperCase() + t.slice(1)}
          </button>
        ))}
      </div>
      {tab === "profile" && <Profile />}
      {tab === "integrations" && <Integrations />}
      {tab === "memory" && <Memory />}
      {tab === "delivery" && <Delivery />}
      {tab === "privacy" && <Privacy />}
      {tab === "costs" && <Costs />}
    </div>
  );
}

export const TIMEZONES = ["America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles", "Europe/Kyiv", "Europe/London", "Europe/Berlin", "UTC"];

export function ProfileForm({ onSaved, submitLabel = "Save" }: { onSaved?: () => void; submitLabel?: string }) {
  const { toast } = useApp();
  const prefs = useAsync<any>(() => api("settings"), []);
  const [p, setP] = React.useState<any>(null);
  React.useEffect(() => {
    if (prefs.data) setP({ ...prefs.data, topicsText: prefs.data.topics.join(", ") });
  }, [prefs.data]);
  if (!p) return <p className="muted">Loading…</p>;
  const f = (k: string) => ({ value: p[k] ?? "", onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setP({ ...p, [k]: e.target.value }) });
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const { topicsText, ...rest } = p;
      await api("settings", { method: "PATCH", json: { display_name: rest.display_name, timezone: rest.timezone, working_start: rest.working_start, working_end: rest.working_end, quiet_start: rest.quiet_start, quiet_end: rest.quiet_end, buffer_minutes: Number(rest.buffer_minutes), briefing_time: rest.briefing_time, briefing_days: rest.briefing_days, answer_length: rest.answer_length, language: rest.language, notification_channel: rest.notification_channel, topics: topicsText.split(",").map((t: string) => t.trim()).filter(Boolean) } });
      toast("Saved.");
      onSaved?.();
    } catch (er) {
      toast((er as Error).message);
    }
  };
  return (
    <form className="stack" onSubmit={save}>
      <div className="form-grid">
        <label className="field">Name<input className="input" {...f("display_name")} /></label>
        <label className="field">Timezone<select className="input" {...f("timezone")}>{[...new Set([p.timezone, ...TIMEZONES])].map((t) => <option key={t}>{t}</option>)}</select></label>
        <label className="field">Working hours start<input className="input" type="time" {...f("working_start")} /></label>
        <label className="field">Working hours end<input className="input" type="time" {...f("working_end")} /></label>
        <label className="field">Quiet hours start<input className="input" type="time" {...f("quiet_start")} /></label>
        <label className="field">Quiet hours end<input className="input" type="time" {...f("quiet_end")} /></label>
        <label className="field">Buffer between events (min)<input className="input" type="number" min={0} max={60} {...f("buffer_minutes")} /></label>
        <label className="field">Morning brief time<input className="input" type="time" {...f("briefing_time")} /></label>
        <label className="field">Brief days<select className="input" {...f("briefing_days")}><option value="MO,TU,WE,TH,FR">Weekdays</option><option value="MO,TU,WE,TH,FR,SA,SU">Every day</option><option value="MO">Mondays only</option></select></label>
        <label className="field">Answer length<select className="input" {...f("answer_length")}><option value="short">Short</option><option value="medium">Medium</option><option value="detailed">Detailed</option></select></label>
        <label className="field">Language<select className="input" {...f("language")}><option value="en">English</option><option value="uk">Українська (needs model)</option><option value="ru">Русский (needs model)</option></select></label>
        <label className="field">Notify via<select className="input" {...f("notification_channel")}><option value="inbox">In-app inbox</option><option value="email">Email</option><option value="both">Both</option></select></label>
      </div>
      <label className="field">Topics (editable suggestions)<input className="input" value={p.topicsText} onChange={(e) => setP({ ...p, topicsText: e.target.value })} /></label>
      <div><button className="btn btn-primary" type="submit">{submitLabel}</button></div>
    </form>
  );
}
function Profile() {
  return <section className="card"><h2>Profile & schedule</h2><ProfileForm /></section>;
}

function Integrations() {
  const { session, toast } = useApp();
  const st = useAsync<any>(() => api("status"), []);
  const connect = async (allowSend: boolean, allowBills = false) => {
    try {
      const r = await api<{ url: string }>("integrations/google/start", { method: "POST", json: { allowSend, allowBills } });
      location.href = r.url;
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const disconnect = async (id: string) => {
    await api(`integrations/${id}/disconnect`, { method: "POST" });
    toast("Disconnected. Cached data stays available.");
    st.reload();
  };
  const sync = async () => {
    const r = await api<any>("calendar/sync", { method: "POST" });
    toast(r.ok ? "Calendar synced." : `Sync failed: ${r.error}`);
    st.reload();
  };
  return (
    <div className="stack">
      {st.data?.integrations.map((i: any) => (
        <section key={i.id} className="card">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <h2 style={{ margin: 0 }}>{i.label}</h2>
            <Pill s={i.status} />
          </div>
          <dl className="kv">
            <dt>Configured</dt><dd>{i.configured ? "Yes" : "No"}</dd>
            <dt>Connected</dt><dd>{i.connected ? "Yes" : "No"}</dd>
            {"lastSuccessAt" in i && (<><dt>Last succeeded</dt><dd>{i.lastSuccessAt ? fmtTime(i.lastSuccessAt, session.timezone) : "Never"}</dd></>)}
            {i.lastError && (<><dt>Last error</dt><dd className="small" style={{ color: "var(--amber)" }}>{i.lastError}</dd></>)}
          </dl>
          {i.nextStep && <div className="banner info small">Next step: {i.nextStep}</div>}
          {i.id === "google_calendar" && session.mode === "personal" && i.configured && (
            <div className="row" style={{ marginTop: 10 }}>
              {i.status !== "connected" ? (
                <>
                  <button className="btn btn-primary" onClick={() => connect(false)}>{i.status === "revoked" ? "Reconnect" : "Connect"} Google Calendar</button>
                  <button className="btn" onClick={() => connect(true)}>Connect + allow sending email</button>
                  <button className="btn" onClick={() => connect(false, true)}>Connect + watch my bills (read-only)</button>
                </>
              ) : (
                <>
                  <button className="btn" onClick={sync}>Sync now</button>
                  {!i.gmailRead && <button className="btn" onClick={() => connect(i.gmailSend, true)} title="Adds Gmail read-only access. Jarvis can read bill emails but can never send, delete or pay.">Add bill watching (read-only)</button>}
                  <button className="btn btn-danger" onClick={() => disconnect("google_calendar")}>Disconnect</button>
                </>
              )}
            </div>
          )}
        </section>
      ))}
      {session.mode === "personal" && st.data?.config && (
        <section className="card">
          <h2>Configuration check</h2>
          <p className="small muted">Values are never displayed. Run <span className="mono">npm run config:check</span> for the same report in a terminal.</p>
          <table className="t"><tbody>{st.data.config.map((c: any) => <tr key={c.name}><td className="mono">{c.name}</td><td><Pill s={c.present ? "ok" : c.required === "production" ? "partial" : "not_configured"}>{c.present ? "set" : "missing"}</Pill></td><td className="small muted">{c.purpose}</td></tr>)}</tbody></table>
        </section>
      )}
    </div>
  );
}

function Memory() {
  const { session, toast } = useApp();
  const tz = session.timezone;
  const mem = useAsync<any[]>(() => api("memory"), []);
  const edit = async (m: any) => {
    const v = prompt(`Correct “${m.topic}”`, m.value);
    if (!v || v === m.value) return;
    try {
      await api(`memory/${m.id}`, { method: "PATCH", json: { value: v } });
      mem.reload();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const expire = async (m: any) => {
    const v = prompt("Expire on (YYYY-MM-DD), or leave empty for never", m.expires_at?.slice(0, 10) ?? "");
    if (v === null) return;
    await api(`memory/${m.id}`, { method: "PATCH", json: { expiresAt: v ? new Date(`${v}T23:59:00`).toISOString() : null, scope: v ? `until ${v}` : null } });
    mem.reload();
  };
  const forget = async (m: any) => {
    if (!confirm(`Forget “${m.topic}”? Its history is cleared too.`)) return;
    await api(`memory/${m.id}`, { method: "DELETE" });
    mem.reload();
  };
  const now = new Date().toISOString();
  return (
    <section className="card">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h2 style={{ margin: 0 }}>Lasting memories</h2>
        <a className="btn btn-sm" href="/api/memory/export">Export</a>
      </div>
      <p className="small muted">Jarvis keeps three kinds of context: the current conversation (temporary), your Library files, and these lasting preferences. A preference is saved only when you say “Remember…” or approve a suggestion. Passwords, tokens and other people&apos;s private details are refused.</p>
      <ul className="list">
        {mem.data?.map((m) => (
          <li key={m.id} className="item" style={{ opacity: m.status === "superseded" ? 0.6 : 1 }}>
            <div className="row" style={{ justifyContent: "space-between" }}>
              <span><b>{m.topic}</b>: {m.value}</span>
              <Pill s={m.status === "active" && m.expires_at && m.expires_at < now ? "stale" : m.status === "active" ? "active" : m.status === "proposed" ? "pending" : "superseded"}>{m.status === "active" && m.expires_at && m.expires_at < now ? "expired" : m.status}</Pill>
            </div>
            <div className="tiny faint">{m.source} · saved {fmtTime(m.created_at, tz)}{m.scope ? ` · scope: ${m.scope}` : ""}{m.expires_at ? ` · expires ${fmtTime(m.expires_at, tz)}` : ""}</div>
            {m.status !== "superseded" && (
              <div className="row" style={{ marginTop: 6 }}>
                <button className="btn btn-sm" onClick={() => edit(m)}>Correct</button>
                <button className="btn btn-sm" onClick={() => expire(m)}>Set expiry</button>
                <button className="btn btn-sm btn-danger" onClick={() => forget(m)}>Forget</button>
              </div>
            )}
          </li>
        ))}
      </ul>
      {!mem.data?.length && <p className="muted small">No memories yet.</p>}
    </section>
  );
}

function Delivery() {
  const { session, toast } = useApp();
  const st = useAsync<any>(() => api("status"), []);
  const prefs = useAsync<any>(() => api("settings"), []);
  const [email, setEmail] = React.useState("");
  React.useEffect(() => {
    setEmail(prefs.data?.verified_email ?? "");
  }, [prefs.data]);
  const s = st.data?.scheduler;
  const mute = async (hours: number | null) => {
    await api("settings", { method: "PATCH", json: { muted_until: hours === null ? null : new Date(Date.now() + hours * 3600_000).toISOString() } });
    toast(hours === null ? "Unmuted." : `Muted for ${hours} hours.`);
    prefs.reload();
  };
  return (
    <div className="stack">
      <section className="card">
        <h2>Scheduler</h2>
        {s && <div className={`banner ${s.operating ? "info" : "warn"}`}>{s.label}</div>}
        <p className="small">Scheduled watches and morning briefs run only while one of these is active:</p>
        <ul className="reasons small">
          <li><b>Worker process</b> — <span className="mono">npm run worker</span> on an always-on machine. It ticks every 30 s; if it was offline, the most recent missed run of each watch runs once when it comes back (older missed runs are skipped, not replayed).</li>
          <li><b>Cron endpoint</b> — an external scheduler calls <span className="mono">POST /api/cron/tick</span> with <span className="mono">Authorization: Bearer $CRON_SECRET</span> (e.g. every 15 min). Runs are only as punctual as the cron interval.</li>
        </ul>
        <p className="small muted">With neither running, Jarvis shows “Manual runs only” and never promises a time it can't keep.</p>
        {session.mode === "demo" && <div className="banner info small">The demo doesn't run a scheduler; use “Run now” on a watch.</div>}
      </section>
      <section className="card">
        <h2>Notifications</h2>
        <div className="form-grid">
          <label className="field">Verified email for alerts<input className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} disabled={session.mode === "demo"} /></label>
        </div>
        <div className="row" style={{ marginTop: 10 }}>
          <button className="btn" disabled={session.mode === "demo"} onClick={async () => { await api("settings", { method: "PATCH", json: { verified_email: email || null } }); toast("Saved."); }}>Save email</button>
          <button className="btn" onClick={() => mute(8)}>Mute 8 h</button>
          <button className="btn" onClick={() => mute(24)}>Mute 24 h</button>
          <button className="btn btn-ghost" onClick={() => mute(null)}>Unmute</button>
          <label className="chip"><input type="checkbox" checked={!!prefs.data?.batch_notifications} onChange={async (e) => { await api("settings", { method: "PATCH", json: { batch_notifications: e.target.checked ? 1 : 0 } }); prefs.reload(); }} /> Batch alerts</label>
        </div>
        <p className="tiny faint">Quiet hours: {prefs.data?.quiet_start}–{prefs.data?.quiet_end} ({prefs.data?.timezone}). Alerts found during quiet hours are held and delivered when they end.{prefs.data?.muted_until ? ` Muted until ${fmtTime(prefs.data.muted_until, session.timezone)}.` : ""}</p>
      </section>
    </div>
  );
}

function Privacy() {
  const { session, toast } = useApp();
  const stop = async () => {
    if (!confirm("Stop all notifications and pause every watch?")) return;
    await api("privacy/stop-notifications", { method: "POST" });
    toast("All notifications stopped and watches paused.");
  };
  const delAll = async () => {
    const v = prompt("This deletes all your Jarvis data on this server. Type DELETE MY DATA to confirm.");
    if (v !== "DELETE MY DATA") return;
    await api("privacy/delete-all", { method: "POST", json: { confirm: v } });
    toast("All data deleted.");
    location.href = "/";
  };
  return (
    <div className="stack">
      <section className="card">
        <h2>Where your information goes</h2>
        <ul className="reasons small">
          <li><b>Stays on your server:</b> tasks, calendar cache, files and their passages, memories, watches, notifications, approvals and activity (SQLite under <span className="mono">data/</span>).</li>
          <li><b>Sent to Anthropic</b> (only if ANTHROPIC_API_KEY is set): your message, recent turns of the current conversation, and the tool results needed for that request (e.g. matching passages, today&apos;s events). Web research queries go to Anthropic&apos;s web search.</li>
          <li><b>Google</b> (only if connected): calendar reads/writes you approve; Gmail send only if you allowed it.</li>
          <li><b>Resend</b> (only if configured): alert emails to your verified address.</li>
          <li><b>Your browser:</b> voice transcription may use the browser vendor&apos;s cloud service; read-aloud uses on-device speech when available.</li>
          <li>Logs omit tokens and document contents. The public demo uses a separate database and never calls these services.</li>
        </ul>
      </section>
      <section className="card">
        <h2>Controls</h2>
        <div className="row">
          <a className="btn" href="/api/export">Export all my data (JSON)</a>
          <a className="btn" href="/api/memory/export">Export memories</a>
          <button className="btn" onClick={stop}>Stop all notifications</button>
          <a className="btn" href="/settings?tab=integrations">Disconnect integrations</a>
          {session.mode === "personal" && <button className="btn btn-danger" onClick={delAll}>Delete all data…</button>}
        </div>
      </section>
    </div>
  );
}

function Costs() {
  const st = useAsync<any>(() => api("status"), []);
  const b = st.data?.budgets;
  if (!b) return <p className="muted">Loading…</p>;
  const row = (label: string, used: number, limit: number) => (
    <tr><td>{label}</td><td>{used} / {limit}</td><td style={{ width: 160 }}><div className="bar"><span style={{ width: `${Math.min(100, (used / Math.max(limit, 1)) * 100)}%` }} /></div></td></tr>
  );
  return (
    <section className="card">
      <h2>Daily budgets ({b.interactive.day})</h2>
      <p className="small muted">Limits reset at midnight in your timezone. When a limit is reached, Jarvis stops that kind of call, tells you what stopped, and falls back to its local engine; your data stays usable. Scheduled work has its own, separate limits.</p>
      <table className="t">
        <thead><tr><th>Lane</th><th>Used</th><th></th></tr></thead>
        <tbody>
          {row("Interactive model calls", b.interactive.modelUsed, b.interactive.modelLimit)}
          {row("Interactive web searches", b.interactive.searchUsed, b.interactive.searchLimit)}
          {row("Scheduled model calls", b.scheduled.modelUsed, b.scheduled.modelLimit)}
          {row("Scheduled web searches", b.scheduled.searchUsed, b.scheduled.searchLimit)}
        </tbody>
      </table>
      <p className="tiny faint">Change limits with DAILY_MODEL_CALLS, DAILY_SEARCH_CALLS, DAILY_SCHEDULED_MODEL_CALLS and DAILY_SCHEDULED_SEARCH_CALLS.</p>
    </section>
  );
}
