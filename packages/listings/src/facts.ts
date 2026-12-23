import { hasHouseNumber, normalizeStreet, normalizeUnit } from "./fingerprint";
import { sameStreet } from "./match";
import { parseCount } from "./parse";

/** What one ad says about its apartment (AGE-24). Null where the ad does not say. */
export type PostingFacts = {
  beds: number | null;
  baths: number | null;
  sqft: number | null;
  street: string | null;
  unit: string | null;
  lat: number | null;
  lon: number | null;
};

export const FACT_FIELDS = ["beds", "baths", "sqft", "street", "unit", "lat", "lon"] as const;

export const emptyFacts = (): PostingFacts => ({
  beds: null,
  baths: null,
  sqft: null,
  street: null,
  unit: null,
  lat: null,
  lon: null,
});

/** The most common value; null when empty or when two values tie for most common. */
function consensus<T>(values: T[]): T | null {
  const counts = new Map<T, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best: T | null = null;
  let top = 0;
  let tied = false;
  for (const [v, n] of counts) {
    if (n > top) {
      best = v;
      top = n;
      tied = false;
    } else if (n === top) tied = true;
  }
  return tied ? null : best;
}

const known = <T>(v: T | null | undefined): v is T => v !== null && v !== undefined;

/**
 * The street the postings agree on: group the ones with a house number by canonical
 * form and take the largest group (earliest wins a tie). Returns the first posting's
 * own spelling, and the unit number most of that group's postings give.
 */
function consensusStreet(postings: PostingFacts[]): { street: string; unit: string | null } | null {
  const groups = new Map<string, PostingFacts[]>();
  for (const p of postings) {
    if (!p.street) continue;
    const key = normalizeStreet(p.street);
    if (!hasHouseNumber(key)) continue;
    groups.set(key, [...(groups.get(key) ?? []), p]);
  }
  let best: PostingFacts[] | null = null;
  for (const g of groups.values()) if (!best || g.length > best.length) best = g;
  if (!best) return null;
  const units = best.map((p) => p.unit).filter(known).filter((u) => normalizeUnit(u) !== "");
  const unitKey = consensus(units.map(normalizeUnit));
  return {
    street: best[0]!.street!,
    unit: unitKey === null ? null : (units.find((u) => normalizeUnit(u) === unitKey) ?? null),
  };
}

/**
 * A unit's facts as its postings tell them: the majority value of beds, baths and size
 * (null when none, or when two values tie), the most common street with a house number
 * (with its most common unit number), and the centroid of the postings' map pins.
 */
export function unitFactsFromPostings(postings: PostingFacts[]): PostingFacts {
  const street = consensusStreet(postings);
  const pins = postings.filter((p) => known(p.lat) && known(p.lon));
  return {
    beds: consensus(postings.map((p) => p.beds).filter(known)),
    baths: consensus(postings.map((p) => p.baths).filter(known)),
    sqft: consensus(postings.map((p) => p.sqft).filter(known)),
    street: street?.street ?? null,
    unit: street?.unit ?? null,
    lat: pins.length ? pins.reduce((s, p) => s + p.lat!, 0) / pins.length : null,
    lon: pins.length ? pins.reduce((s, p) => s + p.lon!, 0) / pins.length : null,
  };
}

export type FactConflict = { field: "beds" | "baths" | "sqft" | "street"; unit: string; postings: string };

/**
 * Precedence of a posting fact's source label (`facts_source`, AGE-26): a count read
 * exactly from the ad's page, then a detail page, then search-page structured data or a
 * stored raw block, then anything else; no label (a row from before labels) is lowest.
 * Matches `posting_fact_rank` in Postgres.
 */
export function factRank(source: string | undefined | null): number {
  if (source === undefined || source === null) return 0;
  if (source === "exact") return 4;
  if (source === "detail") return 3;
  if (source === "structured" || source === "raw") return 2;
  return 1;
}

/** A posting's facts with where each came from (a missing key: unknown source). */
export type SourcedFacts = PostingFacts & { factsSource?: Record<string, string> };

/**
 * What to do with a unit's facts given its postings. `fill` has only fields the unit
 * does not know yet (never overwrites). Where the unit knows beds, baths or a size and
 * the postings with the best-ranked source for it (`factRank`) all give another value,
 * that value goes in `correct` when it has a source label (AGE-25: a recheck corrected
 * the postings, the unit follows); with no label at all it is only reported in
 * `conflicts`, as is a street every posting contradicts: a person decides.
 */
