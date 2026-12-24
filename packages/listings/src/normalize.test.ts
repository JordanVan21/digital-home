import { describe, expect, it } from "vitest";
import type { RawListing } from "@house/contracts";
import { normalizeCity, normalizeRaw, splitUnit } from "./normalize";

const raw = (over: Partial<RawListing> = {}): RawListing => ({
  source: "craigslist",
  sourceListingId: "1",
  url: "https://sfbay.craigslist.org/eby/apa/d/1.html",
  title: "Nice place",
  photos: [],
  ...over,
});

describe("normalizeRaw", () => {
  it("flags missing location and beds", () => {
    const n = normalizeRaw(raw({ priceText: "$2,500" }));
    expect(n.flags).toContain("location_unknown");
    expect(n.flags).toContain("beds_unknown");
    expect(n.flags).toContain("baths_unknown");
    expect(n.location).toBeNull();
    expect(n.priceCents).toBe(250000);
  });
  it("takes beds/baths from the title only when the listing has none (AGE-23)", () => {
    expect(normalizeRaw(raw({ title: "Above & Beyond! 2 BR w/ Quartz Counters" }))).toMatchObject({ beds: 2, baths: null });
    expect(normalizeRaw(raw({ title: "2 Bedroom 1.5 Bath Townhouse" })).flags).not.toContain("beds_unknown");
    expect(normalizeRaw(raw({ title: "ESTUDIO DE RENTA", baths: 1 }))).toMatchObject({ beds: 0, baths: 1 });
    // Structured data wins over the title.
    expect(normalizeRaw(raw({ title: "Spacious 2 BR", beds: 1, baths: 1 }))).toMatchObject({ beds: 1, baths: 1 });
  });
  it("keeps a complete listing flag-free", () => {
    const n = normalizeRaw(
      raw({
        priceText: "$2,500/mo",
        beds: "2 bd",
        baths: 1,
        sqft: "850",
        lat: 37.55,
        lon: -121.98,
        address: { street: "1 Main St", city: "Fremont", region: "CA", postal: "94538" },
      }),
    );
    expect(n.flags).toEqual([]);
    expect(n.beds).toBe(2);
    expect(n.sqft).toBe(850);
    expect(n.location).toEqual({ lat: 37.55, lon: -121.98 });
  });
  it("carries price flags and treats null island/out-of-range as unknown location", () => {
    expect(normalizeRaw(raw({ priceText: "$700/wk" })).flags).toContain("not_monthly");
    expect(normalizeRaw(raw({ lat: 0, lon: 0 })).location).toBeNull();
    expect(normalizeRaw(raw({ lat: 95, lon: 10 })).location).toBeNull();
    expect(normalizeRaw(raw({ lat: 37, lon: null })).flags).toContain("location_unknown");
  });
  it("splits a unit out of the street when unit is missing", () => {
    const n = normalizeRaw(raw({ address: { street: "1234 N. First Street, Apt 5" } }));
    expect(n.street).toBe("1234 N. First Street");
    expect(n.unit).toBe("5");
  });
  it("keeps an explicit unit and handles null address", () => {
    expect(normalizeRaw(raw({ address: { street: "1 Main St", unit: "7B" } })).unit).toBe("7B");
    const n = normalizeRaw(raw({ address: null }));
    expect(n.street).toBeNull();
    expect(n.unit).toBeNull();
  });
});

describe("description (AGE-50)", () => {
  it("keeps the ad text collapsed and capped, and leaves it out when there is none", () => {
    expect(normalizeRaw(raw({ description: "  Bright\n\n unit " })).description).toBe("Bright unit");
    expect([...normalizeRaw(raw({ description: "x".repeat(4100) })).description!]).toHaveLength(4000);
    expect(normalizeRaw(raw()).description).toBeUndefined();
    expect(normalizeRaw(raw({ description: "  " })).description).toBeUndefined();
  });
});

describe("titleDerived (AGE-24)", () => {
  it("names the counts read from the title, not from structured data", () => {
    const t = normalizeRaw(raw({ title: "Sunny 2 BR 1 BA", beds: null, baths: 3 }));
    expect(t).toMatchObject({ beds: 2, baths: 3, titleDerived: ["beds"] });
    expect(normalizeRaw(raw({ title: "x", beds: 1, baths: 1 })).titleDerived).toBeUndefined();
    expect(normalizeRaw(raw({ title: "2 BR 1 BA", beds: null, baths: null })).titleDerived).toEqual(["beds", "baths"]);
  });
});

describe("splitUnit", () => {
  it.each([
    ["1 Main St Apt 5", "1 Main St", "5"],
    ["1 Main St, Unit 5", "1 Main St", "5"],
    ["1 Main St #5", "1 Main St", "5"],
    ["1 Main St Ste 5", "1 Main St", "5"],
    ["1 Main St Apt #12B", "1 Main St", "12B"],
  ])("%s", (input, street, unit) => {
    expect(splitUnit(input)).toEqual({ street, unit });
  });
  it("leaves a plain street alone", () => {
    expect(splitUnit("1 Main St")).toEqual({ street: "1 Main St", unit: null });
  });
});

describe("normalizeCity (AGE-26)", () => {
  it("title-cases one-case names and drops accents", () => {
    expect(normalizeCity("SAN JOSE")).toBe("San Jose");
    expect(normalizeCity("  san   josé ")).toBe("San Jose");
    expect(normalizeCity("San José")).toBe("San Jose");
    expect(normalizeCity("south san francisco")).toBe("South San Francisco");
  });

  it("keeps deliberate mixed case and gives null for nothing", () => {
    expect(normalizeCity("McKinleyville")).toBe("McKinleyville");
    expect(normalizeCity("  ")).toBeNull();
    expect(normalizeCity(null)).toBeNull();
  });

  it("is applied to a posting's city", () => {
    expect(normalizeRaw(raw({ address: { city: "San José" } })).city).toBe("San Jose");
  });
});

describe("normalizeRaw counts (AGE-26)", () => {
  it("keeps half baths and a studio's 0 bedrooms, unflagged", () => {
    const n = normalizeRaw(raw({ beds: 0, baths: 1.5 }));
    expect(n).toMatchObject({ beds: 0, baths: 1.5 });
    expect(n.flags).not.toContain("beds_unknown");
    expect(n.flags).not.toContain("baths_unknown");
    expect(normalizeRaw(raw({ beds: "0", baths: "2.5" }))).toMatchObject({ beds: 0, baths: 2.5 });
  });
});
