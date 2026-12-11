import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DateTime } from "luxon";
import { expandIcs } from "@/jarvis/integrations/ics";
import { saveEnvValues, settingsStatus, checkForUpdate, runCmd } from "@/jarvis/server/settings";
import { Vault } from "@/jarvis/memory/vault";

const zone = "America/New_York";
const ICS = [
  "BEGIN:VCALENDAR",
  "BEGIN:VEVENT",
  "UID:class1",
  "SUMMARY:BUS 583\\, live session",
  "DTSTART;TZID=America/New_York:20261201T183000",
  "DTEND;TZID=America/New_York:20261201T200000",
  "RRULE:FREQ=WEEKLY;BYDAY=TU,TH;UNTIL=20261231T235959Z",
  "EXDATE;TZID=America/New_York:20261215T183000",
  "LOCATION:Online",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:class1",
  "RECURRENCE-ID;TZID=America/New_York:20261210T183000",
  "SUMMARY:BUS 583 (moved)",
  "DTSTART;TZID=America/New_York:20261210T170000",
  "DTEND;TZID=America/New_York:20261210T183000",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:break",
  "SUMMARY:Winter break",
  "DTSTART;VALUE=DATE:20261219",
  "DTEND;VALUE=DATE:20261220",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:practice",
  "SUMMARY:Team practice",
  "DTSTART:20261210T200000Z",
  "DTEND:20261210T220000Z",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:monthly",
  "SUMMARY:Club meeting",
  "DTSTART;TZID=America/New_York:20261007T120000",
  "DTEND;TZID=America/New_York:20261007T130000",
  "RRULE:FREQ=MONTHLY;BYDAY=2TH",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

const fmt = (iso: string) => DateTime.fromISO(iso).setZone(zone).toFormat("MM-dd HH:mm");

describe("iCal calendar link", () => {
  it("expands repeats, skips exceptions, applies moved occurrences", () => {
    const ev = expandIcs(ICS, "2026-12-07T00:00:00-05:00", "2026-12-21T00:00:00-05:00", zone);
    const lines = ev.map((e) => `${fmt(e.start)} ${e.title}${e.allDay ? " (all day)" : ""}`);
    expect(lines).toEqual([
      "12-08 18:30 BUS 583, live session",
      "12-10 12:00 Club meeting",
      "12-10 15:00 Team practice",
      "12-10 17:00 BUS 583 (moved)",
      "12-17 18:30 BUS 583, live session",
      "12-19 00:00 Winter break (all day)",
    ]);
    expect(ev[0]).toMatchObject({ location: "Online", source: "ics" });
  });

  it("respects UNTIL", () => {
    expect(expandIcs(ICS, "2027-01-01T00:00:00-05:00", "2027-01-31T00:00:00-05:00", zone).map((e) => e.title)).toEqual(["Club meeting"]);
  });
});

describe("easy settings", () => {
  it("saves keys to <vault>/.env, applies them live, never loses other lines", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jv-set-"));
    const v = new Vault(dir);
    fs.writeFileSync(path.join(dir, ".env"), "# my notes\nOTHER=1\nANTHROPIC_API_KEY=old\n");
    const env = {} as NodeJS.ProcessEnv;
    saveEnvValues(v, env, { ANTHROPIC_API_KEY: "sk-ant-new", JARVIS_CALENDAR_ICS: "https://calendar.google.com/x/basic.ics" });
    expect(fs.readFileSync(path.join(dir, ".env"), "utf8")).toBe("# my notes\nOTHER=1\nANTHROPIC_API_KEY=sk-ant-new\nJARVIS_CALENDAR_ICS=https://calendar.google.com/x/basic.ics\n");
    expect(env.ANTHROPIC_API_KEY).toBe("sk-ant-new");
    expect(settingsStatus(env)).toMatchObject({ ANTHROPIC_API_KEY: true, JARVIS_CALENDAR_ICS: true, GOOGLE_CLIENT_ID: false });
    saveEnvValues(v, env, { ANTHROPIC_API_KEY: "" });
    expect(fs.readFileSync(path.join(dir, ".env"), "utf8")).not.toContain("ANTHROPIC");
    expect(() => saveEnvValues(v, env, { GOOGLE_CLIENT_ID: 'a"\nb' })).toThrow();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("detects a newer version on the git remote", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "jv-upd-"));
    const origin = path.join(base, "origin.git");
    const work = path.join(base, "work");
    const other = path.join(base, "other");
    const git = (cwd: string, ...args: string[]) => runCmd("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], cwd);
    await git(base, "init", "--bare", "-b", "main", origin);
    await git(base, "clone", origin, work);
    fs.writeFileSync(path.join(work, "a.txt"), "1");
    await git(work, "add", ".");
    await git(work, "commit", "-m", "one");
    await git(work, "push", "-u", "origin", "main");
    expect(await checkForUpdate(work)).toMatchObject({ available: false, behind: 0 });
    await git(base, "clone", origin, other);
    fs.writeFileSync(path.join(other, "b.txt"), "2");
    await git(other, "add", ".");
    await git(other, "commit", "-m", "two");
    await git(other, "push");
    expect(await checkForUpdate(work)).toMatchObject({ available: true, behind: 1 });
    fs.rmSync(base, { recursive: true, force: true });
  }, 60000);
});
