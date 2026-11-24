"use client";
import React from "react";
import { api, fmtTime } from "../client";
import { useApp } from "../AppContext";
import { WatchPreviewCard } from "../Cards";
import { Empty, Pill, useAsync } from "../ui";

/* eslint-disable @typescript-eslint/no-explicit-any */
interface Watch { id: string; name: string; status: string; spec: any; rules: string[]; schedule_rule: string; timezone: string; next_run_at: string | null; last_attempt_at: string | null; last_success_at: string | null; last_error: string | null; spec_version: number }

export function WatchlistView() {
  const { session, refreshKey } = useApp();
  const watches = useAsync<Watch[]>(() => api("watches"), [refreshKey]);
  const status = useAsync<{ scheduler: { operating: boolean; label: string; mode: string; queued: number; dead: number } }>(() => api("status"), [refreshKey]);
  const [text, setText] = React.useState("");
  const [preview, setPreview] = React.useState<any>(null);
  const [err, setErr] = React.useState<string | null>(null);
  const [selected, setSelected] = React.useState<string | null>(null);
  React.useEffect(() => {
    const w = new URLSearchParams(location.search).get("watch");
    if (w) setSelected(w);
  }, []);
  const makePreview = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr(null);
    try {
      setPreview(await api("watches/preview", { method: "POST", json: { text } }));
    } catch (er) {
      setErr((er as Error).message);
    }
  };
  const s = status.data?.scheduler;
  return (
    <div className="stack">
      {s && (
        <div className={`banner ${s.operating ? "info" : "warn"}`} role="status">
          <div>
            <b>{s.operating ? "Scheduler running" : "Manual runs only"}</b> — {s.label}.{" "}
            {!s.operating && session.mode === "personal" && <span className="small">Start <span className="mono">npm run worker</span> (or configure the cron endpoint) for scheduled checks. Until then use “Run now”.</span>}
            {s.dead > 0 && <span className="small"> {s.dead} job(s) failed permanently — see Activity.</span>}
          </div>
        </div>
      )}
      <section className="card" aria-labelledby="new-w">
        <h2 id="new-w">New watch</h2>
        <form onSubmit={makePreview} className="row">
          <label className="sr-only" htmlFor="wtext">Describe what to watch</label>
          <input id="wtext" className="input" style={{ flex: 1, minWidth: 240 }} placeholder="Check every weekday morning for new graduate assistant tennis roles in North Carolina and nearby states" value={text} onChange={(e) => setText(e.target.value)} />
          <button className="btn btn-primary" disabled={text.trim().length < 5}>Preview</button>
        </form>
        {err && <div className="banner err small" style={{ marginTop: 8 }}>{err}</div>}
        {preview && <WatchPreviewCard preview={preview} onSaved={(id) => { setPreview(null); setText(""); setSelected(id); watches.reload(); }} />}
      </section>
      {watches.data?.length === 0 && <Empty>No watches yet. Describe one above; you'll see a preview before anything is saved.</Empty>}
      {watches.data?.map((w) => <WatchCard key={w.id} w={w} expanded={selected === w.id} onToggle={() => setSelected(selected === w.id ? null : w.id)} onChange={watches.reload} />)}
    </div>
  );
}

