"use client";
import React from "react";
import { api, fmtTime } from "../client";
import { useApp } from "../AppContext";
import { ProposalCard } from "../ProposalCard";
import { Pill, useAsync } from "../ui";

/* eslint-disable @typescript-eslint/no-explicit-any */
export function ActivityView() {
  const { session, refreshKey, refresh, toast } = useApp();
  const tz = session.timezone;
  const proposals = useAsync<any[]>(() => api("proposals"), [refreshKey]);
  const receipts = useAsync<any[]>(() => api("receipts"), [refreshKey]);
  const activity = useAsync<any[]>(() => api("activity"), [refreshKey]);
  const undo = async (id: string) => {
    const r = await api<{ message: string }>(`receipts/${id}/undo`, { method: "POST" });
    toast(r.message);
    refresh();
  };
  return (
    <div className="grid-today">
      <div className="stack">
        <section className="card">
          <h2>Waiting for approval</h2>
          {proposals.data?.length ? proposals.data.map((p) => <ProposalCard key={p.id} id={p.id} />) : <p className="muted small">Nothing pending.</p>}
        </section>
        <section className="card">
          <h2>Action receipts</h2>
          <p className="tiny faint">Statuses: pending · approved · completed · failed · partial · unknown. Undo reverses only local Jarvis changes and says exactly what it reverses.</p>
          <ul className="list">
            {receipts.data?.map((r) => (
              <li key={r.id} className="item">
                <div className="row" style={{ justifyContent: "space-between" }}>
                  <span className="small"><b>{r.action.replace("_", " ")}</b> · {fmtTime(r.created_at, tz)}</span>
                  <Pill s={r.status} />
                </div>
                <div className="small">{r.message}</div>
                {r.affected.length > 0 && <ul className="reasons">{r.affected.map((a: any, i: number) => <li key={i}>{a.label} — {a.status}</li>)}</ul>}
                {r.undo && !r.undone_at && <button className="btn btn-sm" onClick={() => undo(r.id)}>Undo</button>}
                {r.undone_at && <span className="tiny faint">Undone {fmtTime(r.undone_at, tz)}</span>}
              </li>
            ))}
          </ul>
          {!receipts.data?.length && <p className="muted small">No actions yet.</p>}
        </section>
      </div>
      <aside className="card">
        <h2>Activity history</h2>
        <ul className="list">
          {activity.data?.map((a) => (
            <li key={a.id} className="small">
              <div className="row" style={{ justifyContent: "space-between" }}><span className="tiny faint">{fmtTime(a.at, tz)}</span><Pill s={a.status} /></div>
              <div>{a.summary}</div>
            </li>
          ))}
        </ul>
      </aside>
    </div>
  );
}
