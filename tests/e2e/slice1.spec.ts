import { expect, test } from "@playwright/test";

test("demo: open briefing, inspect a source, save a task, refresh, task persists", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open the demo (fictional data)" }).click();
  await expect(page.getByText("Demo · fictional data · scripted answers")).toBeVisible();
  // Changes since yesterday are in the briefing.
  await expect(page.getByText(/Tennis clinic — Juniors moved to 2:00 PM/)).toBeVisible();
  // Inspect the source behind the change.
  const changes = page.locator("section", { has: page.getByRole("heading", { name: /Changes since your last brief/ }) });
  await changes.getByRole("button", { name: /Open source: Tennis clinic/ }).first().click();
  const drawer = page.getByRole("dialog");
  await expect(drawer.getByText("Calendar event")).toBeVisible();
  await expect(drawer.getByText(/Previously/)).toBeVisible();
  await page.keyboard.press("Escape");
  // Turn the Tidewater listing change into a task.
  const item = changes.locator(".bitem", { hasText: "New listing: Tidewater University" });
  await item.getByRole("button", { name: "+ Make task" }).click();
  await expect(page.getByText("Task saved.")).toBeVisible();
  await page.reload();
  await expect(page.locator("aside").getByText("New listing: Tidewater University")).toBeVisible();
  // Clicking again does not duplicate.
  await page.locator(".bitem", { hasText: "New listing: Tidewater University" }).getByRole("button", { name: "+ Make task" }).click();
  await expect(page.getByText("That task already exists.")).toBeVisible();
});
