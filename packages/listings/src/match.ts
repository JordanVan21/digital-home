import type { NormalizedPosting } from "@house/contracts";
import { haversineMiles } from "./filter";

export const SAME_UNIT_THRESHOLD = 0.75;

export type UnitCandidate = {
  id: string;
  lat: number | null;
  lon: number | null;
  beds: number | null;
  baths: number | null;
  priceCents: number | null;
  photoHash: bigint | null;
};

const METERS_PER_MILE = 1609.344;
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

export function hammingDistance(a: bigint, b: bigint): number {
  let x = BigInt.asUintN(64, a ^ b);
  let n = 0;
  while (x > 0n) {
    n += Number(x & 1n);
    x >>= 1n;
  }
  return n;
}

/**
 * Likelihood (0..1) that a posting is the same apartment as a known unit.
 *
 * Without photos: 0.6 * distance + 0.4 * price.
 *   distance: 1 at <= 50 m, falling linearly to 0 at 200 m (unknown: 0.5)
 *   price:    1 at <= 5% apart, falling linearly to 0 at 15% (unknown: 0.5)
 * With both photo hashes: 0.35 * (that) + 0.65 * photo, so photos can override either way.
 *   photo: 1 at Hamming <= 10, falling linearly to 0 at 24 (> 24 is clearly a different unit)
 * Known, differing beds or baths cap the result at 0.3 whatever else agrees.
 */
export function matchScore(p: NormalizedPosting, photoHash: bigint | null, c: UnitCandidate): number {
  const meters =
    p.location && c.lat !== null && c.lon !== null
      ? haversineMiles(p.location, { lat: c.lat, lon: c.lon }) * METERS_PER_MILE
      : null;
  const distance = meters === null ? 0.5 : clamp01((200 - meters) / 150);

  const price =
    p.priceCents !== null && c.priceCents !== null && Math.max(p.priceCents, c.priceCents) > 0
      ? clamp01(
          (0.15 - Math.abs(p.priceCents - c.priceCents) / Math.max(p.priceCents, c.priceCents)) / 0.1,
        )
      : 0.5;

  let score = 0.6 * distance + 0.4 * price;
  if (photoHash !== null && c.photoHash !== null) {
    const photo = clamp01((24 - hammingDistance(photoHash, c.photoHash)) / 14);
    score = 0.35 * score + 0.65 * photo;
  }

  const differs = (a: number | null, b: number | null) => a !== null && b !== null && a !== b;
  if (differs(p.beds, c.beds) || differs(p.baths, c.baths)) score = Math.min(score, 0.3);
  return clamp01(score);
}
