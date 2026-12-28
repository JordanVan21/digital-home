import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  candidatesFromHtml,
  classifyCandidate,
  dedupePlanImages,
  detectBlock,
  fetchSiteFloorplans,
  floorplanLinks,
  matchPlansToUnits,
  parseCardText,
  parseSitePlans,
  plansFromSnippetRows,
} from "./siteFloorplans";
import type { UnitType } from "./shortlist";

const fixture = (name: string) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), "__fixtures__", name), "utf8");
const FP_URL = "https://www.fountainplazaapartments.com/legacy-fountain-plaza-san-jose-ca";
const RC_URL = "https://www.examplecommons.com/floorplans";

const unit = (label: string, beds: number, sqft: number | null, sqftMax = sqft): UnitType => ({
  label,
  beds,
  baths: 1,
  sqftMin: sqft,
  sqftMax,
  rentMin: null,
  planImages: [],
  planSource: null,
});

describe("parseSitePlans: Legacy Fountain Plaza (custom site)", () => {
  const { plans } = parseSitePlans(fixture("fountain-plaza.html"), FP_URL);

  it("yields 6 one-bed plans whose image URLs end /A1.jpg, /A2.jpg, ...", () => {
    const one = plans.filter((p) => p.beds === 1);
    expect(one.map((p) => p.name)).toEqual(["A1", "A2", "A3", "A5", "Loft A1", "Loft-A3"]);
    const ends = one.map((p) => p.images[0]!.split("?")[0]!.split("/").pop());
    expect(ends).toEqual(["A1.jpg", "A2.jpg", "A3.jpg", "A5.jpg", "Loft_A1.jpg", "Loft_A1.jpg"]);
    // The largest copy is preferred and URLs are absolute on the site's host.
    expect(one[0]!.images[0]).toMatch(/^https:\/\/www\.fountainplazaapartments\.com\/uploads\/images\/images\/1336x1336G\/808024\/A1\.jpg/);
    expect(one.every((p) => p.baths === 1)).toBe(true);
    expect(one.find((p) => p.name === "A1")!.sqft).toBe(634);
  });

  it("keeps the 2- and 3-bed plans with their bed counts", () => {
    expect(plans.filter((p) => p.beds === 2).map((p) => p.name)).toEqual(["C5", "C1", "C1PR"]);
    expect(plans.filter((p) => p.beds === 3).map((p) => p.name)).toEqual(["D1"]);
  });

  it("never takes the Loft A1 placeholder thumbnail", () => {
    expect(plans.flatMap((p) => p.images).some((u) => /PLACEHOLDER/i.test(u))).toBe(false);
  });
});

describe("parseSitePlans: RentCafe-like page", () => {
  const { plans } = parseSitePlans(fixture("rentcafe-like.html"), RC_URL);

  it("reads studio, 1-bed and 2-bed cards with sqft and the largest image", () => {
    const byName = Object.fromEntries(plans.map((p) => [p.name, p]));
    expect(byName.S1).toMatchObject({ beds: 0, baths: 1, sqft: 450 });
    expect(byName.S1!.images[0]).toBe("https://cdngeneral.rentcafe.com/dmslivecafe/3/999/S1_2D.jpg?width=640&mode=pad");
    expect(byName.A1).toMatchObject({ beds: 1, sqft: 610, sqftMax: 640 });
    expect(byName.A1!.images[0]).toBe("https://cdngeneral.rentcafe.com/dmslivecafe/3/999/A1-A1R@2x.jpg");
    expect(byName.B1).toMatchObject({ beds: 2, baths: 2, sqft: 1050 });
  });

  it("drops a plan whose only image is a coming-soon placeholder", () => {
    expect(plans.find((p) => p.name === "A2")).toBeUndefined();
  });
});

describe("classifies non-plan images out", () => {
  it("excludes logos, hero banners, amenity photos, icons, maps and badges (alt, filename, URL path)", () => {
    const html = fixture("rentcafe-like.html");
    const cands = candidatesFromHtml(html, RC_URL);
    const rejected = cands.filter((c) => !classifyCandidate(c).plan).map((c) => c.url);
    for (const bad of ["example-commons-logo.png", "hero-banner-pool.jpg", "amenity-pool.jpg", "kitchen-1-bed-model.jpg", "pet-friendly.svg", "staticmap", "equal-housing-opportunity.png", "floorplan-coming-soon.png"])
      expect(rejected.some((u) => u.includes(bad)), bad).toBe(true);
    const accepted = cands.filter((c) => classifyCandidate(c).plan).map((c) => c.url);
    expect(accepted.some((u) => /logo|hero|amenity|kitchen|svg|staticmap|equal-housing|coming-soon/.test(u))).toBe(false);
  });

  it("finds no plans on a page that holds only marketing images", () => {
    const r = parseSitePlans(fixture("marketing-only.html"), "https://www.sampletowers.com/");
    expect(r.plans).toEqual([]);
    expect(r.rejected).toBeGreaterThan(0);
  });

  it("excludes the Fountain Plaza carousel photos inside the floor-plan section", () => {
    const cands = candidatesFromHtml(fixture("fountain-plaza.html"), FP_URL);
    const kitchen = cands.find((c) => c.url.includes("52-web-or-mls"));
    expect(kitchen).toBeDefined();
    expect(classifyCandidate(kitchen!).plan).toBe(false);
    const logo = cands.find((c) => c.url.includes("logo"));
    expect(classifyCandidate(logo!).plan).toBe(false);
  });
});

