import { expect, test } from "@playwright/test";

test("wall toggle switches Viewing and Realistic and is remembered", async ({ page }) => {
  await page.goto("/");
  const viewing = page.getByRole("radio", { name: "Viewing" });
  const realistic = page.getByRole("radio", { name: "Realistic" });
  await expect(viewing).toBeChecked();
  await realistic.click();
  await expect(realistic).toBeChecked();
  expect(await page.evaluate(() => localStorage.getItem("editor.wallMode"))).toBe("show");
  await page.reload();
  await expect(page.getByRole("radio", { name: "Realistic" })).toBeChecked();
  await page.screenshot({
    path: ".superpowers/sdd/2026-12-27-apartment-list-to-3d-poc/t9-walls/realistic-1440.png",
  });
  await page.getByRole("radio", { name: "Viewing" }).click();
  await expect(page.getByRole("radio", { name: "Viewing" })).toBeChecked();
});
