import { execFileSync } from "node:child_process";
import { expect, test } from "@playwright/test";

const EMAIL = "agents-test@example.com";
const PASSWORD = process.env.LISTINGS_TEST_PASSWORD;

function fixture(cmd: string) {
  return execFileSync(
    process.execPath,
    ["--env-file=.env", "scripts/listings-fixture.mjs", cmd],
    { encoding: "utf8" },
  ).trim();
}

test.skip(!PASSWORD, "set LISTINGS_TEST_PASSWORD (and run listings-fixture.mjs seed)");

test("review flow: like, undo, pass, shortlist and persistence", async ({ page }) => {
  // Clears the test user's likes/passes so the spec can run again.
  fixture("reset-reviews");
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.goto("/?listings");
  await page.evaluate(() => localStorage.clear());
  await page.reload();

  await expect(
    page.getByRole("heading", { name: "Sign in to see your apartments" }),
  ).toBeVisible();
  await page.getByLabel("Email").first().fill(EMAIL);
  await page.getByLabel("Password").first().fill(PASSWORD!);
  await page.getByRole("button", { name: "Sign in" }).last().click();

  const left = page.getByText(/\d+ left to review/);
  const shortTab = page.getByRole("tab", { name: /^Shortlist/ });
  await expect(left).toHaveText("6 left to review");
  await expect(page.getByRole("tab", { name: /^Review/ })).toContainText("6");
  await expect(page.getByText("101 Fixture Ave").first()).toBeVisible();

  await page.keyboard.press("l");
  await expect(left).toHaveText("5 left to review");
  await expect(shortTab).toContainText("1");

  await page.keyboard.press("u");
  await expect(left).toHaveText("6 left to review");
  await expect(page.getByText("101 Fixture Ave").first()).toBeVisible();
  await expect(shortTab).not.toContainText("1");

  await page.keyboard.press("x");
  await expect(left).toHaveText("5 left to review");
  await expect(page.getByText("202 Fixture St").first()).toBeVisible();
  await page.keyboard.press("l");
  await expect(left).toHaveText("4 left to review");
  await expect(shortTab).toContainText("1");

  const assertShortlist = async () => {
    await shortTab.click();
    await expect(page.getByText("1 liked")).toBeVisible();
    await expect(page.getByRole("article", { name: "202 Fixture St" })).toBeVisible();
    await expect(page.getByRole("article", { name: "101 Fixture Ave" })).toHaveCount(0);
    await page.getByRole("switch", { name: "Show passed" }).click();
    const card = page
      .getByRole("region", { name: "Passed" })
      .getByRole("article", { name: "101 Fixture Ave" });
    await expect(card).toBeVisible();
    await expect(card.getByRole("button", { name: "Passed" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  };
  await assertShortlist();

  // Decisions save in the background; wait until they are in the database.
  await expect.poll(() => fixture("list-reviews"), { timeout: 15000 }).toBe("like,pass");

  await page.reload();
  await expect(page.getByLabel("Email")).toHaveCount(0); // still signed in
  await expect(page.getByRole("tab", { name: /^Shortlist/ })).toContainText("1");
  await assertShortlist();
  await page.getByRole("tab", { name: /^Review/ }).click();
  await expect(left).toHaveText("4 left to review");
  expect(errors).toEqual([]);
});
