"use client";
import React from "react";
import { api, ApiError, fmtTime } from "./client";
import { useApp } from "./AppContext";
import { Pill } from "./ui";

interface Block { start: string; end: string }
interface Proposal {
  id: string;
  kind: "calendar_blocks" | "email_send" | "task_batch" | "memory_save";
  title: string;
  revision: number;
  payload_hash: string;
  target: string;
  status: string;
  expires_at: string;
  payload: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  revisions?: { revision: number; reason: string; created_at: string }[];
  receipts?: Receipt[];
}
interface Receipt { id: string; status: string; message: string; affected: { kind: string; label: string; status: string }[]; undo: unknown; undone_at: string | null; created_at: string; provider_receipt: string | null }

const range = (b: Block, tz?: string) => `${fmtTime(b.start, tz)} – ${new Date(b.end).toLocaleTimeString("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit" })}`;

/**
 * Approval card: shows what will happen, where, to whom and when. Approve sends the exact
 * revision + payload hash being displayed, so a stale card can never approve a newer version.
 */
export function ProposalCard({ id, onChange }: { id: string; onChange?: () => void }) {
  const { session, toast, refresh, refreshKey } = useApp();
  const tz = session.timezone;
  const [p, setP] = React.useState<Proposal | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [msg, setMsg] = React.useState<{ kind: "ok" | "warn" | "err"; text: string } | null>(null);
  const [editing, setEditing] = React.useState(false);
  const [draft, setDraft] = React.useState<unknown>(null);
  const inflight = React.useRef(false);

  const load = React.useCallback(() => api<Proposal>(`proposals/${id}`).then(setP).catch((e) => setMsg({ kind: "err", text: e.message })), [id]);
  React.useEffect(() => {
    load();
  }, [load, refreshKey]);
  if (!p) return <div className="prop muted small">{msg?.text ?? "Loading proposal…"}</div>;
  const receipt = p.receipts?.[0];
  const open = p.status === "pending" || p.status === "partial";

  const approve = async () => {
    if (inflight.current) return; // double-click guard (the server is idempotent too)
    inflight.current = true;
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ outcome: string; message?: string; receipt?: Receipt }>(`proposals/${p.id}/approve`, { method: "POST", json: { revision: p.revision, payloadHash: p.payload_hash } });
      if (r.outcome === "conflict") setMsg({ kind: "warn", text: r.message ?? "Something changed. I recomputed the proposal; review it again." });
      else if (r.outcome === "duplicate") setMsg({ kind: "ok", text: "Already approved — no duplicate changes were made." });
      else setMsg({ kind: r.outcome === "completed" ? "ok" : "warn", text: r.receipt?.message ?? r.outcome });
      await load();
      refresh();
      onChange?.();
    } catch (e) {
      const err = e as ApiError;
      setMsg({ kind: "err", text: err.message });
      await load();
    } finally {
      inflight.current = false;
      setBusy(false);
    }
  };
  const dismiss = async () => {
    await api(`proposals/${p.id}/dismiss`, { method: "POST" });
    await load();
    refresh();
  };
  const undo = async (rid: string) => {
    const r = await api<{ ok: boolean; message: string }>(`receipts/${rid}/undo`, { method: "POST" });
    toast(r.message);
    await load();
    refresh();
  };
  const saveEdit = async () => {
    try {
      await api(`proposals/${p.id}`, { method: "PATCH", json: { payload: draft, reason: "edited by you" } });
      setEditing(false);
      setMsg({ kind: "ok", text: "Saved as a new revision. Review it, then approve." });
      await load();
    } catch (e) {
      setMsg({ kind: "err", text: (e as Error).message });
    }
  };
  const chooseAlternative = async (slots: Block[]) => {
    await api(`proposals/${p.id}`, { method: "PATCH", json: { payload: { blocks: slots, shortfallMinutes: 0, alternatives: [] }, reason: "chose an alternative" } });
    await load();
  };

  return (
    <section className="prop" aria-label={`Proposal: ${p.title}`}>
      <div className="ph">
        <div className="ptitle">{p.title}</div>
        <div className="row">
          <span className="tiny faint">Revision {p.revision}</span>
          <Pill s={p.status} />
        </div>
      </div>
      <dl className="kv">
        <dt>What</dt>
        <dd>{whatText(p)}</dd>
        <dt>Where</dt>
        <dd>{p.target}</dd>
        {p.kind === "email_send" && (<><dt>To</dt><dd>{p.payload.to.join(", ")}</dd></>)}
        <dt>When</dt>
        <dd>{p.kind === "calendar_blocks" ? "Immediately after you approve (availability is rechecked first)" : "Immediately after you approve"}</dd>
      </dl>

      {p.kind === "calendar_blocks" && !editing && (
        <div className="blocks">
          {p.payload.blocks.map((b: Block, i: number) => (
            <div className="block" key={i}>{range(b, tz)} · {p.payload.title}</div>
          ))}
          {p.payload.moveEvent && <div className="small muted">Removes the original “{p.payload.moveEvent.title}” ({range(p.payload.moveEvent.from, tz)}).</div>}
          {p.payload.shortfallMinutes > 0 && <div className="banner warn small">Short by {p.payload.shortfallMinutes} minutes of the {p.payload.requiredMinutes} you asked for.</div>}
          {p.payload.alternatives?.length > 0 && open && (
            <div className="stack">
              <div className="tiny faint">Alternatives</div>
              {p.payload.alternatives.map((a: { label: string; note: string; slots: Block[] }) => (
                <div key={a.label} className="item row" style={{ justifyContent: "space-between" }}>
                  <span className="small"><b>{a.label}</b> — {a.slots.map((s) => range(s, tz)).join(", ")} <span className="muted">({a.note})</span></span>
                  <button className="btn btn-sm" onClick={() => chooseAlternative(a.slots)}>Use this</button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      {p.kind === "calendar_blocks" && editing && <CalendarEdit payload={p.payload} tz={tz} onChange={setDraft} />}
      {p.kind === "task_batch" && !editing && (
        <ul className="list">
          {p.payload.tasks.map((t: { title: string; dueAt?: string | null }, i: number) => (
            <li key={i} className="item small"><b>{t.title}</b>{t.dueAt ? ` — due ${fmtTime(t.dueAt, tz)}` : ""}</li>
          ))}
        </ul>
      )}
      {p.kind === "task_batch" && editing && <TaskEdit payload={p.payload} onChange={setDraft} />}
      {p.kind === "email_send" && <p className="small muted">Subject: “{p.payload.subject}”. Approving sends draft revision {p.payload.draftRevision} exactly as reviewed; any edit invalidates this approval.</p>}

      {msg && <div className={`banner ${msg.kind === "ok" ? "info" : msg.kind === "warn" ? "warn" : "err"} small`} role="alert">{msg.text}</div>}

      {open && (
        <div className="row" style={{ marginTop: 10 }}>
          {!editing ? (
            <>
              <button className="btn btn-primary" disabled={busy || (p.kind === "calendar_blocks" && !p.payload.blocks.length)} onClick={approve} aria-describedby={`ap-${p.id}`}>{busy ? "Applying…" : p.kind === "email_send" ? "Approve & send" : "Approve"}</button>
              {(p.kind === "calendar_blocks" || p.kind === "task_batch") && <button className="btn" onClick={() => { setDraft(p.payload); setEditing(true); }}>Edit</button>}
              <button className="btn btn-ghost" onClick={dismiss}>Dismiss</button>
              <span id={`ap-${p.id}`} className="tiny faint">Approval is bound to revision {p.revision} and expires {fmtTime(p.expires_at, tz)}.</span>
            </>
          ) : (
            <>
              <button className="btn btn-primary" onClick={saveEdit}>Save as new revision</button>
              <button className="btn btn-ghost" onClick={() => setEditing(false)}>Cancel</button>
            </>
          )}
        </div>
      )}
      {receipt && (
        <div className="receipt">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <b>Receipt</b>
            <Pill s={receipt.status} />
          </div>
          <div className="small">{receipt.message}</div>
          <ul className="reasons">{receipt.affected.map((a, i) => <li key={i}>{a.label} — {a.status}</li>)}</ul>
          {receipt.provider_receipt && <div className="tiny faint mono">Provider receipt: {receipt.provider_receipt}</div>}
          {receipt.undo && !receipt.undone_at ? (
            <button className="btn btn-sm" onClick={() => undo(receipt.id)} title="Undo reverses only the local changes listed above.">Undo (local changes only)</button>
          ) : receipt.undone_at ? (
            <div className="tiny faint">Undone {fmtTime(receipt.undone_at, tz)}</div>
          ) : null}
          {receipt.status === "partial" && <button className="btn btn-sm" onClick={approve}>Retry remaining</button>}
        </div>
      )}
    </section>
  );
}

function whatText(p: Proposal) {
  if (p.kind === "calendar_blocks") return `${p.payload.moveEvent ? "Move" : "Add"} ${p.payload.blocks.length} block${p.payload.blocks.length === 1 ? "" : "s"} (${p.payload.requiredMinutes} min requested)`;
  if (p.kind === "task_batch") return `Create ${p.payload.tasks.length} task${p.payload.tasks.length === 1 ? "" : "s"}`;
  if (p.kind === "email_send") return "Send this email";
  return `Save memory: ${p.payload.value}`;
}

function toLocalInput(iso: string, tz?: string) {
  const d = new Date(iso);
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d);
  const g = (t: string) => parts.find((x) => x.type === t)?.value;
  return `${g("year")}-${g("month")}-${g("day")}T${g("hour")}:${g("minute")}`;
}
function fromLocalInput(v: string, tz?: string) {
  // Interpret the wall time in the owner's timezone.
  const guess = new Date(`${v}:00Z`);
  const offset = new Date(guess.toLocaleString("en-US", { timeZone: tz })).getTime() - new Date(guess.toLocaleString("en-US", { timeZone: "UTC" })).getTime();
  return new Date(guess.getTime() - offset).toISOString();
}
function CalendarEdit({ payload, tz, onChange }: { payload: Record<string, any>; tz?: string; onChange: (p: unknown) => void }) { // eslint-disable-line @typescript-eslint/no-explicit-any
  const [blocks, setBlocks] = React.useState<Block[]>(payload.blocks);
  React.useEffect(() => { onChange({ blocks, shortfallMinutes: Math.max(0, payload.requiredMinutes - blocks.reduce((a, b) => a + (new Date(b.end).getTime() - new Date(b.start).getTime()) / 60000, 0)), alternatives: [] }); }, [blocks]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="stack">
      {blocks.map((b, i) => (
        <div key={i} className="row">
          <label className="field">Start<input className="input" type="datetime-local" value={toLocalInput(b.start, tz)} onChange={(e) => setBlocks(blocks.map((x, j) => (j === i ? { ...x, start: fromLocalInput(e.target.value, tz) } : x)))} /></label>
          <label className="field">End<input className="input" type="datetime-local" value={toLocalInput(b.end, tz)} onChange={(e) => setBlocks(blocks.map((x, j) => (j === i ? { ...x, end: fromLocalInput(e.target.value, tz) } : x)))} /></label>
          <button className="btn btn-ghost btn-sm" onClick={() => setBlocks(blocks.filter((_, j) => j !== i))}>Remove</button>
        </div>
      ))}
      <p className="tiny faint">Times are in {tz}. Availability is rechecked when you approve.</p>
    </div>
  );
}
function TaskEdit({ payload, onChange }: { payload: Record<string, any>; onChange: (p: unknown) => void }) { // eslint-disable-line @typescript-eslint/no-explicit-any
  const [tasks, setTasks] = React.useState<{ title: string; dueAt?: string | null }[]>(payload.tasks);
  React.useEffect(() => { onChange({ tasks }); }, [tasks]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="stack">
      {tasks.map((t, i) => (
        <div key={i} className="row">
          <input className="input" style={{ flex: 1 }} aria-label={`Task ${i + 1} title`} value={t.title} onChange={(e) => setTasks(tasks.map((x, j) => (j === i ? { ...x, title: e.target.value } : x)))} />
          <button className="btn btn-ghost btn-sm" onClick={() => setTasks(tasks.filter((_, j) => j !== i))} disabled={tasks.length === 1}>Remove</button>
        </div>
      ))}
    </div>
  );
}
