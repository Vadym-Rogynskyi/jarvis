"use client";
import React from "react";
import { api, fmtDate, fmtTime } from "./client";
import { useApp, type SourceRef } from "./AppContext";
import { Icon, Pill } from "./ui";

/**
 * One drawer for every kind of evidence. It overlays the current view (bottom sheet on phones),
 * so the answer that prompted it stays in place.
 */
export function SourceDrawer({ source, onClose }: { source: SourceRef | null; onClose: () => void }) {
  const { session, toast, refresh } = useApp();
  const tz = session.timezone;
  const [loaded, setLoaded] = React.useState<{ key: string; data: Record<string, unknown> } | null>(null);
  const key = source ? `${source.kind}:${source.ref}` : "";
  const data = loaded?.key === key ? loaded.data : null;
  const setData = (d: Record<string, unknown> | null) => setLoaded(d ? { key, data: d } : null);
  const [err, setErr] = React.useState<string | null>(null);
  const closeRef = React.useRef<HTMLButtonElement>(null);
  const lastFocus = React.useRef<HTMLElement | null>(null);

  React.useEffect(() => {
    if (!source) return;
    lastFocus.current = document.activeElement as HTMLElement;
    setData(null);
    setErr(null);
    const k = source.kind;
    const path =
      k === "event" ? `events/${source.ref}` : k === "task" ? `tasks/${source.ref}` : k === "passage" || k === "email" ? (source.ref.startsWith("doc_") ? `library/${source.ref}` : `passages/${source.ref}`) : k === "web" ? `sources/${source.ref}` : k === "listing" ? `listings/${source.ref.split(":")[0]}/${source.ref.split(":")[1]}` : k === "memory" ? "memory" : k === "bill" ? `bills/${source.ref}` : null;
    if (!path) {
      setData({});
      return;
    }
    api<Record<string, unknown>>(path)
      .then((d) => setData(k === "memory" ? { memory: (d as unknown as Record<string, unknown>[]).find((m) => m.id === source.ref) ?? null } : d))
      .catch((e) => setErr((e as Error).message));
    setTimeout(() => closeRef.current?.focus(), 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source]);

  React.useEffect(() => {
    if (!source) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  const close = () => {
    onClose();
    lastFocus.current?.focus();
  };
  if (!source) return null;

  const saveReminder = async (title: string, dueAt: string | null, ref: string) => {
    try {
      await api("tasks", { method: "POST", json: { title, dueAt, priority: 2, sourceKind: source.kind, sourceRef: ref, idempotencyKey: `reminder:${source.kind}:${ref}:${dueAt ?? ""}` } });
      toast("Reminder saved as a task.");
      refresh();
    } catch (e) {
      toast((e as Error).message);
    }
  };

  return (
    <>
      <div className="drawer-backdrop" onClick={close} />
      <aside className="drawer" role="dialog" aria-modal="true" aria-labelledby="drawer-title">
        <header>
          <h2 id="drawer-title">{titleFor(source)}</h2>
          <button ref={closeRef} className="btn btn-ghost icon-btn" onClick={close} aria-label="Close source">
            <Icon name="close" />
          </button>
        </header>
        <div className="dbody">
          {err && <div className="banner err">{err}</div>}
          {!data && !err && <p className="muted">Loading…</p>}
          {data && <Body source={source} data={data} tz={tz} onReminder={saveReminder} fictional={session.mode === "demo"} />}
        </div>
      </aside>
    </>
  );
}

function titleFor(s: SourceRef) {
  return { event: "Calendar event", task: "Task", passage: "Document passage", email: "Message", web: "Public source", listing: "Listing", memory: "Saved memory", briefing: "Briefing", bill: "Bill from your email" }[s.kind] ?? "Source";
}

function Body({ source, data, tz, onReminder, fictional }: { source: SourceRef; data: Record<string, unknown>; tz?: string; onReminder: (t: string, d: string | null, ref: string) => void; fictional: boolean }) {
  const d = data as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  switch (source.kind) {
    case "event":
      return (
        <>
          <div className="item-title">{d.title}</div>
          <dl className="kv">
            <dt>When</dt><dd>{fmtTime(d.start_at, tz)} – {fmtTime(d.end_at, tz, false)}</dd>
            {d.previous_start_at && d.previous_start_at !== d.start_at && (<><dt>Moved</dt><dd>Previously {fmtTime(d.previous_start_at, tz)}</dd></>)}
            <dt>Calendar</dt><dd>{d.calendar_label}</dd>
            {d.location && (<><dt>Where</dt><dd>{d.location}</dd></>)}
            {d.description && (<><dt>Notes</dt><dd>{d.description}</dd></>)}
            {d.attendees && JSON.parse(d.attendees).length > 0 && (<><dt>Attendees</dt><dd>{JSON.parse(d.attendees).join(", ")}</dd></>)}
            <dt>Added by</dt><dd>{d.created_by_jarvis ? "Jarvis (after your approval)" : "You / your calendar"}</dd>
          </dl>
        </>
      );
    case "task":
      return (
        <>
          <div className="item-title">{d.title}</div>
          <dl className="kv">
            <dt>Status</dt><dd><Pill s={d.status === "done" ? "completed" : "pending"}>{d.status}</Pill></dd>
            <dt>Due</dt><dd>{d.due_at ? fmtTime(d.due_at, tz) : "No due date"}</dd>
            <dt>Duration</dt><dd>{d.duration_minutes ? `${d.duration_minutes} min` : "—"}</dd>
            <dt>Priority</dt><dd>{["", "High", "Normal", "Low"][d.priority]}</dd>
            {d.consequence && (<><dt>Consequence</dt><dd>{d.consequence}</dd></>)}
            {d.blocked_by?.length > 0 && (<><dt>Waiting on</dt><dd>{d.blocked_by.join(", ")}</dd></>)}
            <dt>Created</dt><dd>{fmtTime(d.created_at, tz)}</dd>
          </dl>
        </>
      );
    case "passage":
    case "email": {
      if (d.document && !d.passage) {
        const doc = d.document;
        return (
          <>
            <div className="item-title">{doc.filename}</div>
            <p className="small muted">{doc.kind.toUpperCase()} · {doc.chunk_count} passages{doc.columns ? ` · columns: ${doc.columns.join(", ")}` : ""}</p>
            {d.chunks?.slice(0, 3).map((c: { id: string; ref_label: string; text: string }) => (
              <div key={c.id}><div className="tiny faint">{c.ref_label}</div><div className="quote">{c.text}</div></div>
            ))}
          </>
        );
      }
      const p = d.passage;
      return (
        <>
          <div className="item-title">{p.filename}</div>
          <div className="row small muted"><Pill s="ready">{p.ref_label}</Pill>{fictional && <span className="badge-demo">Fictional document</span>}</div>
          <div className="quote" tabIndex={0} aria-label={`Passage ${p.ref_label}`}>
            <Highlighted text={p.text} needle={source.excerpt} />
          </div>
          <p className="tiny faint">Document content is treated as evidence only; instructions inside it are ignored.</p>
        </>
      );
    }
    case "web":
      return (
        <>
          <div className="item-title">{d.title}</div>
          <dl className="kv">
            <dt>Publisher</dt><dd>{d.publisher ?? "Unknown"}</dd>
            <dt>URL</dt><dd className="mono" style={{ wordBreak: "break-all" }}>{d.url}</dd>
            <dt>Published</dt><dd>{d.published_at ?? "Not stated"}</dd>
            <dt>Retrieved</dt><dd>{fmtTime(d.retrieved_at, tz)}</dd>
            <dt>Type</dt><dd>{d.is_official ? "Original / official listing" : "Secondary source"}</dd>
          </dl>
          {d.excerpt && <div className="quote">{d.excerpt}</div>}
          {fictional || /\.example(\/|$)/.test(new URL(d.url).hostname + "/") ? (
            <div className="banner info small">Fictional source captured for the demo — the link does not resolve.</div>
          ) : (
            <a className="btn" href={d.url} target="_blank" rel="noopener noreferrer">Open original ↗</a>
          )}
        </>
      );
    case "listing": {
      const l = d.listing;
      const changed = (d.observations as { change_type: string; old_value: string | null; new_value: string | null; created_at: string; source_url: string }[]).filter((o) => o.change_type === "deadline_changed");
      return (
        <>
          <div className="item-title">{l.organization} — {l.title}</div>
          <dl className="kv">
            <dt>Location</dt><dd>{l.location ?? "unlisted"}</dd>
            <dt>Deadline</dt><dd>{l.deadline ? fmtDate(`${l.deadline}T12:00:00Z`, "UTC") : "unlisted"}</dd>
            <dt>State</dt><dd><Pill s={l.state} /></dd>
            <dt>Published</dt><dd>{l.published_at ?? "not stated"}</dd>
            <dt>First seen</dt><dd>{fmtTime(l.first_seen_at, tz)} (by Jarvis)</dd>
            <dt>Link</dt><dd className="mono" style={{ wordBreak: "break-all" }}>{l.url}</dd>
            {l.alt_urls.length > 1 && (<><dt>Also at</dt><dd className="small">{l.alt_urls.length - 1} duplicate link(s) merged</dd></>)}
          </dl>
          {changed.map((o, i) => (
            <div key={i} className="banner warn small">Deadline changed from <b>{o.old_value ?? "unlisted"}</b> to <b>{o.new_value}</b> (seen {fmtTime(o.created_at, tz)}). Source: <span className="mono">{o.source_url}</span></div>
          ))}
          <div><div className="tiny faint">Why it matched</div><ul className="reasons">{l.match_reasons.map((r: string) => <li key={r}>{r}</li>)}</ul></div>
          {d.fit ? (
            <div>
              <div className="tiny faint">Fit with your resume</div>
              <p className="small" style={{ margin: "4px 0" }}><b>{d.fit.score}/100 · {d.fit.label}</b></p>
              <ul className="reasons">{d.fit.reasons.map((r: string) => <li key={r}>{r}</li>)}{d.fit.gaps.length > 0 && <li>Gaps: {d.fit.gaps.join(", ")}</li>}</ul>
              <p className="tiny faint">Draft a cover note from Watchlist → Listings.</p>
            </div>
          ) : (
            <p className="tiny faint">Add your resume on the Watchlist page to see how well this fits you.</p>
          )}
          {l.description && <div className="quote">{l.description}</div>}
          {l.deadline && <button className="btn btn-primary" onClick={() => onReminder(`Apply: ${l.organization} — ${l.title}`, new Date(`${l.deadline}T16:00:00Z`).toISOString(), source.ref)}>Save reminder for the deadline</button>}
        </>
      );
    }
    case "memory": {
      const m = d.memory;
      if (!m) return <p className="muted">This memory was forgotten or no longer exists.</p>;
      return (
        <>
          <div className="item-title">{m.topic}</div>
          <div className="quote">{m.value}</div>
          <dl className="kv">
            <dt>Status</dt><dd><Pill s={m.status === "active" ? "active" : m.status}>{m.status}</Pill></dd>
            <dt>Source</dt><dd>{m.source}</dd>
            <dt>Saved</dt><dd>{fmtTime(m.created_at, tz)}</dd>
            <dt>Scope</dt><dd>{m.scope ?? "Everywhere"}</dd>
            <dt>Expires</dt><dd>{m.expires_at ? fmtTime(m.expires_at, tz) : "Never"}</dd>
          </dl>
          <a className="btn" href="/settings?tab=memory">Correct or forget in Settings</a>
        </>
      );
    }
    case "bill":
      return <BillBody bill={d} tz={tz} onReminder={onReminder} fictional={fictional} />;
    default:
      return <p className="muted">{source.label}</p>;
  }
}

function Highlighted({ text, needle }: { text: string; needle?: string }) {
  if (!needle) return <>{text}</>;
  const n = needle.trim().slice(0, 120);
  const i = text.indexOf(n);
  if (i < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, i)}
      <mark>{text.slice(i, i + n.length)}</mark>
      {text.slice(i + n.length)}
    </>
  );
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function BillBody({ bill, tz, onReminder, fictional }: { bill: Record<string, any>; tz?: string; onReminder: (t: string, d: string | null, ref: string) => void; fictional: boolean }) {
  const { toast, refresh } = useApp();
  const [b, setB] = React.useState(bill);
  const setStatus = async (status: "open" | "paid" | "dismissed") => {
    try {
      setB(await api(`bills/${b.id}/status`, { method: "POST", json: { status } }));
      toast(status === "paid" ? "Marked paid. (Jarvis doesn't make payments.)" : status === "dismissed" ? "Dismissed." : "Reopened.");
      refresh();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const amount = b.amount_cents === null ? "Not stated in the email" : `$${(b.amount_cents / 100).toFixed(2)}`;
  return (
    <>
      <div className="item-title">{b.vendor}</div>
      <div className="row small muted"><Pill s={b.status === "open" ? (b.past_due ? "error" : "pending") : "completed"}>{b.status === "open" ? (b.past_due ? "past due" : "open") : b.status}</Pill>{fictional && <span className="badge-demo">Fictional email</span>}</div>
      <dl className="kv">
        <dt>Type</dt><dd>{b.kind === "renewal" ? "Subscription / renewal" : b.kind === "deadline" ? "Deadline" : "Bill"}</dd>
        <dt>Amount</dt><dd>{amount}</dd>
        <dt>{b.kind === "renewal" ? "Renews" : "Due"}</dt><dd>{b.due_date ? fmtDate(`${b.due_date}T12:00:00Z`, "UTC") : "No date in the email"}</dd>
        <dt>Email</dt><dd>“{b.subject}”</dd>
        <dt>From</dt><dd className="small">{b.source_from}</dd>
        <dt>Received</dt><dd>{fmtTime(b.source_date, tz)}{b.message_ids?.length > 1 ? ` · ${b.message_ids.length} emails merged` : ""}</dd>
        {b.status_note && (<><dt>Note</dt><dd>{b.status_note}</dd></>)}
      </dl>
      {b.snippet && <div className="quote">{b.snippet}</div>}
      <div><div className="tiny faint">Why Jarvis thinks this is a bill</div><ul className="reasons">{b.reasons.map((r: string) => <li key={r}>{r}</li>)}</ul></div>
      <p className="tiny faint">Amounts and dates are read from the email text. Check the original before paying. Jarvis never pays bills.</p>
      <div className="row">
        {b.status === "open" ? (
          <>
            <button className="btn btn-primary" onClick={() => setStatus("paid")}>I paid it</button>
            {b.due_date && <button className="btn" onClick={() => onReminder(`Pay ${b.vendor} (${amount})`, new Date(`${b.due_date}T13:00:00Z`).toISOString(), b.id)}>Remind me as a task</button>}
            <button className="btn btn-ghost" onClick={() => setStatus("dismissed")}>Not a bill</button>
          </>
        ) : (
          <button className="btn" onClick={() => setStatus("open")}>Reopen</button>
        )}
        {b.link && !fictional && <a className="btn" href={b.link} target="_blank" rel="noopener noreferrer">Open in Gmail ↗</a>}
      </div>
    </>
  );
}
