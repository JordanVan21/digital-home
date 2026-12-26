import { describe, expect, it } from "vitest";
import { citySlug, PAGE_CAPS, scrapePlan, toScrapeSearches } from "./activeSearches";
import { SEARCH } from "./ingest.test-helpers";
import { searchBounds } from "./places";

describe("toScrapeSearches", () => {
  it("prints what the scrape-listings skill needs for each active search", () => {
    const [s] = toScrapeSearches([SEARCH]);
    expect(s).toMatchObject({
      id: SEARCH.id,
      center: { lat: 37.5485, lon: -121.9886, label: "Fremont, CA" },
      radiusMiles: 25,
      maxRentDollars: 3000,
      minBeds: null,
      minBaths: null,
      coverage: { bounds: searchBounds(SEARCH.center, 25) },
    });
    expect(s!.coverage.cities[0]).toEqual({ label: "San Jose, CA", distanceMiles: 19.7 });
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

describe("whole-radius coverage (AGE-43)", () => {
  const [s] = toScrapeSearches([SEARCH]);
  const cityLabels = s!.coverage.cities.map((c) => c.label);

  it("gives Zillow one map-bounds search over the whole radius", () => {
    const { zillow } = s!.sites;
    expect(zillow.mode).toBe("map_bounds");
    expect(zillow.urls).toHaveLength(1);
    const url = new URL(zillow.urls[0]!.url);
    expect(url.origin + url.pathname).toBe("https://www.zillow.com/homes/for_rent/");
    const state = JSON.parse(url.searchParams.get("searchQueryState")!);
    const b = s!.coverage.bounds;
    expect(state.mapBounds).toEqual({ west: b.west, east: b.east, south: b.south, north: b.north });
    expect(state).toMatchObject({ isMapVisible: true, isListVisible: true, mapZoom: 10 });
    expect(state.usersSearchTerm).toBeUndefined(); // a search term would replace the map area
    expect(state.filterState).toEqual({
      fr: { value: true },
      fsba: { value: false },
      fsbo: { value: false },
      nc: { value: false },
      cmsn: { value: false },
      auc: { value: false },
      fore: { value: false },
      mp: { max: 3000 },
    });
  });

  it("puts bed and bath minimums in Zillow's filter state when set", () => {
    const [t] = toScrapeSearches([{ ...SEARCH, minBeds: 2, minBaths: 1.5 }]);
    const state = JSON.parse(
      new URL(t!.sites.zillow.urls[0]!.url).searchParams.get("searchQueryState")!,
    );
    expect(state.filterState).toMatchObject({ beds: { min: 2 }, baths: { min: 1.5 } });
  });

  it("falls back to Zillow city searches for every coordinate-derived city", () => {
    expect(s!.sites.zillow.fallbackUrls.map((u) => u.label)).toEqual(cityLabels);
    expect(s!.sites.zillow.fallbackUrls[0]).toEqual({
      label: "San Jose, CA",
      url: "https://www.zillow.com/san-jose-ca/rentals/",
    });
  });

  it("gives Apartments.com one city search per city in the radius, most people first", () => {
    const { apartments_com } = s!.sites;
    expect(apartments_com.mode).toBe("cities");
    expect(apartments_com.urls.map((u) => u.label)).toEqual(cityLabels);
    expect(apartments_com.urls[0]).toEqual({
      label: "San Jose, CA",
      url: "https://www.apartments.com/san-jose-ca/",
    });
    expect(apartments_com.urls).toContainEqual({
      label: "Fremont, CA",
      url: "https://www.apartments.com/fremont-ca/",
    });
  });

  it("falls back to the centre's own city when no listed place is inside the radius", () => {
    const [t] = toScrapeSearches([
      { ...SEARCH, center: { lat: 44.3, lon: -110.5, label: "Yellowstone, WY" }, radiusMiles: 5 },
    ]);
    expect(t!.coverage.cities).toEqual([{ label: "Yellowstone, WY", distanceMiles: 0 }]);
    expect(t!.sites.apartments_com.urls).toEqual([
      { label: "Yellowstone, WY", url: "https://www.apartments.com/yellowstone-wy/" },
    ]);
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
      pageCaps: PAGE_CAPS,
      searches: toScrapeSearches([SEARCH]),
    });
  });

  it("carries the gallery phase when given (AGE-58): the snippet and the pages per source", () => {
    const gallery = {
      capPerSource: 150,
      snippet: "(() => 1)()",
      sources: { zillow: ["https://www.zillow.com/homedetails/1_zpid/"], apartments_com: [] },
    };
    const plan = scrapePlan([SEARCH], { inboxDir: "/x", today: "2026-12-22" }, gallery);
    expect(plan.gallery).toEqual(gallery);
    expect(Object.keys(plan)).toEqual(["inboxDir", "today", "pageCaps", "searches", "gallery"]);
  });

  it("carries the page caps per source (orchestrator ruling on AGE-43)", () => {
    expect(PAGE_CAPS).toEqual({
      zillow: { perRun: 25 },
      apartments_com: { perUrl: 5, perRun: 80 },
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
