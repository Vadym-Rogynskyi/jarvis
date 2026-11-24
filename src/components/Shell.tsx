"use client";
import React from "react";
import { usePathname, useRouter } from "next/navigation";
import { api, fmtTime } from "./client";
import { AppProvider, useApp, type SessionInfo, type SourceRef } from "./AppContext";
import { SourceDrawer } from "./SourceDrawer";
import { Icon, Orb, Pill } from "./ui";

const NAV = [
  { href: "/", label: "Today", icon: "today" },
  { href: "/ask", label: "Ask Jarvis", icon: "ask" },
  { href: "/watchlist", label: "Watchlist", icon: "watch" },
  { href: "/library", label: "Library", icon: "library" },
  { href: "/activity", label: "Activity", icon: "activity" },
  { href: "/settings", label: "Settings", icon: "settings" },
];

export function Shell({ title, children }: { title: string; children: React.ReactNode }) {
  const [session, setSession] = React.useState<SessionInfo | null>(null);
  const [source, setSource] = React.useState<SourceRef | null>(null);
  const pathname = usePathname();
  const router = useRouter();
  React.useEffect(() => {
    api<SessionInfo>("session").then(setSession).catch(() => setSession({ signedIn: false, deployment: "full" }));
  }, []);
  React.useEffect(() => {
    if (session?.signedIn && session.mode === "personal" && !session.onboarded && pathname !== "/onboarding") router.replace("/onboarding");
  }, [session, pathname, router]);
  if (!session) return <div className="landing"><Orb state="checking" label="Loading Jarvis…" /></div>;
  if (!session.signedIn) return <Landing session={session} onDone={() => api<SessionInfo>("session").then(setSession)} />;
  return (
    <AppProvider session={session} onOpenSource={setSource}>
      <a href="#main" className="skip">Skip to content</a>
      <div className="shell">
        <nav className="side" aria-label="Primary">
          <div className="brand">
            <span className="orb" data-state="ready" aria-hidden="true" />
            <div>
              <div className="brand-name">JARVIS</div>
              <div className="brand-sub">{session.mode === "demo" ? "Public demo" : "Personal assistant"}</div>
            </div>
          </div>
          <div className="nav">
            {NAV.map((n) => (
              <a key={n.href} href={n.href} aria-current={pathname === n.href ? "page" : undefined}>
                <Icon name={n.icon} /> {n.label}
              </a>
            ))}
          </div>
          <SideFoot />
        </nav>
        <div className="main">
          <TopBar title={title} />
          <main id="main" className="content" tabIndex={-1}>
            {children}
          </main>
        </div>
      </div>
      <nav className="mobile-tabs" aria-label="Primary">
        {NAV.filter((n) => n.href !== "/activity").map((n) => (
          <a key={n.href} href={n.href} aria-current={pathname === n.href ? "page" : undefined}>
            <Icon name={n.icon} />
            <span>{n.label.replace("Ask Jarvis", "Ask")}</span>
          </a>
        ))}
      </nav>
      <SourceDrawer source={source} onClose={() => setSource(null)} />
    </AppProvider>
  );
}

function SideFoot() {
  const { session, toast } = useApp();
  const reset = async () => {
    await api("demo/reset", { method: "POST" });
    toast("Demo reset for you. Other visitors are unaffected.");
    location.href = "/";
  };
  const logout = async () => {
    await api("auth/logout", { method: "POST" });
    location.href = "/";
  };
  return (
    <div className="side-foot">
      <div>{session.name}</div>
      <div className="tiny faint">{session.timezone} · engine: {session.engine === "anthropic" ? "Claude" : session.engine === "scripted" ? "scripted demo" : "local (no model)"}</div>
      {session.mode === "demo" ? <button className="btn btn-sm" onClick={reset}>Reset my demo</button> : <button className="btn btn-sm btn-ghost" onClick={logout}>Sign out</button>}
    </div>
  );
}

function TopBar({ title }: { title: string }) {
  const { session, orb } = useApp();
  return (
    <header className="topbar">
      <h1>{title}</h1>
      {session.mode === "demo" && <span className="badge-demo" title="Everything here is fictional. Answers are scripted; nothing is sent or charged.">Demo · fictional data · scripted answers</span>}
      <span className="spacer" />
      <Orb state={orb.state} label={orb.label} />
      <Inbox />
    </header>
  );
}

