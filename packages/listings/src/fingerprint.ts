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

/** Canonical unit designator: "Apt 4", "#4" and "unit 4" all become "4". */
export const normalizeUnit = (unit: string): string =>
  unit
    .toLowerCase()
    .replace(/^\s*(?:apt|apartment|unit|ste|suite)\b/, "")
    .replace(/[^a-z0-9]/g, "");

/** Normalised city, else `zip:<5 digits>`; null when neither is known. */
function locality(p: NormalizedPosting): string | null {
  const city = p.city?.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
  if (city) return city;
  const zip = p.postal ? /\d{5}/.exec(p.postal)?.[0] : undefined;
  return zip ? `zip:${zip}` : null;
}

/**
 * Cross-source identity key. Prefers locality + street address + unit; falls back to a
 * rounded map pin plus beds/baths; null when neither is known.
 */
export function fingerprint(p: NormalizedPosting): string | null {
  if (p.street) {
    const street = normalizeStreet(p.street);
    const where = locality(p);
    if (where && /\d/.test(street)) {
      const unit = p.unit ?? splitUnit(p.street).unit ?? "";
      const key = `addr:${where}|${street}|${normalizeUnit(unit)}`;
      // Without a unit, a building holds many apartments: tell them apart by size.
      return unit ? key : `${key}|b${p.beds ?? "?"}|ba${p.baths ?? "?"}`;
    }
  }
  if (p.location) {
    const lat = p.location.lat.toFixed(4);
    const lon = p.location.lon.toFixed(4);
    return `geo:${lat},${lon}|b${p.beds ?? "?"}|ba${p.baths ?? "?"}`;
  }
  return null;
}
