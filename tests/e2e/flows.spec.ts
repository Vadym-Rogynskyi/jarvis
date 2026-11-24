import { expect, test, type Page } from "@playwright/test";

async function openDemo(page: Page) {
  await page.goto("/demo");
  await expect(page.getByRole("heading", { name: "Priorities" })).toBeVisible();
}
async function ask(page: Page, text: string) {
  await page.getByLabel("Message Jarvis").fill(text);
  await page.keyboard.press("Enter");
}

test("Friday scheduling through the UI: propose, revise, conflict at approval, approve once, receipt, undo", async ({ page }) => {
  await openDemo(page);
  await page.goto("/ask");
  await ask(page, "I need 90 minutes of memo work between 1 and 4 on Friday");
  await expect(page.getByText(/1:00–2:00 PM EDT and 3:00–3:30 PM EDT/)).toBeVisible();
  await ask(page, "Keep the first half hour free");
  await expect(page.getByText(/Revised \(revision 2\)/)).toBeVisible();
  await expect(page.getByText(/1:30–2:00 PM EDT and 3:00–4:00 PM EDT/)).toBeVisible();
  // A 3:30 event appears (added through the API, as another device would).
  await page.evaluate(async () => {
    await fetch("/api/events", { method: "POST", headers: { "content-type": "application/json", "x-jarvis": "1" }, body: JSON.stringify({ title: "Parent call", start: "2026-04-17T19:30:00.000Z", end: "2026-04-17T20:00:00.000Z" }) });
  });
  const card = page.locator("section.prop", { hasText: "Memo work: 90 min" }).last();
  await expect(card.getByText("Revision 2", { exact: true })).toBeVisible();
  await card.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(card.getByText(/Parent call.*appeared before approval/).first()).toBeVisible();
  await expect(card.getByText("Revision 3", { exact: true })).toBeVisible();
  await expect(card.getByText(/Short by 30 minutes/)).toBeVisible();
  await card.getByRole("button", { name: "Use this" }).first().click();
  await expect(card.getByText("Revision 4", { exact: true })).toBeVisible();
  // Double click: one write.
  await card.getByRole("button", { name: "Approve", exact: true }).dblclick();
  await expect(card.locator(".receipt .pill.completed")).toBeVisible();
  const ev = await page.evaluate(async () => (await (await fetch("/api/events?days=1")).json()).events.filter((e: { created_by_jarvis: number }) => e.created_by_jarvis).length);
  expect(ev).toBe(3); // 1:30–2, 3–3:30, 4–4:30 (the old memo block was replaced)
  await card.getByRole("button", { name: /Undo/ }).click();
  await expect(page.getByText(/Removed the 3 block\(s\) Jarvis added and restored the original event/)).toBeVisible();
});

test("citations open the right source; changed deadline → reminder without losing the answer", async ({ page }) => {
  await openDemo(page);
  await page.goto("/ask");
  await ask(page, "Research graduate assistant tennis stipends in detail");
  await expect(page.getByText(/\$14,000 stipend/)).toBeVisible();
  await page.getByRole("button", { name: /Source 1: Graduate Assistant Coach, Women's Tennis/ }).first().click();
  const d = page.getByRole("dialog");
  await expect(d.getByText("Coastal State University (fictional)")).toBeVisible();
  await expect(d.getByText("https://jobs.coastalstate.example/athletics/ga-womens-tennis")).toBeVisible();
  await expect(d.getByText(/Fictional source captured for the demo/)).toBeVisible();
  await page.keyboard.press("Escape");
  await ask(page, "Compare the graduate assistant opportunities");
  await expect(page.getByRole("cell", { name: "unlisted" }).first()).toBeVisible();
  await page.getByRole("button", { name: /Open source: Coastal State University — Graduate Assistant Coach/ }).click();
  await expect(d.getByText(/Deadline changed from/)).toBeVisible();
  await d.getByRole("button", { name: "Save reminder for the deadline" }).click();
  await expect(page.getByText("Reminder saved as a task.")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByText(/lists a \$14,000 stipend plus a tuition waiver/)).toBeVisible(); // the answer is still there
});

test("watch: preview, enable, run now with zero duplicate alerts, history", async ({ page }) => {
  await openDemo(page);
  await page.goto("/watchlist");
  await expect(page.getByText(/Demo: scheduled runs are simulated/)).toBeVisible();
  await page.getByRole("button", { name: "Listings & history" }).click();
  await expect(page.getByText(/Deadline changed: Coastal State University/)).toBeVisible();
  await page.getByRole("button", { name: "Run now" }).click();
  await expect(page.getByText(/No changes\. 1 source unreachable/).first()).toBeVisible();
  await page.getByLabel("Describe what to watch").fill("Check every weekday morning for new graduate assistant tennis roles in North Carolina and nearby states");
  await page.getByRole("button", { name: "Preview" }).click();
  await expect(page.getByText("Every weekday at 7:00 AM (America/New_York)", { exact: false })).toBeVisible();
  await expect(page.getByText(/never contacts employers or changes your calendar/)).toBeVisible();
  await page.getByRole("button", { name: "Enable watch" }).click();
  await expect(page.getByText(/Baseline: 3 matching listings recorded \(no alerts\)/)).toBeVisible();
});

test("library: upload, readable vs empty, passage search, delete explains retention", async ({ page }) => {
  await openDemo(page);
  await page.goto("/library");
  await page.locator('input[type="file"]').setInputFiles({ name: "notes.md", mimeType: "text/markdown", buffer: Buffer.from("# Capstone\n## Requirements\n- Ten slide deck\n- Submit by May 1") });
  await expect(page.locator(".toast", { hasText: /Indexed \d+ passages/ })).toBeVisible();
  await page.locator('input[type="file"]').setInputFiles({ name: "virus.exe", mimeType: "application/octet-stream", buffer: Buffer.from("MZ") });
  await expect(page.getByText(/“.exe” isn't supported/)).toBeVisible();
  await page.getByLabel("Search your library").fill("slide deck");
  await page.getByRole("button", { name: "Search" }).click();
  await page.getByRole("button", { name: /notes.md · § Requirements/ }).click();
  await expect(page.getByRole("dialog").getByText("Ten slide deck")).toBeVisible();
  await page.keyboard.press("Escape");
  page.once("dialog", (dlg) => { expect(dlg.message()).toMatch(/Past conversations keep their text/); dlg.accept(); });
  await page.locator("section.card", { hasText: "notes.md" }).getByRole("button", { name: "Delete" }).click();
  await expect(page.getByText(/Deleted, including \d+ indexed passages/)).toBeVisible();
});

test("keyboard-only: skip link, navigate, ask, open a source and close it", async ({ page }) => {
  await openDemo(page);
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Skip to content" })).toBeFocused();
  await page.goto("/ask");
  await page.getByLabel("Message Jarvis").focus();
  await page.keyboard.type("What does this assignment require?");
  await page.keyboard.press("Enter");
  const chip = page.getByRole("button", { name: /Open source: MGMT620-syllabus \(fictional\).md · § Deliverables/ });
  await chip.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(page.getByRole("button", { name: "Close source" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(chip).toBeFocused();
});
