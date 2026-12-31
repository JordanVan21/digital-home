import { expect, test, type Page } from "@playwright/test";

// Movable floating panels (FloatingPanel): the room finishes panel in the default room.
const finishes = (page: Page) => page.getByRole("complementary", { name: "Room inspector" });
const chip = (page: Page) => page.getByRole("button", { name: "Room finishes", exact: true });

test("room finishes start as a chip that moves, snaps, stays put, resets and nudges", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await expect(chip(page)).toHaveAttribute("aria-expanded", "false");
  const start = (await finishes(page).boundingBox())!;
  expect(start.height).toBeLessThanOrEqual(40);
  // The grab handle appears on hover.
  const grip = finishes(page).getByRole("button", { name: "Move Room finishes" });
  await expect(grip).toHaveCSS("opacity", "0");
  await finishes(page).hover();
  await expect(grip).toHaveCSS("opacity", "1");

  // Dragged past the bottom-left corner: fully on screen, snapped to the 12 px gutter.
  const g = (await grip.boundingBox())!;
  await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
  await page.mouse.down();
  await page.mouse.move(700, 500, { steps: 6 });
  await page.mouse.move(-200, 1200, { steps: 6 });
  await page.mouse.up();
  let box = (await finishes(page).boundingBox())!;
  expect(box.x).toBe(12);
  expect(box.y + box.height).toBe(900 - 12);

  // Opening it keeps it on screen (it grows past the bottom edge, so it is pulled up).
  await chip(page).click();
  await expect(page.getByLabel("Floor finish")).toBeVisible();
  box = (await finishes(page).boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(900);
  expect(box.y).toBeGreaterThanOrEqual(0);
  await chip(page).click();

  // Remembered across reloads.
  await page.reload();
  box = (await finishes(page).boundingBox())!;
  expect(box.x).toBe(12);
  expect(box.y + box.height).toBe(900 - 12);

  // Arrow keys nudge (10 px, Shift 50 px) without moving the camera or furniture.
  const handle = finishes(page).getByRole("button", { name: "Move Room finishes" });
  await handle.focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Shift+ArrowUp");
  box = (await finishes(page).boundingBox())!;
  expect(box.x).toBe(22);
  expect(box.y + box.height).toBe(900 - 12 - 50);

  // Double-click resets the default place.
  await handle.dblclick();
  await expect.poll(async () => (await finishes(page).boundingBox())!.x).toBeCloseTo(start.x, 0);
  await expect.poll(async () => (await finishes(page).boundingBox())!.y).toBeCloseTo(start.y, 0);
  expect(await page.evaluate(() => localStorage.getItem("panel.finishes"))).toBeNull();
});

test("at phone width open panels are bottom sheets under 40% of the view", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(chip(page)).toBeVisible();
  const c = (await finishes(page).boundingBox())!;
  expect(c.height).toBeLessThanOrEqual(40);
  await chip(page).click();
  await expect(page.getByLabel("Floor finish")).toBeVisible();
  const sheet = (await finishes(page).boundingBox())!;
  expect(sheet.x).toBe(12);
  expect(sheet.width).toBe(390 - 24);
  expect(sheet.y + sheet.height).toBe(844 - 12);
  expect(sheet.height).toBeLessThanOrEqual(844 * 0.4 + 1);
  await expect(finishes(page).getByRole("button", { name: "Move Room finishes" })).toHaveCount(0);
  // No sideways scrolling.
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
