import { describe, expect, it } from "vitest";
import {
  DEFAULT_SEARCH,
  NormalizedPostingSchema,
  RawListingSchema,
  SearchCriteriaSchema,
} from "./listings";

describe("listing contracts", () => {
  it("parses a Chrome-scraped Zillow card", () => {
    const parsed = RawListingSchema.parse({
      source: "zillow",
      sourceListingId: "123",
      url: "https://www.zillow.com/homedetails/123",
      title: "Sunny 2 bed in Fremont",
      priceText: "$3,100/mo",
      beds: "2 bd",
      baths: 1,
      address: { street: "1 Main St", city: "Fremont", region: "CA" },
    });
    expect(parsed.beds).toBe("2 bd");
    expect(parsed.photos).toEqual([]);
  });

  it("accepts address: null, numeric address fields and numeric-string coordinates", () => {
    const base = {
      source: "craigslist",
      sourceListingId: "1",
      url: "https://sfbay.craigslist.org/a/1.html",
      title: "x",
    };
    expect(RawListingSchema.parse({ ...base, address: null }).address).toBeNull();
    const parsed = RawListingSchema.parse({
      ...base,
      address: { street: "1 Main St", postal: 94538 },
      lat: "37.5485",
      lon: " -121.9886 ",
    });
    expect(parsed.address?.postal).toBe("94538");
    expect(parsed.lat).toBe(37.5485);
    expect(parsed.lon).toBe(-121.9886);
  });

  it("turns non-numeric coordinate strings into null instead of rejecting", () => {
    const parsed = RawListingSchema.parse({
      source: "craigslist",
      sourceListingId: "1",
      url: "https://sfbay.craigslist.org/a/1.html",
      title: "x",
      lat: "n/a",
      lon: "",
    });
    expect(parsed.lat).toBeNull();
    expect(parsed.lon).toBeNull();
  });

  it("rejects a raw listing with no url", () => {
    expect(
      RawListingSchema.safeParse({
        source: "craigslist",
        sourceListingId: "9",
        title: "Studio",
      }).success,
    ).toBe(false);
  });

  it("rejects a raw listing whose url is not a URL", () => {
    expect(
      RawListingSchema.safeParse({
        source: "craigslist",
        sourceListingId: "9",
        url: "not a url",
        title: "Studio",
      }).success,
    ).toBe(false);
  });

  it("rejects an unknown listing source", () => {
    expect(
      RawListingSchema.safeParse({
        source: "myspace",
        sourceListingId: "9",
        url: "https://example.com/9",
        title: "Studio",
      }).success,
    ).toBe(false);
  });

  it("has the Fremont default search", () => {
    expect(DEFAULT_SEARCH).toEqual({
      center: { lat: 37.5485, lon: -121.9886, label: "Fremont, CA" },
      radiusMiles: 25,
      maxRentCents: 300000,
    });
    expect(SearchCriteriaSchema.parse(DEFAULT_SEARCH)).toEqual(DEFAULT_SEARCH);
  });

  it("requires positive radius and rent, with an integer rent", () => {
    const base = DEFAULT_SEARCH;
    expect(
      SearchCriteriaSchema.safeParse({ ...base, radiusMiles: 0 }).success,
    ).toBe(false);
    expect(
      SearchCriteriaSchema.safeParse({ ...base, maxRentCents: -1 }).success,
    ).toBe(false);
    expect(
      SearchCriteriaSchema.safeParse({ ...base, maxRentCents: 1.5 }).success,
    ).toBe(false);
  });

  it("parses a normalized posting with flags and null fields", () => {
    const parsed = NormalizedPostingSchema.parse({
      source: "fixture",
      sourceListingId: "f-1",
      url: "https://example.com/f-1",
      title: "Fixture unit",
      priceCents: null,
      beds: null,
      baths: 1,
      sqft: null,
      street: null,
      unit: null,
      city: "Fremont",
      region: "CA",
      postal: null,
      location: null,
      photos: [],
      postedAt: null,
      flags: ["price_unknown", "location_unknown"],
      raw: { anything: true },
    });
    expect(parsed.flags).toEqual(["price_unknown", "location_unknown"]);
  });

  it("rejects an unknown listing flag", () => {
    expect(
      NormalizedPostingSchema.safeParse({
        source: "fixture",
        sourceListingId: "f-1",
        url: "https://example.com/f-1",
        title: "x",
        priceCents: 100,
        beds: 1,
        baths: 1,
        sqft: 500,
        street: null,
        unit: null,
        city: null,
        region: null,
        postal: null,
        location: null,
        photos: [],
        postedAt: null,
        flags: ["made_up"],
        raw: null,
      }).success,
    ).toBe(false);
  });
});
