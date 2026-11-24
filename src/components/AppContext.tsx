"use client";
import React from "react";
import type { Citation } from "@/agent/types";
import type { OrbState } from "./ui";

export interface SessionInfo {
  signedIn: boolean;
  mode?: "personal" | "demo";
  deployment: "full" | "demo";
  name?: string;
  timezone?: string;
  onboarded?: boolean;
  engine?: "anthropic" | "scripted" | "local";
  ownerExists?: boolean;
}
export type SourceRef = Pick<Citation, "kind" | "ref" | "label"> & Partial<Citation>;

interface AppCtx {
  session: SessionInfo;
  orb: { state: OrbState; label?: string };
  setOrb: (s: OrbState, label?: string) => void;
  toast: (msg: string) => void;
  openSource: (c: SourceRef) => void;
  refreshKey: number;
  refresh: () => void;
}
const Ctx = React.createContext<AppCtx | null>(null);
export const useApp = () => {
  const c = React.useContext(Ctx);
  if (!c) throw new Error("useApp outside provider");
  return c;
};
export function AppProvider({ session, children, onOpenSource }: { session: SessionInfo; children: React.ReactNode; onOpenSource: (c: SourceRef) => void }) {
  const [orb, setOrbState] = React.useState<{ state: OrbState; label?: string }>({ state: "ready" });
  const [toasts, setToasts] = React.useState<{ id: number; msg: string }[]>([]);
  const [refreshKey, setRefresh] = React.useState(0);
  const value: AppCtx = {
    session,
    orb,
    setOrb: (state, label) => setOrbState({ state, label }),
    toast: (msg) => {
      const id = Date.now() + Math.random();
      setToasts((t) => [...t, { id, msg }]);
      setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4500);
    },
    openSource: onOpenSource,
    refreshKey,
    refresh: () => setRefresh((n) => n + 1),
  };
  return (
    <Ctx.Provider value={value}>
      {children}
      <div className="toast-area" aria-live="polite" role="status">
        {toasts.map((t) => (
          <div key={t.id} className="toast">{t.msg}</div>
        ))}
      </div>
    </Ctx.Provider>
  );
}
