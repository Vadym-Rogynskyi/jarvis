"use client";
import React from "react";
import type { AnswerPayload, Citation } from "@/agent/types";
import { api, fmtTime } from "../client";
import { useApp } from "../AppContext";
import { DraftCard, WatchPreviewCard } from "../Cards";
import { ProposalCard } from "../ProposalCard";
import { Icon, Prose, useAsync } from "../ui";
import { ReadAloud, VoiceButton } from "../Voice";

interface Msg { id: string; role: "user" | "assistant"; content: string; payload: AnswerPayload | null; status: string; created_at: string }
interface Conv { id: string; title: string; updated_at: string }

const SUGGESTIONS = [
  "What changed since yesterday, what needs my attention, and what can you take off my plate?",
  "I need 90 minutes of memo work between 1 and 4 on Friday",
  "Research graduate assistant tennis stipends in detail",
  "What does this assignment require?",
  "Prepare me for my meeting",
  "Break-even at $30 fee, $5 variable cost, $300 fixed costs with ten players and capacity of 16",
];

export function AskView() {
  const { session, setOrb, refreshKey, refresh } = useApp();
  const [convId, setConvId] = React.useState<string | null>(null);
  const [msgs, setMsgs] = React.useState<Msg[]>([]);
  const [input, setInput] = React.useState("");
  const [mode, setMode] = React.useState<"normal" | "quick" | "detailed">("normal");
  const [busy, setBusy] = React.useState(false);
  const [progress, setProgress] = React.useState<string[]>([]);
  const [showConvs, setShowConvs] = React.useState(false);
  const abort = React.useRef<AbortController | null>(null);
  const endRef = React.useRef<HTMLDivElement>(null);
  const inputRef = React.useRef<HTMLTextAreaElement>(null);
  const convs = useAsync<Conv[]>(() => api("conversations"), [refreshKey, convId]);

  React.useEffect(() => {
    const p = new URLSearchParams(location.search);
    const c = p.get("c");
    const q = p.get("q");
    if (c) openConv(c);
    if (q) setInput(q);
  }, []);
  React.useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [msgs, progress]);

  const openConv = async (id: string) => {
    const r = await api<{ messages: Msg[] }>(`conversations/${id}`);
    setConvId(id);
    setMsgs(r.messages);
    setShowConvs(false);
    history.replaceState(null, "", `/ask?c=${id}`);
  };
  const newConv = () => {
    setConvId(null);
    setMsgs([]);
    history.replaceState(null, "", "/ask");
    inputRef.current?.focus();
  };

  const send = async (text?: string) => {
    const raw = (text ?? input).trim();
    if (!raw || busy) return;
    const message = mode === "quick" ? `Research (quick): ${raw}` : mode === "detailed" ? `Detailed research: ${raw}` : raw;
    setInput("");
    setBusy(true);
    setProgress([]);
    setOrb("checking", "Working…");
    const tmpId = `tmp_${Date.now()}`;
    setMsgs((m) => [...m, { id: tmpId, role: "user", content: message, payload: null, status: "complete", created_at: new Date().toISOString() }]);
    const ac = new AbortController();
    abort.current = ac;
    try {
      const res = await fetch("/api/ask", { method: "POST", headers: { "content-type": "application/json", "x-jarvis": "1" }, body: JSON.stringify({ message, conversationId: convId ?? undefined }), signal: ac.signal });
      if (!res.ok || !res.body) throw new Error((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const ev = chunk.match(/^event: (\w+)/)?.[1];
          const data = JSON.parse(chunk.slice(chunk.indexOf("data: ") + 6));
          if (ev === "progress") {
            setProgress((p) => [...p, data.line]);
            setOrb("checking", data.line);
          } else if (ev === "done") {
            setConvId(data.conversationId);
            history.replaceState(null, "", `/ask?c=${data.conversationId}`);
            setMsgs((m) => [...m, { id: data.messageId, role: "assistant", content: data.payload.text, payload: data.payload, status: data.status === "cancelled" ? "interrupted" : "complete", created_at: data.createdAt }]);
          } else if (ev === "error") throw new Error(data.message);
        }
      }
      setOrb("ready");
    } catch (e) {
      if (ac.signal.aborted) {
        setMsgs((m) => [...m, { id: `stop_${Date.now()}`, role: "assistant", content: "Stopped. Nothing further was done.", payload: null, status: "interrupted", created_at: new Date().toISOString() }]);
        setOrb("ready", "Stopped");
      } else {
        setMsgs((m) => [...m, { id: `err_${Date.now()}`, role: "assistant", content: `Couldn't answer: ${(e as Error).message}`, payload: null, status: "failed", created_at: new Date().toISOString() }]);
        setOrb("error");
      }
    } finally {
      setBusy(false);
      setProgress([]);
      abort.current = null;
      refresh();
    }
  };
  const rename = async (c: Conv) => {
    const t = prompt("Rename conversation", c.title);
    if (t?.trim()) {
      await api(`conversations/${c.id}`, { method: "PATCH", json: { title: t } });
      convs.reload();
    }
  };
  const del = async (c: Conv) => {
    if (!confirm(`Delete “${c.title}”? Its messages (including any quoted document text) are removed.`)) return;
    await api(`conversations/${c.id}`, { method: "DELETE" });
    if (convId === c.id) newConv();
    convs.reload();
  };

  return (
    <div className={`ask ${showConvs ? "show-convs" : ""}`}>
      <aside className="convs" aria-label="Conversations">
        <button className="btn" onClick={newConv}><Icon name="plus" /> New conversation</button>
        {convs.data?.map((c) => (
          <div key={c.id} className="conv" aria-current={c.id === convId ? "true" : undefined}>
            <button className="t btn-ghost" style={{ background: "none", border: "none", textAlign: "left", cursor: "pointer", padding: 0 }} onClick={() => openConv(c.id)}>{c.title}</button>
            <button className="btn btn-ghost btn-sm" onClick={() => rename(c)} aria-label={`Rename ${c.title}`}>Rename</button>
            <button className="btn btn-ghost btn-sm" onClick={() => del(c)} aria-label={`Delete ${c.title}`}>✕</button>
          </div>
        ))}
        {!convs.data?.length && <p className="tiny faint">No conversations yet.</p>}
      </aside>
      <section className="thread" aria-label="Conversation">
        <div className="row" style={{ padding: "8px 12px", borderBottom: "1px solid var(--line)" }}>
          <button className="btn btn-sm" onClick={() => setShowConvs(!showConvs)} aria-expanded={showConvs}>Conversations</button>
          <button className="btn btn-sm btn-ghost" onClick={newConv}>New</button>
          <span className="spacer" style={{ flex: 1 }} />
          <span className="tiny faint">{session.engine === "anthropic" ? "Claude with tools" : session.engine === "scripted" ? "Scripted demo answers" : "Local engine (no model key)"}</span>
        </div>
        <div className="msgs" aria-live="polite">
          {!msgs.length && (
            <div className="stack">
              <p className="muted">Ask a question, request research, or tell Jarvis what to plan. Actions always come back as proposals for you to approve.</p>
              <div className="suggest">{SUGGESTIONS.map((s) => <button key={s} className="chip" onClick={() => send(s)}>{s}</button>)}</div>
            </div>
          )}
          {msgs.map((m) => (m.role === "user" ? <div key={m.id} className="msg user">{m.content}</div> : <AssistantMsg key={m.id} m={m} onFollow={send} />))}
          {busy && (
            <div className="msg assistant">
              <div className="progress-lines" aria-live="polite">
                {progress.length ? progress.map((p, i) => <span key={i}>✓ {p}</span>) : <span>Thinking…</span>}
              </div>
            </div>
          )}
          <div ref={endRef} />
        </div>
        <form className="composer" onSubmit={(e) => { e.preventDefault(); send(); }}>
          <div className="row">
            <label className="sr-only" htmlFor="mode">Answer mode</label>
            <select id="mode" className="input" style={{ width: "auto", minHeight: 34, padding: "4px 10px" }} value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
              <option value="normal">Normal</option>
              <option value="quick">Quick answer (web)</option>
              <option value="detailed">Detailed research (web)</option>
            </select>
            <span className="tiny faint">Enter to send · Shift+Enter for a new line</span>
          </div>
          <div className="composer-row">
            <label className="sr-only" htmlFor="composer">Message Jarvis</label>
            <textarea ref={inputRef} id="composer" className="input" placeholder="Ask Jarvis…" value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } }} rows={2} />
            <VoiceButton lang="en" onTranscript={(t) => setInput(t)} />
            {busy ? (
              <button type="button" className="btn icon-btn" onClick={() => abort.current?.abort()} aria-label="Stop the response"><Icon name="stop" /></button>
            ) : (
              <button type="submit" className="btn btn-primary icon-btn" disabled={!input.trim()} aria-label="Send"><Icon name="send" /></button>
            )}
          </div>
        </form>
      </section>
    </div>
  );
}

