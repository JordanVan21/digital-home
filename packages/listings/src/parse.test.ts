import { describe, expect, it } from "vitest";
import { parseCount, parsePrice } from "./parse";

describe("parsePrice", () => {
  it("parses plain and monthly prices", () => {
    expect(parsePrice("$2,950")).toEqual({ cents: 295000, flags: [] });
    expect(parsePrice("$2,950/mo")).toEqual({ cents: 295000, flags: [] });
    expect(parsePrice("$2,950 per month")).toEqual({ cents: 295000, flags: [] });
    expect(parsePrice("$2,950 monthly")).toEqual({ cents: 295000, flags: [] });
    expect(parsePrice("$2,950.50")).toEqual({ cents: 295050, flags: [] });
  });
  it("takes the lowest figure of a range or open-ended price", () => {
    expect(parsePrice("$2,400+")).toEqual({ cents: 240000, flags: ["price_from"] });
    expect(parsePrice("$2,400 - $3,100")).toEqual({ cents: 240000, flags: ["price_from"] });
    expect(parsePrice("$3,100 - $2,400/mo")).toEqual({ cents: 240000, flags: ["price_from"] });
  });
  it("rejects non-monthly periods", () => {
    for (const t of ["$700/wk", "$700 / week", "$700 weekly", "$150/night", "$90/day", "$150 nightly"]) {
      expect(parsePrice(t)).toEqual({ cents: null, flags: ["not_monthly"] });
    }
  });
  it("flags unknown and implausible prices", () => {
    expect(parsePrice("Call for pricing")).toEqual({ cents: null, flags: ["price_unknown"] });
    expect(parsePrice(null)).toEqual({ cents: null, flags: ["price_unknown"] });
    expect(parsePrice(undefined)).toEqual({ cents: null, flags: ["price_unknown"] });
    expect(parsePrice("")).toEqual({ cents: null, flags: ["price_unknown"] });
    expect(parsePrice("$50")).toEqual({ cents: null, flags: ["price_unknown"] });
    expect(parsePrice("$99")).toEqual({ cents: null, flags: ["price_unknown"] });
    expect(parsePrice("$50,001")).toEqual({ cents: null, flags: ["price_unknown"] });
    expect(parsePrice("$100")?.cents).toBe(10000);
  });
});

describe("parseCount", () => {
  it("parses numbers and strings", () => {
    expect(parseCount("Studio", "beds")).toBe(0);
    expect(parseCount("studio", "beds")).toBe(0);
    expect(parseCount("2 bd", "beds")).toBe(2);
    expect(parseCount("2br", "beds")).toBe(2);
    expect(parseCount("3 Beds", "beds")).toBe(3);
    expect(parseCount("2", "beds")).toBe(2);
    expect(parseCount("1.5 ba", "baths")).toBe(1.5);
    expect(parseCount(2, "beds")).toBe(2);
    expect(parseCount(0, "beds")).toBe(0);
    expect(parseCount(1.5, "baths")).toBe(1.5);
  });
  it("returns null for the unparseable", () => {
    expect(parseCount("—", "beds")).toBeNull();
    expect(parseCount("", "beds")).toBeNull();
    expect(parseCount(null, "beds")).toBeNull();
    expect(parseCount(undefined, "baths")).toBeNull();
    expect(parseCount(Number.NaN, "beds")).toBeNull();
    expect(parseCount(-1, "beds")).toBeNull();
    expect(parseCount("Studio", "baths")).toBeNull();
  });
});
