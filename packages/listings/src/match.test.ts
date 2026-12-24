import { describe, expect, it } from "vitest";
import type { NormalizedPosting } from "@house/contracts";
import { bestMatch, contradicts, hammingDistance, matchScore, sameStreet, SAME_UNIT_THRESHOLD, type UnitCandidate } from "./match";

const P0 = { lat: 37.5485, lon: -121.9886 };
/** Offset north by `m` metres. */
const north = (m: number) => ({ lat: P0.lat + m / 111195, lon: P0.lon });

const basePosting = (over: Partial<NormalizedPosting> = {}): NormalizedPosting => ({
  source: "craigslist",
  sourceListingId: "1",
  url: "https://example.com/1",
  title: "x",
  priceCents: 300000,
  beds: 1,
  baths: 1,
  sqft: null,
  street: null,
  unit: null,
  city: null,
  region: null,
  postal: null,
  location: P0,
  photos: [],
  postedAt: null,
  flags: [],
  raw: null,
  ...over,
});

const posting = basePosting;

const cand = (over: Partial<UnitCandidate> = {}): UnitCandidate => ({
  id: "u1",
  lat: north(40).lat,
  lon: north(40).lon,
  beds: 1,
  baths: 1,
  priceCents: 309000, // 3% different
  sqft: null,
  photoHash: null,
  street: null,
  unit: null,
  ...over,
});

const H = 0xffffffffffffffffn;
const flip = (h: bigint, bits: number) => h ^ ((1n << BigInt(bits)) - 1n);

describe("hammingDistance", () => {
  it("counts differing bits", () => {
    expect(hammingDistance(0n, 0n)).toBe(0);
    expect(hammingDistance(0b1011n, 0b0001n)).toBe(2);
    expect(hammingDistance(H, 0n)).toBe(64);
  });
  it("treats signed (Postgres bigint) hashes as 64-bit patterns", () => {
    expect(hammingDistance(-1n, 0n)).toBe(64);
    expect(hammingDistance(-5n, 3n)).toBe(Number((BigInt.asUintN(64, -5n) ^ 3n).toString(2).replace(/0/g, "").length));
    expect(hammingDistance(-5n, -5n)).toBe(0);
    expect(hammingDistance(-1n, H)).toBe(0);
  });
});

