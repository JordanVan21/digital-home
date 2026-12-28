import { describe, expect, it } from "vitest";
import type { SavedBuilding, UnitType } from "./shortlist";
import type { SiteResult } from "./siteFloorplans";
import { coverageMarkdown, coverageRow, needsChrome, reusableChrome, sitePlansFromCalls, summarize, unitKey } from "./sweep";

const unit = (label: string, beds: number, sqft: number | null): UnitType => ({ label, beds, baths: 1, sqftMin: sqft, sqftMax: sqft, rentMin: 2000, planImages: [], planSource: null });
const building = (units: UnitType[], website: string | null = "https://www.example.com/"): SavedBuilding => ({
  alId: "p1",
  name: "Example",
  address: "1 Main St",
  website,
  photos: [],
  units,
});
const site = (source: "http" | "chrome", plans: SiteResult["plans"], failure: string | null = null): SiteResult => ({
  source,
  website: "https://www.example.com/",
  plans,
  pages: [],
  failure,
  platform: [],
});
const plan = (name: string, beds: number | null, sqft: number | null, img: string) => ({ name, beds, baths: 1, sqft, sqftMax: sqft, images: [img] });

describe("needsChrome", () => {
  it("falls back to Chrome only when HTTP found no studio/1-bed plan", () => {
    expect(needsChrome(site("http", [plan("A1", 1, 600, "https://x/a1.jpg")]))).toBe(false);
    expect(needsChrome(site("http", [plan("B1", 2, 900, "https://x/b1.jpg")]))).toBe(true);
    expect(needsChrome(site("http", [], "blocked (HTTP 403)"))).toBe(true);
  });
});

describe("coverageRow", () => {
  const b = building([unit("A1", 1, 600), unit("S1", 0, 450), unit("B1", 2, 900), unit("A2", 1, 700)]);

  it("counts studio/1-bed units, distinct plan drawings (after hash dedupe) and matched units", () => {
    const http = site("http", [plan("A1", 1, 600, "https://x/a1.jpg"), plan("A1R", 1, 610, "https://x/a1r.jpg"), plan("S1", 0, 450, "https://x/s1.jpg"), plan("B1", 2, 900, "https://x/b1.jpg")]);
    const hashes = new Map([
      ["https://x/a1.jpg", "h1"],
      ["https://x/a1r.jpg", "h1"],
      ["https://x/s1.jpg", "h2"],
    ]);
    const row = coverageRow(b, http, null, (u) => hashes.get(u));
    expect(row).toMatchObject({ studio1b: 3, plansFound: 2, unitsMatched: 2, source: "http", failure: null });
    expect(row.images.find((i) => i.hash === "h1")!.usedBy).toEqual(["A1", "A1R"]);
    expect(row.matches.map((m) => [m.unit.label, m.plan?.name ?? null])).toEqual([
      ["A1", "A1"],
      ["S1", "S1"],
      ["A2", null],
    ]);
  });

  it("never counts a plan whose image did not download", () => {
    const http = site("http", [plan("A1", 1, 600, "https://x/a1.jpg")]);
    const row = coverageRow(b, http, null, () => undefined);
    expect(row).toMatchObject({ plansFound: 0, source: "none" });
    expect(row.failure).toMatch(/plan images did not download/);
  });

  it("uses Chrome's plans when HTTP was blocked, and chains the reasons when both fail", () => {
    const blocked = site("http", [], "blocked (HTTP 403) at https://www.example.com/");
    const chrome = site("chrome", [plan("A1", 1, 600, "https://x/a1.jpg")]);
    expect(coverageRow(b, blocked, chrome, (u) => u)).toMatchObject({ source: "chrome", plansFound: 1, failure: null });
    const none = coverageRow(b, blocked, site("chrome", [], "no floor-plan rows on the page"), (u) => u);
    expect(none).toMatchObject({ source: "none", plansFound: 0 });
    expect(none.failure).toBe("http: blocked (HTTP 403) at https://www.example.com/; chrome: no floor-plan rows on the page");
  });

  it("says so when Apartment List gave no website", () => {
    expect(coverageRow(building([unit("A1", 1, 600)], null), null, null, () => undefined).failure).toBe("no website on Apartment List");
  });

  it("counts a plan with unknown beds only when it matches a studio/1-bed unit by label", () => {
    const http = site("http", [plan("A1", null, null, "https://x/a1.jpg"), plan("Brochure", null, null, "https://x/b.jpg")]);
    const row = coverageRow(b, http, null, (u) => u);
    expect(row.plansFound).toBe(1);
    expect(row.unitsMatched).toBe(1);
  });
});

