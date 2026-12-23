import { describe, expect, it } from "vitest";
import { DEFAULT_SEARCH, type NormalizedPosting } from "@house/contracts";
import { evaluateCriteria, haversineMiles } from "./filter";

const posting = (over: Partial<NormalizedPosting> = {}): NormalizedPosting => ({
  source: "fixture",
  sourceListingId: "1",
  url: "https://example.com/1",
  title: "x",
  priceCents: 250000,
  beds: 2,
  baths: 1,
  sqft: null,
  street: null,
  unit: null,
  city: null,
  region: null,
  postal: null,
  location: { lat: 37.55, lon: -121.98 },
  photos: [],
  postedAt: null,
  flags: [],
  raw: null,
  ...over,
});

describe("haversineMiles", () => {
  it("Fremont to San Jose City Hall is about 15.7 miles", () => {
    const d = haversineMiles(DEFAULT_SEARCH.center, { lat: 37.3382, lon: -121.8863 });
    expect(d).toBeGreaterThan(15.4);
    expect(d).toBeLessThan(16.0);
  });
  it("is zero for identical points", () => {
    expect(haversineMiles({ lat: 1, lon: 2 }, { lat: 1, lon: 2 })).toBe(0);
  });
});

describe("evaluateCriteria", () => {
  it("rejects over budget by one cent, keeps the limit", () => {
    expect(evaluateCriteria(posting({ priceCents: 300001 }), DEFAULT_SEARCH)).toMatchObject({
      keep: false,
      reason: "over_budget",
    });
    expect(evaluateCriteria(posting({ priceCents: 300000 }), DEFAULT_SEARCH).keep).toBe(true);
  });
  it("rejects outside the radius", () => {
    // Due north of Fremont: 1 degree of latitude is 69.093 miles.
    const north = (miles: number) => ({ lat: DEFAULT_SEARCH.center.lat + miles / 69.093, lon: DEFAULT_SEARCH.center.lon });
    const r = evaluateCriteria(posting({ location: north(25.4) }), DEFAULT_SEARCH);
    expect(r.keep).toBe(false);
    expect(r.reason).toBe("outside_radius");
    expect(r.distanceMiles).toBeCloseTo(25.4, 1);
    const near = evaluateCriteria(posting({ location: north(24.9) }), DEFAULT_SEARCH);
    expect(near.keep).toBe(true);
    expect(near.distanceMiles).toBeCloseTo(24.9, 1);
  });
  it("keeps unknown location with null distance", () => {
    expect(evaluateCriteria(posting({ location: null }), DEFAULT_SEARCH)).toEqual({
      keep: true,
      distanceMiles: null,
    });
  });
  it("keeps unknown price and unknown beds", () => {
    expect(evaluateCriteria(posting({ priceCents: null }), DEFAULT_SEARCH).keep).toBe(true);
    expect(evaluateCriteria(posting({ beds: null }), { ...DEFAULT_SEARCH, minBeds: 1 }).keep).toBe(true);
    expect(evaluateCriteria(posting({ baths: null }), { ...DEFAULT_SEARCH, minBaths: 1 }).keep).toBe(true);
  });
  it("rejects too few beds and baths", () => {
    expect(evaluateCriteria(posting({ beds: 0 }), { ...DEFAULT_SEARCH, minBeds: 1 }).reason).toBe("too_few_beds");
    expect(evaluateCriteria(posting({ baths: 1 }), { ...DEFAULT_SEARCH, minBaths: 1.5 }).reason).toBe("too_few_baths");
    expect(evaluateCriteria(posting({ beds: 1 }), { ...DEFAULT_SEARCH, minBeds: 1 }).keep).toBe(true);
  });
});