describe("dedupes shared plan images", () => {
  it("one image record per URL, listing every plan that uses it", () => {
    const { plans } = parseSitePlans(fixture("rentcafe-like.html"), RC_URL);
    const images = dedupePlanImages(plans.filter((p) => p.beds !== null && p.beds <= 1));
    const shared = images.find((i) => i.url.endsWith("A1-A1R.jpg") || i.url.endsWith("A1-A1R@2x.jpg"));
    expect(shared).toBeDefined();
    // A1's best copy is @2x; A1R only has the 1x: both are the same drawing (same path but the @2x suffix).
    const all = images.filter((i) => /A1-A1R/.test(i.url));
    expect(all).toHaveLength(1);
    expect(all[0]!.usedBy.sort()).toEqual(["A1", "A1R"]);
  });

  it("merges images with the same content hash (Loft-A3 reuses Loft_A1.jpg)", () => {
    const { plans } = parseSitePlans(fixture("fountain-plaza.html"), FP_URL);
    const one = plans.filter((p) => p.beds === 1);
    const hash = (u: string) => (/Loft_A1\.jpg/.test(u) ? "same-bytes" : u);
    const images = dedupePlanImages(one, hash);
    expect(images).toHaveLength(5);
    const loft = images.find((i) => /Loft_A1/.test(i.url))!;
    expect(loft.usedBy).toEqual(["Loft A1", "Loft-A3"]);
    // Without hashes the two Loft_A1.jpg copies (different upload ids) stay separate.
    expect(dedupePlanImages(one)).toHaveLength(6);
  });
});

describe("parseCardText", () => {
  it.each([
    ["1 Bedroom | 1.0 Bathroom Sqft: 634", { beds: 1, baths: 1, sqft: 634 }],
    ["Studio 1 Bath 450 Sq. Ft.", { beds: 0, baths: 1, sqft: 450 }],
    ["Two Bedroom, 2 Baths, 1,050 sq ft", { beds: 2, baths: 2, sqft: 1050 }],
    ["Jr. 1 Bedroom 1 Ba 520 SF", { beds: 1, baths: 1, sqft: 520 }],
    ["1 Bd / 1 Ba · 610-640 sqft", { beds: 1, baths: 1, sqft: 610, sqftMax: 640 }],
    ["1 Bedroom • 1 Bath 387 - 746 Square Foot", { beds: 1, baths: 1, sqft: 387, sqftMax: 746 }],
    ["Starting at: $2850 Sqft: 634", { sqft: 634 }],
    ["0 Bed 1 Bath", { beds: 0, baths: 1, sqft: null }],
    ["Amenities and more", { beds: null, baths: null, sqft: null }],
  ])("%j", (text, want) => {
    expect(parseCardText(text)).toMatchObject(want);
  });
});

describe("floorplanLinks", () => {
  it("finds same-site floor-plan pages and ignores other hosts", () => {
    const links = floorplanLinks(fixture("rentcafe-like.html"), "https://www.examplecommons.com/");
    expect(links).toEqual(["https://www.examplecommons.com/floorplans"]);
    expect(floorplanLinks(fixture("marketing-only.html"), "https://www.sampletowers.com/")).toEqual(["https://www.sampletowers.com/floor-plans"]);
  });
});

describe("detectBlock", () => {
  it("names a 403, a bot challenge and a CAPTCHA; passes a normal page", () => {
    expect(detectBlock(403, "")).toMatch(/403/);
    expect(detectBlock(200, "<title>Just a moment...</title><div id='cf-chl'>")).toMatch(/challenge/);
    expect(detectBlock(200, "<div class='g-recaptcha'></div> please verify you are human")).toMatch(/CAPTCHA/i);
    expect(detectBlock(200, fixture("fountain-plaza.html"))).toBeNull();
  });
});

