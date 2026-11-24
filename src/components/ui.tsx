"use client";
import React from "react";
import { renderLines } from "./client";

export type OrbState = "idle" | "listening" | "checking" | "ready" | "error";
const ORB_TEXT: Record<OrbState, string> = { idle: "Idle", listening: "Listening…", checking: "Checking sources…", ready: "Ready", error: "Needs attention" };

/** Status orb: animation is always paired with a text label; animation stops under reduced motion. */
export function Orb({ state, label, size }: { state: OrbState; label?: string; size?: "lg" }) {
  return (
    <span className="orb-wrap" role="status" aria-live="polite">
      <span className={`orb ${size ?? ""}`} data-state={state} aria-hidden="true" />
      <span className="orb-label">{label ?? ORB_TEXT[state]}</span>
    </span>
  );
}

export function Pill({ s, children }: { s: string; children?: React.ReactNode }) {
  return <span className={`pill ${s}`}>{children ?? s.replace(/_/g, " ")}</span>;
}

/** Inline formatting for **bold** and _italic_ without injecting HTML. */
export function Inline({ text }: { text: string }) {
  const parts = text.split(/(\*\*[^*]+\*\*|_[^_]+_)/g);
  return (
    <>
      {parts.map((p, i) =>
        p.startsWith("**") && p.endsWith("**") ? <strong key={i}>{p.slice(2, -2)}</strong> : p.startsWith("_") && p.endsWith("_") && p.length > 2 ? <em key={i} className="muted">{p.slice(1, -1)}</em> : <React.Fragment key={i}>{p}</React.Fragment>,
      )}
    </>
  );
}
export function Prose({ text }: { text: string }) {
  return (
    <div className="prose">
      {renderLines(text).map((b, i) =>
        b.type === "ul" ? (
          <ul key={i}>{b.items.map((it, j) => <li key={j}><Inline text={it} /></li>)}</ul>
        ) : b.type === "ol" ? (
          <ol key={i}>{b.items.map((it, j) => <li key={j}><Inline text={it} /></li>)}</ol>
        ) : (
          <p key={i}>{b.items.map((it, j) => <React.Fragment key={j}>{j > 0 && <br />}<Inline text={it} /></React.Fragment>)}</p>
        ),
      )}
    </div>
  );
}

const paths: Record<string, string> = {
  today: "M12 3v2M12 19v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M3 12h2M19 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4M12 8a4 4 0 100 8 4 4 0 000-8z",
  ask: "M4 5h16v11H8l-4 4V5z",
  watch: "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zm10-3a3 3 0 100 6 3 3 0 000-6z",
  library: "M5 4h4v16H5zM11 4h4v16h-4zM17 5l3 .8-3.6 14.4-3-.8z",
  settings: "M12 9a3 3 0 100 6 3 3 0 000-6zm8 3l2-1-1-3-2 .3-1.3-1.3.3-2-3-1-1 2h-2l-1-2-3 1 .3 2L6 6.3 4 6 3 9l2 1v2l-2 1 1 3 2-.3 1.3 1.3-.3 2 3 1 1-2h2l1 2 3-1-.3-2 1.3-1.3 2 .3 1-3-2-1z",
  activity: "M3 12h4l3-8 4 16 3-8h4",
  bell: "M6 16V11a6 6 0 1112 0v5l2 2H4l2-2zm4 4h4",
  mic: "M12 3a3 3 0 00-3 3v6a3 3 0 006 0V6a3 3 0 00-3-3zM5 11a7 7 0 0014 0M12 18v3",
  stop: "M7 7h10v10H7z",
  send: "M4 12l16-8-6 16-2-7-8-1z",
  speaker: "M4 9h4l5-4v14l-5-4H4zM16 9a4 4 0 010 6",
  plus: "M12 5v14M5 12h14",
  close: "M6 6l12 12M18 6L6 18",
  menu: "M4 7h16M4 12h16M4 17h16",
};
export function Icon({ name, label }: { name: keyof typeof paths | string; label?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden={label ? undefined : true} role={label ? "img" : undefined} aria-label={label}>
      <path d={paths[name] ?? paths.plus} />
    </svg>
  );
}

export function Empty({ children }: { children: React.ReactNode }) {
  return <div className="empty">{children}</div>;
}

export function useAsync<T>(fn: () => Promise<T>, deps: unknown[] = []) {
  const [state, set] = React.useState<{ data?: T; error?: string; loading: boolean }>({ loading: true });
  const [n, bump] = React.useState(0);
  React.useEffect(() => {
    let alive = true;
    set((s) => ({ ...s, loading: true }));
    fn()
      .then((d) => alive && set({ data: d, loading: false }))
      .catch((e) => alive && set({ error: (e as Error).message, loading: false }));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, n]);
  return { ...state, reload: () => bump((x) => x + 1), setData: (d: T) => set({ data: d, loading: false }) };
}