describe("matchScore", () => {
  it("is above threshold for a nearby, same beds/baths, similar-price candidate on the same street", () => {
    const street = "123 Main St";
    expect(matchScore(posting({ street }), null, cand({ street }))).toBeGreaterThanOrEqual(SAME_UNIT_THRESHOLD);
  });
  it("pin and price alone are no proof: without the same street or a matching photo it stays below (AGE-23)", () => {
    const here = { lat: P0.lat, lon: P0.lon, priceCents: 300000 };
    expect(matchScore(posting(), null, cand(here))).toBeLessThanOrEqual(0.5);
    expect(matchScore(posting({ street: "123 Main St" }), null, cand(here))).toBeLessThanOrEqual(0.5);
    // A photo that is similar but not a match (Hamming 11..) is no proof either.
    expect(matchScore(posting(), H, cand({ ...here, photoHash: flip(H, 11) }))).toBeLessThanOrEqual(0.5);
    expect(matchScore(posting(), H, cand({ ...here, photoHash: flip(H, 10) }))).toBeGreaterThanOrEqual(SAME_UNIT_THRESHOLD);
  });
  it("the real bad pairs from the AGE-22 dry runs stay apart (AGE-23)", () => {
    const pin = { lat: P0.lat, lon: P0.lon };
    // San Bruno: "ESTUDIO DE RENTA" (no street, no photo) vs "SENIORS 55+" at 1101 National Ave.
    expect(
      matchScore(
        posting({ beds: 1, baths: null, sqft: 632, priceCents: 247500, street: "1101 National Avenue" }),
        0x1234n,
        cand({ ...pin, beds: null, baths: 1, sqft: null, priceCents: 230000, photoHash: null }),
      ),
    ).toBeLessThan(SAME_UNIT_THRESHOLD);
    // Oakland: 2 BR ads at a shared pin vs "Studio - up to $3000 Incentive" on brooklyn basin way, no photos.
    expect(
      matchScore(
        posting({ beds: null, baths: 1, sqft: 559, priceCents: 253300, street: "brooklyn basin way" }),
        null,
        cand({ ...pin, beds: 2, baths: 1, sqft: 600, priceCents: 270000 }),
      ),
    ).toBeLessThan(SAME_UNIT_THRESHOLD);
    // Hayward: 605 Orchard Ave gated complex vs a street-less "Classic 2x1"; different photos.
    expect(
      matchScore(
        posting({ beds: 2, baths: 1, sqft: 850, priceCents: 270000 }),
        H,
        cand({ ...pin, beds: 2, baths: 1, sqft: 900, priceCents: 277900, street: "605 Orchard Avenue", photoHash: flip(H, 30) }),
      ),
    ).toBeLessThan(SAME_UNIT_THRESHOLD);
    // Fremont: "Helping You Fill Your Rental Vacancies" (no price) vs an ad on "barton", no photo on one side.
    expect(
      matchScore(
        posting({ beds: 1, baths: 1, sqft: 730, priceCents: 130000, street: "barton" }),
        null,
        cand({ ...pin, beds: null, baths: 1, priceCents: null, photoHash: H }),
      ),
    ).toBeLessThan(SAME_UNIT_THRESHOLD);
  });
  it("a genuine same-street repost still merges without photos", () => {
    expect(
      matchScore(
        posting({ beds: 1, baths: null, street: "39438 Stratton Common", priceCents: 225000, sqft: 585 }),
        null,
        cand({ lat: P0.lat, lon: P0.lon, beds: 1, baths: 1, street: "39438 Stratton Common", priceCents: 225000, sqft: 585 }),
      ),
    ).toBeGreaterThanOrEqual(SAME_UNIT_THRESHOLD);
  });
  it("is below threshold when bedrooms differ, whatever else agrees", () => {
    expect(matchScore(posting({ beds: 2 }), null, cand())).toBeLessThan(SAME_UNIT_THRESHOLD);
    expect(matchScore(posting({ beds: 2 }), H, cand({ photoHash: H }))).toBeLessThanOrEqual(0.3);
    expect(matchScore(posting({ baths: 2 }), null, cand())).toBeLessThanOrEqual(0.3);
  });
  it("a near-identical photo hash lifts a 150 m candidate above threshold", () => {
    const c = cand({ lat: north(150).lat, lon: north(150).lon });
    expect(matchScore(posting(), null, c)).toBeLessThan(SAME_UNIT_THRESHOLD);
    expect(matchScore(posting(), H, { ...c, photoHash: flip(H, 8) })).toBeGreaterThan(SAME_UNIT_THRESHOLD);
  });
  it("a clearly different photo hash drops a close candidate below threshold", () => {
    expect(matchScore(posting(), H, cand({ photoHash: flip(H, 30) }))).toBeLessThan(SAME_UNIT_THRESHOLD);
  });
  it("is low when far apart or price differs a lot", () => {
    expect(matchScore(posting(), null, cand({ lat: north(500).lat, lon: north(500).lon }))).toBeLessThan(
      SAME_UNIT_THRESHOLD,
    );
    expect(matchScore(posting(), null, cand({ priceCents: 450000 }))).toBeLessThan(SAME_UNIT_THRESHOLD);
  });
  it("different known streets at the same pin are different apartments", () => {
    const c = cand({ street: "200 Oak Ave", lat: P0.lat, lon: P0.lon, priceCents: 300000 });
    expect(matchScore(posting({ street: "123 Main St" }), null, c)).toBeLessThanOrEqual(0.3);
    expect(matchScore(posting({ street: "123 Main St" }), H, { ...c, photoHash: H })).toBeLessThan(
      SAME_UNIT_THRESHOLD,
    );
  });
  it("the same street spelled differently still matches", () => {
    expect(
      matchScore(posting({ street: "123 N First Street" }), null, cand({ street: "123 north 1st st." })),
    ).toBeGreaterThanOrEqual(SAME_UNIT_THRESHOLD);
  });
  it("an unknown street on either side does not affect a photo-confirmed score", () => {
    const base = matchScore(posting(), H, cand({ photoHash: H }));
    expect(base).toBeGreaterThanOrEqual(SAME_UNIT_THRESHOLD);
    expect(matchScore(posting({ street: "123 Main St" }), H, cand({ photoHash: H }))).toBe(base);
    expect(matchScore(posting(), H, cand({ street: "123 Main St", photoHash: H }))).toBe(base);
  });
  it("different known units on the same street are different apartments", () => {
    const p = posting({ street: "123 Main St", unit: "4" });
    expect(matchScore(p, null, cand({ street: "123 Main St", unit: "Apt 7" }))).toBeLessThanOrEqual(0.3);
    expect(matchScore(p, null, cand({ street: "123 Main St", unit: "#4" }))).toBeGreaterThanOrEqual(
      SAME_UNIT_THRESHOLD,
    );
    expect(matchScore(p, null, cand({ street: "123 Main St" }))).toBeGreaterThanOrEqual(SAME_UNIT_THRESHOLD);
  });
  it("a repost missing beds or baths at the same street, pin, price and photo is the same apartment (AGE-22)", () => {
    const street = "39438 Stratton Common";
    const posting = (over: Partial<NormalizedPosting> = {}) => basePosting({ street, ...over });
    const here = { lat: north(20).lat, lon: north(20).lon, priceCents: 300000, photoHash: H, street };
    expect(matchScore(posting({ beds: null }), H, cand(here))).toBeGreaterThanOrEqual(SAME_UNIT_THRESHOLD);
    expect(matchScore(posting({ baths: null }), H, cand(here))).toBeGreaterThanOrEqual(SAME_UNIT_THRESHOLD);
    expect(matchScore(posting(), H, cand({ ...here, beds: null }))).toBeGreaterThanOrEqual(SAME_UNIT_THRESHOLD);
    // beds known only on one side, baths only on the other
    expect(matchScore(posting({ beds: null, baths: 1 }), H, cand({ ...here, beds: 0, baths: null }))).toBeGreaterThanOrEqual(
      SAME_UNIT_THRESHOLD,
    );
  });
  it("a different floor plan sharing the building photo stays separate (AGE-22)", () => {
    const here = { lat: north(20).lat, lon: north(20).lon, priceCents: 300000, photoHash: H };
    expect(matchScore(posting({ beds: 2 }), H, cand(here))).toBeLessThan(SAME_UNIT_THRESHOLD);
    expect(matchScore(posting({ baths: 2 }), H, cand({ ...here, beds: null }))).toBeLessThan(SAME_UNIT_THRESHOLD);
  });
  it("a street missing its suffix is the same street (AGE-22)", () => {
    const at = { lat: P0.lat, lon: P0.lon, priceCents: 300000 };
    expect(matchScore(posting({ street: "42000 Osgood" }), null, cand({ ...at, street: "42000 Osgood Rd" }))).toBeGreaterThanOrEqual(
      SAME_UNIT_THRESHOLD,
    );
    expect(matchScore(posting({ street: "694 S 2nd Street" }), null, cand({ ...at, street: "694 s 2nd" }))).toBeGreaterThanOrEqual(
      SAME_UNIT_THRESHOLD,
    );
    // A different suffix is still a different street.
    expect(matchScore(posting({ street: "123 Main St" }), null, cand({ ...at, street: "123 Main Ave" }))).toBeLessThanOrEqual(0.3);
  });
  it("different known floor-plan sizes (> 10% apart) never merge (AGE-22 dry run)", () => {
    const here = { lat: north(20).lat, lon: north(20).lon, photoHash: H };
    // 231 Grant Ave, Palo Alto: ?bd/1ba 377 sqft $2532 vs 1bd/1ba 537 sqft $2707
    expect(
      matchScore(posting({ beds: 1, baths: 1, sqft: 537, priceCents: 270700 }), H, cand({ ...here, beds: null, sqft: 377, priceCents: 253200 })),
    ).toBeLessThan(SAME_UNIT_THRESHOLD);
    // 2880 Alum Rock Ave, San Jose: ?bd/1ba 423 sqft $2040 vs 1bd/1ba 563 sqft $2178
    expect(
      matchScore(posting({ beds: 1, baths: 1, sqft: 563, priceCents: 217800 }), H, cand({ ...here, beds: null, sqft: 423, priceCents: 204000 })),
    ).toBeLessThan(SAME_UNIT_THRESHOLD);
    // 6th Ave, Oakland: 2bd/1ba 1350 sqft $2800 vs 2bd/1ba 600 sqft $2700
    expect(
      matchScore(posting({ beds: 2, baths: 1, sqft: 600, priceCents: 270000 }), H, cand({ ...here, beds: 2, sqft: 1350, priceCents: 280000 })),
    ).toBeLessThanOrEqual(0.3);
  });
  it("sqft unknown on one side, or within 10%, still merges", () => {
    const here = { lat: north(20).lat, lon: north(20).lon, priceCents: 300000, photoHash: H };
    expect(matchScore(posting({ sqft: 450 }), H, cand({ ...here, sqft: null }))).toBeGreaterThanOrEqual(SAME_UNIT_THRESHOLD);
    expect(matchScore(posting({ sqft: null }), H, cand({ ...here, sqft: 450 }))).toBeGreaterThanOrEqual(SAME_UNIT_THRESHOLD);
    expect(matchScore(posting({ sqft: 900 }), H, cand({ ...here, sqft: 850 }))).toBeGreaterThanOrEqual(SAME_UNIT_THRESHOLD);
    expect(matchScore(posting({ sqft: 1000 }), H, cand({ ...here, sqft: 900 }))).toBeGreaterThanOrEqual(SAME_UNIT_THRESHOLD); // exactly 10%
    expect(matchScore(posting({ sqft: 1000 }), H, cand({ ...here, sqft: 899 }))).toBeLessThanOrEqual(0.3);
  });
  it("a photo-only match also needs equal known beds or close known sizes (AGE-23)", () => {
    const pin = { lat: P0.lat, lon: P0.lon };
    // Walnut Creek: "Rare Find! 1 BR" vs "Above & Beyond! 2 BR" share the building photo.
    const oneBr = cand({ ...pin, beds: 1, baths: 1, sqft: 720, priceCents: 235500, photoHash: H });
    expect(matchScore(posting({ beds: 2, baths: null, priceCents: 248000 }), H, oneBr)).toBeLessThanOrEqual(0.3);
    // Before the title was read, its beds were unknown: still not enough.
    expect(matchScore(posting({ beds: null, baths: null, priceCents: 248000 }), H, oneBr)).toBeLessThanOrEqual(0.5);
    // Equal known beds, or known sizes within 10%, make a photo match count.
    expect(matchScore(posting({ beds: 1, baths: 1, priceCents: 235500 }), H, oneBr)).toBeGreaterThanOrEqual(SAME_UNIT_THRESHOLD);
    expect(
      matchScore(posting({ beds: null, baths: 1, sqft: 700, priceCents: 235500 }), H, oneBr),
    ).toBeGreaterThanOrEqual(SAME_UNIT_THRESHOLD);
    // The same street needs neither.
    const street = "1 Oak St";
    expect(
      matchScore(posting({ beds: null, street, priceCents: 235500 }), H, { ...oneBr, street }),
    ).toBeGreaterThanOrEqual(SAME_UNIT_THRESHOLD);
  });
  it("a genuine street-less repost with the same photo and beds merges", () => {
    // "Fully Furnished Studio" posted again and again at a city pin.
    expect(
      matchScore(
        posting({ beds: 0, baths: 1, priceCents: 261000 }),
        H,
        cand({ lat: P0.lat, lon: P0.lon, beds: 0, baths: null, priceCents: 261000, photoHash: flip(H, 2) }),
      ),
    ).toBeGreaterThanOrEqual(SAME_UNIT_THRESHOLD);
  });
  it("a street without a house number is no evidence (review fix)", () => {
    const pin = { lat: P0.lat, lon: P0.lon, priceCents: 300000 };
    for (const street of ["West Mac.Arthur Blvd", "buena vista", "E19th St", "68th Avenue"])
      expect(matchScore(posting({ street }), null, cand({ ...pin, street }))).toBeLessThanOrEqual(0.5);
    // ... nor a difference: unknown, like no street at all.
    expect(matchScore(posting({ street: "Main St" }), H, cand({ ...pin, street: "Oak Ave", photoHash: H }))).toBeGreaterThanOrEqual(
      SAME_UNIT_THRESHOLD,
    );
    expect(matchScore(posting({ street: "100 Main St" }), null, cand({ ...pin, street: "100 Main St" }))).toBeGreaterThanOrEqual(
      SAME_UNIT_THRESHOLD,
    );
  });
  it("at a shared street without unit numbers, unknown beds need a photo or size match (review fix)", () => {
    // 1520 Branham Ln: one complex, many plans, no unit numbers.
    const street = "1520 Branham Ln";
    const at = { lat: P0.lat, lon: P0.lon, street };
    const oneBd = cand({ ...at, id: "1bd", beds: 1, baths: 1, priceCents: 219500, sqft: 650 });
    const twoBd = cand({ ...at, id: "2bd", beds: 2, baths: 1, priceCents: 280000, sqft: 900 });
    const ad = posting({ street, beds: null, baths: null, sqft: null, priceCents: 220000 });
    expect(matchScore(ad, null, oneBd)).toBeLessThanOrEqual(0.5);
    expect(bestMatch(ad, null, [oneBd, twoBd])).toBeNull();
    expect(matchScore(ad, H, { ...oneBd, photoHash: H })).toBeGreaterThanOrEqual(SAME_UNIT_THRESHOLD);
    expect(matchScore({ ...ad, sqft: 640 }, null, oneBd)).toBeGreaterThanOrEqual(SAME_UNIT_THRESHOLD);
    // Known equal beds, or a unit number on a side, need nothing more.
    expect(matchScore({ ...ad, beds: 1 }, null, oneBd)).toBeGreaterThanOrEqual(SAME_UNIT_THRESHOLD);
    expect(matchScore({ ...ad, unit: "12" }, null, { ...oneBd, unit: "12" })).toBeGreaterThanOrEqual(SAME_UNIT_THRESHOLD);
  });
  it("bestMatch picks the highest score at or above threshold, else null", () => {
    const street = "1 Oak St";
    const p = posting({ street });
    const close = cand({ id: "close", lat: P0.lat, lon: P0.lon, priceCents: 300000, street });
    const ok = cand({ id: "ok", lat: north(100).lat, street }); // above threshold, below `close`
    expect(matchScore(p, null, ok)).toBeGreaterThanOrEqual(SAME_UNIT_THRESHOLD);
    const bad = cand({ id: "bad", beds: 3, street });
    expect(bestMatch(p, null, [ok, bad, close])).toEqual({ candidate: close, score: 1 });
    expect(bestMatch(p, null, [bad])).toBeNull();
    expect(bestMatch(p, null, [])).toBeNull();
  });
  it("does not confirm on unknowns alone and stays within 0..1", () => {
    const s = matchScore(posting({ location: null, priceCents: null }), null, cand({ lat: null, lon: null, priceCents: null }));
    expect(s).toBeLessThan(SAME_UNIT_THRESHOLD);
    for (const v of [s, matchScore(posting(), H, cand({ photoHash: H, lat: P0.lat, lon: P0.lon, priceCents: 300000 }))]) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
    }
  });
});

