import type { LatLon } from "@house/contracts";
import { haversineMiles } from "./filter";
import { hasHouseNumber, normalizeStreet } from "./fingerprint";
import { sameStreet } from "./match";

// Matching our apartment units to Google Places (AGE-47). Pure: the worker makes the Text
// Search call and stores only the place id plus this verdict (Google Maps Platform terms:
// a place id may be kept indefinitely; ratings and photos are fetched on demand, never stored).

/** What matching needs to know about one of our units. */
export type PlaceMatchUnit = {
  street: string | null;
  city: string | null;
  /** State; only California is searched today, so this is informational. */
  region: string | null;
  location: LatLon | null;
  /** Titles of the unit's Zillow / Apartments.com postings (they lead with the building name). */
  titles: string[];
};

/** One Text Search (New) result, already reduced to the field mask we ask for. */
export type PlaceCandidate = {
  id: string;
  displayName: string | null;
  formattedAddress: string | null;
  location: LatLon | null;
  types: string[];
};

export type PlaceNoMatchReason =
  | "no_address" // nothing to search with: no street with a house number, no building name
  | "no_results"
  | "not_residential" // results at the address, none of them housing
  | "address_mismatch" // housing results, none at our address or within 75 m
  | "too_far"; // our address, but more than 1 km from our pin (same address, another town)

export type PlaceVerdict =
  | {
      status: "matched";
      placeId: string;
      displayName: string | null;
      /** Google's address, for match audits only: never stored. */
      formattedAddress: string | null;
      /** address: same house number and street; distance: a building within 75 m. */
      matchedBy: "address" | "distance";
      /** building: an apartment complex (has ratings/photos); address: a bare premise. */
      placeKind: "building" | "address";
      confidence: number;
      /** Metres from our pin to Google's, rounded; null when our unit has no pin. */
      distanceM: number | null;
    }
  | { status: "no_match"; reason: PlaceNoMatchReason };

/** A building within this many metres of our pin matches without an address match. */
export const PLACE_MATCH_MAX_METRES = 75;
/** An address match this far from our pin is the same address in another town. */
export const PLACE_ADDRESS_MAX_METRES = 1000;

/** Place types that are a residential building (these carry ratings and photos). */
const BUILDING_TYPES = new Set(["apartment_complex", "apartment_building", "condominium_complex", "housing_complex"]);
/** Place types that are just an address: residential enough to keep, but no ratings. */
const ADDRESS_TYPES = new Set(["premise", "subpremise", "street_address"]);

const FLOOR_PLAN = /^(?:studio|\d+(?:\.\d+)?\s*(?:beds?|br|bd|baths?|ba)\b.*|(?:one|two|three|four)\s+beds?.*)$/i;
/** Words that mark ad copy, not a building name ("Charming home in Hayward", "Near BART"). */
const AD_COPY = /\b(?:in|near|for|with|br|ba|bd|bed|beds|bedroom|bath|home|house|room|rent|furnished|spacious|charming|bright|rare|available|move)\b/i;

/**
 * The building name a Zillow or Apartments.com title leads with ("Beacon - Studio" -> "Beacon"),
 * or null for a title that is an address, a price or ad copy.
 */
