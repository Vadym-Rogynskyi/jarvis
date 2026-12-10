import { describe, expect, it } from "vitest";
import { DateTime } from "luxon";
import {
  describeRepeat, guessCategory, habitRate, habitStreak, moneySummary, nextOccurrence, parseExpense, parseRepeat, weeklyReview,
} from "@/jarvis/core/life";
import { parseCapture } from "@/jarvis/core/capture";
import { parseForecast, parseRss, pickPlace } from "@/jarvis/integrations/web";
import { composeBriefing } from "@/jarvis/core/briefing";
import { PreferencesSchema, type Expense, type Habit, type Task } from "@/jarvis/memory/schemas";

const now = DateTime.fromISO("2026-12-10T07:30", { zone: "America/New_York" }); // Thursday
const at = "2026-12-01T09:00:00.000-05:00";

describe("recurrence", () => {
  it.each([
    ["every day", "daily"], ["daily", "daily"], ["every weekday", "weekdays"], ["every mon and thu", "weekly:mon,thu"],
    ["every monday, wednesday and friday", "weekly:mon,wed,fri"], ["weekly", "weekly:thu"], ["every month on the 1st", "monthly:1"],
    ["monthly", "monthly:10"], ["every 3 days", "every:3d"], ["every 2 weeks", "every:2w"], ["sometimes", null],
  ])("%s → %s", (phrase, rule) => expect(parseRepeat(phrase, now)).toBe(rule));

  it.each([
    ["daily", "2026-12-10", "2026-12-11"], ["weekdays", "2026-12-11", "2026-12-14"], ["weekly:mon,thu", "2026-12-10", "2026-12-14"],
    ["weekly:mon,thu", "2026-12-14", "2026-12-17"], ["monthly:1", "2026-12-10", "2027-01-01"], ["monthly:31", "2027-01-31", "2027-02-28"],
    ["every:3d", "2026-12-10", "2026-12-13"], ["every:2w", "2026-12-10", "2026-12-24"],
  ])("next %s after %s → %s", (rule, from, next) => expect(nextOccurrence(rule, from)).toBe(next));

  it("describes rules", () => {
    expect(describeRepeat("weekly:mon,thu")).toBe("every Mon, Thu");
    expect(describeRepeat("monthly:1")).toBe("monthly on the 1st");
    expect(describeRepeat("monthly:22")).toBe("monthly on the 22nd");
  });

  it("capture reads repeats and sets the first due date", () => {
    expect(parseCapture("Pay rent every month on the 1st !", now)).toMatchObject({ kind: "task", text: "Pay rent", repeat: "monthly:1", due: "2027-01-01", priority: "high" });
    expect(parseCapture("Practice serves every mon and thu +tennis", now)).toMatchObject({ repeat: "weekly:mon,thu", due: "2026-12-10", project: "tennis" });
    expect(parseCapture("Water plants every 3 days", now)).toMatchObject({ repeat: "every:3d", due: "2026-12-10" });
    expect(parseCapture("t: Draft weekly market digest fri", now)).toMatchObject({ text: "Draft weekly market digest", repeat: undefined, due: "2026-12-11" });
    expect(parseCapture("Review budget monthly", now).repeat).toBe("monthly:10");
  });
});

describe("habits", () => {
  const habit = (log: string[], schedule = "daily", createdAt = at): Habit => ({ id: "h_1", createdAt, updatedAt: at, source: "t", name: "Gym", schedule, log, archived: false });
  it("counts streaks without breaking on an unchecked today", () => {
    expect(habitStreak(habit(["2026-12-08", "2026-12-09"]), "2026-12-10")).toBe(2);
    expect(habitStreak(habit(["2026-12-08", "2026-12-09", "2026-12-10"]), "2026-12-10")).toBe(3);
    expect(habitStreak(habit(["2026-12-07", "2026-12-09"]), "2026-12-10")).toBe(1);
  });
  it("skips unscheduled days", () => {
    // Mon Dec 7, Wed Dec 9 done; Fri Dec 4 done → streak 3 on a mon/wed/fri habit
    expect(habitStreak(habit(["2026-12-04", "2026-12-07", "2026-12-09"], "weekly:mon,wed,fri"), "2026-12-10")).toBe(3);
  });
  it("doesn't count days before the habit existed", () => {
    expect(habitRate(habit(["2026-12-10"], "daily", "2026-12-10T08:00:00.000-05:00"), "2026-12-10")).toEqual({ done: 1, scheduled: 1 });
    expect(habitRate(habit(["2026-12-09"], "daily"), "2026-12-10")).toEqual({ done: 1, scheduled: 7 });
  });
});