describe("matchPlansToUnits: beds, then sqft within 5%, then label", () => {
  const { plans } = parseSitePlans(fixture("rentcafe-like.html"), RC_URL);

  it("matches by label among same-bed plans whose sqft is within 5%", () => {
    const m = matchPlansToUnits(plans, [unit("A1", 1, 620), unit("S1", 0, 450), unit("B1", 2, 1050)]);
    expect(m.map((x) => x.plan?.name)).toEqual(["A1", "S1", "B1"]);
  });

  it("matches by sqft when the labels differ", () => {
    const m = matchPlansToUnits(plans, [unit("Studio Deluxe", 0, 460)]);
    expect(m[0]!.plan?.name).toBe("S1");
    expect(m[0]!.how).toBe("sqft");
  });

  it("breaks an sqft tie with the label, and leaves a unit unmatched when beds differ", () => {
    const m = matchPlansToUnits(plans, [unit("A1R", 1, 640), unit("Penthouse", 3, 1400)]);
    expect(m[0]!.plan?.name).toBe("A1R");
    expect(m[1]!.plan).toBeNull();
  });
});

describe("matchPlansToUnits: plans without beds (filename-named, The Pierce)", () => {
  const p = (name: string) => ({ name, beds: null, baths: null, sqft: null, sqftMax: null, images: [`https://x/${name}.png`] });
  const plans = [p("Pierce Plan-A"), p("Pierce Plan-A-1-1"), p("Pierce Plan-A-2-1"), p("Pierce Plan-D-1"), p("Pierce Plan-E-3"), p("the-pierce-floor-plans-MAY-2019")];

  it("matches a label that the plan name ends with, ignoring a trailing revision number, only when unique", () => {
    const m = matchPlansToUnits(plans, [unit("Plan A", 0, 604), unit("Plan A-1", 0, 713), unit("Plan D", 1, 722), unit("Plan E-1", 1, 829), unit("Plan Z", 1, 700)]);
    expect(m.map((x) => x.plan?.name ?? null)).toEqual(["Pierce Plan-A", "Pierce Plan-A-1-1", "Pierce Plan-D-1", null, null]);
    expect(m[2]!.how).toBe("label suffix (site beds unknown)");
  });
});

describe("plansFromSnippetRows (Chrome fallback)", () => {
  it("builds the same plans from the site snippet's compact rows", () => {
    const rows = [
      ["/uploads/fp/A1.jpg", "A1 floor plan", "floorplan-card", "A1", "1 Bed", "1 Bath", "634 Sq Ft"],
      ["/uploads/logo.png", "Logo", "header", "", "", "", ""],
      ["https://media.example.net/image/upload/2336-FP-71340-1-1-544", "", "floorplan", "Photos (14)", "1 Bed", "1 Bath", "544 sq ft"],
      ["https://cdn.example.net/hero.jpg", "", "hero", "", "", "", ""],
    ];
    const plans = plansFromSnippetRows(rows, "https://www.example.com/floorplans");
    expect(plans).toHaveLength(2);
    expect(plans[0]).toMatchObject({ name: "A1", beds: 1, baths: 1, sqft: 634, images: ["https://www.example.com/uploads/fp/A1.jpg"] });
    expect(plans[1]).toMatchObject({ name: "2336-FP-71340-1-1-544", beds: 1, sqft: 544 });
  });
});

describe("fetchSiteFloorplans (plain HTTP, injected fetch)", () => {
  it("reads the home page, follows a floor-plans link when the home page has none, and records pages", async () => {
    const pages: Record<string, { status: number; text: string }> = {
      "https://www.examplecommons.com/": { status: 200, text: fixture("marketing-only.html").replace("/floor-plans", "/floorplans") },
      "https://www.examplecommons.com/floorplans": { status: 200, text: fixture("rentcafe-like.html") },
    };
    const r = await fetchSiteFloorplans("https://www.examplecommons.com/", {
      fetchPage: async (u) => ({ ...(pages[u] ?? { status: 404, text: "" }), url: u }),
    });
    expect(r.failure).toBeNull();
    expect(r.pages.map((p) => [p.url, p.status])).toEqual([
      ["https://www.examplecommons.com/", 200],
      ["https://www.examplecommons.com/floorplans", 200],
    ]);
    expect(r.plans.map((p) => p.name).sort()).toEqual(["A1", "A1R", "B1", "S1"]);
  });

  it("stops on a block and says so", async () => {
    const r = await fetchSiteFloorplans("https://www.thelaura.example/", { fetchPage: async (u) => ({ status: 403, text: "Forbidden", url: u }) });
    expect(r.plans).toEqual([]);
    expect(r.failure).toMatch(/blocked.*403/);
    expect(r.pages).toHaveLength(1);
  });

  it("reports no plans found on a marketing-only site", async () => {
    const r = await fetchSiteFloorplans("https://www.sampletowers.com/", {
      fetchPage: async (u) => ({ status: u.endsWith("/") ? 200 : 404, text: u.endsWith("/") ? fixture("marketing-only.html") : "", url: u }),
    });
    expect(r.plans).toEqual([]);
    expect(r.failure).toMatch(/no floor-plan images/);
  });
});
