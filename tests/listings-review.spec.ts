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

test("Google rating and photos on cards (places function mocked; AGE-47)", async ({ page }) => {
  fixture("reset-reviews");
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text());
  });
  // 101: a building with listing photos (rating only). 202: a building with no listing photos
  // (Google photos fill in). 303: a bare address match (nothing from Google).
  await page.route("**/rest/v1/rpc/my_listing_units*", async (route) => {
    const res = await route.fetch();
    const rows = (await res.json()) as {
      street: string; place_id: string | null; place_kind: string | null;
      primary_photo: string | null; postings: { photos: string[] }[];
    }[];
    for (const r of rows) {
      if (r.street === "101 Fixture Ave") Object.assign(r, { place_id: "e2e-place-101", place_kind: "building" });
      if (r.street === "202 Fixture St") {
        Object.assign(r, { place_id: "e2e-place-202", place_kind: "building", primary_photo: null });
        for (const p of r.postings) p.photos = [];
      }
      if (r.street === "303 Fixture Blvd") Object.assign(r, { place_id: "e2e-place-303", place_kind: "address" });
    }
    await route.fulfill({ response: res, json: rows });
  });
  const asked: { path: string; auth: string | null; url: string }[] = [];
  const details = (id: string) => ({
    placeId: id,
    rating: id.endsWith("101") ? 3.6 : 4,
    userRatingCount: id.endsWith("101") ? 168 : 127,
    googleMapsUri: `https://maps.google.com/?q=${id}`,
    photos: [1, 2].map((i) => ({
      name: `places/${id}/photos/ref${i}`,
      widthPx: 800,
      heightPx: 600,
      authorAttributions: [{ displayName: `Author ${i}`, uri: `https://maps.google.com/contrib/${i}` }],
    })),
  });
  const placesRoute = async (route: import("@playwright/test").Route) => {
    const u = new URL(route.request().url());
    const path = u.pathname.split("/").pop()!;
    asked.push({ path, auth: await route.request().headerValue("authorization"), url: u.toString() });
    if (path === "details") return route.fulfill({ json: details(u.searchParams.get("place_id")!) });
    const ref = u.searchParams.get("name")!.split("/").pop();
    return route.fulfill({ json: { photoUri: `https://lh3.googleusercontent.com/e2e-${ref}` } });
  };
  await page.route("**/places-fn/**", placesRoute);
  await page.route("**/functions/v1/places/**", placesRoute);
  // A tiny PNG for the "Google" photos, so nothing reaches Google.
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  await page.route("https://lh3.googleusercontent.com/**", (route) =>
    route.fulfill({ body: png, contentType: "image/png" }),
  );

  await page.goto("/?listings");
  await page.getByLabel("Email").first().fill(EMAIL);
  await page.getByLabel("Password").first().fill(PASSWORD!);
  await page.getByRole("button", { name: "Sign in" }).last().click();

  // 101: rating linked to Google Maps; its own photos stay; no Google photos asked for.
  await expect(page.getByText("101 Fixture Ave").first()).toBeVisible();
  const rating = page.locator(".deck-rating a");
  await expect(rating).toHaveText("3.6 ★ (168) on Google");
  await expect(rating).toHaveAttribute("href", "https://maps.google.com/?q=e2e-place-101");
  await expect(page.getByAltText(/^Photo 1 of 101 Fixture Ave/)).toHaveAttribute("src", /placehold\.co/);
  await expect(page.getByTestId("google-credit")).toHaveCount(0);
  expect(asked.filter((a) => a.path === "photo")).toHaveLength(0);

  // 202: no listing photos, so Google's fill the carousel with the credit line.
  await page.keyboard.press("x");
  await expect(page.getByText("202 Fixture St").first()).toBeVisible();
  await expect(page.locator(".deck-rating a")).toHaveText("4.0 ★ (127) on Google");
  const photo = page.getByAltText(/^Photo 1 of 202 Fixture St/);
  await expect(photo).toHaveAttribute("src", "https://lh3.googleusercontent.com/e2e-ref1");
  const credit = page.getByTestId("google-credit");
  await expect(credit).toContainText("Photos from Google");
  await expect(credit).toContainText("Google Maps");
  await expect(credit.getByRole("link", { name: "Author 1" })).toHaveAttribute("href", "https://maps.google.com/contrib/1");
  await expect(page.locator(".photo-counter")).toHaveText("1 / 2");
  await page.keyboard.press("ArrowRight");
  await expect(page.getByAltText(/^Photo 2 of 202 Fixture St/)).toHaveAttribute("src", "https://lh3.googleusercontent.com/e2e-ref2");
  await expect(credit.getByRole("link", { name: "Author 2" })).toBeVisible();
  expect(asked.filter((a) => a.path === "photo").every((a) => a.url.includes("format=json"))).toBe(true);

  // 303: a bare address match shows nothing from Google.
  await page.keyboard.press("l");
  await expect(page.getByText("303 Fixture Blvd").first()).toBeVisible();
  await expect(page.locator(".deck-rating")).toHaveCount(0);
  await expect(page.getByTestId("google-credit")).toHaveCount(0);
  expect(asked.some((a) => a.url.includes("e2e-place-303"))).toBe(false);
  expect(asked.every((a) => /^Bearer \S+/.test(a.auth ?? ""))).toBe(true);

  // Shortlist: the liked 202 card shows the rating and the Google photo, from the session cache.
  const before = asked.length;
  await page.getByRole("tab", { name: /^Shortlist/ }).click();
  const card = page.getByRole("article", { name: "202 Fixture St" });
  await expect(card.locator(".short-rating a")).toHaveText("4.0 ★ (127) on Google");
  await expect(card.getByAltText(/^Photo 1 of 202 Fixture St/)).toHaveAttribute("src", "https://lh3.googleusercontent.com/e2e-ref1");
  await expect(card.getByTestId("google-credit")).toContainText("Photos from Google");
  expect(asked.length).toBe(before);
  // Nothing from Google is kept in the browser's storage.
  const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }));
  expect(stored).not.toContain("googleusercontent");
  expect(stored).not.toContain("on Google");
  expect(errors).toEqual([]);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("filters by site, city, size and photos, remembered across a reload (AGE-52)", async ({ page }) => {
  fixture("reset-reviews");
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/?listings");
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.getByLabel("Email").first().fill(EMAIL);
  await page.getByLabel("Password").first().fill(PASSWORD!);
  await page.getByRole("button", { name: "Sign in" }).last().click();
  const left = page.getByText(/\d+ left to review/);
  await expect(left).toHaveText("6 left to review");

  await page.getByRole("button", { name: "Filters" }).click();
  const panel = page.getByRole("region", { name: "Filters" });
  const sites = panel.getByRole("group", { name: "Sites" });
  // Only the sites present in the deck: the fixture ads are all "Test data".
  await expect(sites.getByRole("button", { name: "Test data" })).toBeVisible();
  await expect(sites.getByRole("button")).toHaveCount(1);
  const cities = panel.getByRole("group", { name: "Cities" });
  for (const c of ["Fremont", "Milpitas", "Newark", "San Jose", "Santa Clara"])
    await expect(cities.getByRole("button", { name: c })).toBeVisible();

  await sites.getByRole("button", { name: "Test data" }).click();
  await expect(left).toHaveText("6 left to review");
  await panel.getByRole("switch", { name: "Has photos" }).click();
  await expect(left).toHaveText("5 left to review"); // 505 Fixture Ct has no photos
  await panel.getByLabel("Beds").selectOption("2");
  await expect(left).toHaveText("2 left to review"); // 101 and 606
  await cities.getByRole("button", { name: "Newark" }).click();
  await expect(left).toHaveText("1 left to review");
  await expect(page.getByText("606 Fixture Dr").first()).toBeVisible();

  await page.reload();
  await expect(left).toHaveText("1 left to review");
  await expect(page.getByRole("button", { name: "Filters, 4 set" })).toBeVisible();

  // The shortlist uses the same filters.
  await page.keyboard.press("l");
  await page.getByRole("tab", { name: /^Shortlist/ }).click();
  await expect(page.getByText("1 of 1 liked")).toBeVisible();
  await page.getByRole("button", { name: "Filters, 4 set" }).click();
  await page.getByRole("region", { name: "Filters" }).getByRole("button", { name: "Clear filters" }).click();
  await expect(page.getByText("1 liked", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: /^Review/ }).click();
  await expect(left).toHaveText("5 left to review");
  expect(errors).toEqual([]);
});

