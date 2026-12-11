import { describe, expect, it } from "vitest";
import { goalProgress, journalSummary, search, trainingSummary, weekPlan } from "@/jarvis/core/insights";
import type { Goal, JournalEntry, Task, Training } from "@/jarvis/memory/schemas";

const base = { createdAt: "2026-11-01T12:00:00Z", updatedAt: "2026-11-01T12:00:00Z", source: "test" };
const goal = (g: Partial<Goal>): Goal => ({ id: "g1", ...base, title: "G", why: "", area: "career", milestones: [], status: "active", ...g });
const ctx = { today: "2026-12-10", tasks: [] as Task[], habits: [], projects: [] };

describe("goal progress", () => {
  it("uses the metric, then milestones, and flags when behind schedule", () => {
    expect(goalProgress(goal({ metric: { current: 3, target: 10, unit: "apps" } }), ctx)).toMatchObject({ pct: 30, how: "metric", label: "3 / 10 apps" });
    const ms = goal({ milestones: [{ id: "a", text: "a", done: true }, { id: "b", text: "b", done: false }], targetDay: "2026-12-20" });
    const p = goalProgress(ms, ctx);
    expect(p).toMatchObject({ pct: 50, how: "milestones", daysLeft: 10 });
    expect(p.onTrack).toBe(false); // 82% of the time gone, 50% done
    expect(goalProgress(goal({ status: "done" }), ctx).pct).toBe(100);
  });
  it("counts a linked project's tasks", () => {
    const t = (status: Task["status"]): Task => ({ id: status + Math.random(), ...base, title: "x", status, priority: "normal", project: "bus-511", tags: [], people: [] });
    expect(goalProgress(goal({ project: "bus-511" }), { ...ctx, tasks: [t("done"), t("open"), t("open"), t("done")] })).toMatchObject({ pct: 50, how: "project" });
  });
});

describe("training load", () => {
  const s = (day: string, minutes: number, rpe = 6): Training => ({ id: day + minutes, ...base, day, kind: "tennis", minutes, rpe, note: "" });
  it("doesn't claim a ratio without three weeks of history", () => {
    expect(trainingSummary([s("2026-12-09", 90, 8)], "2026-12-10")).toMatchObject({ ratio: undefined, status: "building" });
  });
  it("computes acute:chronic once there is history", () => {
    const hist = ["2026-11-16", "2026-11-23", "2026-11-30", "2026-12-07"].map((d) => s(d, 60));
    const t = trainingSummary(hist, "2026-12-10");
    expect(t.ratio).toBeGreaterThan(0.8);
    expect(t.status).toBe("sweet spot");
    expect(t.weeks).toHaveLength(8);
  });
});

describe("journal", () => {
  it("tracks the streak and average mood", () => {
    const e = (day: string, mood: number): JournalEntry => ({ id: day, ...base, day, mood, win: "", gratitude: "", note: "" });
    const j = journalSummary([e("2026-12-08", 3), e("2026-12-09", 5), e("2026-12-10", 4)], "2026-12-10");
    expect(j).toMatchObject({ streak: 3, avgMood: 4, wroteToday: true, bestDay: "2026-12-09" });
    expect(journalSummary([e("2026-12-09", 5)], "2026-12-10").streak).toBe(1); // today not written yet: streak still alive
  });
});

describe("week planner and search", () => {
  it("puts overdue work on today and due tasks on their day", () => {
    const t = (id: string, due?: string): Task => ({ id, ...base, title: id, status: "open", priority: "normal", tags: [], people: [], due });
    const w = weekPlan({ today: "2026-12-10", zone: "America/New_York", tasks: [t("late", "2026-12-08"), t("fri", "2026-12-11"), t("someday")], events: [], days: 3 });
    expect(w[0].tasks.map((x) => x.id)).toEqual(["late"]);
    expect(w[0].tasks[0].overdue).toBe(true);
    expect(w[1].tasks.map((x) => x.id)).toEqual(["fri"]);
  });
  it("ranks title prefix matches first and needs every word", () => {
    const hits = search("intern", [
      { type: "note", id: "1", title: "Notes about an internship fair" },
      { type: "goal", id: "2", title: "Internship by April" },
      { type: "task", id: "3", title: "Gym" },
    ]);
    expect(hits.map((h) => h.id)).toEqual(["2", "1"]);
    expect(search("internship april", [{ type: "goal", id: "2", title: "Internship by April" }, { type: "note", id: "1", title: "internship fair" }])).toHaveLength(1);
  });
});