describe("matchScore: a repost leading with another photo (AGE-35)", () => {
  // Live pairs from the 2026-12-23 re-run: the same ad reposted, each time with a different lead photo.
  const pairs: [string, Partial<NormalizedPosting>, Partial<UnitCandidate>, number][] = [
    ["100 Callan St.", { beds: 0, baths: 1, sqft: 480, priceCents: 269500, location: { lat: 37.7255, lon: -122.1557 } },
      { beds: 0, baths: 1, sqft: 480, priceCents: 269500, lat: 37.725529, lon: -122.155676 }, 28],
    ["39867 Fremont Blvd", { sqft: 744, priceCents: 259900, location: { lat: 37.5419605908765, lon: -121.97655069683 } },
      { sqft: 744, priceCents: 259900, lat: 37.541961, lon: -121.976552 }, 42],
    ["321 Oxford Way", { sqft: 550, priceCents: 250000, location: { lat: 37.5285906207278, lon: -122.274360980694 } },
      { sqft: 550, priceCents: 265000, lat: 37.528591, lon: -122.274356 }, 32],
    ["405 Rancho Arroyo Pkwy", { sqft: 630, priceCents: 224500, location: { lat: 37.5801, lon: -121.994 } },
      { sqft: 630, priceCents: 224500, lat: 37.580085, lon: -121.994038 }, 30],
    ["1755 Trinity Ave", { sqft: 625, priceCents: 249800, location: { lat: 37.9010200630364, lon: -122.065343112253 } },
      { sqft: 625, priceCents: 254900, lat: 37.90102, lon: -122.065346 }, 29],
  ];
  it.each(pairs)("%s with photos %i bits apart is the same apartment", (street, p, c, bits) => {
    expect(matchScore(posting({ ...p, street }), H, cand({ ...c, street, photoHash: flip(H, bits) }))).toBeGreaterThanOrEqual(
      SAME_UNIT_THRESHOLD,
    );
  });
  it("the same numbered street, no contradiction and a price within 10% match even with pins 100 m apart", () => {
    const street = "100 Callan St.";
    const far = cand({ street, lat: north(100).lat, lon: north(100).lon, priceCents: 320000, photoHash: flip(H, 40) });
    expect(matchScore(posting({ street }), H, far)).toBeGreaterThanOrEqual(SAME_UNIT_THRESHOLD);
    expect(matchScore(posting({ street }), null, far)).toBeGreaterThanOrEqual(SAME_UNIT_THRESHOLD);
    // More than 10% apart in price: no guaranteed match.
    expect(matchScore(posting({ street }), H, { ...far, priceCents: 340000 })).toBeLessThan(SAME_UNIT_THRESHOLD);
    // An unknown price is not "within 10%".
    expect(matchScore(posting({ street, priceCents: null }), H, far)).toBeLessThan(SAME_UNIT_THRESHOLD);
  });
  it("a contradiction still keeps them apart, whatever the photo", () => {
    // 405 Rancho Arroyo Pkwy: 630 vs 710 sq ft share the building photo (Hamming 0).
    const street = "405 Rancho Arroyo Pkwy";
    const p = posting({ street, sqft: 630, priceCents: 224500 });
    expect(matchScore(p, H, cand({ street, sqft: 710, priceCents: 232500, photoHash: H }))).toBeLessThanOrEqual(0.3);
    expect(matchScore(p, H, cand({ street, beds: 2, priceCents: 232500, photoHash: flip(H, 40) }))).toBeLessThanOrEqual(0.3);
    expect(matchScore({ ...p, unit: "3" }, H, cand({ street, unit: "7", priceCents: 232500 }))).toBeLessThanOrEqual(0.3);
  });
  it("without a shared numbered street, the positive-evidence gate stays", () => {
    // No street: a different photo is no evidence; the same pin and price stay below.
    const here = cand({ lat: P0.lat, lon: P0.lon, priceCents: 300000, photoHash: flip(H, 40) });
    expect(matchScore(posting(), H, here)).toBeLessThanOrEqual(0.5);
    expect(matchScore(posting({ street: "Callan Ave" }), H, { ...here, street: "Callan Ave" })).toBeLessThanOrEqual(0.5);
    // A numbered street on one side only is not a shared street.
    expect(matchScore(posting({ street: "100 Callan St" }), H, here)).toBeLessThanOrEqual(0.5);
  });
  it("a photo mismatch never scores below the same pair with photos unknown", () => {
    const streets = [null, "1 Oak St", "Oak St"];
    const offsets = [0, 60, 120, 180];
    const prices = [300000, 315000, 330000, null];
    for (const ps of streets)
      for (const cs of streets)
        for (const m of offsets)
          for (const price of prices)
            for (const beds of [1, null])
              for (const bits of [0, 8, 12, 20, 30, 64]) {
                const p = posting({ street: ps, beds });
                const c = cand({ street: cs, lat: north(m).lat, lon: north(m).lon, priceCents: price });
                const without = matchScore(p, null, c);
                expect(matchScore(p, H, { ...c, photoHash: flip(H, bits) })).toBeGreaterThanOrEqual(without);
              }
  });
});

