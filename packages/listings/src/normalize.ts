import { LatLonSchema, type ListingFlag, type NormalizedPosting, type RawListing } from "@house/contracts";
import { bedsBathsFromTitle, parseCount, parsePrice } from "./parse";
import { cleanDescription } from "./unitPhotos";

const UNIT_SUFFIX = /^(.*?)[,\s]+(?:(?:apt|apartment|unit|ste|suite)\b\.?\s*#?\s*|#\s*)([A-Za-z0-9-]+)\s*$/i;

/** Split a trailing unit designator (Apt 5, Unit 5, #5, Ste 5) off a street line. */
export function splitUnit(street: string): { street: string; unit: string | null } {
  const m = UNIT_SUFFIX.exec(street.trim());
  if (!m || !m[1]!.trim()) return { street: street.trim(), unit: null };
  return { street: m[1]!.trim().replace(/[,\s]+$/, ""), unit: m[2]! };
}

const clean = (s: string | null | undefined): string | null => {
  const t = s?.trim();
  return t ? t : null;
};

function parseSqft(v: RawListing["sqft"]): number | null {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? v : null;
  if (typeof v !== "string") return null;
  const n = Number(v.replace(/[,\s]|sq\s*ft|sqft|ft2/gi, ""));
  return Number.isFinite(n) && n >= 0 && v.trim() !== "" ? n : null;
}

/**
 * A city name as shown and filtered on (AGE-26): spaces squashed, accents dropped
 * ("San José" -> "San Jose", the spelling the city filter and most sources use), and an
 * all-caps or all-lowercase name title-cased. Deliberate mixed case ("McKinleyville") stays.
 */
export function normalizeCity(s: string | null | undefined): string | null {
  const t = s?.normalize("NFD").replace(/\p{M}/gu, "").replace(/\s+/g, " ").trim();
  if (!t) return null;
  if (t !== t.toUpperCase() && t !== t.toLowerCase()) return t;
  return t.toLowerCase().replace(/(^|[\s-])(\p{L})/gu, (_, sep: string, c: string) => sep + c.toUpperCase());
}

/** Turn untrusted scraper output into a clean posting. Missing data becomes null plus a flag. */
export function normalizeRaw(raw: RawListing): NormalizedPosting {
  const price = parsePrice(raw.priceText);
  // An ad without structured beds/baths often names them in its title (AGE-23).
  const titled = bedsBathsFromTitle(raw.title);
  const structuredBeds = parseCount(raw.beds, "beds");
  const structuredBaths = parseCount(raw.baths, "baths");
  const beds = structuredBeds ?? titled.beds;
  const baths = structuredBaths ?? titled.baths;
  const titleDerived: ("beds" | "baths")[] = [
    ...(structuredBeds === null && beds !== null ? (["beds"] as const) : []),
    ...(structuredBaths === null && baths !== null ? (["baths"] as const) : []),
  ];

  const loc = LatLonSchema.safeParse({ lat: raw.lat, lon: raw.lon });
  const location = loc.success && !(loc.data.lat === 0 && loc.data.lon === 0) ? loc.data : null;

  let street = clean(raw.address?.street);
  let unit = clean(raw.address?.unit);
  if (street && !unit) {
    const split = splitUnit(street);
    street = split.street;
    unit = split.unit;
  }

  // Untrusted text (a Chrome card's too): collapsed and capped like Craigslist's (AGE-50).
  const description = raw.description ? cleanDescription(raw.description) : "";

  const flags: ListingFlag[] = [...price.flags];
  if (!location) flags.push("location_unknown");
  if (beds === null) flags.push("beds_unknown");
  if (baths === null) flags.push("baths_unknown");

  return {
    source: raw.source,
    sourceListingId: raw.sourceListingId,
    url: raw.url,
    title: raw.title,
    priceCents: price.cents,
    beds,
    baths,
    sqft: parseSqft(raw.sqft),
    street,
    unit,
    city: normalizeCity(raw.address?.city),
    region: clean(raw.address?.region),
    postal: clean(raw.address?.postal),
    location,
    photos: raw.photos,
    postedAt: raw.postedAt ?? null,
    flags,
    raw: raw.raw ?? null,
    ...(titleDerived.length > 0 ? { titleDerived } : {}),
    ...(housingTypeOf(raw.raw) ? { housingType: housingTypeOf(raw.raw) } : {}),
    ...(description ? { description } : {}),
  };
}

/** The housing type a detail page's attributes named (AGE-27), kept in the ad's `raw`. */
function housingTypeOf(raw: unknown): string | null {
  const v = raw && typeof raw === "object" ? (raw as { housingType?: unknown }).housingType : null;
  return typeof v === "string" && v.trim() !== "" ? v.trim().toLowerCase() : null;
}
