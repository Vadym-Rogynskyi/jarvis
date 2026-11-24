import { expect, test } from "@playwright/test";

test("personal mode: create owner, onboard (skip connections), finish shows something useful", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Set up your private workspace" }).click();
  await page.getByLabel("Email").fill("vadym@example.com");
  await page.getByLabel(/Password/).fill("a-long-test-password");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("heading", { name: /tell Jarvis how you work/ })).toBeVisible();
  await expect(page.getByLabel("Timezone")).toHaveValue("America/New_York");
  await expect(page.getByLabel("Topics (editable suggestions)")).toHaveValue(/Tennis coaching/);
  await page.getByRole("button", { name: "Save and continue" }).click();
  await expect(page.getByText("Connections — all optional")).toBeVisible();
  await expect(page.getByText(/Set ANTHROPIC_API_KEY/).first()).toBeVisible();
  await page.getByRole("button", { name: "Skip for now" }).click();
  await page.getByRole("button", { name: "Finish and show me something" }).click();
  await expect(page.getByText("Here's something you can do right now")).toBeVisible();
  await page.getByRole("link", { name: "Open Today" }).click();
  await expect(page.getByText(/Your local calendar has no events today|Nothing scheduled/).first()).toBeVisible();
  // Personal mode never shows the demo badge, and the watchlist is honest about the scheduler.
  await expect(page.getByText("Demo · fictional data")).toHaveCount(0);
  await page.goto("/watchlist");
  await expect(page.getByText(/Manual runs only/).first()).toBeVisible();
});
