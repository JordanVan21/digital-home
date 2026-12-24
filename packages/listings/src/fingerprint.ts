import type { NormalizedPosting } from "@house/contracts";
import { splitUnit } from "./normalize";

const WORDS: Record<string, string> = {
  north: "n", south: "s", east: "e", west: "w",
  northeast: "ne", northwest: "nw", southeast: "se", southwest: "sw",
  first: "1st", second: "2nd", third: "3rd", fourth: "4th", fifth: "5th",
  sixth: "6th", seventh: "7th", eighth: "8th", ninth: "9th", tenth: "10th",
  street: "st", avenue: "ave", boulevard: "blvd", drive: "dr", road: "rd",
  lane: "ln", court: "ct", place: "pl", circle: "cir", parkway: "pkwy",
  expressway: "expy",
};

/** Canonical street-type suffixes (after `normalizeStreet`). */
export const STREET_SUFFIXES: ReadonlySet<string> = new Set([
  "st", "ave", "blvd", "dr", "rd", "ln", "ct", "pl", "cir", "pkwy", "expy", "way", "ter",
]);

/** Canonical street line (no unit): lowercase, no punctuation, abbreviated directionals/ordinals/suffixes. */
export function normalizeStreet(street: string): string {
  return splitUnit(street)
    .street.toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => WORDS[w] ?? w)
    .join(" ");
}

/**
 * Whether a canonical street line starts with a house number ("1520 branham ln"), not
 * just a street name with a digit in it ("68th ave", "e19th st"). Only such a line names
 * one building.
 */
export const hasHouseNumber = (canonical: string): boolean => /^\d+[a-z]?(?:\s|$)/.test(canonical);

/** Canonical unit designator: "Apt 4", "#4" and "unit 4" all become "4". */
export const normalizeUnit = (unit: string): string =>
  unit
    .toLowerCase()
    .replace(/^\s*(?:apt|apartment|unit|ste|suite)\b/, "")
    .replace(/[^a-z0-9]/g, "");

/** What a fingerprint is made of: a posting's or a stored unit's address and counts. */
export type FingerprintFields = Pick<NormalizedPosting, "street" | "unit" | "city" | "postal" | "beds" | "baths">;

/** Normalised city, else `zip:<5 digits>`; null when neither is known. */
function locality(p: FingerprintFields): string | null {
  const city = p.city?.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
  if (city) return city;
  const zip = p.postal ? /\d{5}/.exec(p.postal)?.[0] : undefined;
  return zip ? `zip:${zip}` : null;
}

/**
 * Cross-source identity key: locality + street address + unit; null when the street has
 * no house number or no locality is known. Never a map pin (AGE-23): ads without an
 * address share a city-level pin, so a pin key merged unrelated apartments unscored.
 * Pin-only postings go through the near-match candidates and matchScore instead.
 */
export function fingerprint(p: FingerprintFields): string | null {
  if (!p.street) return null;
  const street = normalizeStreet(p.street);
  const where = locality(p);
  if (!where || !hasHouseNumber(street)) return null;
  const unit = p.unit ?? splitUnit(p.street).unit ?? "";
  const key = `addr:${where}|${street}|${normalizeUnit(unit)}`;
  // Without a unit, a building holds many apartments: tell them apart by size.
  return unit ? key : `${key}|b${p.beds ?? "?"}|ba${p.baths ?? "?"}`;
}
