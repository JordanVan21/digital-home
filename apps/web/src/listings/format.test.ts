import { describe, expect, it } from "vitest";
import {
  flagChips,
  flagLabel,
  formatDistance,
  formatFacts,
  formatFound,
  formatPrice,
  heading,
  searchLabel,
  searchPillLabel,
  sortedAds,
  sourceLabel,
} from "./format";
import { makeCard } from "./testCards";
import { CITY_OPTIONS } from "./cities";

// 10:00 Pacific on Dec 22, 2026.
const now = new Date("2026-12-22T18:00:00Z");

describe("price", () => {
  it("shows a range with an en dash", () => {
    expect(
      formatPrice(makeCard({ priceCents: 232000, priceMinCents: 232000, priceMaxCents: 259000 })),
    ).toEqual({ text: "$2,320–$2,590", known: true, monthly: true });
  });
  it("shows a single price", () => {
    expect(formatPrice(makeCard()).text).toBe("$2,450");
  });
  it("says Price not listed when there is no price or the flag is set", () => {
    const none = makeCard({ priceCents: null, priceMinCents: null, priceMaxCents: null });
    expect(formatPrice(none)).toEqual({ text: "Price not listed", known: false, monthly: false });
    expect(formatPrice(makeCard({ flags: ["price_unknown"] })).text).toBe("Price not listed");
  });
  it("prefixes From for a starting price and drops /mo when not monthly", () => {
    expect(formatPrice(makeCard({ flags: ["price_from"] })).text).toBe("From $2,450");
    expect(formatPrice(makeCard({ flags: ["not_monthly"] })).monthly).toBe(false);
  });
});

describe("facts and places", () => {
  it("joins beds, baths and size, leaving out missing parts", () => {
    expect(formatFacts(makeCard())).toBe("2 bd · 1 ba · 850 sq ft");
    expect(formatFacts(makeCard({ beds: 0, baths: 1.5, sqft: 1200 }))).toBe(
      "Studio · 1.5 ba · 1,200 sq ft",
    );
    expect(formatFacts(makeCard({ beds: null, baths: null, sqft: null }))).toBe("Size not listed");
  });
  it("describes distance from the search center", () => {
    expect(formatDistance(makeCard(), "Fremont, CA")).toBe("8.4 mi from Fremont");
    expect(formatDistance(makeCard({ flags: ["location_unknown"] }), "Fremont, CA")).toBe(
      "About 8.4 mi from Fremont",
    );
    expect(formatDistance(makeCard({ distanceMiles: null }), "Fremont, CA")).toBe(
      "Distance unknown",
    );
  });
  it("uses the street, then the first ad title, then Apartment", () => {
    expect(heading(makeCard())).toBe("1234 N 1st St");
    expect(heading(makeCard({ street: null }))).toBe("Sunny 2bd");
    expect(heading(makeCard({ street: null, postings: [] }))).toBe("Apartment");
  });
});

describe("flags in plain words", () => {
  it("orders chips and never shows raw keys", () => {
    const card = makeCard({
      flags: ["baths_unknown", "price_from", "location_unknown", "price_unknown"],
    });
    expect(flagChips(card)).toEqual([
      "Price is a starting price",
      "Location approximate",
      "Bathrooms not listed",
    ]);
    expect(flagLabel("price_unknown")).toBeNull();
    expect(flagLabel("something_new")).toBeNull();
    expect(flagChips(makeCard({ flags: ["not_monthly", "beds_unknown"] }))).toEqual([
      "Price may not be monthly",
      "Bedrooms not listed",
    ]);
  });
});

describe("sources, dates and search labels", () => {
  it("names sources and sorts ads by price, unknown last", () => {
    expect(sourceLabel("apartments_com")).toBe("Apartments.com");
    expect(sourceLabel("fixture")).toBe("Test data");
    const card = makeCard({
      postings: [
        { source: "zillow", url: "a", title: "", priceCents: null },
        { source: "craigslist", url: "b", title: "", priceCents: 259000 },
        { source: "craigslist", url: "c", title: "", priceCents: 232000 },
      ],
    });
    expect(sortedAds(card).map((a) => a.url)).toEqual(["c", "b", "a"]);
  });
  it("'New today' only for apartments first seen since the latest good check began (AGE-28)", () => {
    const since = "2026-12-22T16:00:00Z";
    expect(formatFound("2026-12-22T16:00:00Z", now, since)).toBe("New today");
    expect(formatFound("2026-12-22T17:30:00Z", now, since)).toBe("New today");
    // Same day, but before that check (an interrupted attempt found it).
    expect(formatFound("2026-12-22T14:00:00Z", now, since)).toBe("Found today");
    // No successful check to compare with.
    expect(formatFound("2026-12-22T17:30:00Z", now)).toBe("Found today");
  });
  it("says when an apartment was found (Pacific days)", () => {
    expect(formatFound("2026-12-22T16:00:00Z", now, "2026-12-22T15:00:00Z")).toBe("New today");
    expect(formatFound("2026-12-21T20:00:00Z", now)).toBe("Found yesterday");
    expect(formatFound("2026-12-20T20:00:00Z", now)).toBe("Found Dec 20");
    expect(formatFound("2025-11-02T20:00:00Z", now)).toBe("Found Nov 2, 2025");
  });
  it("builds the header pill and stored label", () => {
    const s = {
      id: "s",
      label: "x",
      center: { label: "Fremont, CA", lat: 37.5, lon: -122 },
      radiusMiles: 25,
      maxRentCents: 300000,
    };
    expect(searchPillLabel(s)).toBe("Fremont · 25 mi · under $3,000");
    expect(searchLabel(s)).toBe("Fremont 25 mi under $3,000");
  });
  it("lists Any city, then San Jose, then the rest alphabetically", () => {
    expect(CITY_OPTIONS.slice(0, 3)).toEqual(["Any city", "San Jose", "Campbell"]);
    const rest = CITY_OPTIONS.slice(2);
    expect(rest).toEqual([...rest].sort());
    expect(rest).toHaveLength(20);
  });
});