export function buildingNameFromTitle(title: string): string | null {
  const parts = title.split(/\s+[-–—]\s+/).map((s) => s.trim());
  const head = parts[0] ?? "";
  if (!head || FLOOR_PLAN.test(head)) return null;
  if (/^[\d$#(]/.test(head) || /[/$|!(),]/.test(head) || AD_COPY.test(head)) return null;
  if (head.split(/\s+/).length > 5) return null;
  return head;
}

function buildingName(u: PlaceMatchUnit, canonicalStreet: string): string | null {
  for (const t of u.titles) {
    const name = buildingNameFromTitle(t);
    if (!name) continue;
    // "Trinity Way" at 39665 Trinity Way says nothing the street does not.
    const n = normalizeStreet(name);
    if (canonicalStreet.replace(/^\d+[a-z]?\s+/, "") === n) continue;
    if (u.city && n === normalizeStreet(u.city)) continue;
    return name;
  }
  return null;
}

/** Strip a unit designator, keep the street as written ("3510 Beacon Ave Apt 102" -> "3510 Beacon Ave"). */
const streetForQuery = (street: string) =>
  street
    .replace(/[,\s]+(?:(?:apt|apartment|unit|ste|suite)\b\.?\s*#?\s*|#\s*)[A-Za-z0-9-]+\s*$/i, "")
    .replace(/[\s,;:]+$/, "")
    .trim();

/** A canonical street line that names one building: a house number, then a street name. */
const namesBuilding = (canonical: string) => /^\d+[a-z]?\s+\S*[a-z]/.test(canonical);

/**
 * The Text Search query for a unit: "<building name>, <street>, <city>, CA" with the parts we
 * know. Null when there is nothing that names one building: no street with a house number
 * and no building name (a bare "Mission Blvd" would match any business on it).
 */
export function placesQuery(u: PlaceMatchUnit): string | null {
  const street = u.street ? streetForQuery(u.street) : "";
  const canonical = street ? normalizeStreet(street) : "";
  const name = buildingName(u, canonical);
  if (!name && !namesBuilding(canonical)) return null;
  return [name, street || null, u.city, "CA"].filter(Boolean).join(", ");
}

/** The canonical street line of a Google formatted address ("3510 Beacon Ave, Fremont, ..." -> "3510 beacon ave"). */
export function streetLineOfAddress(formatted: string): string {
  const parts = formatted.split(",").map((p) => normalizeStreet(p));
  // "Building 14, 3550 Pacific Ave, Livermore, ...": the numbered street line, not the label.
  return parts.find(namesBuilding) ?? parts[0] ?? "";
}

const metres = (a: LatLon, b: LatLon) => haversineMiles(a, b) * 1609.344;

type Scored = { verdict: Extract<PlaceVerdict, { status: "matched" }>; rank: number };

/**
 * Pick the result that is this unit's building, if any. Accepted, best first:
 *   1. a building (apartment complex etc.) at the same house number and street,
 *   2. a bare premise / street address at the same house number and street,
 *   3. a building within 75 m of our pin (a complex often spans several house numbers).
 * A bare premise at another address is never accepted, however close: that is the house
 * next door. An address match more than 1 km from our pin is the same address in another
 * town ("1154 Holmes Ct" in Livermore for a Pleasanton ad). Results that are not housing at all are never accepted.
 */
export function judgePlaceCandidates(u: PlaceMatchUnit, candidates: readonly PlaceCandidate[]): PlaceVerdict {
  if (candidates.length === 0) return { status: "no_match", reason: "no_results" };
  const ours = u.street ? normalizeStreet(u.street) : "";
  const oursNumbered = namesBuilding(ours);
  let residential = 0;
  let tooFar = 0;
  let best: Scored | null = null;
  for (const c of candidates) {
    const building = c.types.some((t) => BUILDING_TYPES.has(t));
    const address = !building && c.types.some((t) => ADDRESS_TYPES.has(t));
    if (!building && !address) continue;
    residential++;
    const theirs = c.formattedAddress ? streetLineOfAddress(c.formattedAddress) : "";
    const sameAddress = oursNumbered && hasHouseNumber(theirs) && sameStreet(ours, theirs);
    const d0 = u.location && c.location ? metres(u.location, c.location) : null;
    if (sameAddress && d0 !== null && d0 > PLACE_ADDRESS_MAX_METRES) {
      tooFar++;
      continue;
    }
    const d = d0;
    const distanceM = d === null ? null : Math.round(d);
    const base = {
      status: "matched" as const,
      placeId: c.id,
      displayName: c.displayName,
      formattedAddress: c.formattedAddress,
      distanceM,
    };
    let scored: Scored | null = null;
    if (sameAddress)
      scored = building
        ? { verdict: { ...base, matchedBy: "address", placeKind: "building", confidence: 0.95 }, rank: 3 }
        : { verdict: { ...base, matchedBy: "address", placeKind: "address", confidence: 0.9 }, rank: 2 };
    else if (building && d !== null && d <= PLACE_MATCH_MAX_METRES) {
      const confidence = Math.round((0.6 + 0.2 * (1 - d / PLACE_MATCH_MAX_METRES)) * 100) / 100;
      scored = { verdict: { ...base, matchedBy: "distance", placeKind: "building", confidence }, rank: 1 };
    }
    if (scored && (!best || scored.rank > best.rank)) best = scored;
  }
  if (best) return best.verdict;
  if (tooFar > 0) return { status: "no_match", reason: "too_far" };
  return { status: "no_match", reason: residential > 0 ? "address_mismatch" : "not_residential" };
}
