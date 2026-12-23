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

describe("weekly wrapped", () => {
  it("summarizes the week, compares with the previous one and picks a persona", async () => {
    const { weeklyWrapped, wrappedLines } = await import("../../../src/jarvis/core/wrapped");
    const e = (at: string, kind: string, summary = "", payload?: unknown) => ({ at, kind, outcome: "applied", summary, payload });
    const entries = [
      e("2026-12-01T10:00:00", "task.complete", 'mark done: "old"'),
      ...Array.from({ length: 7 }, (_, i) => e(`2026-12-${String(4 + i).padStart(2, "0")}T07:30:00`, "task.complete", `mark done: "Task ${i}"`)),
      e("2026-12-09T09:00:00", "focus.log", "", { minutes: 50 }),
      e("2026-12-09T09:00:00", "journal.save"),
      e("2026-12-09T09:00:00", "task.complete", "x", undefined),
    ];
    entries[entries.length - 1].outcome = "dry_run";
    const w = weeklyWrapped({ entries, expenses: [{ day: "2026-12-05", amount: 12.5, category: "food" }, { day: "2026-12-06", amount: 30, category: "transport" }, { day: "2026-11-01", amount: 999, category: "rent" }], equity: [{ day: "2026-12-03", total: 10000 }, { day: "2026-12-10", total: 10250 }], today: "2026-12-10", dayOf: (iso) => iso.slice(0, 10), hourOf: (iso) => Number(iso.slice(11, 13)) });
    expect(w.from).toBe("2026-12-04");
    expect(w.tasksDone).toBe(7);
    expect(w.deltaTasksPct).toBe(600);
    expect(w.activeDays).toBe(7);
    expect(w.persona.title).toBe("The Machine");
    expect(w.peakHour).toBe(7);
    expect(w.focusMin).toBe(50);
    expect(w.spend).toBe(42.5);
    expect(w.topCategory).toEqual({ name: "transport", amount: 30 });
    expect(w.portfolioPct).toBe(2.5);
    expect(w.wins[0]).toBe("Task 0");
    const lines = wrappedLines(w);
    expect(lines[0]).toMatch(/The Machine/);
    expect(lines.join("\n")).toMatch(/7 tasks done \(\+600% vs last week\)/);
  });

  it("builds a Year Rewind month by month with streaks", async () => {
    const { yearWrapped, yearLines } = await import("../../../src/jarvis/core/wrapped");
    const e = (at: string, kind: string, summary = "", payload?: unknown) => ({ at, kind, outcome: "applied", summary, payload });
    const entries = [
      e("2025-12-31T10:00:00", "task.complete", 'mark done: "last year"'),
      ...Array.from({ length: 5 }, (_, i) => e(`2026-03-0${i + 1}T08:00:00`, "task.complete", `mark done: "March ${i}"`)),
      e("2026-12-09T20:00:00", "task.complete", 'mark done: "Project II"'),
      e("2026-12-10T21:00:00", "task.complete", 'mark done: "Final"'),
      e("2026-06-01T09:00:00", "focus.log", "", { minutes: 90 }),
    ];
    const y = yearWrapped({ entries, expenses: [{ day: "2026-02-01", amount: 40, category: "food" }, { day: "2026-02-02", amount: 100, category: "rent" }], equity: [{ day: "2026-01-02", total: 10000 }, { day: "2026-12-10", total: 11000 }], today: "2026-12-10", dayOf: (iso) => iso.slice(0, 10), hourOf: (iso) => Number(iso.slice(11, 13)) });
    expect(y.year).toBe(2026);
    expect(y.days).toHaveLength(365);
    expect(y.days.find((d) => d.day === "2026-12-11")!.future).toBe(true);
    expect(y.tasksDone).toBe(7);
    expect(y.months[2].tasks).toBe(5);
    expect(y.bestMonth.month).toBe(3);
    expect(y.longestStreak).toBe(5);
    expect(y.currentStreak).toBe(2);
    expect(y.focusMin).toBe(90);
    expect(y.spend).toBe(140);
    expect(y.topCategories[0]).toEqual({ name: "rent", amount: 100 });
    expect(y.portfolioPct).toBe(10);
    expect(y.peakHour).toBe(8);
    expect(y.wins[0]).toBe("Final");
    expect(yearLines(y)[0]).toMatch(/2026 Rewind/);
  });

  it("writes the week plan as page lines", async () => {
    const { weekPlanLines } = await import("../../../src/jarvis/core/insights");
    const day = (d: string, n: number, busy: number) => ({ day: d, events: Array.from({ length: busy ? 1 : 0 }, () => ({ id: "e", title: "x", start: d + "T10:00:00Z", end: d + "T11:00:00Z" })), tasks: Array.from({ length: n }, (_, k) => ({ id: d + k, title: "T" + k, priority: k ? "normal" : "high", overdue: false })), busyMin: busy });
    const lines = weekPlanLines([day("2026-12-28", 3, 180), day("2026-12-29", 0, 0), day("2026-12-30", 1, 60)]);
    expect(lines[0]).toBe("🗓 Week ahead: heaviest Mon Dec 28, lightest Tue Dec 29: put deep work there");
    expect(lines[1]).toBe("Mon Dec 28: 3 tasks (top: T0) · 1 event, busy 3h");
    expect(lines[2]).toBe("Tue Dec 29: no tasks · no events");
  });

  it("plans an evening shutdown", async () => {
    const { shutdownPlan } = await import("../../../src/jarvis/core/shutdown");
    const t = (id: string, due: string | undefined, priority = "normal", status = "open") => ({ id, title: id.toUpperCase(), status, priority, due });
    const s = shutdownPlan({ today: "2026-12-22", tomorrow: "2026-12-23", doneToday: ["Gym", "Gym", "Essay"], tasks: [t("a", "2026-12-22"), t("b", "2026-12-20", "high"), t("c", "2026-12-23", "urgent"), t("d", undefined), t("e", "2026-12-22", "normal", "done")] });
    expect(s.done).toEqual(["Gym", "Essay"]);
    expect(s.carryIds.sort()).toEqual(["a", "b"]);
    expect(s.top3.map((x) => x.id)).toEqual(["c", "b", "a"]);
    expect(s.lines[0]).toBe("🌙 Shutdown: 2 done today, 2 moved to tomorrow");
    expect(shutdownPlan({ today: "2026-12-22", tomorrow: "2026-12-23", doneToday: [], tasks: [] }).lines.at(-1)).toMatch(/Tomorrow is open/);
  });

  it("runs monthly routines on their day", () => {
    expect(routineDue(r({ type: "monthly", monthday: 1, time: "09:00" }), ctx("2027-01-01T09:30"))).toBe("scheduled");
    expect(routineDue(r({ type: "monthly", monthday: 1, time: "09:00" }), ctx("2027-01-02T09:30"))).toBeUndefined();
    expect(describeTrigger({ type: "monthly", monthday: 15, time: "09:00" })).toBe("Every month on day 15 at 9:00 am");
    expect(describeAction({ type: "rewind" })).toMatch(/Rewind/);
  });

  it("handles an empty week", async () => {
    const { weeklyWrapped } = await import("../../../src/jarvis/core/wrapped");
    const w = weeklyWrapped({ entries: [], expenses: [], equity: [], today: "2026-12-10", dayOf: (i) => i.slice(0, 10), hourOf: () => 9 });
    expect(w.persona.title).toBe("Fresh Start");
    expect(w.tasksDone).toBe(0);
    expect(w.deltaTasksPct).toBeUndefined();
  });
});
