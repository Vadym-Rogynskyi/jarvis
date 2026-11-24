"use client";
import React from "react";
import { api, fmtTime } from "./client";
import { useApp } from "./AppContext";
import { ProposalCard } from "./ProposalCard";
import { Pill } from "./ui";

interface Draft { id: string; kind: string; revision: number; recipients: string[]; subject: string | null; body: string; attachments: string[]; grounding: { fact: string; source: string }[]; send_status: string; provider_message_id: string | null; updated_at: string }

export function DraftCard({ id }: { id: string }) {
  const { session, toast, refreshKey } = useApp();
  const [d, setD] = React.useState<Draft | null>(null);
  const [edit, setEdit] = React.useState<{ to: string; subject: string; body: string; attachments: string } | null>(null);
  const [proposalId, setProposalId] = React.useState<string | null>(null);
  const [err, setErr] = React.useState<string | null>(null);
  const load = React.useCallback(() => api<Draft>(`drafts/${id}`).then((x) => { setD(x); setEdit({ to: x.recipients.join(", "), subject: x.subject ?? "", body: x.body, attachments: x.attachments.join(", ") }); }), [id]);
  React.useEffect(() => { load().catch((e) => setErr(e.message)); }, [load, refreshKey]);
  if (!d || !edit) return <div className="prop small muted">{err ?? "Loading draft…"}</div>;
  const dirty = edit.to !== d.recipients.join(", ") || edit.subject !== (d.subject ?? "") || edit.body !== d.body || edit.attachments !== d.attachments.join(", ");
  const save = async () => {
    setErr(null);
    try {
      const split = (v: string) => v.split(",").map((x) => x.trim()).filter(Boolean);
      const nd = await api<Draft>(`drafts/${d.id}`, { method: "PATCH", json: { recipients: split(edit.to), subject: edit.subject, body: edit.body, attachments: split(edit.attachments) } });
      setD(nd);
      setProposalId(null);
      toast(`Saved draft revision ${nd.revision}. Any earlier send approval is now invalid.`);
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const copy = async () => {
    const text = `${d.kind === "email" ? `To: ${d.recipients.join(", ")}\nSubject: ${d.subject ?? ""}\n\n` : ""}${d.body}`;
    try {
      await navigator.clipboard.writeText(text);
      toast("Copied to clipboard.");
    } catch {
      toast("Copy failed — select the text and copy manually.");
    }
  };
  const requestSend = async () => {
    setErr(null);
    try {
      const p = await api<{ id: string }>(`drafts/${d.id}/request-send`, { method: "POST" });
      setProposalId(p.id);
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const reconcile = async (decision: "check" | "confirm_sent" | "allow_resend") => {
    const r = await api<{ message: string }>(`drafts/${d.id}/reconcile`, { method: "POST", json: { decision } });
    toast(r.message);
    load();
  };
  return (
    <section className="prop" aria-label="Draft">
      <div className="ph">
        <div className="ptitle">{d.kind === "email" ? "Email draft" : d.kind === "post" ? "Post draft (LinkedIn / Handshake)" : "Draft"}</div>
        <div className="row"><span className="tiny faint">Revision {d.revision}</span><Pill s={d.send_status} /></div>
      </div>
      <div className="stack" style={{ marginTop: 8 }}>
        {d.kind === "email" && (
          <>
            <label className="field">To<input className="input" value={edit.to} onChange={(e) => setEdit({ ...edit, to: e.target.value })} placeholder="name@example.com" /></label>
            <label className="field">Subject<input className="input" value={edit.subject} onChange={(e) => setEdit({ ...edit, subject: e.target.value })} /></label>
          </>
        )}
        <label className="field">Body<textarea className="input" rows={8} value={edit.body} onChange={(e) => setEdit({ ...edit, body: e.target.value })} /></label>
        {d.kind === "email" && <label className="field">Attachments (file names; none are attached automatically)<input className="input" value={edit.attachments} onChange={(e) => setEdit({ ...edit, attachments: e.target.value })} placeholder="None" /></label>}
        {d.grounding.length > 0 && (
          <details>
            <summary>Facts used ({d.grounding.length}) — nothing else was assumed</summary>
            <ul className="reasons">{d.grounding.map((g, i) => <li key={i}>{g.fact} <span className="faint">— {g.source}</span></li>)}</ul>
          </details>
        )}
        {err && <div className="banner err small">{err}</div>}
        <div className="row">
          <button className="btn" onClick={save} disabled={!dirty}>Save changes</button>
          <button className="btn" onClick={copy}>Copy</button>
          {d.kind === "email" && d.send_status !== "sent" && d.send_status !== "unknown" && <button className="btn btn-primary" onClick={requestSend} disabled={dirty}>Review & send…</button>}
          {dirty && <span className="tiny faint">Save before sending — you'll review the final version.</span>}
        </div>
        {d.send_status === "sent" && <div className="banner info small">Sent {fmtTime(d.updated_at, session.timezone)} · provider receipt <span className="mono">{d.provider_message_id}</span></div>}
        {d.send_status === "unknown" && (
          <div className="banner warn small">
            <div>
              The last send timed out, so it may have gone out. Jarvis won't resend until this is resolved.
              <div className="row" style={{ marginTop: 6 }}>
                <button className="btn btn-sm" onClick={() => reconcile("check")}>Check with provider</button>
                <button className="btn btn-sm" onClick={() => reconcile("confirm_sent")}>It was sent</button>
                <button className="btn btn-sm" onClick={() => reconcile("allow_resend")}>Not sent — allow resend</button>
              </div>
            </div>
          </div>
        )}
        {proposalId && <ProposalCard id={proposalId} onChange={load} />}
      </div>
    </section>
  );
}

interface WatchPreview { name: string; spec: Record<string, any>; scheduleRule: string; scheduleText: string; timezone: string; matchingRules: string[]; paidServices: string; nextRunAt: string } // eslint-disable-line @typescript-eslint/no-explicit-any
const DAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];
export function WatchPreviewCard({ preview, onSaved }: { preview: WatchPreview; onSaved?: (id: string) => void }) {
  const { toast, refresh, session } = useApp();
  const parsed = Object.fromEntries(preview.scheduleRule.split(";").map((x) => x.split("=")));
  const [name, setName] = React.useState(preview.name);
  const [query, setQuery] = React.useState(preview.spec.query);
  const [states, setStates] = React.useState<string>(preview.spec.geography.states.join(", "));
  const [days, setDays] = React.useState<string[]>((parsed.BYDAY ?? DAYS.join(",")).split(","));
  const [time, setTime] = React.useState(`${String(parsed.BYHOUR).padStart(2, "0")}:${String(parsed.BYMINUTE).padStart(2, "0")}`);
  const [threshold, setThreshold] = React.useState(preview.spec.threshold);
  const [channel, setChannel] = React.useState(preview.spec.channel);
  const [urls, setUrls] = React.useState<string>(preview.spec.sources.filter((x: string) => x.startsWith("url:")).map((x: string) => x.slice(4)).join(", "));
  const [saved, setSaved] = React.useState<{ id: string; summary: string } | null>(null);
  const [busy, setBusy] = React.useState(false);
  const enable = async () => {
    setBusy(true);
    try {
      const [h, m] = time.split(":").map(Number);
      const urlSources = urls.split(",").map((u) => u.trim()).filter((u) => /^https?:\/\//.test(u)).map((u) => `url:${u}`);
      const keep = preview.spec.sources.filter((x: string) => !x.startsWith("url:"));
      const sources = [...keep, ...urlSources];
      if (!sources.length) throw new Error("Add at least one source URL (or configure live search).");
      const spec = { ...preview.spec, sources, query, threshold, channel, geography: { ...preview.spec.geography, states: states.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean) } };
      const r = await api<{ watch: { id: string }; baseline: { summary: string } | null }>("watches", { method: "POST", json: { name, spec, scheduleRule: `FREQ=WEEKLY;BYDAY=${days.join(",")};BYHOUR=${h};BYMINUTE=${m}`, enable: true } });
      setSaved({ id: r.watch.id, summary: r.baseline?.summary ?? "Saved." });
      toast("Watch enabled.");
      refresh();
      onSaved?.(r.watch.id);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (saved) return <div className="prop"><div className="ptitle">Watch enabled</div><p className="small">{saved.summary}</p><a className="btn btn-sm" href={`/watchlist?watch=${saved.id}`}>Open in Watchlist</a></div>;
  return (
    <section className="prop" aria-label="Watch preview">
      <div className="ph"><div className="ptitle">Watch preview</div><Pill s="draft">not saved</Pill></div>
      <div className="form-grid" style={{ marginTop: 10 }}>
        <label className="field">Name<input className="input" value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label className="field">Query<input className="input" value={query} onChange={(e) => setQuery(e.target.value)} /></label>
        <label className="field">States (geography)<input className="input" value={states} onChange={(e) => setStates(e.target.value)} /></label>
        <label className="field">Time ({preview.timezone})<input className="input" type="time" value={time} onChange={(e) => setTime(e.target.value)} /></label>
        <label className="field">Alert when<select className="input" value={threshold} onChange={(e) => setThreshold(e.target.value)}><option value="new_or_changed">New, changed or removed</option><option value="new_only">New listings only</option><option value="deadline_changes">Deadline changes only</option></select></label>
        {session.mode === "personal" && <label className="field">Job-board URLs (comma separated, read via schema.org JobPosting)<input className="input" value={urls} onChange={(e) => setUrls(e.target.value)} placeholder="https://…" /></label>}
        <label className="field">Channel<select className="input" value={channel} onChange={(e) => setChannel(e.target.value)}><option value="inbox">In-app inbox</option><option value="email">Email</option><option value="both">Both</option></select></label>
      </div>
      <fieldset className="row" style={{ border: "none", padding: 0, margin: "10px 0" }}>
        <legend className="tiny faint">Days</legend>
        {DAYS.map((d) => (
          <label key={d} className="chip"><input type="checkbox" checked={days.includes(d)} onChange={(e) => setDays(e.target.checked ? DAYS.filter((x) => days.includes(x) || x === d) : days.filter((x) => x !== d))} /> {d}</label>
        ))}
      </fieldset>
      <dl className="kv">
        <dt>Matching</dt><dd><ul className="reasons" style={{ marginTop: 0 }}>{preview.matchingRules.map((r) => <li key={r}>{r}</li>)}</ul></dd>
        <dt>Sources</dt><dd>{preview.spec.sources.map((s: string) => (s === "search" ? "Live web search" : s === "board" ? "Coastal & Carolinas Athletics Jobs (fictional)" : s === "conf" ? "Conference Job Board (fictional)" : s.replace(/^url:/, ""))).join("; ")}</dd>
        <dt>Schedule</dt><dd>{preview.scheduleText}; first run {fmtTime(preview.nextRunAt, session.timezone)}</dd>
        <dt>Paid use</dt><dd>{preview.paidServices}</dd>
        <dt>Authorizes</dt><dd>Scheduled checks and alerts only. It never contacts employers or changes your calendar.</dd>
      </dl>
      <div className="row">
        <button className="btn btn-primary" onClick={enable} disabled={busy || !days.length}>{busy ? "Enabling…" : "Enable watch"}</button>
        <span className="tiny faint">Enabling records a baseline now; you're alerted only about changes after it.</span>
      </div>
    </section>
  );
}
