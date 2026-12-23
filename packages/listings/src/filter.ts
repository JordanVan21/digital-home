import type { LatLon, NormalizedPosting, SearchCriteria } from "@house/contracts";

const EARTH_RADIUS_MILES = 3958.8;
const rad = (d: number) => (d * Math.PI) / 180;

/** Great-circle distance in miles. */
export function haversineMiles(a: LatLon, b: LatLon): number {
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_MILES * Math.asin(Math.min(1, Math.sqrt(h)));
}

export type FilterReason = "over_budget" | "outside_radius" | "too_few_beds" | "too_few_baths";

/**
 * Apply search criteria. Unknown values (price, location, beds, baths) never reject:
 * a listing missing data is kept and flagged elsewhere.
 */
export function evaluateCriteria(
  p: NormalizedPosting,
  c: SearchCriteria,
): { keep: boolean; reason?: FilterReason; distanceMiles: number | null } {
  const distanceMiles = p.location ? haversineMiles(c.center, p.location) : null;
  const reject = (reason: FilterReason) => ({ keep: false, reason, distanceMiles });

  if (p.priceCents !== null && p.priceCents > c.maxRentCents) return reject("over_budget");
  if (distanceMiles !== null && distanceMiles > c.radiusMiles) return reject("outside_radius");
  if (c.minBeds !== undefined && p.beds !== null && p.beds < c.minBeds) return reject("too_few_beds");
  if (c.minBaths !== undefined && p.baths !== null && p.baths < c.minBaths) return reject("too_few_baths");
  return { keep: true, distanceMiles };
}