export function reconcileUnitFacts(
  unit: PostingFacts,
  postings: SourcedFacts[],
): {
  fill: Partial<PostingFacts>;
  correct: Partial<Pick<PostingFacts, "beds" | "baths" | "sqft">>;
  conflicts: FactConflict[];
} {
  const from = unitFactsFromPostings(postings);
  const fill: Partial<PostingFacts> = {};
  const correct: Partial<Pick<PostingFacts, "beds" | "baths" | "sqft">> = {};
  const conflicts: FactConflict[] = [];

  for (const f of ["beds", "baths", "sqft"] as const) {
    if (unit[f] === null) {
      if (from[f] !== null) fill[f] = from[f];
      continue;
    }
    const stating = postings.filter((p) => known(p[f]));
    const rank = (p: SourcedFacts) => factRank(p.factsSource?.[f]);
    const top = Math.max(-1, ...stating.map(rank));
    const values = new Set(stating.filter((p) => rank(p) === top).map((p) => p[f]!));
    if (values.size !== 1 || values.has(unit[f]!)) continue;
    const value = [...values][0]!;
    if (top > 0) correct[f] = value;
    else conflicts.push({ field: f, unit: String(unit[f]), postings: String(value) });
  }

  if (unit.street === null) {
    if (from.street !== null) {
      fill.street = from.street;
      if (unit.unit === null && from.unit !== null) fill.unit = from.unit;
    }
  } else {
    const mine = normalizeStreet(unit.street);
    const theirs = new Set(
      postings
        .map((p) => (p.street ? normalizeStreet(p.street) : ""))
        .filter((s) => hasHouseNumber(s)),
    );
    if (hasHouseNumber(mine) && theirs.size === 1) {
      const only = [...theirs][0]!;
      if (!sameStreet(mine, only))
        conflicts.push({ field: "street", unit: unit.street, postings: from.street ?? only });
    }
  }
  if (unit.lat === null && unit.lon === null && from.lat !== null && from.lon !== null) {
    fill.lat = from.lat;
    fill.lon = from.lon;
  }
  return { fill, correct, conflicts };
}

const obj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const num = (v: unknown): number | null => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};
const text = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);

/**
 * Facts present in a posting's stored `raw` data: a JSON-LD block (numberOfBedrooms,
 * numberOfBathroomsTotal, floorSize, address.streetAddress, latitude/longitude) kept under
 * `ld`/`jsonLd`/`jsonld`, or the same facts as plain `beds`/`baths`/`sqft`/`street`/`lat`/`lon`
 * keys. Anything not there is null; most Craigslist `raw` holds only a location label.
 */
export function factsFromRaw(raw: unknown): PostingFacts {
  const r = obj(raw);
  const out = emptyFacts();
  if (!r) return out;
  const ld = obj(r.ld) ?? obj(r.jsonLd) ?? obj(r.jsonld) ?? r;
  const address = obj(ld.address);
  const floor = obj(ld.floorSize);
  const pin = obj(ld.geo);
  const coord = (...v: unknown[]) => v.map(num).find((n) => n !== null) ?? null;
  const lat = coord(ld.latitude, pin?.latitude, r.lat);
  const lon = coord(ld.longitude, pin?.longitude, r.lon);
  const asCount = (v: unknown, kind: "beds" | "baths") =>
    typeof v === "number" || typeof v === "string" ? parseCount(v, kind) : null;
  out.beds = asCount(ld.numberOfBedrooms ?? r.beds, "beds");
  out.baths = asCount(ld.numberOfBathroomsTotal ?? ld.numberOfBathrooms ?? r.baths, "baths");
  out.sqft = coord(floor?.value, r.sqft);
  out.street = text(address?.streetAddress) ?? text(r.street);
  out.unit = text(r.unit);
  if (lat !== null && lon !== null && !(lat === 0 && lon === 0) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
    out.lat = lat;
    out.lon = lon;
  }
  return out;
}

/**
 * The facts a posting may keep as its own (AGE-24): only structured ones. Beds and baths
 * read from the title are left out (they stay derivable from the stored title).
 */
export function structuredFacts(p: {
  beds: number | null;
  baths: number | null;
  sqft: number | null;
  street: string | null;
  unit: string | null;
  location: { lat: number; lon: number } | null;
  titleDerived?: readonly ("beds" | "baths")[];
}): PostingFacts {
  const titled = new Set(p.titleDerived ?? []);
  return {
    beds: titled.has("beds") ? null : p.beds,
    baths: titled.has("baths") ? null : p.baths,
    sqft: p.sqft,
    street: p.street,
    unit: p.unit,
    lat: p.location?.lat ?? null,
    lon: p.location?.lon ?? null,
  };
}
