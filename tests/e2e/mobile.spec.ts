import { expect, test } from "@playwright/test";

test("mobile: briefing → ask → source sheet → reminder, answer stays", async ({ page }) => {
  await page.goto("/demo");
  await expect(page.getByRole("heading", { name: "Priorities" })).toBeVisible();
  await expect(page.locator(".mobile-tabs")).toBeVisible();
  await page.locator(".mobile-tabs").getByRole("link", { name: "Ask" }).click();
  await page.getByLabel("Message Jarvis").fill("What changed since yesterday?");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText(/deadline for “Graduate Assistant Coach, Women's Tennis” changed/)).toBeVisible();
  await page.getByRole("button", { name: /Open source: Coastal State University listing/ }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByText(/Deadline changed from/)).toBeVisible();
  const box = await sheet.boundingBox();
  expect(box!.y).toBeGreaterThan(100); // bottom sheet, conversation still visible above
  await sheet.getByRole("button", { name: "Save reminder for the deadline" }).click();
  await expect(page.getByText("Reminder saved as a task.")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByText(/changed from Fri, Apr 24 to Mon, Apr 20/)).toBeVisible();
  // Touch targets are at least 44px on primary controls.
  const send = await page.getByRole("button", { name: "Send" }).boundingBox();
  expect(send!.height).toBeGreaterThanOrEqual(44);
});
