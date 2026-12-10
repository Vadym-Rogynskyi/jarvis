import { describe, expect, it } from "vitest";
import { DateTime } from "luxon";
import { parseDay, parseTime, relativeDay } from "@/jarvis/core/dates";
import { parseCapture } from "@/jarvis/core/capture";

// Thursday, Dec 10 2026, 07:30 New York
const now = DateTime.fromISO("2026-12-10T07:30", { zone: "America/New_York" });

describe("parseDay", () => {
  it.each([
    ["today", "2026-12-10"],
    ["tomorrow", "2026-12-11"],
    ["tmr", "2026-12-11"],
    ["fri", "2026-12-11"],
    ["friday", "2026-12-11"],
    ["thursday", "2026-12-17"], // weekday names mean the next one after today
    ["mon", "2026-12-14"],
    ["next fri", "2026-12-18"],
    ["next week", "2026-12-14"],
    ["in 3 days", "2026-12-13"],
    ["3d", "2026-12-13"],
    ["2w", "2026-12-24"],
    ["eow", "2026-12-11"],
    ["eom", "2026-12-31"],
    ["dec 15", "2026-12-15"],
    ["15 dec", "2026-12-15"],
    ["december 15th", "2026-12-15"],
    ["jan 5", "2027-01-05"], // past month/day rolls to next year
    ["12/15", "2026-12-15"],
    ["1/5/2027", "2027-01-05"],
    ["2026-12-20", "2026-12-20"],
  ])("%s → %s", (phrase, expected) => {
    expect(parseDay(phrase, now)).toBe(expected);
  });

  it.each(["chapter", "feb 30", "", "13/45", "plan"])("rejects %j", (phrase) => {
    expect(parseDay(phrase, now)).toBeNull();
  });
});

describe("parseTime / relativeDay", () => {
  it("reads times", () => {
    expect(parseTime("3pm")).toBe("15:00");
    expect(parseTime("10:30am")).toBe("10:30");
    expect(parseTime("12am")).toBe("00:00");
    expect(parseTime("15:45")).toBe("15:45");
    expect(parseTime("noon")).toBe("12:00");
    expect(parseTime("3")).toBeNull();
    expect(parseTime("25:00")).toBeNull();
  });
  it("labels days", () => {
    expect(relativeDay("2026-12-08", "2026-12-10")).toBe("overdue 2d");
    expect(relativeDay("2026-12-10", "2026-12-10")).toBe("today");
    expect(relativeDay("2026-12-11", "2026-12-10")).toBe("tomorrow");
    expect(relativeDay("2026-12-13", "2026-12-10")).toBe("Sun");
    expect(relativeDay("2026-12-25", "2026-12-10")).toBe("Dec 25");
  });
});

describe("parseCapture", () => {
  const p = (raw: string, projects: string[] = []) => parseCapture(raw, now, projects);

  it("pulls every marker out of a task line", () => {
    const r = p("Finish case study by dec 15 +bus-511 ~2h #group @maria !");
    expect(r).toMatchObject({
      kind: "task",
      text: "Finish case study",
      project: "bus-511",
      due: "2026-12-15",
      estimateMin: 120,
      tags: ["group"],
      people: ["maria"],
      priority: "high",
    });
  });

  it("handles time of day and urgency words", () => {
    expect(p("Call the bank tomorrow at 10am asap")).toMatchObject({ kind: "task", text: "Call the bank", due: "2026-12-11", dueTime: "10:00", priority: "urgent" });
    expect(p("!! renew passport")).toMatchObject({ priority: "urgent", text: "Renew passport" });
  });

  it("supports due: tokens and a trailing date word", () => {
    expect(p("Pay phone bill due:3d").due).toBe("2026-12-13");
    expect(p("t: Draft digest fri").due).toBe("2026-12-11");
    expect(p("Read chapter 5").due).toBeUndefined();
  });

  it("detects promises to people", () => {
    expect(p("I told Coach I'd send the practice plan by friday")).toMatchObject({ kind: "commitment", to: "Coach", text: "Send the practice plan", due: "2026-12-11" });
    expect(p("promised @Craig to review the model")).toMatchObject({ kind: "commitment", to: "Craig", text: "Review the model" });
    expect(p("c: slides for Monday @Tunay")).toMatchObject({ kind: "commitment", to: "Tunay" });
  });

  it("classifies notes, ideas and logs, keeping their words intact", () => {
    expect(p("Friday meeting notes were useful").kind).toBe("note");
    expect(p("what if the club ran a stock pitch night?").kind).toBe("idea");
    expect(p("idea: Jarvis texts me the briefing at 7am")).toMatchObject({ kind: "idea", text: "Jarvis texts me the briefing at 7am", dueTime: undefined });
    expect(p("note: Professor prefers questions before Wednesday")).toMatchObject({ kind: "note", text: "Professor prefers questions before Wednesday" });
    expect(p("l: ran 5k")).toMatchObject({ kind: "log", text: "Ran 5k" });
  });

  it("uses an action verb as a task signal", () => {
    expect(p("email professor about capstone")).toMatchObject({ kind: "task", text: "Email professor about capstone" });
  });

  it("maps a #tag to a known project", () => {
    expect(p("Review lineup #tennis", ["tennis"]).project).toBe("tennis");
    expect(p("Review lineup #tennis").project).toBeUndefined();
  });

  it("never returns empty text", () => {
    expect(p("tomorrow").text).toBe("tomorrow");
  });
});
