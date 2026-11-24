/** Injectable clock. Tests and the public demo use a fixed clock. */
export interface Clock {
  now(): Date;
}
export const systemClock: Clock = { now: () => new Date() };

export function fixedClock(iso: string): Clock & { set(iso: string): void; advance(ms: number): void } {
  let t = new Date(iso).getTime();
  return {
    now: () => new Date(t),
    set: (v: string) => {
      t = new Date(v).getTime();
    },
    advance: (ms: number) => {
      t += ms;
    },
  };
}

/** The demo's fixed reference moment: Friday 17 April 2026, 8:00 a.m. New York. */
export const DEMO_REFERENCE_ISO = "2026-04-17T12:00:00.000Z";
export const DEMO_TZ = "America/New_York";

export const iso = (d: Date) => d.toISOString();
