import { DateTime } from "luxon";
import { describe, expect, it } from "vitest";
import { describeAction, describeTrigger, routineDue, ROUTINE_TEMPLATES, type RoutineLike } from "../../../src/jarvis/core/routines";
import { levelFloor, levelOf, xpSummary } from "../../../src/jarvis/core/xp";

const at = (iso: string) => DateTime.fromISO(iso, { zone: "America/New_York" });
const r = (trigger: RoutineLike["trigger"], extra: Partial<RoutineLike> = {}): RoutineLike => ({ id: "r", name: "x", enabled: true, trigger, action: { type: "notify", text: "hi" }, ...extra });
const ctx = (iso: string, o: Partial<{ rain: number; overdue: number; closed: boolean }> = {}) => ({ now: at(iso), rainTomorrowPct: o.rain, overdueCount: o.overdue ?? 0, marketClosedToday: o.closed ?? false });

describe("routines", () => {
  it("fires time-based routines once the time is reached, once per day", () => {
    expect(routineDue(r({ type: "daily", time: "18:00" }), ctx("2026-12-10T17:59"))).toBeUndefined();
    expect(routineDue(r({ type: "daily", time: "18:00" }), ctx("2026-12-10T18:00"))).toBe("scheduled");
    expect(routineDue(r({ type: "daily", time: "18:00" }, { lastRunAt: "2026-12-10T18:00:00-05:00" }), ctx("2026-12-10T21:00"))).toBeUndefined();
    expect(routineDue(r({ type: "daily", time: "18:00" }, { lastRunAt: "2026-12-09T18:00:00-05:00" }), ctx("2026-12-10T21:00"))).toBe("scheduled");
    expect(routineDue(r({ type: "daily", time: "18:00" }, { enabled: false }), ctx("2026-12-10T21:00"))).toBeUndefined();
  });

  it("respects weekdays and weekly days", () => {
    expect(routineDue(r({ type: "weekdays", time: "07:30" }), ctx("2026-12-12T09:00"))).toBeUndefined(); // Saturday
    expect(routineDue(r({ type: "weekdays", time: "07:30" }), ctx("2026-12-11T09:00"))).toBe("scheduled");
    expect(routineDue(r({ type: "weekly", weekday: 7, time: "18:00" }), ctx("2026-12-13T18:05"))).toBe("scheduled"); // Sunday
    expect(routineDue(r({ type: "weekly", weekday: 7, time: "18:00" }), ctx("2026-12-14T18:05"))).toBeUndefined();
  });

  it("handles condition triggers", () => {
    expect(routineDue(r({ type: "rain_tomorrow", threshold: 60, time: "20:00" }), ctx("2026-12-10T20:00", { rain: 70 }))).toBe("rain 70% tomorrow");
    expect(routineDue(r({ type: "rain_tomorrow", threshold: 60, time: "20:00" }), ctx("2026-12-10T20:00", { rain: 40 }))).toBeUndefined();
    expect(routineDue(r({ type: "overdue", threshold: 2 }), ctx("2026-12-10T09:30", { overdue: 3 }))).toBe("3 overdue");
    expect(routineDue(r({ type: "overdue", threshold: 2 }), ctx("2026-12-10T08:30", { overdue: 3 }))).toBeUndefined();
    expect(routineDue(r({ type: "market_close" }), ctx("2026-12-10T16:30", { closed: true }))).toBe("market closed");
  });

  it("describes routines in plain words and ships valid templates", () => {
    expect(describeTrigger({ type: "weekly", weekday: 7, time: "18:00" })).toBe("Every Sun at 6:00 pm");
    expect(describeAction({ type: "task", text: "Call mom" })).toBe('add task "Call mom"');
    expect(ROUTINE_TEMPLATES.length).toBeGreaterThanOrEqual(6);
    for (const t of ROUTINE_TEMPLATES) expect(describeTrigger(t.trigger)).toBeTruthy();
  });
});

describe("xp", () => {
  const e = (at: string, kind: string, outcome = "applied") => ({ at, kind, outcome });
  const dayOf = (iso: string) => iso.slice(0, 10);

  it("has a growing level curve", () => {
    expect(levelFloor(1)).toBe(0);
    expect(levelFloor(2)).toBe(120);
    expect(levelOf(0).level).toBe(1);
    expect(levelOf(120).level).toBe(2);
    expect(levelOf(119).pct).toBe(99);
  });

  it("counts only applied actions, tracks today, streaks and the week", () => {
    const log = [
      e("2026-12-08T09:00:00-05:00", "task.complete"),
      e("2026-12-09T07:10:00-05:00", "task.complete"),
      e("2026-12-10T10:00:00-05:00", "journal.save"),
      e("2026-12-10T11:00:00-05:00", "task.complete", "dry_run"),
      e("2026-12-10T11:00:00-05:00", "prefs.theme"),
    ];
    const x = xpSummary(log, "2026-12-10", dayOf);
    expect(x.xp).toBe(28);
    expect(x.today).toBe(8);
    expect(x.streak).toBe(3);
    expect(x.week).toHaveLength(7);
    expect(x.week.at(-1)).toEqual({ day: "2026-12-10", xp: 8 });
    expect(x.badges.find((b) => b.id === "first-steps")).toMatchObject({ progress: 2, target: 10, earned: false });
    expect(x.next).toBeDefined();
  });

  it("keeps yesterday's streak alive until today ends, and earns badges", () => {
    const log = Array.from({ length: 12 }, (_, i) => e(`2026-12-${String(i + 1).padStart(2, "0")}T06:30:00-05:00`, "task.complete"));
    const x = xpSummary(log, "2026-12-13", dayOf);
    expect(x.today).toBe(0);
    expect(x.streak).toBe(12);
    expect(x.badges.find((b) => b.id === "first-steps")!.earned).toBe(true);
    expect(x.badges.find((b) => b.id === "early-bird")!.earned).toBe(true);
    expect(x.badges.find((b) => b.id === "streak-7")!.earned).toBe(true);
  });
});
