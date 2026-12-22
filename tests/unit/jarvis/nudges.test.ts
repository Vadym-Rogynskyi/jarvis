import { describe, expect, it } from "vitest";
import { nudges, type NudgeInput } from "../../../src/jarvis/core/nudges";

const base: NudgeInput = { today: "2026-12-10", hour: 10, dayOfMonth: 10, daysInMonth: 31, tasks: [], habits: [], goals: [], focusToday: 0, focusGoal: 120 };
const t = (id: string, o: Partial<NudgeInput["tasks"][number]> = {}) => ({ id, title: id, status: "open", priority: "normal", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-09T00:00:00Z", ...o });

describe("nudges", () => {
  it("offers to move overdue tasks to today, most important first", () => {
    const n = nudges({ ...base, tasks: [t("a", { due: "2026-12-08" }), t("b", { due: "2026-12-01" }), t("c", { due: "2026-12-12" })] });
    expect(n[0].id).toBe("overdue");
    expect(n[0].title).toBe("2 tasks are overdue");
    expect(n[0].detail).toMatch(/oldest 9 days late/);
    expect(n[0].action).toEqual({ type: "reschedule", ids: ["a", "b"], to: "today", label: "Move all to today" });
  });

  it("flags an overloaded day and moves only lower-priority tasks", () => {
    const tasks = [...Array.from({ length: 5 }, (_, i) => t(`h${i}`, { due: "2026-12-10", priority: "high" })), t("l1", { due: "2026-12-10", priority: "low" }), t("l2", { due: "2026-12-10" })];
    const o = nudges({ ...base, tasks }).find((x) => x.id === "overload")!;
    expect(o.action).toMatchObject({ type: "reschedule", ids: ["l1", "l2"], to: "tomorrow" });
  });

  it("warns about streaks only in the evening", () => {
    const habits = [{ id: "g", name: "Gym", today: true, done: false, streak: 6 }];
    expect(nudges({ ...base, habits }).some((x) => x.id === "habit-g")).toBe(false);
    const n = nudges({ ...base, hour: 19, habits }).find((x) => x.id === "habit-g")!;
    expect(n.title).toBe("Your 6-day Gym streak ends tonight");
    expect(n.action).toEqual({ type: "habit_check", id: "g", label: "Check it off" });
  });

  it("projects the month's spending from the current pace", () => {
    const n = nudges({ ...base, money: { total: 300, budget: 600 } }).find((x) => x.id === "budget")!;
    expect(n.title).toBe("On pace to spend $930 this month");
    expect(n.detail).toMatch(/about \$14\/day/);
    expect(nudges({ ...base, dayOfMonth: 3, money: { total: 300, budget: 600 } }).some((x) => x.id === "budget")).toBe(false);
  });

  it("spots goals behind pace and stale tasks", () => {
    const n = nudges({ ...base, goals: [{ id: "x", title: "Serve %", targetDay: "2026-12-20", pct: 10, createdAt: "2026-11-20T00:00:00Z" }], tasks: [t("s1", { updatedAt: "2026-11-01T00:00:00Z" }), t("s2", { updatedAt: "2026-11-02T00:00:00Z" })] });
    expect(n.find((x) => x.id === "goal-x")!.detail).toMatch(/67% of the time used, 10% done · 10 days left/);
    expect(n.find((x) => x.id === "stale")!.action).toMatchObject({ to: "next week", ids: ["s1", "s2"] });
  });

  it("suggests focus in a free window, and says all clear when nothing's wrong", () => {
    const f = nudges({ ...base, freeNowMin: 45, tasks: [t("hi", { priority: "high" })] }).find((x) => x.id === "focus-now")!;
    expect(f.action).toMatchObject({ type: "start_focus", minutes: 25, taskId: "hi" });
    expect(nudges({ ...base, freeNowMin: 10, tasks: [t("hi")] }).some((x) => x.id === "focus-now")).toBe(false);
    expect(nudges({ ...base, hour: 23 })[0].id).toBe("clear");
  });
});
