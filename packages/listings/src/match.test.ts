import { describe, expect, it } from "vitest";
import type { NormalizedPosting } from "@house/contracts";
import { hammingDistance, matchScore, SAME_UNIT_THRESHOLD, type UnitCandidate } from "./match";

const P0 = { lat: 37.5485, lon: -121.9886 };
/** Offset north by `m` metres. */
const north = (m: number) => ({ lat: P0.lat + m / 111195, lon: P0.lon });

const posting = (over: Partial<NormalizedPosting> = {}): NormalizedPosting => ({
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

const cand = (over: Partial<UnitCandidate> = {}): UnitCandidate => ({
  id: "u1",
  lat: north(40).lat,
  lon: north(40).lon,
  beds: 1,
  baths: 1,
  priceCents: 309000, // 3% different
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
  it("is above threshold for a nearby, same beds/baths, similar-price candidate", () => {
    expect(matchScore(posting(), null, cand())).toBeGreaterThanOrEqual(SAME_UNIT_THRESHOLD);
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
  it("an unknown street on either side does not affect the score", () => {
    const base = matchScore(posting(), null, cand());
    expect(matchScore(posting({ street: "123 Main St" }), null, cand())).toBe(base);
    expect(matchScore(posting(), null, cand({ street: "123 Main St" }))).toBe(base);
  });
  it("different known units on the same street are different apartments", () => {
    const p = posting({ street: "123 Main St", unit: "4" });
    expect(matchScore(p, null, cand({ street: "123 Main St", unit: "Apt 7" }))).toBeLessThanOrEqual(0.3);
    expect(matchScore(p, null, cand({ street: "123 Main St", unit: "#4" }))).toBeGreaterThanOrEqual(
      SAME_UNIT_THRESHOLD,
    );
    expect(matchScore(p, null, cand({ street: "123 Main St" }))).toBeGreaterThanOrEqual(SAME_UNIT_THRESHOLD);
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