function WatchCard({ w, expanded, onToggle, onChange }: { w: Watch; expanded: boolean; onToggle: () => void; onChange: () => void }) {
  const { session, toast, refresh, openSource, setOrb } = useApp();
  const tz = session.timezone;
  const [detail, setDetail] = React.useState<any>(null);
  const [busy, setBusy] = React.useState(false);
  const [editing, setEditing] = React.useState(false);
  const [states, setStates] = React.useState(w.spec.geography.states.join(", "));
  const [keywords, setKeywords] = React.useState(w.spec.keywords.join(", "));
  const load = React.useCallback(() => api(`watches/${w.id}`).then(setDetail), [w.id]);
  React.useEffect(() => {
    if (expanded) load();
  }, [expanded, load]);
  const act = async (path: string, method = "POST") => {
    setBusy(true);
    try {
      if (path === "run") setOrb("checking", "Checking listings…");
      const r = await api<any>(`watches/${w.id}${path ? `/${path}` : ""}`, { method });
      if (path === "run") toast(r.alreadyRan ? "This run already happened." : r.summary);
      onChange();
      refresh();
      if (expanded) load();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
      setOrb("ready");
    }
  };
  const saveEdit = async () => {
    await api(`watches/${w.id}`, { method: "PATCH", json: { spec: { geography: { label: w.spec.geography.label, states: states.split(",").map((s: string) => s.trim().toUpperCase()).filter(Boolean) }, keywords: keywords.split(",").map((s: string) => s.trim()).filter(Boolean) } } });
    setEditing(false);
    toast("Saved. Newly in-scope listings will be added quietly on the next run (no alert flood).");
    onChange();
    load();
  };
  return (
    <section className="card" aria-labelledby={`w-${w.id}`}>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h2 id={`w-${w.id}`} style={{ margin: 0 }}>{w.name}</h2>
        <Pill s={w.status} />
      </div>
      <div className="small muted" style={{ marginTop: 4 }}>{w.rules.join(" · ")}</div>
      <dl className="kv">
        <dt>Next run</dt><dd>{w.status === "active" && w.next_run_at ? fmtTime(w.next_run_at, tz) : "—"}</dd>
        <dt>Last success</dt><dd>{w.last_success_at ? fmtTime(w.last_success_at, tz) : "Never"}</dd>
        <dt>Last attempt</dt><dd>{w.last_attempt_at ? fmtTime(w.last_attempt_at, tz) : "Never"}</dd>
        {w.last_error && (<><dt>Last issue</dt><dd className="small" style={{ color: "var(--amber)" }}>{w.last_error}</dd></>)}
      </dl>
      <div className="row">
        <button className="btn btn-primary" onClick={() => act("run")} disabled={busy}>Run now</button>
        {w.status === "active" ? <button className="btn" onClick={() => act("pause")} disabled={busy}>Pause</button> : <button className="btn" onClick={() => act("resume")} disabled={busy}>Resume</button>}
        <button className="btn" onClick={() => setEditing(!editing)}>Edit</button>
        <button className="btn" onClick={onToggle} aria-expanded={expanded}>{expanded ? "Hide history" : "Listings & history"}</button>
        <button className="btn btn-danger" onClick={() => confirm(`Delete “${w.name}” and its history?`) && act("", "DELETE")}>Delete</button>
      </div>
      {editing && (
        <div className="stack" style={{ marginTop: 10 }}>
          <div className="form-grid">
            <label className="field">States<input className="input" value={states} onChange={(e) => setStates(e.target.value)} /></label>
            <label className="field">Required keywords<input className="input" value={keywords} onChange={(e) => setKeywords(e.target.value)} /></label>
          </div>
          <div className="row"><button className="btn btn-primary" onClick={saveEdit}>Save</button><span className="tiny faint">Broadening re-baselines quietly; you're alerted only to genuinely new changes afterwards.</span></div>
        </div>
      )}
      {expanded && detail && (
        <>
          <h3>Current listings ({detail.listings.length})</h3>
          <div className="table-wrap">
            <table className="t">
              <thead><tr><th>Listing</th><th>Location</th><th>Deadline</th><th>State</th><th></th></tr></thead>
              <tbody>
                {detail.listings.map((l: any) => (
                  <tr key={l.listing_key}>
                    <td>{l.organization} — {l.title}<div className="tiny faint">{l.match_reasons.join("; ")}</div></td>
                    <td>{l.location ?? "unlisted"}</td>
                    <td>{l.deadline ?? "unlisted"}</td>
                    <td><Pill s={l.state} /></td>
                    <td><button className="btn btn-sm" onClick={() => openSource({ kind: "listing", ref: `${w.id}:${l.listing_key}`, label: l.title })}>Details</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <h3>Run history</h3>
          <ul className="list">
            {detail.history.map((r: any) => (
              <li key={r.id} className="item">
                <div className="row" style={{ justifyContent: "space-between" }}>
                  <span className="small"><b>{fmtTime(r.started_at, tz)}</b> · {r.trigger}</span>
                  <Pill s={r.status} />
                </div>
                <div className="small muted">{r.summary}</div>
                {r.observations.filter((o: any) => o.change_type !== "baseline").map((o: any) => (
                  <div key={o.id} className="tiny">
                    {o.change_type === "deadline_changed" ? `Deadline changed: ${o.organization} — ${o.title}: ${o.old_value} → ${o.new_value}` : `${o.change_type}: ${o.organization ?? ""} — ${o.title ?? o.listing_key}`}
                  </div>
                ))}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