describe("money", () => {
  it.each([
    ["$12.50 lunch", { amount: 12.5, note: "lunch" }], ["$ 9 coffee", { amount: 9, note: "coffee" }], ["spent 40 on gas", { amount: 40, note: "gas" }],
    ["paid $1200 for rent", { amount: 1200, note: "rent" }], ["20 dollars movie", { amount: 20, note: "movie" }], ["call mom", null],
  ])("%s", (text, out) => expect(parseExpense(text)).toEqual(out));

  it("guesses categories", () => {
    expect(guessCategory("lunch with team")).toBe("food");
    expect(guessCategory("Uber to airport")).toBe("transport");
    expect(guessCategory("new strings")).toBe("sport");
    expect(guessCategory("thing", ["gift"])).toBe("gift");
    expect(guessCategory("mystery")).toBe("other");
  });

  it("capture turns money lines into expenses", () => {
    expect(parseCapture("$12.50 lunch with team", now)).toMatchObject({ kind: "expense", amount: 12.5, text: "Lunch with team", category: "food" });
    expect(parseCapture("$: 30 tennis balls #sport", now)).toMatchObject({ kind: "expense", amount: 30, category: "sport" });
  });

  it("summarizes the month with pace", () => {
    const x = (day: string, amount: number, category: string): Expense => ({ id: `x_${day}${amount}`, createdAt: `${day}T12:00:00.000-05:00`, updatedAt: at, source: "t", day, amount, currency: "USD", category, note: "" });
    const m = moneySummary([x("2026-12-01", 100, "food"), x("2026-12-10", 50, "gas"), x("2026-11-30", 999, "rent")], "2026-12-10", 400);
    expect(m).toMatchObject({ total: 150, today: 50, budget: 400, projected: 465 });
    expect(m.byCategory[0]).toEqual({ category: "food", total: 100 });
  });
});

describe("weekly review", () => {
  it("collects wins, slips, habits and next week", () => {
    const t = (over: Partial<Task>): Task => ({ id: "t_x", createdAt: at, updatedAt: at, source: "t", title: "x", status: "open", priority: "normal", tags: [], people: [], ...over });
    const r = weeklyReview({
      today: "2026-12-10",
      zone: "America/New_York",
      tasks: [
        t({ id: "t_1", title: "Slides", status: "done", completedAt: "2026-12-08T10:00:00.000-05:00", project: "bus-583" }),
        t({ id: "t_2", title: "Late one", due: "2026-12-07" }),
        t({ id: "t_3", title: "Next week thing", due: "2026-12-15" }),
      ],
      commitments: [],
      habits: [{ id: "h", createdAt: at, updatedAt: at, source: "t", name: "Read", schedule: "daily", log: ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10"], archived: false }],
      focus: [{ id: "f", at: "2026-12-09T10:00:00.000-05:00", minutes: 90, label: "x" }],
      expenses: [],
      projects: [{ slug: "bus-583", name: "BUS 583", status: "active", createdAt: at, updatedAt: at, lastActivityAt: at }],
    });
    expect(r.weekStart).toBe("2026-12-07");
    expect(r.completed.map((c) => c.title)).toEqual(["Slides"]);
    expect(r.slipped.map((s) => s.title)).toEqual(["Late one"]);
    expect(r.nextWeek.map((n) => n.title)).toEqual(["Next week thing"]);
    expect(r.habits[0]).toMatchObject({ done: 4, scheduled: 4, streak: 4 });
    expect(r.wins).toEqual(expect.arrayContaining(["Finished 1 task", "1.5h of focused work", 'Perfect week on "Read"']));
    expect(r.suggestions[0]).toContain("1 overdue");
  });
});

describe("web connectors (parsers)", () => {
  it("parses Google News RSS", () => {
    const xml = `<rss><channel><item><title>Fed holds rates &amp; signals cuts - Reuters</title><link>https://news.google.com/rss/articles/abc</link><pubDate>Thu, 10 Dec 2026 14:00:00 GMT</pubDate><source url="https://reuters.com">Reuters</source></item>
      <item><title><![CDATA[AI chips rally]]></title><link>https://x.com/a</link><source url="https://x.com">X News</source></item></channel></rss>`;
    const items = parseRss(xml, "markets");
    expect(items[0]).toMatchObject({ title: "Fed holds rates & signals cuts", outlet: "Reuters", url: "https://news.google.com/rss/articles/abc", topic: "markets", publishedAt: "2026-12-10T14:00:00.000Z" });
    expect(items[1].title).toBe("AI chips rally");
  });

  it("parses an Open-Meteo forecast and drives the weather section", () => {
    const w = parseForecast({
      current: { temperature_2m: 46.6, weather_code: 61, wind_speed_10m: 5 },
      daily: { time: ["2026-12-10", "2026-12-11"], temperature_2m_max: [52, 49], temperature_2m_min: [37, 33], precipitation_probability_max: [70, 10], weather_code: [61, 1] },
    }, "Hickory, North Carolina", "F", "2026-12-10T12:00:00Z");
    expect(w.days[0]).toMatchObject({ max: 52, rainPct: 70 });
    const b = composeBriefing({
      now, date: "2026-12-10", prefs: PreferencesSchema.parse({ location: { name: "Hickory", lat: 35.7, lon: -81.3 } }), tasks: [], commitments: [], projects: [], events: [], mail: [], bills: [], news: [], quotes: [],
      yesterdayLog: [], completedYesterday: 0, sources: [], weather: w,
    });
    const lines = b.sections.find((s) => s.id === "weather")!.lines.map((l) => l.text);
    expect(lines).toEqual(["Rain, 47°F now", "High 52° · low 37° · 70% rain", "Tomorrow: partly cloudy, 49°/33°, 10% rain", "Bring an umbrella; outdoor practice may move."]);
  });

  it("picks the right city for a US state abbreviation", () => {
    const results = [
      { name: "Hickory", latitude: 1, longitude: 1, admin1: "Mississippi", country_code: "US" },
      { name: "Hickory", latitude: 35.73, longitude: -81.34, admin1: "North Carolina", country_code: "US" },
    ];
    expect(pickPlace(results, "NC")?.latitude).toBe(35.73);
    expect(pickPlace(results)?.admin1).toBe("Mississippi");
  });
});
