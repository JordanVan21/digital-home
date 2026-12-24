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

test("saving a narrower search updates the deck and counts without a reload (AGE-36)", async ({ page }) => {
  fixture("reset-reviews");
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/?listings");
  await page.getByLabel("Email").first().fill(EMAIL);
  await page.getByLabel("Password").first().fill(PASSWORD!);
  await page.getByRole("button", { name: "Sign in" }).last().click();

  const left = page.getByText(/\d+ left to review/);
  const reviewTab = page.getByRole("tab", { name: /^Review/ });
  const setWithin = async (miles: string) => {
    await page.getByRole("button", { name: /^Edit search/ }).click();
    await page.getByLabel("Within").fill(miles);
    await expect(page.getByText(/Changes apply right away/)).toBeVisible();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText(/Search saved\. Your apartments are updated/)).toBeVisible();
  };
  try {
    await expect(left).toHaveText("6 left to review");
    // Like one so the shortlist count has something to change from.
    await page.keyboard.press("l");
    await expect(left).toHaveText("5 left to review");
    await expect(page.getByRole("tab", { name: /^Shortlist/ })).toContainText("1");

    // 25 -> 10 miles: 101 (14.2), 202 (12.1) and 505 (15.8) drop out; no reload.
    await setWithin("10");
    // Left in range: 303 (0.4), 404 (8.3), 606 (3.1). The liked 101 is out of range too.
    await expect(left).toHaveText("3 left to review");
    await expect(reviewTab).toContainText("3");
    await expect(page.getByRole("tab", { name: /^Shortlist/ })).not.toContainText("1");

    // Widening again restores the apartments (101 was the one liked).
    await setWithin("25");
    await expect(left).toHaveText("5 left to review");
    await expect(page.getByRole("tab", { name: /^Shortlist/ })).toContainText("1");
    expect(errors).toEqual([]);
  } finally {
    // Leave the shared fixture search as it was found.
    fixture("seed");
  }
});

test("each card shows a minimap, or 'Location not listed' without coordinates (AGE-46)", async ({ page }) => {
  fixture("reset-reviews");
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text());
  });
  // Take the pin away from 202 Fixture St in the server's answer (fixtures all have pins).
  await page.route("**/rest/v1/rpc/my_listing_units*", async (route) => {
    const res = await route.fetch();
    const rows = (await res.json()) as { street: string; lat: number | null; lon: number | null }[];
    for (const r of rows) if (r.street === "202 Fixture St") {
        r.lat = null;
        r.lon = null;
      }
    await route.fulfill({ response: res, json: rows });
  });
  await page.goto("/?listings");
  await page.getByLabel("Email").first().fill(EMAIL);
  await page.getByLabel("Password").first().fill(PASSWORD!);
  await page.getByRole("button", { name: "Sign in" }).last().click();

  const map = page.getByTestId("minimap");
  await expect(page.getByText("101 Fixture Ave").first()).toBeVisible();
  await expect(map).toHaveCount(1);
  await expect(map.locator(".leaflet-container")).toBeVisible();
  await expect(map.locator(".map-pin-home")).toHaveCount(2); // marker + legend swatch
  await expect(map.locator(".map-pin-centre")).toHaveCount(2);
  await expect(map.getByRole("link", { name: "OpenStreetMap", exact: true })).toBeVisible(); // attribution
  await expect(page.getByText("Location not listed")).toHaveCount(0);

  // Pass on 101: the next card has no coordinates.
  await page.keyboard.press("x");
  await expect(page.getByText("202 Fixture St").first()).toBeVisible();
  await expect(page.getByText("Location not listed · San Jose")).toBeVisible();
  await expect(map).toHaveCount(0);

  // Next card has a map again.
  await page.keyboard.press("l");
  await expect(page.getByText("303 Fixture Blvd").first()).toBeVisible();
  await expect(map).toHaveCount(1);

  // Shortlist: the liked 202 card has no map but says so.
  await page.getByRole("tab", { name: /^Shortlist/ }).click();
  const card = page.getByRole("article", { name: "202 Fixture St" });
  await expect(card.getByText("Location not listed · San Jose")).toBeVisible();
  expect(errors).toEqual([]);
});

test("typing a new centre looks it up, saves its coordinates and changes the distances (Photon mocked)", async ({ page }) => {
  fixture("reset-reviews");
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const asked: string[] = [];
  const feature = (name: string, county: string, state: string, cc: string, lon: number, lat: number) => ({
    properties: { name, type: "city", county, state, countrycode: cc },
    geometry: { coordinates: [lon, lat] },
  });
  await page.route("https://photon.komoot.io/**", async (route) => {
    asked.push(new URL(route.request().url()).searchParams.get("q") ?? "");
    await route.fulfill({
      json: {
        features: [
          feature("San Jose", "Santa Clara", "California", "US", -121.8863, 37.3382),
          feature("San Jose", "", "Costa Rica", "CR", -84.08, 9.93),
        ],
      },
    });
  });
  await page.goto("/?listings");
  await page.getByLabel("Email").first().fill(EMAIL);
  await page.getByLabel("Password").first().fill(PASSWORD!);
  await page.getByRole("button", { name: "Sign in" }).last().click();

  const distance = page.locator(".deck-distance");
  await expect(page.getByText("101 Fixture Ave").first()).toBeVisible();
  await expect(distance).toContainText("mi from Fremont");
  const before = await distance.innerText();

  try {
    await page.getByRole("button", { name: /^Edit search/ }).click();
    const save = page.getByRole("button", { name: "Save", exact: true });
    await page.getByLabel("Center").fill("san jose");
    await expect(save).toBeDisabled();
    await expect(page.getByText("Found: San Jose, Santa Clara County, CA · 37.34, −121.89")).toBeVisible();
    await expect(save).toBeEnabled();
    expect(asked).toEqual(["san jose"]);
    await expect(page.getByRole("button", { name: /Costa Rica/ })).toHaveCount(0); // US results only
    const patch = page.waitForRequest(
      (r) => r.method() === "PATCH" && r.url().includes("/rest/v1/listing_searches"),
    );
    await save.click();
    const body = (await patch).postDataJSON() as Record<string, unknown>;
    expect(body).toMatchObject({ center_label: "San Jose, Santa Clara County, CA", center_lat: 37.3382, center_lon: -121.8863 });
    await expect(page.getByText(/Search saved\. Your apartments are updated/)).toBeVisible();
    await expect(page.getByRole("button", { name: /^Edit search: San Jose/ })).toBeVisible();
    await expect(distance).toContainText("mi from San Jose");
    expect(await distance.innerText()).not.toBe(before);
    expect(errors).toEqual([]);
  } finally {
    fixture("seed"); // put the shared fixture search back at Fremont
  }
});
