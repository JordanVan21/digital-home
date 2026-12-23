import type { NormalizedPosting } from "@house/contracts";
import { haversineMiles } from "./filter";
import { hasHouseNumber, normalizeStreet, normalizeUnit, STREET_SUFFIXES } from "./fingerprint";

export const SAME_UNIT_THRESHOLD = 0.75;
/** Photos this close (bits of 64) are the same picture; it is where the photo term reaches 1. */
export const PHOTO_MATCH_MAX_HAMMING = 10;
/** Most a pair scores without the same street or a matching photo: below the threshold. */
const NO_EVIDENCE_CAP = 0.5;

export type UnitCandidate = {
  id: string;
  lat: number | null;
  lon: number | null;
  beds: number | null;
  baths: number | null;
  priceCents: number | null;
  /** Floor area; a known size more than 10% off means a different floor plan. */
  sqft: number | null;
  photoHash: bigint | null;
  /** Street line and unit as stored on the unit (unit already split off the street). */
  street: string | null;
  unit: string | null;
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

/** Both sizes known and more than 10% apart, relative to the larger. */
function sizesDiffer(a: number | null, b: number | null): boolean {
  if (a === null || b === null || Math.max(a, b) <= 0) return false;
  return Math.abs(a - b) / Math.max(a, b) > 0.1;
}

/**
 * Whether two canonical (`normalizeStreet`) street lines name the same street: equal, or
 * equal once the longer one's trailing suffix is dropped ("42000 osgood" vs "42000 osgood rd").
 * Ads often leave the suffix off. Only the scorer is this lenient; the fingerprint is not.
 */
export function sameStreet(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  const words = long.split(" ");
  const last = words.pop()!;
  // The rest must still name a street, not just a house number.
  return STREET_SUFFIXES.has(last) && words.join(" ") === short && /[a-z]/.test(short);
}

/**
 * Likelihood (0..1) that a posting is the same apartment as a known unit.
 *
 * Without photos: 0.6 * distance + 0.4 * price.
 *   distance: 1 at <= 50 m, falling linearly to 0 at 200 m (unknown: 0.5)
 *   price:    1 at <= 5% apart, falling linearly to 0 at 15% (unknown: 0.5)
 * With both photo hashes: the larger of that and 0.35 * (that) + 0.65 * photo, so a matching
 * photo lifts the score but a different one never lowers it (AGE-35: a repost often leads
 * with another shot).
 *   photo: 1 at Hamming <= 10, falling linearly to 0 at 24
 * Without positive identity evidence the result is capped at 0.5, below the threshold,
 * however close the pin and price (AGE-23). Evidence is either
 *   - both streets known with a house number and the same; where neither side has a unit
 *     number and beds are unknown on a side, also a photo match or known sizes within 10%
 *     (a complex at one address has many plans), or
 *   - photos within Hamming 10 together with equal known beds or known sizes within 10%
 *     (a building photo is often shared by every floor plan).
 * A street without a house number counts as unknown.
 * Address evidence with both prices known and within 10% (relative to the larger) scores at
 * least the threshold, whatever the pins and photos (AGE-35).
 * Known, differing beds, baths, streets or units cap the result at 0.3 whatever else agrees,
 * as do known sizes more than 10% apart (relative to the larger): different floor plans in
 * one building often share a building photo, a pin and a near price (AGE-22).
 * Streets and units are compared in canonical form, so "N First Street" matches "north 1st st",
 * and a missing suffix is not a difference ("Osgood" matches "Osgood Rd"; see `sameStreet`).
 * Unknown beds or baths on either side are compatible with any value.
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
  const hamming =
    photoHash !== null && c.photoHash !== null ? hammingDistance(photoHash, c.photoHash) : null;
  // Photos are positive evidence only (AGE-35): a landlord reposting one apartment leads
  // with a different shot each time, so a mismatch never scores below photos unknown.
  if (hamming !== null) {
    const photo = clamp01((24 - hamming) / 14);
    score = Math.max(score, 0.35 * score + 0.65 * photo);
  }

  // A street without a house number ("buena vista", "68th Ave") names no one building:
  // it counts as unknown, neither evidence nor a difference.
  const street = (s: string | null) => {
    const n = s ? normalizeStreet(s) : "";
    return n && hasHouseNumber(n) ? n : null;
  };
  const unit = (u: string | null) => (u ? normalizeUnit(u) || null : null);
  const ps = street(p.street);
  const cs = street(c.street);
  // Positive identity evidence (AGE-23): the same street, or a matching photo. A pin and a
  // price alone prove nothing: ads without an address share a city-level pin.
  const sameAddress = ps !== null && cs !== null && sameStreet(ps, cs);
  // A photo alone may be the building shot a landlord uses for every plan, so without the
  // same street it also needs the same known size: equal beds, or sizes within 10%.
  const sameSize =
    (p.beds !== null && c.beds !== null && p.beds === c.beds) ||
    (p.sqft !== null && c.sqft !== null && !sizesDiffer(p.sqft, c.sqft));
  const samePhoto = hamming !== null && hamming <= PHOTO_MATCH_MAX_HAMMING && sameSize;
  // One address without unit numbers may be a complex with many plans: if either side's
  // beds are unknown, the street alone cannot pick the plan; it needs a photo or a size.
  const photoMatch = hamming !== null && hamming <= PHOTO_MATCH_MAX_HAMMING;
  const knownSizesClose = p.sqft !== null && c.sqft !== null && !sizesDiffer(p.sqft, c.sqft);
  const planUnsure =
    unit(p.unit) === null && unit(c.unit) === null && (p.beds === null || c.beds === null);
  const addressProves = sameAddress && (!planUnsure || photoMatch || knownSizesClose);
  if (!addressProves && !samePhoto) score = Math.min(score, NO_EVIDENCE_CAP);
  // The same numbered street, nothing contradicting and a price within 10% is the same
  // apartment (AGE-35), however far apart the two pins (a geocoded address vs the ad's pin).
  // Both prices known and within 10% of the larger (the same test as for sizes).
  const priceWithin10 =
    p.priceCents !== null && c.priceCents !== null && !sizesDiffer(p.priceCents, c.priceCents);
  if (addressProves && priceWithin10) score = Math.max(score, SAME_UNIT_THRESHOLD);
  if (contradicts(p, c)) score = Math.min(score, 0.3);
  return clamp01(score);
}

/**
 * Whether what is known of the posting plainly contradicts the candidate: known, different
 * beds, baths, units, house-numbered streets or sizes (more than 10% apart), the facts that
 * cap matchScore at 0.3. Missing facts never contradict; this is the "different" half of
 * matchScore, for callers that must not treat "no evidence" as "different" (AGE-24).
 * Photos never contradict (AGE-25): a landlord reposting one plan leads with a different
 * shot each time, so a different picture is no evidence of a different apartment.
 */
export function contradicts(p: NormalizedPosting, c: UnitCandidate): boolean {
  const differs = <T>(a: T | null, b: T | null) => a !== null && b !== null && a !== b;
  const street = (s: string | null) => {
    const n = s ? normalizeStreet(s) : "";
    return n && hasHouseNumber(n) ? n : null;
  };
  const unit = (u: string | null) => (u ? normalizeUnit(u) || null : null);
  const ps = street(p.street);
  const cs = street(c.street);
  if (ps !== null && cs !== null && !sameStreet(ps, cs)) return true;
  return (
    differs(p.beds, c.beds) ||
    differs(p.baths, c.baths) ||
    sizesDiffer(p.sqft, c.sqft) ||
    differs(unit(p.unit), unit(c.unit))
  );
}

/** The candidate scoring highest at or above SAME_UNIT_THRESHOLD (first wins a tie), or null. */
export function bestMatch(
  p: NormalizedPosting,
  photoHash: bigint | null,
  candidates: UnitCandidate[],
): { candidate: UnitCandidate; score: number } | null {
  let best: { candidate: UnitCandidate; score: number } | null = null;
  for (const candidate of candidates) {
    const score = matchScore(p, photoHash, candidate);
    if (score >= SAME_UNIT_THRESHOLD && score > (best?.score ?? -1)) best = { candidate, score };
  }
  return best;
}