function AssistantMsg({ m, onFollow }: { m: Msg; onFollow: (t: string) => void }) {
  const { openSource, session } = useApp();
  const p = m.payload;
  if (!p) return <div className="msg assistant"><div className={`banner ${m.status === "failed" ? "err" : "info"} small`}>{m.content}</div></div>;
  const ws = p.citations.filter((c) => c.scope === "workspace");
  const pub = p.citations.filter((c) => c.scope === "public");
  const cite = (c: Citation) => (
    <button key={c.id} className={`chip ${c.scope}`} onClick={() => openSource(c)} aria-label={`Open source: ${c.label}`}>
      ↗ {c.publisher ? `${c.publisher} · ` : ""}{c.label}{c.publishedAt ? ` · ${c.publishedAt}` : ""}
    </button>
  );
  return (
    <article className="msg assistant" aria-label="Jarvis answer">
      <div className="meta">
        <span className="orb" data-state="ready" style={{ width: 14, height: 14 }} aria-hidden="true" />
        Jarvis · {fmtTime(m.created_at, session.timezone, false)}
        {p.engine === "scripted" && <span className="badge-demo">scripted</span>}
        {m.status === "interrupted" && <span className="pill unknown">interrupted</span>}
        <ReadAloud text={p.text} />
      </div>
      {p.notice && <div className="banner info small" style={{ marginBottom: 8 }}>{p.notice}</div>}
      {p.claims?.length ? (
        <div className="prose">
          {p.claims.map((c, i) => (
            <p key={i}>
              {c.text}{" "}
              {c.citationIds.map((cid) => {
                const ci = p.citations.find((x) => x.id === cid);
                const n = p.citations.findIndex((x) => x.id === cid) + 1;
                return ci ? <button key={cid} className="chip public" style={{ minHeight: 22, padding: "0 7px" }} onClick={() => openSource(ci)} aria-label={`Source ${n}: ${ci.label}`}>[{n}]</button> : null;
              })}
            </p>
          ))}
          {p.unanswered?.length ? <p><b>Still unanswered:</b> {p.unanswered.join(" ")}</p> : null}
        </div>
      ) : (
        <Prose text={p.text} />
      )}
      {p.warnings?.length ? <div className="banner warn small">{p.warnings.join(" ")}</div> : null}
      {p.numbers?.length ? (
        <div className="table-wrap"><table className="t"><thead><tr><th>Step</th><th>Value</th><th>How</th></tr></thead><tbody>{p.numbers.map((n) => <tr key={n.label}><td>{n.label}</td><td><b>{n.value}</b></td><td className="muted">{n.formula}</td></tr>)}</tbody></table></div>
      ) : null}
      {p.table && (
        <div className="table-wrap" style={{ marginTop: 8 }}>
          <table className="t">
            {p.table.caption && <caption className="tiny faint" style={{ textAlign: "left" }}>{p.table.caption}</caption>}
            <thead><tr>{p.table.columns.map((c) => <th key={c}>{c}</th>)}</tr></thead>
            <tbody>{p.table.rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j} style={{ wordBreak: c.startsWith("http") ? "break-all" : undefined }}>{c}</td>)}</tr>)}</tbody>
          </table>
        </div>
      )}
      {p.clarify && <div className="followups">{p.clarify.options.map((o) => <button key={o} className="btn btn-sm" onClick={() => onFollow(o)}>{o}</button>)}</div>}
      {p.memorySaved && (
        <div className="receipt small">
          <b>Memory {p.memorySaved.previous ? "updated" : "saved"}:</b> {p.memorySaved.value}
          <div className="tiny faint">Source: {p.memorySaved.source} · {fmtTime(p.memorySaved.created_at, session.timezone)}{p.memorySaved.expires_at ? ` · expires ${fmtTime(p.memorySaved.expires_at, session.timezone)}` : ""}{p.memorySaved.previous ? ` · previous value kept in history: “${p.memorySaved.previous}”` : ""}</div>
          <a className="btn btn-sm" href="/settings?tab=memory" style={{ marginTop: 6 }}>Review memories</a>
        </div>
      )}
      {p.proposals?.map((id) => <ProposalCard key={id} id={id} />)}
      {p.draftId && <DraftCard id={p.draftId} />}
      {p.watchPreview && <WatchPreviewCard preview={p.watchPreview as never} />}
      {(ws.length > 0 || pub.length > 0) && (
        <div className="cites">
          {ws.length > 0 && <div className="grp"><span className="lbl">Your workspace</span>{ws.slice(0, 8).map(cite)}</div>}
          {pub.length > 0 && <div className="grp"><span className="lbl">Public sources</span>{pub.map(cite)}</div>}
        </div>
      )}
      {p.reportId && <a className="tiny" href={`/library?tab=reports&report=${p.reportId}`}>Saved as a research report →</a>}
      {p.progress.length > 0 && <details style={{ marginTop: 6 }}><summary>What Jarvis checked ({p.progress.length})</summary><ul className="reasons">{p.progress.map((x, i) => <li key={i}>{x}</li>)}</ul></details>}
      <div className="followups">
        {["Shorter", "Show the numbers", "Give me the source", "Turn this into a task"].map((f) => (
          <button key={f} className="chip" onClick={() => onFollow(f)}>{f}</button>
        ))}
      </div>
    </article>
  );
}
