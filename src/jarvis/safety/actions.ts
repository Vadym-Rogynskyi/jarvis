import type { Risk } from "../memory/schemas";

/**
 * Human-in-the-loop action pipeline. Everything that changes state is an
 * Action, and every Action passes through `runAction`:
 *
 *   read         (L0) summarize/look up        → runs; not audited
 *   local_write  (L1) vault files on this PC   → runs and is audited; simulated in --dry-run
 *   external     (L2) send, calendar, money,   → shows the exact payload and needs a typed "yes";
 *                     delete, post                 irreversible ones need a second "yes";
 *                                                  queued (never run) when nobody is at the keyboard
 */
export interface Action<R = unknown> {
  kind: string;
  risk: Risk;
  irreversible?: boolean;
  /** One line, shown in audit and confirmation. */
  summary: string;
  /** Exactly what will be sent/changed. Stored in audit and the pending queue. */
  payload: unknown;
  /** Human-readable version of the payload for the confirmation prompt. */
  preview?: string;
  apply(): Promise<R> | R;
  /**
   * A standing approval the user switched on themselves (e.g. "email me my briefing every morning").
   * Only honoured for `notify.self.*` kinds, which may only reach the user's own address, and never
   * for irreversible actions. Everything else still needs a typed "yes".
   */
  standingApproval?: string;
}

export type Outcome = "applied" | "simulated" | "declined" | "queued" | "failed";
export interface ActionResult<R = unknown> {
  outcome: Outcome;
  risk: Risk;
  result?: R;
  error?: string;
  pendingId?: string;
}

export interface ActionContext {
  mode: "live" | "dry-run";
  /** True when a person can answer prompts (a TTY). Scheduled runs are never interactive. */
  interactive: boolean;
  confirm(question: string): Promise<boolean>;
  show(text: string): void;
  audit(entry: { kind: string; risk: Risk; mode: "live" | "dry-run"; outcome: Outcome; summary: string; payload?: unknown; error?: string }): void;
  /** Store an external action for later `jarvis approve`. Returns its id. */
  enqueue(action: Action): string;
}

const LEVEL: Record<Risk, number> = { read: 0, local_write: 1, external: 2 };

/**
 * Minimum risk per action kind. An action can declare a higher risk than this,
 * never a lower one: a connector that labels `email.send` as a local write is
 * still treated as external. Unknown kinds default to external.
 */
export const POLICY: { pattern: RegExp; risk: Risk; irreversible?: boolean }[] = [
  { pattern: /^(task|note|idea|commitment|project|log|capture|calendar\.local|prefs|watch|briefing|habit|expense|focus|countdown|review|coach|player|stock|application|memory|digest|undo|backup|school|goal|journal|training|reading|paper|alert|equity|market|routine|wrapped|shutdown)\./, risk: "local_write" },
  { pattern: /^(read|search|summarize|list)\./, risk: "read" },
  { pattern: /\.(delete|purge|trash)$|^(file|fs)\.delete/, risk: "external", irreversible: true },
  { pattern: /^(payment|purchase|money|transfer)\./, risk: "external", irreversible: true },
  { pattern: /^(email|message|sms|post|notion|drive|outbox|notify)\.|^calendar\.(?!local\.)/, risk: "external" },
];

export function policyFor(kind: string): { risk: Risk; irreversible: boolean } {
  let risk: Risk | undefined;
  let irreversible = false;
  for (const p of POLICY) {
    if (!p.pattern.test(kind)) continue;
    if (!risk || LEVEL[p.risk] > LEVEL[risk]) risk = p.risk;
    irreversible ||= Boolean(p.irreversible);
  }
  return { risk: risk ?? "external", irreversible };
}

export function effectiveRisk(action: Pick<Action, "kind" | "risk" | "irreversible">): { risk: Risk; irreversible: boolean } {
  const p = policyFor(action.kind);
  const risk = LEVEL[action.risk] >= LEVEL[p.risk] ? action.risk : p.risk;
  return { risk, irreversible: Boolean(action.irreversible) || (risk === "external" && p.irreversible) };
}

export async function runAction<R>(action: Action<R>, ctx: ActionContext): Promise<ActionResult<R>> {
  const { risk, irreversible } = effectiveRisk(action);
  const record = (outcome: Outcome, error?: string) =>
    ctx.audit({ kind: action.kind, risk, mode: ctx.mode, outcome, summary: action.summary, payload: action.payload, error });

  if (risk === "read") {
    return { outcome: "applied", risk, result: await action.apply() };
  }

  if (ctx.mode === "dry-run") {
    ctx.show(`[dry-run] would ${risk === "external" ? "SEND/CHANGE" : "write"}: ${action.summary}${action.preview ? `\n${action.preview}` : ""}`);
    record("simulated");
    return { outcome: "simulated", risk };
  }

  const standing = risk === "external" && !irreversible && Boolean(action.standingApproval) && /^notify\.self\./.test(action.kind);
  if (risk === "external" && !standing) {
    if (!ctx.interactive) {
      const pendingId = ctx.enqueue({ ...action, risk, irreversible });
      record("queued");
      return { outcome: "queued", risk, pendingId };
    }
    ctx.show(`About to ${action.summary}${irreversible ? "  (CANNOT be undone)" : ""}`);
    ctx.show(action.preview ?? JSON.stringify(action.payload, null, 2));
    const yes = await ctx.confirm('Type "yes" to do this');
    const yes2 = yes && (!irreversible || (await ctx.confirm('This is permanent. Type "yes" again to confirm')));
    if (!yes2) {
      record("declined");
      return { outcome: "declined", risk };
    }
  }

  try {
    const result = await action.apply();
    record("applied");
    return { outcome: "applied", risk, result };
  } catch (err) {
    const msg = (err as Error).message;
    record("failed", msg);
    return { outcome: "failed", risk, error: msg };
  }
}

/** Executors turn a stored pending action back into something runnable. Connectors register here (Phase 2+). */
export type Executor = (payload: unknown) => Promise<unknown> | unknown;
export class ExecutorRegistry {
  private map = new Map<string, Executor>();
  register(kind: string, fn: Executor): this {
    this.map.set(kind, fn);
    return this;
  }
  get(kind: string): Executor | undefined {
    return this.map.get(kind);
  }
  kinds(): string[] {
    return [...this.map.keys()];
  }
}