test("Vibe: describe a place, get the top matches, Like takes one out (model worker and vibe_rank mocked; AGE-54)", async ({ page }) => {
  fixture("reset-reviews");
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text());
  });
  // The model worker: reports a download, then answers every request with a fixed unit vector.
  await page.route("**/embedWorker.ts*", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `self.onmessage = (e) => {
        const r = e.data;
        self.postMessage({ kind: "progress", part: r.kind, loaded: 50e6, total: 99e6 });
        setTimeout(() => {
          self.postMessage({ kind: "ready", part: r.kind });
          const v = new Float32Array(768); v[0] = 1;
          self.postMessage({ id: r.id, kind: "vector", vector: v });
        }, 800);
      };`,
    }),
  );
  // vibe_rank: three real fixture apartments (so Like saves), dressed as ranked results.
  const asked: Record<string, unknown>[] = [];
  await page.route("**/rest/v1/rpc/vibe_rank*", async (route) => {
    const body = JSON.parse(route.request().postData() ?? "{}") as Record<string, unknown>;
    asked.push(body);
    const url = route.request().url().replace("/rpc/vibe_rank", "/rpc/my_listing_units");
    const res = await route.fetch({
      url,
      postData: JSON.stringify({ p_search_id: body.p_search_id, p_decision: "unreviewed", p_limit: 50 }),
    });
    type Row = { street: string; primary_photo: string | null; postings: { photos: string[] }[] };
    const rows = ((await res.json()) as Row[]).filter((r) => ["101 Fixture Ave", "202 Fixture St", "303 Fixture Blvd"].includes(r.street));
    rows.sort((a, b) => a.street.localeCompare(b.street));
    const ranked = rows.map((r, i) => {
      const photos = [...new Set([r.primary_photo, ...r.postings.flatMap((p) => p.photos)].filter(Boolean))] as string[];
      return {
        ...r,
        total_count: 3,
        score: 0.9 - i * 0.1,
        best_photo_url: i < 2 ? (photos[1] ?? photos[0] ?? null) : null,
        matched_tags: i === 0 ? ["city_view", "high_rise"] : [],
        ranked_on: i < 2 ? "photos" : "text",
      };
    });
    await route.fulfill({ json: ranked });
  });

  await page.goto("/?listings=vibe");
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await page.getByLabel("Email").first().fill(EMAIL);
  await page.getByLabel("Password").first().fill(PASSWORD!);
  await page.getByRole("button", { name: "Sign in" }).last().click();
  await expect(page.getByRole("tab", { name: "Vibe" })).toHaveAttribute("aria-selected", "true");

  // Blank: no ranking, a prompt instead.
  const box = page.getByRole("searchbox", { name: "Describe the place you want" });
  await box.fill("   ");
  await page.getByRole("button", { name: "Find matches" }).click();
  await expect(page.getByText("Describe the place you want, or pick a collection")).toBeVisible();
  expect(asked).toHaveLength(0);

  await box.fill("high rise, large windows");
  await box.press("Enter");
  await expect(page.getByText("Getting vibe search ready")).toBeVisible();
  await expect(page.getByText(/50 of 99 MB/)).toBeVisible();
  const cards = page.getByRole("tabpanel", { name: "Vibe" }).getByRole("article");
  await expect(cards).toHaveCount(3);
  expect(asked[0]).toMatchObject({ p_k: 50, p_tags: ["high_rise", "large_windows"], p_show_liked: false, p_collection_id: null });
  expect(String(asked[0]!.p_query)).toMatch(/^\[1,0,0,/);
  expect(asked[0]).not.toHaveProperty("p_city");
  const first = cards.first();
  await expect(first).toHaveAttribute("aria-label", "101 Fixture Ave");
  await expect(first.getByText("Matched: city view, high rise")).toBeVisible();
  await expect(cards.nth(2).getByText("Ranked on ad text")).toBeVisible();
  await expect(page.getByText(/Best matches for “high rise, large windows” · 3 of 3 ranked/)).toBeVisible();

  // K: ranks again with the kept vector.
  await page.getByRole("combobox", { name: "How many matches" }).selectOption("20");
  await expect.poll(() => asked.at(-1)?.p_k).toBe(20);

  // Like takes the card out, counts on the Shortlist tab, and leaves the Review deck.
  await first.getByRole("button", { name: "Like" }).click();
  await expect(cards).toHaveCount(2);
  await expect(page.getByRole("tab", { name: /^Shortlist/ })).toContainText("1");
  await expect.poll(() => fixture("list-reviews"), { timeout: 15000 }).toBe("like");
  await page.getByRole("tab", { name: /^Review/ }).click();
  await expect(page).toHaveURL(/\?listings$/);
  await expect(page.getByText(/\d+ left to review/)).toHaveText("5 left to review");
  await expect(page.getByRole("tabpanel", { name: "Review" }).getByText("101 Fixture Ave")).toHaveCount(0);
  expect(errors).toEqual([]);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});
