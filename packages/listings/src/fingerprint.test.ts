import { describe, expect, it } from "vitest";
import type { NormalizedPosting } from "@house/contracts";
import { fingerprint, normalizeStreet } from "./fingerprint";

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
  location: null,
  photos: [],
  postedAt: null,
  flags: [],
  raw: null,
  ...over,
});

describe("fingerprint street suffixes (AGE-22)", () => {
  it("keeps a missing suffix distinct: only matchScore is lenient", () => {
    const at = { city: "Fremont", beds: 1, baths: 1 };
    expect(fingerprint(posting({ ...at, street: "42000 Osgood" }))).not.toBe(
      fingerprint(posting({ ...at, street: "42000 Osgood Rd" })),
    );
  });
});

describe("normalizeStreet", () => {
  it("canonicalises directionals, ordinals, suffixes and strips the unit", () => {
    expect(normalizeStreet("1234 N. First Street, Apt 5")).toBe(normalizeStreet("1234 north 1st st #5"));
    expect(normalizeStreet("1234 N. First Street, Apt 5")).toBe("1234 n 1st st");
  });
  it.each([
    ["10 Mission Boulevard", "10 mission blvd"],
    ["10 Oak Avenue", "10 oak ave"],
    ["10 Oak Drive", "10 oak dr"],
    ["10 Oak Road", "10 oak rd"],
    ["10 Oak Lane", "10 oak ln"],
    ["10 Oak Court", "10 oak ct"],
    ["10 Oak Place", "10 oak pl"],
    ["10 Oak Circle", "10 oak cir"],
    ["10 Oak Parkway", "10 oak pkwy"],
    ["10 Oak Expressway", "10 oak expy"],
    ["10 Oak Way", "10 oak way"],
    ["10 South Tenth Street", "10 s 10th st"],
    ["10 West 2nd St", "10 w 2nd st"],
  ])("%s", (a, b) => expect(normalizeStreet(a)).toBe(b));
});

describe("fingerprint", () => {
  it("matches the same street+unit across sources", () => {
    const a = posting({ source: "zillow", street: "1234 N. First Street", unit: "Apt 5", city: "San  Jose" });
    const b = posting({ source: "craigslist", street: "1234 north 1st st", unit: "#5", city: "san jose" });
    expect(fingerprint(a)).toBe("addr:san jose|1234 n 1st st|5");
    expect(fingerprint(a)).toBe(fingerprint(b));
  });
  it("keeps the same street address in different cities apart", () => {
    const a = fingerprint(posting({ street: "100 Main St", city: "Milpitas" }));
    const b = fingerprint(posting({ street: "100 Main St", city: "San Jose" }));
    expect(a).not.toBe(b);
  });
  it("uses the zip when city is missing, and geo/null when both are missing", () => {
    expect(fingerprint(posting({ street: "100 Main St", postal: "95035-1234" }))).toBe("addr:zip:95035|100 main st||b2|ba1");
    const loc = { lat: 37.5, lon: -121.9 };
    expect(fingerprint(posting({ street: "100 Main St", location: loc }))).toBe("geo:37.5000,-121.9000|b2|ba1");
    expect(fingerprint(posting({ street: "100 Main St" }))).toBeNull();
  });
  it("separates unit-less listings by beds/baths but not unit listings", () => {
    const at = (over: Partial<NormalizedPosting>) =>
      fingerprint(posting({ street: "39800 Fremont Blvd", city: "Fremont", ...over }));
    expect(at({ beds: 1, baths: 1 })).toBe("addr:fremont|39800 fremont blvd||b1|ba1");
    expect(at({ beds: 1 })).not.toBe(at({ beds: 2 }));
    expect(at({ beds: null, baths: null })).toBe("addr:fremont|39800 fremont blvd||b?|ba?");
    expect(at({ unit: "5", beds: 1 })).toBe(at({ unit: "#5", beds: 2 }));
  });
  it("uses an empty unit for a building with no unit", () => {
    expect(fingerprint(posting({ street: "1 Main St", city: "Fremont" }))).toBe("addr:fremont|1 main st||b2|ba1");
  });
  it("falls back to geo with 4dp rounding when there is no street", () => {
    const p = posting({ location: { lat: 37.548512, lon: -121.988649 } });
    expect(fingerprint(p)).toBe("geo:37.5485,-121.9886|b2|ba1");
    expect(fingerprint(posting({ location: { lat: 37.5485, lon: -121.9886 }, beds: null, baths: null }))).toBe(
      "geo:37.5485,-121.9886|b?|ba?",
    );
  });
  it("falls back to geo when the street has no house number", () => {
    const p = posting({ street: "Main St", city: "Fremont", location: { lat: 37.5, lon: -121.9 } });
    expect(fingerprint(p)).toBe("geo:37.5000,-121.9000|b2|ba1");
  });
  it("is null with no street and no location", () => {
    expect(fingerprint(posting())).toBeNull();
  });
});