describe("summarize and coverageMarkdown", () => {
  it("totals buildings with plans and plans found, and renders the table", () => {
    const b = building([unit("A1", 1, 600)]);
    const rows = [
      coverageRow(b, site("http", [plan("A1", 1, 600, "https://x/a1.jpg")]), null, (u) => u),
      coverageRow({ ...b, alId: "p2", name: "Other" }, site("http", [], "blocked (HTTP 403)"), site("chrome", [], "bot check"), () => undefined),
    ];
    const s = summarize(rows);
    expect(s).toEqual({ buildings: 2, withPlans: 1, plansFound: 1, studio1bUnits: 2, unitsMatched: 1, bySource: { http: 1, chrome: 0, none: 1 } });
    const md = coverageMarkdown(rows);
    expect(md).toContain("| Building | Website | Studio/1-bed units | Plans found | Units matched | Source | Failure reason |");
    expect(md).toContain("| Example | https://www.example.com/ | 1 | 1 | 1 | http |  |");
    expect(md).toContain("| Other | https://www.example.com/ | 1 | 0 | 0 | none | http: blocked (HTTP 403); chrome: bot check |");
    expect(md).toContain("**Automatic coverage: 1 of 2 buildings, 1 studio/1-bed plans found**");
  });
});

describe("sitePlansFromCalls", () => {
  it("joins paged site rows per page URL and reads link-snippet blocks", () => {
    const calls = [
      { snippet: "site-links.js", ok: true, raw: "", value: { kind: "links", url: "https://www.example.com/", block: false, links: ["https://www.example.com/floorplans"], frames: [] } },
      { snippet: "site-plans-0.js", ok: true, raw: "", value: { kind: "site", url: "https://www.example.com/floorplans", page: 0, pages: 2, rows: [["/fp/A1.jpg", "A1 floor plan", "fp-card", "A1", "1 Bed", "1 Bath", "600 sq ft"]] } },
      { snippet: "site-plans-1.js", ok: true, raw: "", value: { kind: "site", url: "https://www.example.com/floorplans", page: 1, pages: 2, rows: [["/fp/S1.jpg", "S1 floor plan", "fp-card", "S1", "Studio", "1 Bath", "450 sq ft"]] } },
    ];
    const r = sitePlansFromCalls(calls, "https://www.example.com/", []);
    expect(r.plans.map((p) => p.name)).toEqual(["A1", "S1"]);
    expect(r.failure).toBeNull();
    expect(r.source).toBe("chrome");
  });

  it("names a bot check, a guard denial, and a page with no plan rows", () => {
    const blocked = [{ snippet: "site-links.js", ok: true, raw: "", value: { kind: "links", url: "https://www.example.com/", block: true, links: [], frames: [] } }];
    expect(sitePlansFromCalls(blocked, "https://www.example.com/", []).failure).toMatch(/bot check/);
    expect(sitePlansFromCalls([], "https://www.example.com/", ["Blocked: host www.securecafe.com is not allowed"]).failure).toMatch(/securecafe/);
    const empty = [{ snippet: "site-plans-0.js", ok: true, raw: "", value: { kind: "site", url: "https://www.example.com/", page: 0, pages: 0, rows: [] } }];
    expect(sitePlansFromCalls(empty, "https://www.example.com/", []).failure).toMatch(/no floor-plan images/);
  });
});

describe("unitKey", () => {
  it("is stable per label, beds and sqft", () => {
    expect(unitKey(unit("Loft A1", 1, 856))).toBe("loft a1|1|856");
    expect(unitKey(unit("A1", 1, null))).toBe("a1|1|");
  });
});

describe("reusableChrome (resume after a usage limit)", () => {
  const now = Date.parse("2026-12-27T20:30:00-08:00");
  it("reuses a cached Chrome result from the last 24 hours unless it was cut by a usage limit", () => {
    const ok = { at: "2026-12-27T17:00:00-08:00", website: "https://www.example.com/", chrome: site("chrome", [plan("A1", 1, 600, "https://x/a1.jpg")]) };
    expect(reusableChrome(ok, "https://www.example.com/", now)).toBe(ok.chrome);
    expect(reusableChrome({ ...ok, usageLimit: true }, "https://www.example.com/", now)).toBeNull();
    expect(reusableChrome(ok, "https://www.other.com/", now)).toBeNull();
    expect(reusableChrome({ ...ok, at: "2026-12-25T17:00:00-08:00" }, "https://www.example.com/", now)).toBeNull();
    expect(reusableChrome(null, "https://www.example.com/", now)).toBeNull();
  });
});
