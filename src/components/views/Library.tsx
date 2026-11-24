"use client";
import React from "react";
import { api, fmtTime } from "../client";
import { useApp } from "../AppContext";
import { Empty, Pill, useAsync } from "../ui";

/* eslint-disable @typescript-eslint/no-explicit-any */
const ACCEPT = ".pdf,.md,.markdown,.txt,.csv";
const MAX = 10 * 1024 * 1024;

export function LibraryView() {
  const [tab, setTab] = React.useState<"files" | "reports">("files");
  React.useEffect(() => {
    if (new URLSearchParams(location.search).get("tab") === "reports") setTab("reports");
  }, []);
  return (
    <div>
      <div className="tabs" role="tablist">
        <button role="tab" aria-selected={tab === "files"} onClick={() => setTab("files")}>Files & notes</button>
        <button role="tab" aria-selected={tab === "reports"} onClick={() => setTab("reports")}>Research reports</button>
      </div>
      {tab === "files" ? <Files /> : <Reports />}
    </div>
  );
}

function Files() {
  const { session, toast, openSource, refreshKey, refresh } = useApp();
  const tz = session.timezone;
  const [tag, setTag] = React.useState("");
  const docs = useAsync<any[]>(() => api(`library${tag ? `?tag=${encodeURIComponent(tag)}` : ""}`), [tag, refreshKey]);
  const [q, setQ] = React.useState("");
  const [hits, setHits] = React.useState<any[] | null>(null);
  const [upload, setUpload] = React.useState<{ name: string; pct: number; stages: string[]; error?: string } | null>(null);
  const [over, setOver] = React.useState(false);
  const [open, setOpen] = React.useState<any>(null);
  const tags = [...new Set((docs.data ?? []).flatMap((d) => d.tags))];

  const send = (file: File) => {
    const ext = file.name.split(".").pop()?.toLowerCase();
    if (!ext || !ACCEPT.includes(`.${ext}`)) return setUpload({ name: file.name, pct: 0, stages: [], error: `“.${ext}” isn't supported. Use PDF (selectable text), Markdown, plain text or CSV.` });
    if (file.size > MAX) return setUpload({ name: file.name, pct: 0, stages: [], error: `File is ${(file.size / 1048576).toFixed(1)} MB; the limit is 10 MB.` });
    const fd = new FormData();
    fd.append("file", file);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/library");
    xhr.setRequestHeader("x-jarvis", "1");
    setUpload({ name: file.name, pct: 0, stages: ["Uploading…"] });
    xhr.upload.onprogress = (e) => e.lengthComputable && setUpload((u) => u && { ...u, pct: Math.round((e.loaded / e.total) * 100), stages: e.loaded === e.total ? ["Uploaded", "Extracting text…"] : ["Uploading…"] });
    xhr.onload = () => {
      const r = JSON.parse(xhr.responseText || "{}");
      setUpload({ name: file.name, pct: 100, stages: r.stages ?? [], error: r.ok ? undefined : r.error });
      if (r.ok) toast(r.document.status === "empty" ? "Uploaded, but no readable text was found." : `Indexed ${r.document.chunk_count} passages.`);
      refresh();
    };
    xhr.onerror = () => setUpload({ name: file.name, pct: 0, stages: [], error: "Upload failed (network)." });
    xhr.send(fd);
  };
  const search = async (e: React.FormEvent) => {
    e.preventDefault();
    setHits(q.trim() ? await api(`library/search?q=${encodeURIComponent(q)}`) : null);
  };
  const del = async (d: any) => {
    if (!confirm(`Delete “${d.filename}”?\n\nThis removes the file, its ${d.chunk_count} indexed passages and any cached search results, so it can't appear in new answers. Past conversations keep their text, but their links to this file will show “source deleted” — delete those conversations to remove the quoted text too.`)) return;
    const r = await api<{ deletedPassages: number }>(`library/${d.id}`, { method: "DELETE" });
    toast(`Deleted, including ${r.deletedPassages} indexed passages.`);
    setOpen(null);
    refresh();
  };
  const editTags = async (d: any) => {
    const t = prompt("Tags (comma separated)", d.tags.join(", "));
    if (t === null) return;
    await api(`library/${d.id}`, { method: "PATCH", json: { tags: t.split(",").map((x) => x.trim()).filter(Boolean) } });
    refresh();
  };
  return (
    <div className="stack">
      <section className="card">
        <h2>Add files</h2>
        <div
          className={`drop ${over ? "over" : ""}`}
          onDragOver={(e) => { e.preventDefault(); setOver(true); }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => { e.preventDefault(); setOver(false); const f = e.dataTransfer.files[0]; if (f) send(f); }}
        >
          <p>Drop a PDF (selectable text), Markdown, text or CSV file — up to 10 MB.</p>
          <label className="btn">Choose file<input type="file" accept={ACCEPT} className="sr-only" onChange={(e) => { const f = e.target.files?.[0]; if (f) send(f); e.target.value = ""; }} /></label>
        </div>
        {upload && (
          <div className="stack" style={{ marginTop: 10 }} aria-live="polite">
            <div className="small"><b>{upload.name}</b></div>
            {!upload.error && <div className="bar" aria-label="Upload progress" role="progressbar" aria-valuenow={upload.pct} aria-valuemin={0} aria-valuemax={100}><span style={{ width: `${upload.pct}%` }} /></div>}
            <ul className="reasons">{upload.stages.map((s) => <li key={s}>{s}</li>)}</ul>
            {upload.error && <div className="banner err small">{upload.error}</div>}
          </div>
        )}
      </section>
      <section className="card">
        <form className="row" onSubmit={search}>
          <label className="sr-only" htmlFor="ls">Search your library</label>
          <input id="ls" className="input" style={{ flex: 1 }} placeholder="Search passages…" value={q} onChange={(e) => setQ(e.target.value)} />
          <button className="btn">Search</button>
          <label className="sr-only" htmlFor="tagf">Filter by tag</label>
          <select id="tagf" className="input" style={{ width: 180 }} value={tag} onChange={(e) => setTag(e.target.value)}>
            <option value="">All tags</option>
            {tags.map((t) => <option key={t}>{t}</option>)}
          </select>
        </form>
        {hits && (
          <ul className="list" style={{ marginTop: 10 }}>
            {!hits.length && <li className="muted small">No passages matched.</li>}
            {hits.map((h) => (
              <li key={h.chunkId} className="item">
                <button className="chip" onClick={() => openSource({ kind: "passage", ref: h.chunkId, label: `${h.filename} · ${h.ref}` })}>↗ {h.filename} · {h.ref}</button>
                <div className="small muted" style={{ marginTop: 4 }}>{h.text.slice(0, 220)}…</div>
              </li>
            ))}
          </ul>
        )}
      </section>
      {docs.data?.length === 0 && <Empty>No files yet. Upload a syllabus, notes or a CSV to ask questions about it.</Empty>}
      <div className="stack">
        {docs.data?.map((d) => (
          <section key={d.id} className="card">
            <div className="row" style={{ justifyContent: "space-between" }}>
              <h2 style={{ margin: 0 }}>{d.filename}</h2>
              <Pill s={d.status} />
            </div>
            <div className="small muted">{d.kind.toUpperCase()} · {(d.size_bytes / 1024).toFixed(1)} KB · {d.chunk_count} passages{d.page_count ? ` · ${d.page_count} pages` : ""} · added {fmtTime(d.created_at, tz)}</div>
            {d.tags.length > 0 && <div className="row" style={{ marginTop: 6 }}>{d.tags.map((t: string) => <span key={t} className="chip">#{t}</span>)}</div>}
            {d.status_detail && d.kind !== "csv" && <div className={`banner ${d.status === "ready" ? "info" : "warn"} small`} style={{ marginTop: 8 }}>{d.status_detail}</div>}
            {d.kind === "csv" && d.status_detail && <CsvQuality detail={JSON.parse(d.status_detail)} />}
            <div className="row" style={{ marginTop: 10 }}>
              <button className="btn btn-sm" onClick={async () => setOpen(open?.document?.id === d.id ? null : await api(`library/${d.id}`))}>{open?.document?.id === d.id ? "Hide passages" : "Passages"}</button>
              <button className="btn btn-sm" onClick={() => editTags(d)}>Tags</button>
              <a className="btn btn-sm" href={`/api/library/${d.id}/export`}>Export</a>
              <button className="btn btn-sm btn-danger" onClick={() => del(d)}>Delete</button>
            </div>
            {open?.document?.id === d.id && (
              <ul className="list" style={{ marginTop: 10 }}>
                {open.chunks.map((c: any) => (
                  <li key={c.id} className="item">
                    <button className="chip" onClick={() => openSource({ kind: "passage", ref: c.id, label: `${d.filename} · ${c.ref_label}` })}>↗ {c.ref_label}</button>
                    <div className="small muted" style={{ whiteSpace: "pre-wrap", marginTop: 4 }}>{c.text.slice(0, 400)}</div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        ))}
      </div>
    </div>
  );
}

function CsvQuality({ detail }: { detail: { columns: string[]; rowCount: number; duplicateRows: number[]; missing: { row: number; column: string }[]; currencyColumns: string[]; percentColumns: string[] } }) {
  return (
    <div className="small" style={{ marginTop: 8 }}>
      <div><b>Columns:</b> {detail.columns.join(", ")} · {detail.rowCount} rows</div>
      {detail.currencyColumns.length > 0 && <div className="muted">Currency columns (parsed as USD): {detail.currencyColumns.join(", ")}</div>}
      {detail.percentColumns.length > 0 && <div className="muted">Percent columns: {detail.percentColumns.join(", ")}</div>}
      {detail.duplicateRows.length > 0 && <div style={{ color: "var(--amber)" }}>Duplicate rows: {detail.duplicateRows.join(", ")}</div>}
      {detail.missing.length > 0 && <div style={{ color: "var(--amber)" }}>Missing values: {detail.missing.slice(0, 6).map((m) => `row ${m.row} ${m.column}`).join("; ")}{detail.missing.length > 6 ? "…" : ""}</div>}
    </div>
  );
}

function Reports() {
  const { session, openSource, setOrb, toast } = useApp();
  const tz = session.timezone;
  const list = useAsync<any[]>(() => api("research"), []);
  const [sel, setSel] = React.useState<string | null>(null);
  const [rep, setRep] = React.useState<any>(null);
  const [q, setQ] = React.useState("");
  const [depth, setDepth] = React.useState<"quick" | "detailed">("detailed");
  const [busy, setBusy] = React.useState(false);
  React.useEffect(() => {
    const r = new URLSearchParams(location.search).get("report");
    if (r) setSel(r);
  }, []);
  React.useEffect(() => {
    if (sel) api(`research/${sel}`).then(setRep);
  }, [sel]);
  const run = async (path: string, json?: unknown) => {
    setBusy(true);
    setOrb("checking", "Gathering sources…");
    try {
      const r = await api<any>(path, { method: "POST", json });
      toast(r.changeSummary ?? `Revision ${r.revision} saved (${r.status}).`);
      list.reload();
      setSel(r.reportId);
      setRep(await api(`research/${r.reportId}`));
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
      setOrb("ready");
    }
  };
  const v = rep?.revision;
  return (
    <div className="grid-today">
      <div className="stack">
        <section className="card">
          <h2>New research</h2>
          <form className="row" onSubmit={(e) => { e.preventDefault(); run("research", { question: q, depth }); }}>
            <label className="sr-only" htmlFor="rq">Question</label>
            <input id="rq" className="input" style={{ flex: 1, minWidth: 220 }} value={q} onChange={(e) => setQ(e.target.value)} placeholder="e.g. Graduate assistant tennis stipends in the Southeast" />
            <select className="input" style={{ width: 150 }} value={depth} onChange={(e) => setDepth(e.target.value as "quick" | "detailed")} aria-label="Depth"><option value="quick">Quick answer</option><option value="detailed">Detailed</option></select>
            <button className="btn btn-primary" disabled={busy || q.trim().length < 3}>Research</button>
          </form>
        </section>
        {v ? (
          <section className="card" aria-labelledby="rep-h">
            <div className="row" style={{ justifyContent: "space-between" }}>
              <h2 id="rep-h" style={{ margin: 0 }}>{v.question}</h2>
              <Pill s={v.status} />
            </div>
            <div className="tiny faint">Revision {v.revision} · {fmtTime(v.createdAt, tz)} · {v.live ? "live web search" : "scripted fictional sources"}</div>
            {v.changeSummary && <div className="banner info small" style={{ marginTop: 8 }}>{v.changeSummary}</div>}
            <h3>Answer</h3>
            {v.claims.length ? v.claims.map((c: any, i: number) => (
              <p key={i} style={{ margin: "0 0 8px" }}>{c.text} {c.sourceIds.map((sid: string) => { const n = v.sources.findIndex((s: any) => s.id === sid) + 1; const s = v.sources[n - 1]; return <button key={sid} className="chip public" style={{ minHeight: 22, padding: "0 7px" }} onClick={() => openSource({ kind: "web", ref: sid, label: s.title })} aria-label={`Source ${n}: ${s.title}`}>[{n}]</button>; })}</p>
            )) : <p className="muted">Nothing could be verified.</p>}
            {v.gapNote && <div className="banner warn small">{v.gapNote}</div>}
            {v.unanswered.length > 0 && (<><h3>Unanswered</h3><ul className="reasons">{v.unanswered.map((u: string) => <li key={u}>{u}</li>)}</ul></>)}
            <h3>Sources</h3>
            <ol className="list" style={{ listStyle: "decimal", paddingLeft: 18 }}>
              {v.sources.map((s: any) => (
                <li key={s.id}>
                  <button className="chip public" onClick={() => openSource({ kind: "web", ref: s.id, label: s.title })}>↗ {s.title}</button>
                  <div className="tiny faint">{s.publisher} · published {s.published_at ?? "not stated"} · retrieved {fmtTime(s.retrieved_at, tz)} · <span className="mono" style={{ wordBreak: "break-all" }}>{s.url}</span></div>
                </li>
              ))}
            </ol>
            <div className="row" style={{ marginTop: 10 }}>
              <button className="btn" disabled={busy} onClick={() => run(`research/${v.reportId}/rerun`)}>Re-run (new dated revision)</button>
              <select className="input" style={{ width: 220 }} aria-label="Revision" value={v.id} onChange={async (e) => setRep(await api(`research/${v.reportId}?revision=${e.target.value}`))}>
                {rep.revisions.map((r: any) => <option key={r.id} value={r.id}>Revision {r.revision} · {fmtTime(r.created_at, tz)}</option>)}
              </select>
            </div>
          </section>
        ) : (
          <Empty>Select a report, or start new research.</Empty>
        )}
      </div>
      <aside className="card">
        <h2>Saved reports</h2>
        <ul className="list">
          {list.data?.map((r) => (
            <li key={r.id}><button className="item" style={{ width: "100%", textAlign: "left", cursor: "pointer" }} aria-current={sel === r.id} onClick={() => setSel(r.id)}><div className="small item-title">{r.question}</div><div className="tiny faint">{r.revisions} revision(s) · {fmtTime(r.updated_at, tz)} · {r.status}</div></button></li>
          ))}
        </ul>
        {!list.data?.length && <p className="muted small">No reports yet.</p>}
      </aside>
    </div>
  );
}