describe("sameStreet", () => {
  it("is equal canonical streets, or one with its trailing suffix dropped", () => {
    expect(sameStreet("42000 osgood", "42000 osgood rd")).toBe(true);
    expect(sameStreet("42000 osgood rd", "42000 osgood")).toBe(true);
    expect(sameStreet("694 s 2nd st", "694 s 2nd st")).toBe(true);
    expect(sameStreet("123 main st", "123 main ave")).toBe(false);
    expect(sameStreet("123 main", "123 main oak")).toBe(false);
    expect(sameStreet("123", "123 st")).toBe(false); // a bare number is not a street
  });
});

describe("contradicts (AGE-24)", () => {
  const cand = (over: Partial<UnitCandidate> = {}): UnitCandidate => ({
    id: "c", lat: null, lon: null, beds: null, baths: null, priceCents: null, sqft: null,
    photoHash: null, street: null, unit: null, ...over,
  });
  const post = (over: Partial<NormalizedPosting> = {}) => basePosting(over);
  it("missing facts never contradict", () => {
    expect(contradicts(post({ beds: null, street: null }), cand({ beds: 2, street: "1 Oak St", photoHash: 5n }))).toBe(false);
  });
  it("known differing beds, baths, sizes, units or streets do", () => {
    expect(contradicts(post({ beds: 1 }), cand({ beds: 2 }))).toBe(true);
    expect(contradicts(post({ baths: 1 }), cand({ baths: 2 }))).toBe(true);
    expect(contradicts(post({ sqft: 500 }), cand({ sqft: 900 }))).toBe(true);
    expect(contradicts(post({ unit: "2" }), cand({ unit: "3" }))).toBe(true);
    expect(contradicts(post({ street: "2 Elm St" }), cand({ street: "1 Oak St" }))).toBe(true);
  });
  it("the same street and near sizes do not", () => {
    expect(contradicts(post({ street: "1 Oak", sqft: 880 }), cand({ street: "1 Oak St", sqft: 900 }))).toBe(false);
  });
  it("a different photo is not a contradiction: a repost often leads with another shot (AGE-25)", () => {
    const p = post({ beds: 1, street: "1520 Branham Ln" });
    expect(contradicts(p, cand({ beds: 1, street: "1520 Branham Ln", photoHash: (1n << 40n) - 1n }))).toBe(false);
  });
});
