"use client";
import React from "react";
import { useApp } from "./AppContext";
import { Icon } from "./ui";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Rec = { start(): void; stop(): void; abort(): void; onresult: any; onend: any; onerror: any; interimResults: boolean; lang: string; continuous: boolean };
const getRec = (): (new () => Rec) | null => (typeof window === "undefined" ? null : (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition ?? null);
const CONSENT_KEY = "jarvis.voiceConsent";

/**
 * Push-to-talk. The transcript only fills the composer: it is never sent automatically and can
 * never approve anything. Before the first recording we explain that the browser's speech
 * service may send audio to its provider.
 */
export function VoiceButton({ onTranscript, lang }: { onTranscript: (t: string, final: boolean) => void; lang: string }) {
  const { setOrb, toast } = useApp();
  const [listening, setListening] = React.useState(false);
  const [ask, setAsk] = React.useState(false);
  const rec = React.useRef<Rec | null>(null);
  const supported = !!getRec();
  const start = () => {
    const R = getRec();
    if (!R) return toast("Voice input isn't supported in this browser. Type instead.");
    let consent = false;
    try {
      consent = localStorage.getItem(CONSENT_KEY) === "yes";
    } catch {
      /* storage unavailable */
    }
    if (!consent) return setAsk(true);
    const r = new R();
    r.interimResults = true;
    r.continuous = false;
    r.lang = lang === "uk" ? "uk-UA" : lang === "ru" ? "ru-RU" : "en-US";
    r.onresult = (e: any) => {
      const t = Array.from(e.results).map((x: any) => x[0].transcript).join(" ");
      onTranscript(t, e.results[e.results.length - 1].isFinal);
    };
    r.onerror = (e: any) => {
      toast(e.error === "not-allowed" ? "Microphone permission was denied." : `Voice error: ${e.error}`);
      stop(true);
    };
    r.onend = () => stop(false);
    rec.current = r;
    r.start();
    setListening(true);
    setOrb("listening");
  };
  const stop = (cancel: boolean) => {
    if (cancel) rec.current?.abort();
    else rec.current?.stop();
    rec.current = null;
    setListening(false);
    setOrb("ready");
    if (cancel) onTranscript("", true);
  };
  return (
    <>
      {listening ? (
        <>
          <button type="button" className="btn icon-btn" style={{ borderColor: "#ff8f8f", color: "#ff8f8f" }} onClick={() => stop(false)} aria-label="Stop recording">
            <Icon name="stop" />
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => stop(true)}>Cancel</button>
          <span className="tiny" style={{ color: "#ff8f8f" }} aria-live="assertive">● Recording</span>
        </>
      ) : (
        <button type="button" className="btn icon-btn" onClick={start} aria-label={supported ? "Push to talk" : "Voice input not supported in this browser"} title={supported ? "Push to talk" : "Not supported in this browser"} disabled={!supported}>
          <Icon name="mic" />
        </button>
      )}
      {ask && (
        <div className="drawer-backdrop" onClick={() => setAsk(false)}>
          <div role="dialog" aria-modal="true" aria-labelledby="vc-title" className="card" style={{ maxWidth: 440, margin: "18vh auto", position: "relative" }} onClick={(e) => e.stopPropagation()}>
            <h2 id="vc-title">Before you use voice</h2>
            <p className="small">Voice input uses your browser&apos;s speech recognition. In Chrome and Edge, audio is sent to the browser vendor&apos;s cloud service for transcription; Safari may process it on-device. Jarvis receives only the text, shows it in the box for you to edit, and never sends or approves anything from voice alone.</p>
            <div className="row">
              <button className="btn btn-primary" autoFocus onClick={() => { try { localStorage.setItem(CONSENT_KEY, "yes"); } catch { /* ignore */ } setAsk(false); setTimeout(start, 50); }}>Allow and start</button>
              <button className="btn btn-ghost" onClick={() => setAsk(false)}>Not now</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

/** Read-aloud with pause/stop, using on-device speech synthesis where the browser provides it. */
export function ReadAloud({ text }: { text: string }) {
  const [state, setState] = React.useState<"idle" | "speaking" | "paused">("idle");
  const supported = typeof window !== "undefined" && "speechSynthesis" in window;
  React.useEffect(() => () => { if (supported && state !== "idle") window.speechSynthesis.cancel(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (!supported) return null;
  const clean = text.replace(/\*\*|_/g, "").replace(/•/g, "");
  const play = () => {
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(clean);
    u.onend = () => setState("idle");
    window.speechSynthesis.speak(u);
    setState("speaking");
  };
  return (
    <span className="row" style={{ gap: 4 }}>
      {state === "idle" && <button className="btn btn-ghost btn-sm" onClick={play} aria-label="Read aloud"><Icon name="speaker" /> Read</button>}
      {state === "speaking" && <button className="btn btn-ghost btn-sm" onClick={() => { window.speechSynthesis.pause(); setState("paused"); }}>Pause</button>}
      {state === "paused" && <button className="btn btn-ghost btn-sm" onClick={() => { window.speechSynthesis.resume(); setState("speaking"); }}>Resume</button>}
      {state !== "idle" && <button className="btn btn-ghost btn-sm" onClick={() => { window.speechSynthesis.cancel(); setState("idle"); }}>Stop</button>}
    </span>
  );
}
