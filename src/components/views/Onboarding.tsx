"use client";
import React from "react";
import { api } from "../client";
import { useApp } from "../AppContext";
import { Orb, useAsync } from "../ui";
import { ProfileForm } from "./Settings";

/** First-run setup for the private workspace. Every connection is optional. */
export function OnboardingView() {
  const { session } = useApp();
  const [step, setStep] = React.useState(0);
  const status = useAsync<{ integrations: { id: string; label: string; status: string; nextStep: string | null }[] }>(() => api("status"), [step]);
  const [brief, setBrief] = React.useState<{ headline: string; dateLabel: string } | null>(null);
  const [ready, setReady] = React.useState(false);
  React.useEffect(() => {
    (async () => {
      const prefs = await api<{ topics: string[] }>("settings");
      if (!prefs.topics.length) await api("settings", { method: "PATCH", json: { topics: ["Business & MBA coursework", "Finance", "Analytics", "Tennis coaching", "Software projects"] } });
      setReady(true);
    })();
  }, []);
  const finish = async () => {
    await api("settings", { method: "PATCH", json: { onboarded: true } });
    const b = await api<{ headline: string; dateLabel: string }>("briefing");
    setBrief(b);
    setStep(3);
  };
  if (session.mode !== "personal") return <p className="muted">Onboarding is for the private workspace.</p>;
  return (
    <div className="stack" style={{ maxWidth: 760 }}>
      <ol className="row small muted" aria-label="Steps" style={{ listStyle: "none", padding: 0 }}>
        {["About you", "Connections (optional)", "Finish", "Try it"].map((s, i) => <li key={s} className={`chip ${i === step ? "" : ""}`} aria-current={i === step ? "step" : undefined} style={i === step ? { color: "var(--text)", borderColor: "var(--cyan)" } : undefined}>{i + 1}. {s}</li>)}
      </ol>
      {step === 0 && (
        <section className="card">
          <h2>Hi {session.name} — tell Jarvis how you work</h2>
          <p className="small muted">These are editable suggestions (timezone defaults to America/New_York). You can change everything later in Settings.</p>
          {ready ? <ProfileForm submitLabel="Save and continue" onSaved={() => setStep(1)} /> : <p className="muted">Loading…</p>}
        </section>
      )}
      {step === 1 && (
        <section className="card">
          <h2>Connections — all optional</h2>
          <p className="small muted">Skip any of these; Jarvis works with its local calendar, tasks and files, and shows exactly what's missing.</p>
          <ul className="list">
            {status.data?.integrations.map((i) => (
              <li key={i.id} className="item"><b>{i.label}</b> — <span className="muted small">{i.status.replace(/_/g, " ")}</span>{i.nextStep && <div className="tiny faint">{i.nextStep}</div>}</li>
            ))}
          </ul>
          <div className="row" style={{ marginTop: 12 }}>
            <a className="btn" href="/settings?tab=integrations">Open integrations</a>
            <button className="btn btn-primary" onClick={() => setStep(2)}>Skip for now</button>
          </div>
        </section>
      )}
      {step === 2 && (
        <section className="card">
          <h2>All set</h2>
          <p className="small">Jarvis will prepare briefs from your tasks and calendar, and nothing consequential happens without your approval.</p>
          <button className="btn btn-primary" onClick={finish}>Finish and show me something</button>
        </section>
      )}
      {step === 3 && brief && (
        <section className="card">
          <Orb state="ready" />
          <h2 style={{ marginTop: 10 }}>Here&apos;s something you can do right now</h2>
          <p><b>{brief.dateLabel}:</b> {brief.headline}</p>
          <p className="small muted">Try asking: “I need 90 minutes of focus work between 1 and 4 today”, or upload a syllabus to the Library and ask “What does this assignment require?”.</p>
          <div className="row"><a className="btn btn-primary" href="/">Open Today</a><a className="btn" href="/ask">Ask Jarvis</a></div>
        </section>
      )}
    </div>
  );
}
