import { describe, expect, it } from "vitest";
import { citySlug, scrapePlan, toScrapeSearches } from "./activeSearches";
import { SEARCH } from "./ingest.test-helpers";

describe("toScrapeSearches", () => {
  it("prints what the scrape-listings skill needs for each active search", () => {
    expect(toScrapeSearches([SEARCH])).toEqual([
      {
        id: SEARCH.id,
        center: { lat: 37.5485, lon: -121.9886, label: "Fremont, CA" },
        radiusMiles: 25,
        maxRentDollars: 3000,
        minBeds: null,
        minBaths: null,
        start: {
          zillow: "https://www.zillow.com/fremont-ca/rentals/",
          apartments_com: "https://www.apartments.com/fremont-ca/",
        },
      },
    ]);
  });

  it("keeps bed and bath minimums and rounds rent down to whole dollars", () => {
    const [s] = toScrapeSearches([
      { ...SEARCH, maxRentCents: 250050, minBeds: 2, minBaths: 1.5 },
    ]);
    expect(s).toMatchObject({ maxRentDollars: 2500, minBeds: 2, minBaths: 1.5 });
  });

  it("is JSON-serialisable", () => {
    const out = toScrapeSearches([SEARCH]);
    expect(JSON.parse(JSON.stringify(out))).toEqual(out);
  });
});

describe("scrapePlan", () => {
  it("carries the absolute inbox dir and today's date with the searches", () => {
    const plan = scrapePlan([SEARCH], {
      inboxDir: "/repo/apps/listings-worker/inbox",
      today: "2026-12-22",
    });
    expect(plan).toEqual({
      inboxDir: "/repo/apps/listings-worker/inbox",
      today: "2026-12-22",
      searches: toScrapeSearches([SEARCH]),
    });
  });
});

describe("citySlug", () => {
  it.each([
    ["Fremont, CA", "fremont-ca"],
    ["San José, CA", "san-jose-ca"],
    ["  Mountain View ,  CA ", "mountain-view-ca"],
  ])("%s -> %s", (label, slug) => {
    expect(citySlug(label)).toBe(slug);
  });
});
