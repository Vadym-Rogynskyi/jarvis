"use client";
import React from "react";
import type { Briefing, BriefItem, Priority } from "@/features/briefing";
import { api, fmtTime } from "../client";
import { useApp } from "../AppContext";
import { ProposalCard } from "../ProposalCard";
import { Empty, Pill, useAsync } from "../ui";

export function TodayView() {
  const { session, setOrb, toast, openSource, refresh, refreshKey } = useApp();
  const tz = session.timezone;
  const [kind, setKind] = React.useState<"on_demand" | "morning" | "weekly">("on_demand");
  const [historyId, setHistoryId] = React.useState<string | null>(null);
  const [fresh, setFresh] = React.useState(0);
  const q = typeof window !== "undefined" ? new URLSearchParams(location.search).get("briefing") : null;
  const brief = useAsync<Briefing>(async () => {
    setOrb("checking", "Checking calendar, tasks and watches…");
    try {
      const id = historyId ?? q;
      return await api<Briefing>(id ? `briefing?id=${id}` : `briefing?kind=${kind}${fresh ? "&fresh=1" : ""}`);
    } finally {
      setOrb("ready");
    }
  }, [kind, historyId, fresh]);
  const history = useAsync<{ id: string; kind: string; generated_at: string; successful: number }[]>(() => api("briefing/history"), [brief.data?.id]);
  const tasks = useAsync<{ id: string; title: string; due_at: string | null; duration_minutes: number | null; priority: number; blocked_by?: string[] }[]>(() => api("tasks"), [refreshKey]);
  const proposals = useAsync<{ id: string }[]>(() => api("proposals"), [refreshKey]);

  const makeTask = async (item: BriefItem, title?: string) => {
    try {
      const r = await api<{ created: boolean }>("tasks", { method: "POST", json: { title: (title ?? item.text).slice(0, 200), sourceKind: "briefing_item", sourceRef: item.refs[0] ? `${item.refs[0].kind}:${item.refs[0].id}` : item.id, idempotencyKey: `briefitem:${item.id}` } });
      toast(r.created ? "Task saved." : "That task already exists.");
      refresh();
    } catch (e) {
      toast((e as Error).message);
    }
  };
  const complete = async (id: string) => {
    await api(`tasks/${id}/complete`, { method: "POST" });
    toast("Marked done.");
    refresh();
  };

  const b = brief.data;
  const viewingPast = !!historyId && b && history.data?.[0]?.id !== b.id;
  return (
    <div className="grid-today">
      <div>
        <div className="row" style={{ justifyContent: "space-between", marginBottom: 12 }}>
          <div className="tabs" role="tablist" aria-label="Briefing type" style={{ marginBottom: 0, borderBottom: "none" }}>
            {(["on_demand", "morning", "weekly"] as const).map((k) => (
              <button key={k} role="tab" aria-selected={kind === k && !historyId} onClick={() => { setHistoryId(null); setKind(k); }}>
                {k === "on_demand" ? "Right now" : k === "morning" ? "Morning brief" : "Weekly"}
              </button>
            ))}
          </div>
          <div className="row">
            <label className="sr-only" htmlFor="hist">Past briefings</label>
            <select id="hist" className="input" style={{ width: 230, minHeight: 38 }} value={historyId ?? ""} onChange={(e) => setHistoryId(e.target.value || null)}>
              <option value="">Past briefings…</option>
              {history.data?.map((h) => (
                <option key={h.id} value={h.id}>{fmtTime(h.generated_at, tz)} · {h.kind.replace("_", " ")}{h.successful ? "" : " (incomplete)"}</option>
              ))}
            </select>
            <button className="btn" onClick={() => { setHistoryId(null); setFresh((n) => n + 1); }}>Refresh</button>
          </div>
        </div>
        {brief.error && <div className="banner err">{brief.error}</div>}
        {!b && !brief.error && <div className="card"><p className="muted">Preparing your brief…</p></div>}
        {b && (
          <>
            {viewingPast && <div className="banner info" style={{ marginBottom: 12 }}>You're viewing what Jarvis knew at {fmtTime(b.generatedAt, tz)}. <button className="btn btn-sm" onClick={() => setHistoryId(null)}>Back to now</button></div>}
            <section className="card" aria-labelledby="brief-h">
              <div className="brief-head">
                <div>
                  <div className="tiny faint">{b.dateLabel} · {b.tzLabel}</div>
                  <div id="brief-h" className="headline">{b.headline}</div>
                </div>
              </div>
              <div className="coverage" aria-label="Source coverage">
                {b.coverage.map((c) => (
                  <span key={c.label} className="chip" title={c.message}><Pill s={c.state} /> {c.label}</span>
                ))}
              </div>
              {b.coverage.filter((c) => ["revoked", "stale", "error", "not_connected"].includes(c.state)).map((c) => (
                <div key={c.label} className={`banner ${c.state === "revoked" ? "err" : "warn"}`} style={{ marginTop: 10 }} role="alert">
                  <div>
                    <b>{c.label}:</b> {c.message}
                    {"nextStep" in c && c.nextStep && <div className="small">Next step: <a href="/settings?tab=integrations">{c.nextStep}</a></div>}
                  </div>
                </div>
              ))}
              {b.coverage[0]?.state === "empty" && <div className="banner info" style={{ marginTop: 10 }}>Calendar synced successfully and today has no events.</div>}
              <p className="tiny faint" style={{ marginBottom: 0 }}>{b.freshness}</p>
            </section>

            {b.next && (
              <section className="card" aria-labelledby="next-h">
                <h2 id="next-h">Next up</h2>
                <Item item={b.next} onTask={makeTask} openSource={openSource} />
              </section>
            )}

            <section className="card" aria-labelledby="chg-h">
              <h2 id="chg-h">{b.sinceLabel ?? "Changes"}</h2>
              {b.changes.length ? b.changes.map((c) => <Item key={c.id} item={c} onTask={makeTask} openSource={openSource} />) : <p className="muted small">{b.sinceLabel ? "Nothing changed since your last brief." : "This is your first brief, so there's nothing to compare yet."}</p>}
            </section>

            <section className="card" aria-labelledby="pri-h">
              <h2 id="pri-h">Priorities</h2>
              {b.priorities.length ? b.priorities.map((p) => <PriorityItem key={p.id} p={p} onTask={makeTask} openSource={openSource} />) : <Empty>No open tasks. Add one, or ask Jarvis to turn something into a task.</Empty>}
              {b.overload && <div className="banner warn small" style={{ marginTop: 10 }}>Today is overloaded: about {b.overload.requiredMinutes} min of work is due but only {b.overload.freeMinutes} min is free (short {b.overload.shortByMinutes} min).</div>}
              {b.canWait.length > 0 && (
                <>
                  <h3>Can wait</h3>
                  {b.canWait.map((c) => <Item key={c.id} item={c} onTask={makeTask} openSource={openSource} compact />)}
                </>
              )}
            </section>

            <section className="card" aria-labelledby="dl-h">
              <h2 id="dl-h">Deadlines</h2>
              {b.deadlines.length ? b.deadlines.map((d) => <Item key={d.id} item={d} onTask={makeTask} openSource={openSource} />) : <p className="muted small">No deadlines in the next few days.</p>}
            </section>

            {b.openings.length > 0 && (
              <section className="card" aria-labelledby="op-h">
                <h2 id="op-h">Open time today</h2>
                <div className="row">{b.openings.map((o) => <span key={o.start} className="chip">{o.label}</span>)}</div>
              </section>
            )}
          </>
        )}
      </div>

      <aside aria-label="Tasks and approvals">
        <section className="card">
          <h2>Pending approvals</h2>
          {proposals.data?.length ? proposals.data.slice(0, 4).map((p) => <ProposalCard key={p.id} id={p.id} />) : <p className="muted small">Nothing waiting for your approval.</p>}
        </section>
        <section className="card">
          <h2>Open tasks</h2>
          <TaskQuickAdd onAdd={() => refresh()} />
          <ul className="list" style={{ marginTop: 10 }}>
            {tasks.data?.map((t) => (
              <li key={t.id} className="item row" style={{ justifyContent: "space-between", flexWrap: "nowrap" }}>
                <button className="chip" style={{ border: "none", background: "none", padding: 0, color: "var(--text)", flex: 1 }} onClick={() => openSource({ kind: "task", ref: t.id, label: t.title })}>
                  <span>
                    <span className="small">{t.title}</span>
                    <br />
                    <span className="tiny faint">{t.due_at ? `Due ${fmtTime(t.due_at, tz)}` : "No due date"}{t.blocked_by?.length ? ` · waiting on ${t.blocked_by.join(", ")}` : ""}</span>
                  </span>
                </button>
                <button className="btn btn-sm" onClick={() => complete(t.id)} aria-label={`Mark “${t.title}” done`}>Done</button>
              </li>
            ))}
          </ul>
          {!tasks.data?.length && <p className="muted small">No open tasks.</p>}
        </section>
      </aside>
    </div>
  );
}

function Item({ item, onTask, openSource, compact }: { item: BriefItem; onTask: (i: BriefItem) => void; openSource: ReturnType<typeof useApp>["openSource"]; compact?: boolean }) {
  return (
    <div className="bitem">
      <div className="body">
        <div className={compact ? "small" : undefined}>{item.text}</div>
        {item.detail && <div className="small muted">{item.detail}</div>}
        <div className="actions">
          {item.refs.map((r) => (
            <button key={`${r.kind}:${r.id}`} className="chip" onClick={() => openSource({ kind: r.kind === "listing" ? "listing" : r.kind === "event" ? "event" : "task", ref: r.id, label: r.label })} aria-label={`Open source: ${r.label}`}>
              ↗ {r.label}
            </button>
          ))}
          {!item.refs.some((r) => r.kind === "task") && <button className="chip" onClick={() => onTask(item)}>+ Make task</button>}
          <a className="chip" href={`/ask?q=${encodeURIComponent(`Tell me more about: ${item.text}`)}`}>Ask about this</a>
        </div>
      </div>
    </div>
  );
}

function PriorityItem({ p, onTask, openSource }: { p: Priority; onTask: (i: BriefItem) => void; openSource: ReturnType<typeof useApp>["openSource"] }) {
  const [why, setWhy] = React.useState(p.rank === 1);
  return (
    <div className="bitem">
      <span className="rank" aria-label={`Priority ${p.rank}`}>{p.rank}</span>
      <div className="body">
        <div style={{ fontWeight: 600 }}>{p.text}</div>
        <button className="btn btn-ghost btn-sm" aria-expanded={why} onClick={() => setWhy(!why)} style={{ paddingLeft: 0 }}>{why ? "Hide reasons" : p.rank === 1 ? "Why is this first?" : "Why this rank?"}</button>
        {why && <ul className="reasons">{p.reasons.map((r) => <li key={r}>{r}</li>)}</ul>}
        <div className="actions">
          <button className="chip" onClick={() => openSource({ kind: "task", ref: p.taskId, label: p.text })}>↗ Task details</button>
          <a className="chip" href={`/ask?q=${encodeURIComponent("Why is this first?")}`}>Ask Jarvis</a>
        </div>
      </div>
      {void onTask}
    </div>
  );
}

function TaskQuickAdd({ onAdd }: { onAdd: () => void }) {
  const [title, setTitle] = React.useState("");
  const [due, setDue] = React.useState("");
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    await api("tasks", { method: "POST", json: { title, dueAt: due ? new Date(due).toISOString() : null } });
    setTitle("");
    setDue("");
    onAdd();
  };
  return (
    <form onSubmit={submit} className="stack">
      <label className="sr-only" htmlFor="qa-title">New task</label>
      <input id="qa-title" className="input" placeholder="Add a task…" value={title} onChange={(e) => setTitle(e.target.value)} />
      <div className="row">
        <label className="sr-only" htmlFor="qa-due">Due</label>
        <input id="qa-due" className="input" type="datetime-local" value={due} onChange={(e) => setDue(e.target.value)} style={{ flex: 1 }} />
        <button className="btn" type="submit" disabled={!title.trim()}>Add</button>
      </div>
    </form>
  );
}