interface InboxData { items: { id: string; title: string; body: string; link: string | null; created_at: string; delivered_at: string; read_at: string | null; deliveries: { channel: string; status: string }[] }[]; pending: { id: string; title: string; deliver_after: string }[]; unread: number }
function Inbox() {
  const { session, refreshKey } = useApp();
  const [open, setOpen] = React.useState(false);
  const [d, setD] = React.useState<InboxData | null>(null);
  const load = React.useCallback(() => api<InboxData>("inbox").then(setD).catch(() => undefined), []);
  React.useEffect(() => {
    load();
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, [load, refreshKey]);
  const read = async (id: string) => {
    await api("inbox/read", { method: "POST", json: { id } });
    load();
  };
  return (
    <>
      <button className="btn icon-btn" aria-label={`Inbox, ${d?.unread ?? 0} unread`} aria-expanded={open} onClick={() => setOpen(!open)} style={{ position: "relative" }}>
        <Icon name="bell" />
        {!!d?.unread && <span style={{ position: "absolute", top: 4, right: 4, background: "var(--cyan)", color: "var(--cyan-ink)", borderRadius: 999, fontSize: 11, padding: "0 5px", fontWeight: 700 }}>{d.unread}</span>}
      </button>
      {open && (
        <>
          <div className="drawer-backdrop" onClick={() => setOpen(false)} />
          <aside className="drawer" role="dialog" aria-modal="true" aria-labelledby="inbox-title">
            <header>
              <h2 id="inbox-title">Inbox</h2>
              {!!d?.unread && <button className="btn btn-sm" onClick={() => read("all")}>Mark all read</button>}
              <button className="btn btn-ghost icon-btn" onClick={() => setOpen(false)} aria-label="Close inbox" autoFocus><Icon name="close" /></button>
            </header>
            <div className="dbody">
              {d?.pending.length ? (
                <div className="banner info small">{d.pending.length} update{d.pending.length === 1 ? "" : "s"} held for quiet hours or mute — next delivery {fmtTime(d.pending[0].deliver_after, session.timezone)}.</div>
              ) : null}
              {!d?.items.length && <p className="muted">No notifications yet. Watches and morning briefs deliver here.</p>}
              {d?.items.map((n) => (
                <div key={n.id} className="item" style={{ opacity: n.read_at ? 0.7 : 1 }}>
                  <div className="row" style={{ justifyContent: "space-between" }}>
                    <span className="item-title">{n.title}</span>
                    {!n.read_at && <Pill s="pending">new</Pill>}
                  </div>
                  <div className="small muted" style={{ wordBreak: "break-word" }}>{n.body}</div>
                  <div className="tiny faint">Found {fmtTime(n.created_at, session.timezone)} · delivered {fmtTime(n.delivered_at, session.timezone)} · {n.deliveries.map((x) => `${x.channel}: ${x.status}`).join(", ")}</div>
                  <div className="row" style={{ marginTop: 6 }}>
                    {n.link && <a className="btn btn-sm" href={n.link} onClick={() => read(n.id)}>Open</a>}
                    {!n.read_at && <button className="btn btn-sm btn-ghost" onClick={() => read(n.id)}>Mark read</button>}
                  </div>
                </div>
              ))}
            </div>
          </aside>
        </>
      )}
    </>
  );
}

function Landing({ session, onDone }: { session: SessionInfo; onDone: () => void }) {
  const [mode, setMode] = React.useState<"choose" | "login" | "setup">("choose");
  const [err, setErr] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const startDemo = async () => {
    setBusy(true);
    try {
      await api("demo/start", { method: "POST" });
      onDone();
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  };
  const submit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setErr(null);
    const f = new FormData(e.currentTarget);
    try {
      await api(mode === "login" ? "auth/login" : "auth/setup", { method: "POST", json: Object.fromEntries(f) });
      location.href = mode === "setup" ? "/onboarding" : "/";
    } catch (er) {
      setErr((er as Error).message);
    }
  };
  return (
    <div className="landing">
      <div className="box">
        <Orb state="ready" size="lg" label="Ready" />
        <h1>Jarvis</h1>
        <p className="lead">A personal assistant that briefs you on what changed, shows the source behind every statement, watches for opportunities, and only acts after you approve.</p>
        <div className="feat">
          <div><b>Today</b>Changes since your last brief, priorities with reasons.</div>
          <div><b>Evidence</b>Tap any statement to see its event, passage or source.</div>
          <div><b>Watches</b>Scheduled checks with dedupe and quiet hours.</div>
          <div><b>Approvals</b>Calendar and email changes wait for you.</div>
        </div>
        {mode === "choose" && (
          <div className="row">
            <button className="btn btn-primary" onClick={startDemo} disabled={busy}>{busy ? "Opening…" : "Open the demo (fictional data)"}</button>
            {session.deployment !== "demo" && (session.ownerExists ? <button className="btn" onClick={() => setMode("login")}>Owner sign in</button> : <button className="btn" onClick={() => setMode("setup")}>Set up your private workspace</button>)}
          </div>
        )}
        {mode !== "choose" && (
          <form className="card stack" onSubmit={submit} style={{ maxWidth: 420 }}>
            <h2>{mode === "login" ? "Sign in" : "Create the owner account"}</h2>
            {mode === "setup" && <label className="field">Your name<input className="input" name="name" required defaultValue="Vadym" autoComplete="name" /></label>}
            <label className="field">Email<input className="input" name="email" type="email" required autoComplete="email" /></label>
            <label className="field">Password{mode === "setup" && " (10+ characters)"}<input className="input" name="password" type="password" required minLength={mode === "setup" ? 10 : 1} autoComplete={mode === "login" ? "current-password" : "new-password"} /></label>
            <div className="row">
              <button className="btn btn-primary" type="submit">{mode === "login" ? "Sign in" : "Create account"}</button>
              <button className="btn btn-ghost" type="button" onClick={() => setMode("choose")}>Back</button>
            </div>
          </form>
        )}
        {err && <div className="banner err" style={{ marginTop: 12 }} role="alert">{err}</div>}
        <p className="tiny faint" style={{ marginTop: 18 }}>The demo runs on a fictional workspace dated Friday, April 17, 2026. Demo visitors never use the owner&apos;s AI credits, notifications or files.</p>
      </div>
    </div>
  );
}
