import { describe, expect, it } from "vitest";
import { bedsBathsFromTitle, parseCount, parsePrice } from "./parse";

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

describe("bedsBathsFromTitle (AGE-23: real titles)", () => {
  it.each([
    ["Rare Find! 1 BR Comfort Near Trails & Shopping - Act Fast!", 1, null],
    ["Above & Beyond! 2 BR w/ Quartz Counters + In-Unit Laundry", 2, null],
    ["Must-See 2 BR Close to Top Schools & Vibrant Downtown", 2, null],
    ["Owner's unit(!) in 4 unit Mid-Century bldg. 2 BR. EV parking included.", 2, null],
    ["2 bdrm 1ba Beautiful Apartment Available Lake Merritt Glen View", 2, 1],
    ["Nice 2 bedrooms and 1 bathroom apartment closed to Lake Merritt", 2, 1],
    ["2 Bedroom 1.5 Bath Castro Valley Townhouse", 2, 1.5],
    ["Large 1Bed/1Bath Upstsirs Downstairs ADU Apt", 1, 1],
    ["Braddock court 1bd 1bth", 1, 1],
    ["1BD 1BA, 7 Card System Laundry Facilities, Microwave", 1, 1],
    ["2bd 1ba, Children's play area, Gated community", 2, 1],
    ["2/BD 1/BA, Flexible lease terms, 24-hour online rent payment", 2, 1],
    ["Emergency maintenance, 2/bd, In Hayward", 2, null],
    ["1B/1B, Washer Dryer Included, Walk In Closets", 1, 1],
    ["Classic 2x1 w/parking. Laundry rooms on-site. Mid Jan move in!", 2, 1],
    ["Your New Beginning Starts in This 1x1!", 1, 1],
    ["✨ Your Next Home Sweet Home – 1 Bed / 1 Bath!", 1, 1],
    ["🔥 Don't Miss Out! Beautiful 1-Bedroom – Schedule Your Tour!", 1, null],
    ["New 1-bed, 1-bath small home in South San Jose, all utilities included", 1, 1],
    ["One Bedroom Apartment In Willow Glen", 1, null],
    ["Fully Furnished Studio", 0, null],
    ["STUDIO FOR RENT", 0, null],
    ["Available Now! Studio Bedroom Apartments at The Uptown! Apt 307", 0, null],
    ["ESTUDIO DE RENTA", 0, null],
    ["3 bd house near BART", 3, null],
    ["2 bed 1 bath condo", 2, 1],
  ])("%s", (title, beds, baths) => {
    expect(bedsBathsFromTitle(title)).toEqual({ beds, baths });
  });
  it.each([
    "One Two and Three Bedrooms with Washer Dryer and Modern Finishes",
    "1 & 2 BR apartments available",
    "1-2 bedroom units",
    "Studio, 1 and 2 BR",
    "Mobile Home/RV Space (Castro Valley )",
    "Stunning Condo in Woodland Creek with beautiful views near Stanford",
    "9613",
    "Apt 145 move in now",
  ])("knows nothing from %s", (title) => {
    expect(bedsBathsFromTitle(title).beds).toBeNull();
  });
});
