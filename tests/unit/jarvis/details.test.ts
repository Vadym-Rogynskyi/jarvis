import { DateTime } from "luxon";
import { describe, expect, it } from "vitest";
import { activity, historyFor, moneyDepth, monthGrid, taskStats, timeProgress } from "@/jarvis/core/details";
import { parseForecast, parseYahooChart, parseYahooHistory } from "@/jarvis/integrations/web";
import type { AuditEntry, Expense, Task } from "@/jarvis/memory/schemas";

const base = { createdAt: "2026-11-01T12:00:00Z", updatedAt: "2026-11-01T12:00:00Z", source: "test" };
const exp = (day: string, amount: number, note = "", category = "food"): Expense => ({ id: day + amount, ...base, day, amount, currency: "USD", category, note });

describe("money in depth", () => {
  it("computes history, daily average, money left per day and pace vs last month", () => {
    const m = moneyDepth([exp("2026-12-02", 40, "groceries"), exp("2026-12-09", 60, "gas", "transport"), exp("2026-11-05", 50), exp("2026-10-10", 20)], "2026-12-10", 600);
    expect(m.months.map((x) => x.total)).toEqual([0, 0, 0, 20, 50, 100]);
    expect(m.dailyAvg).toBe(10);
    expect(m.daysLeft).toBe(22);
    expect(m.leftPerDay).toBe(22.73);
    expect(m.vsLastMonth).toBe(100);
    expect(m.biggest[0]).toMatchObject({ amount: 60, note: "gas" });
    expect(m.count).toBe(2);
  });
});

describe("task stats", () => {
  it("counts overdue, priorities, projects, completion rate and steps", () => {
    const t = (o: Partial<Task>): Task => ({ id: Math.random().toString(36), ...base, title: "t", status: "open", priority: "normal", tags: [], people: [], ...o });
    const s = taskStats([t({ due: "2026-12-01", priority: "urgent", project: "a" }), t({ due: "2026-12-12", subtasks: [{ id: "1", text: "x", done: false }, { id: "2", text: "y", done: true }] }), t({ status: "done", completedAt: "2026-12-09T15:00:00Z", project: "a", createdAt: "2026-12-05T12:00:00Z" })], "2026-12-10", "America/New_York");
    expect(s).toMatchObject({ open: 2, overdue: 1, dueThisWeek: 1, done7: 1, subtasksOpen: 1 });
    expect(s.byProject[0]).toEqual({ project: "a", open: 1, done: 1 });
    expect(s.byPriority.find((p) => p.priority === "urgent")!.count).toBe(1);
  });
});

describe("time progress", () => {
  it("reports year/month/week progress", () => {
    const p = timeProgress(DateTime.fromISO("2026-07-02T12:00", { zone: "America/New_York" }));
    expect(p.year).toBeGreaterThan(49);
    expect(p.year).toBeLessThan(51);
    expect(p.dayOfYear).toBe(183);
    expect(p.quarter).toBe(3);
  });
});

describe("activity and history", () => {
  const e = (id: string, kind: string, summary: string, payload: unknown, risk: AuditEntry["risk"] = "local_write"): AuditEntry => ({ id, at: `2026-12-10T1${id}:00:00Z`, kind, risk, mode: "live", outcome: "applied", summary, payload });
  const log = [e("1", "task.create", "task: Email Craig", { id: "t_1" }), e("2", "expense.create", "spent $5", { id: "x" }), e("3", "task.complete", "done: Email Craig", { id: "t_1" }), e("4", "email.send", "send", {}, "external")];
  it("groups, filters, newest first", () => {
    const a = activity(log);
    expect(a.items[0].id).toBe("4");
    expect(a.groups.find((g) => g.group === "Tasks")!.count).toBe(2);
    expect(a.external).toBe(1);
    expect(activity(log, { group: "Money" }).items.map((i) => i.id)).toEqual(["2"]);
  });
  it("finds a record's history by id", () => {
    expect(historyFor(log, "t_1").map((i) => i.id)).toEqual(["3", "1"]);
  });
});

describe("month grid", () => {
  it("builds whole weeks and places items", () => {
    const cells = monthGrid({ month: "2026-12", zone: "America/New_York", events: [{ title: "Final", start: "2026-12-15T14:00:00Z" }], tasks: [], extra: [{ day: "2026-12-19", kind: "countdown", title: "Break" }] });
    expect(cells.length % 7).toBe(0);
    expect(cells[0].day).toBe("2026-11-30");
    expect(cells.find((c) => c.day === "2026-12-15")!.items[0]).toMatchObject({ kind: "event", time: "09:00" });
    expect(cells.find((c) => c.day === "2026-12-19")!.items[0].kind).toBe("countdown");
  });
});

describe("rich connectors", () => {
  it("parses hourly weather, sunrise and UV", () => {
    const w = parseForecast({
      current: { time: "2026-12-10T10:15", temperature_2m: 47, weather_code: 2, apparent_temperature: 43, relative_humidity_2m: 60 },
      hourly: { time: ["2026-12-10T09:00", "2026-12-10T10:00", "2026-12-10T11:00"], temperature_2m: [44, 46, 48], weather_code: [1, 2, 3], precipitation_probability: [0, 10, null] },
      daily: { time: ["2026-12-10"], temperature_2m_max: [54], temperature_2m_min: [36], weather_code: [2], sunrise: ["2026-12-10T07:20"], sunset: ["2026-12-10T17:10"], uv_index_max: [3] },
    }, "Hickory", "F", "x");
    expect(w.hours![0]).toMatchObject({ time: "2026-12-10T10:00", temp: 46 });
    expect(w.hours![1].rainPct).toBeUndefined();
    expect(w.current.feels).toBe(43);
    expect(w.days[0]).toMatchObject({ sunrise: "2026-12-10T07:20", uv: 3 });
  });
  it("parses 52-week range, volume and price history", () => {
    const meta = { symbol: "WMT", regularMarketPrice: 98.3, chartPreviousClose: 97.2, fiftyTwoWeekHigh: 105.3, fiftyTwoWeekLow: 70.1, regularMarketVolume: 1200, shortName: "Walmart Inc." };
    expect(parseYahooChart({ chart: { result: [{ meta }] } })).toMatchObject({ high52: 105.3, low52: 70.1, volume: 1200, name: "Walmart Inc." });
    const h = parseYahooHistory({ chart: { result: [{ meta, timestamp: [1765400000, 1765486400], indicators: { quote: [{ close: [97.1, null] }] } }] } }, "1mo");
    expect(h!.points).toEqual([{ day: "2025-12-10", close: 97.1 }]);
  });
});
