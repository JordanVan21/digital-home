import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";

// Supabase is mocked end to end: a fake session, two rooms (one rebuilt from a saved
// listing, one scanned) and the listing rows. No real account or network is used.
const fixture = JSON.parse(
  readFileSync("packages/contracts/src/rooms/test2-room.json", "utf8"),
);
const USER = "11111111-1111-4111-8111-111111111111";
const LINKED = "aaaaaaaa-0000-4000-8000-000000000001";
const SCANNED = "bbbbbbbb-0000-4000-8000-000000000002";
const HOUSE = "cccccccc-0000-4000-8000-000000000003";
const photo = (n: number) => `https://res.cloudinary.com/apartmentlist/image/upload/p${n}.jpg`;

const roomRow = (id: string, name: string) => ({
  id,
  name,
  shell: { ...fixture.shell, id: `${id.slice(0, 8)}-0000-4000-8000-0000000000f1` },
  scene: {
    ...fixture.scene,
    id: `${id.slice(0, 8)}-0000-4000-8000-0000000000f2`,
    roomId: id,
    shellId: `${id.slice(0, 8)}-0000-4000-8000-0000000000f1`,
  },
});

const svg = (label: string, fill: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480"><rect width="640" height="480" fill="${fill}"/><text x="40" y="240" font-size="48" fill="#222">${label}</text></svg>`;

async function mock(page: Page, opts: { plan: boolean }) {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const exp = Math.floor(Date.now() / 1000) + 86400;
  const token = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: USER, role: "authenticated", exp })}.sig`;
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, value),
    [
      "sb-synyznfvklhsosnaivno-auth-token",
      JSON.stringify({
        access_token: token,
        refresh_token: "r",
        token_type: "bearer",
        expires_in: 86400,
        expires_at: exp,
        user: { id: USER, email: "mock@example.com", aud: "authenticated" },
      }),
    ],
  );
  const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
  await page.route("**/rest/v1/**", (route) => {
    const url = new URL(route.request().url());
    const table = url.pathname.split("/").pop();
    const select = url.searchParams.get("select") ?? "";
    if (table === "rooms") {
      if (select === "house_id") {
        const id = url.searchParams.get("id")?.replace("eq.", "");
        return route.fulfill(json({ house_id: id === LINKED ? HOUSE : null }));
      }
      if (select === "scene") {
        const id = url.searchParams.get("id")?.replace("eq.", "") ?? LINKED;
        return route.fulfill(json({ scene: roomRow(id, "").scene }));
      }
      return route.fulfill(
        json([roomRow(LINKED, "Maple A2 · Whole apartment"), roomRow(SCANNED, "My scan")]),
      );
    }
    if (table === "saved_listing_units")
      return route.fulfill(
        json([
          {
            id: "u1",
            saved_listing_id: "sl1",
            label: "A2",
            beds: 2,
            baths: 1.5,
            sqft_min: 900,
            sqft_max: 950,
            rent_min_cents: 350000,
            plan_images: opts.plan ? [`${USER}/sl1/plans/a2.png`] : [],
          },
        ]),
      );
    if (table === "saved_listings")
      return route.fulfill(
        json({
          name: "The Maple",
          address: "1 Main St, Fremont, CA",
          source_url: "https://www.apartmentlist.com/ca/fremont/the-maple",
          website: "https://maple.example",
          photos: [photo(1), photo(2), photo(3)],
        }),
      );
    return route.fulfill(json([]));
  });
  await page.route("**/storage/v1/object/sign/listing-media/**", (route) => {
    const r = route.request();
    if (r.method() === "POST")
      return route.fulfill(
        json({ signedURL: `/object/sign/listing-media/${USER}/sl1/plans/a2.png?token=t` }),
      );
    return route.fulfill({ status: 200, contentType: "image/svg+xml", body: svg("FLOOR PLAN", "#fff") });
  });
  await page.route("https://res.cloudinary.com/**", (route) => {
    const n = /p(\d)\.jpg/.exec(route.request().url())?.[1] ?? "0";
    return route.fulfill({ status: 200, contentType: "image/svg+xml", body: svg(`PHOTO ${n}`, "#cdb") });
  });
  await page.route("**/realtime/**", (route) => route.abort());
}

test("rebuilt apartment shows its listing; a scanned room shows none", async ({ page }) => {
  await mock(page, { plan: true });
  await page.goto(`/?room=${LINKED}`);
  const panel = page.getByRole("complementary", { name: "Listing" });
  // Starts as a small chip naming the home; a click opens it.
  const chip = panel.getByRole("button", { name: "Listing · The Maple A2" });
  await expect(chip).toHaveAttribute("aria-expanded", "false");
  await expect(panel.getByText("The Maple", { exact: true })).toHaveCount(0);
  const chipBox = (await panel.boundingBox())!;
  expect(chipBox.height).toBeLessThanOrEqual(40);
  expect(chipBox.width).toBeLessThanOrEqual(300);
  await chip.click();
  await expect(panel.getByText("The Maple")).toBeVisible();
  await expect(panel.getByText(/A2 · 2 bed · 1\.5 bath · 900 sq ft/)).toBeVisible();
  await expect(panel.getByAltText("Floor plan, A2")).toBeVisible();
  await expect(panel.getByRole("link", { name: /View on Apartment List/ })).toHaveAttribute("target", "_blank");
  await expect(panel.getByRole("link", { name: /Building website/ })).toHaveAttribute("href", "https://maple.example");
  const first = panel.getByAltText("The Maple, photo 1");
  await expect(first).toHaveAttribute("referrerpolicy", "no-referrer");
  await expect(first).toHaveAttribute("loading", "lazy");

  // The panel never sits over the 3D view's centre, and the page doesn't scroll sideways.
  const box = (await panel.boundingBox())!;
  const vp = page.viewportSize()!;
  expect(box.x + box.width).toBeLessThanOrEqual(vp.width);
  expect(box.x).toBeGreaterThanOrEqual(0);

  await panel.getByRole("button", { name: "Enlarge floor plan" }).click();
  await expect(page.getByRole("dialog").getByRole("img", { name: "Floor plan, A2" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await panel.getByRole("button", { name: "Enlarge photo 2 of 3" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("2 of 3")).toBeVisible();
  await dialog.getByRole("button", { name: "Next photo" }).click();
  await expect(dialog.getByText("3 of 3")).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(dialog.getByText("1 of 3")).toBeVisible();
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(dialog).toHaveCount(0);

  await panel.getByRole("button", { name: /^Listing/ }).click();
  await expect(panel.getByText("The Maple", { exact: true })).toHaveCount(0);

  // Drag the chip by its handle; it stays there after a reload; a double-click puts it back.
  await panel.hover();
  const grip = panel.getByRole("button", { name: "Move Listing" });
  await expect(grip).toHaveCSS("opacity", "1");
  const g = (await grip.boundingBox())!;
  await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
  await page.mouse.down();
  await page.mouse.move(400, 600, { steps: 8 });
  await page.mouse.up();
  const moved = (await panel.boundingBox())!;
  expect(Math.abs(moved.y - (600 - (g.y + g.height / 2 - chipBox.y)))).toBeLessThan(3);
  await page.reload();
  const again = page.getByRole("complementary", { name: "Listing" });
  await expect(again.getByRole("button", { name: /^Listing ·/ })).toBeVisible();
  expect(Math.abs((await again.boundingBox())!.y - moved.y)).toBeLessThan(2);
  await again.getByRole("button", { name: "Move Listing" }).dblclick();
  await expect.poll(async () => (await again.boundingBox())!.y).toBeCloseTo(chipBox.y, 0);

  // Switch to the scanned room: no listing panel.
  await page.goto(`/?room=${SCANNED}`);
  await expect(page.getByRole("button", { name: /^Switch room/ })).toHaveAccessibleName(
    "Switch room (current: My scan)",
  );
  await expect(page.getByRole("complementary", { name: "Listing" })).toHaveCount(0);
});

test("missing plan image is explained", async ({ page }) => {
  await mock(page, { plan: false });
  await page.goto(`/?room=${LINKED}`);
  const panel = page.getByRole("complementary", { name: "Listing" });
  await panel.getByRole("button", { name: /^Listing/ }).click();
  await expect(panel.getByText("No floor plan image for this home.")).toBeVisible();
  await expect(panel.getByAltText("The Maple, photo 3")).toBeAttached();
});
