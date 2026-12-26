import {
  LISTING_SOURCES,
  SearchCriteriaSchema,
  type ListingFlag,
  type ListingKind,
  type ListingSource,
  type RunCounts,
  type SearchCriteria,
} from "@house/contracts";
import { supabase } from "../state/cloud";
import { searchPhoton } from "./photon";
import { toQueryVector } from "./vibe/embedProtocol";

export type UnitCard = {
  id: string;
  title: string;
  priceCents: number | null;
  priceMinCents: number | null;
  priceMaxCents: number | null;
  beds: number | null;
  baths: number | null;
  sqft: number | null;
  city: string | null;
  street: string | null;
  distanceMiles: number | null;
  /** The apartment's map position; null when its ads gave none (AGE-46). */
  lat: number | null;
  lon: number | null;
  photos: string[];
  /** Google place matched to this apartment (AGE-47); only the id is ours to keep. */
  placeId: string | null;
  /** building: an apartment complex (Google may have a rating and photos); address: a bare address. */
  placeKind: "building" | "address" | null;
  status: "active" | "possibly_gone";
  postings: {
    source: ListingSource;
    url: string;
    title: string;
    priceCents: number | null;
  }[];
  flags: ListingFlag[];
  decision: "like" | "pass" | null;
  firstSeenAt: string;
  /** "room" is a room in a shared home; only returned when the filter asks for rooms (AGE-27). */
  kind: ListingKind;
};

/** Position after which the next page starts (stable while cards are decided). */
export type Cursor = { sort: string; id: string };
export type SavedSearch = SearchCriteria & { id: string; label: string };
export type UnitFilters = {
  decision: "unreviewed" | "like" | "pass" | "all";
  city?: string;
  maxPriceCents?: number;
  maxMiles?: number;
  /** Also list rooms in shared homes (off by default; AGE-27). Office, land and parking never appear. */
  includeRooms?: boolean;
  /** Rule filters (AGE-52). An apartment passes `sources` if any of its ads is from one of them. */
  sources?: ListingSource[];
  /** Any of these cities (case-insensitive). */
  cities?: string[];
  /** Minimums: an apartment whose count or size is unknown still passes. */
  minBeds?: number;
  minBaths?: number;
  minSqft?: number;
  /** Only apartments with photos (their own, or a building's Google photos). */
  hasPhotos?: boolean;
};
/** The sites and cities present in a search's deck, for the filter panel. */
export type FilterOptions = { sources: ListingSource[]; cities: string[] };
export type RunSummary = {
  source: ListingSource;
  status: string;
  runDate: string;
  /** When the attempt began (ISO), or null if unknown. */
  startedAt: string | null;
  /** When this source's latest ok attempt began, even if a newer attempt is running or failed. */
  lastOkStartedAt: string | null;
  /** When the attempt ended (ISO), or null while it runs or if unknown. */
  finishedAt: string | null;
  counts: RunCounts | null;
  error: string | null;
};

const num = (v: unknown): number | null =>
  v === null || v === undefined ? null : Number(v);

type SearchRow = {
  id: string;
  label: string;
  center_label: string | null;
  center_lat: number;
  center_lon: number;
  radius_miles: number | string;
  max_rent_cents: number;
  min_beds: number | string | null;
  min_baths: number | string | null;
};

export async function listMySearches(): Promise<SavedSearch[]> {
  const { data, error } = await supabase
    .from("listing_searches")
    .select(
      "id,label,center_label,center_lat,center_lon,radius_miles,max_rent_cents,min_beds,min_baths",
    )
    .order("created_at", { ascending: true });
  if (error) throw new Error(error.message);
  return ((data ?? []) as SearchRow[]).map((r) => {
    const minBeds = num(r.min_beds);
    const minBaths = num(r.min_baths);
    return {
      id: r.id,
      label: r.label,
      center: {
        lat: r.center_lat,
        lon: r.center_lon,
        label: r.center_label ?? r.label,
      },
      radiusMiles: Number(r.radius_miles),
      maxRentCents: r.max_rent_cents,
      ...(minBeds === null ? {} : { minBeds }),
      ...(minBaths === null ? {} : { minBaths }),
    };
  });
}

export type GeoMatch = { label: string; lat: number; lon: number; kind: "city" | "neighborhood" | "address" };

/** Looks a place up with Photon (OpenStreetMap), nearest the given point first; [] when nothing matches. */
export const geocodePlace = (
  q: string,
  near?: { lat: number; lon: number },
  signal?: AbortSignal,
): Promise<GeoMatch[]> => searchPhoton(q, near, signal);

/** Creates (no id) or updates a search; returns its id. */
export async function saveSearch(
  s: SearchCriteria & { id?: string; label: string },
): Promise<string> {
  const criteria = SearchCriteriaSchema.parse({
    center: s.center,
    radiusMiles: s.radiusMiles,
    maxRentCents: s.maxRentCents,
    minBeds: s.minBeds,
    minBaths: s.minBaths,
  });
  const row = {
    label: s.label,
    center_label: criteria.center.label,
    center_lat: criteria.center.lat,
    center_lon: criteria.center.lon,
    radius_miles: criteria.radiusMiles,
    max_rent_cents: criteria.maxRentCents,
    min_beds: criteria.minBeds ?? null,
    min_baths: criteria.minBaths ?? null,
  };
  if (s.id) {
    const { error } = await supabase
      .from("listing_searches")
      .update(row)
      .eq("id", s.id);
    if (error) throw new Error(error.message);
    return s.id;
  }
  const { data, error } = await supabase
    .from("listing_searches")
    .insert(row)
    .select("id")
    .single();
  if (error) throw new Error(error.message);
  return data.id as string;
}

type PostingJson = {
  source: ListingSource;
  url: string;
  title: string | null;
  price_cents: number | null;
  photos: string[] | null;
  flags: ListingFlag[] | null;
};
type UnitRow = {
  id: string;
  street: string | null;
  unit: string | null;
  city: string | null;
  beds: number | string | null;
  baths: number | string | null;
  sqft: number | null;
  status: "active" | "possibly_gone";
  first_seen_at: string;
  primary_photo: string | null;
  price_cents: number | null;
  price_min_cents: number | null;
  price_max_cents: number | null;
  distance_miles: number | string | null;
  postings: PostingJson[] | null;
  decision: "like" | "pass" | null;
  sort_key: string;
  total_count: number | string;
  kind?: ListingKind | null;
  lat?: number | string | null;
  lon?: number | string | null;
  place_id?: string | null;
  place_kind?: string | null;
};

/** "Not listed" flags each say a fact is unknown; the card shows the unit's facts. */
const UNKNOWN_FLAGS: ReadonlySet<ListingFlag> = new Set([
  "beds_unknown",
  "baths_unknown",
  "price_unknown",
  "location_unknown",
]);

/**
 * A card's flags (AGE-26). Ad flags say what one ad left out; a unit merges several ads,
 * so its facts can be known though one ad's flag says otherwise. The "unknown" flags are
 * therefore derived from the unit's own facts (beds, baths, price, and its distance, which
 * exists only with a pin); the others (price_from, not_monthly) still come from the ads.
 */
function cardFlags(
  adFlags: ListingFlag[],
  unit: { beds: number | null; baths: number | null; price: number | null; distanceMiles: number | null },
): ListingFlag[] {
  const flags = new Set(adFlags.filter((f) => !UNKNOWN_FLAGS.has(f)));
  if (unit.beds === null) flags.add("beds_unknown");
  if (unit.baths === null) flags.add("baths_unknown");
  if (unit.price === null) flags.add("price_unknown");
  // A pinless unit has no distance; an ad's location_unknown only matters then.
  if (unit.distanceMiles === null && adFlags.includes("location_unknown")) flags.add("location_unknown");
  return [...flags];
}

function toCard(r: UnitRow): UnitCard {
  const postings = r.postings ?? [];
  const photos: string[] = [];
  for (const p of [
    ...(r.primary_photo ? [r.primary_photo] : []),
    ...postings.flatMap((x) => x.photos ?? []),
  ]) {
    if (!photos.includes(p)) photos.push(p);
  }
  const beds = num(r.beds);
  const baths = num(r.baths);
  const distanceMiles = num(r.distance_miles);
  const flags = cardFlags(postings.flatMap((p) => p.flags ?? []), {
    beds,
    baths,
    price: r.price_min_cents ?? r.price_cents,
    distanceMiles,
  });
  const address = [r.street, r.unit].filter(Boolean).join(" ");
  const kind = r.kind ?? "apartment";
  return {
    id: r.id,
    title: address || postings.find((p) => p.title)?.title || (kind === "room" ? "Room in a shared home" : "Apartment"),
    priceCents: r.price_cents,
    priceMinCents: r.price_min_cents,
    priceMaxCents: r.price_max_cents,
    beds,
    baths,
    sqft: r.sqft,
    city: r.city,
    street: r.street,
    distanceMiles,
    lat: num(r.lat),
    lon: num(r.lon),
    photos,
    placeId: r.place_id ?? null,
    placeKind: r.place_id && (r.place_kind === "building" || r.place_kind === "address") ? r.place_kind : null,
    status: r.status,
    postings: postings.map((p) => ({
      source: p.source,
      url: p.url,
      title: p.title ?? "",
      priceCents: p.price_cents,
    })),
    flags,
    decision: r.decision,
    firstSeenAt: r.first_seen_at,
    kind,
  };
}

/** The rule-filter RPC arguments; an empty filter is left out (the RPC defaults it to "no filter"). */
function ruleArgs(f: UnitFilters): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (f.sources?.length) out.p_sources = f.sources;
  const cities = (f.cities ?? []).map((c) => c.trim()).filter(Boolean);
  if (cities.length) out.p_cities = cities;
  if (f.minBeds != null) out.p_min_beds = f.minBeds;
  if (f.minBaths != null) out.p_min_baths = f.minBaths;
  if (f.minSqft != null) out.p_min_sqft = f.minSqft;
  if (f.hasPhotos) out.p_has_photos = true;
  return out;
}

/** Sites (in LISTING_SOURCES order) and cities (A to Z) present in the search's deck. */
export async function listFilterOptions(
  searchId: string,
  includeRooms: boolean,
): Promise<FilterOptions> {
  const { data, error } = await supabase.rpc("my_listing_filter_options", {
    p_search_id: searchId,
    p_include_rooms: includeRooms,
  });
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as { facet: string; value: string }[];
  const have = new Set(rows.filter((r) => r.facet === "source").map((r) => r.value));
  return {
    sources: LISTING_SOURCES.filter((s) => have.has(s)),
    cities: rows
      .filter((r) => r.facet === "city")
      .map((r) => r.value)
      .sort((a, b) => a.localeCompare(b)),
  };
}

/** Units for a search, with the caller's decision. Unreviewed: newest first; like/pass: latest decision first. */
export async function listUnits(
  searchId: string,
  f: UnitFilters,
  page: { limit?: number; cursor?: Cursor | null } = {},
): Promise<{ units: UnitCard[]; total: number; nextCursor: Cursor | null }> {
  const limit = page.limit ?? 50;
  const { data, error } = await supabase.rpc("my_listing_units", {
    p_search_id: searchId,
    p_decision: f.decision,
    p_city: f.city?.trim() ? f.city.trim() : null,
    p_max_price_cents: f.maxPriceCents ?? null,
    p_max_miles: f.maxMiles ?? null,
    p_limit: limit,
    p_after_sort: page.cursor?.sort ?? null,
    p_after_id: page.cursor?.id ?? null,
    p_include_rooms: f.includeRooms ?? false,
    ...ruleArgs(f),
  });
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as UnitRow[];
  return {
    units: rows.map(toCard),
    total: rows.length ? Number(rows[0].total_count) : 0,
    // A full page may have more after it; a short page is the end.
    nextCursor:
      rows.length > 0 && rows.length >= limit
        ? { sort: rows[rows.length - 1].sort_key, id: rows[rows.length - 1].id }
        : null,
  };
}

/** The vibe deck's sizes (vibe_rank accepts only these). */
export const VIBE_KS = [20, 50, 100] as const;
export type VibeK = (typeof VIBE_KS)[number];
export type VibeQuery = {
  /** The query vector, L2-normalized, EMBED_DIM long. */
  vector: Float32Array;
  /** Relevant vocabulary tags (relevantTags), at most 12. */
  tags: string[];
  k: VibeK;
  /** Also rank liked apartments (they are on the Shortlist, so hidden by default). */
  showLiked?: boolean;
  /** Rank by this collection (Task 8); its items are left out as the examples. */
  collectionId?: string | null;
};
/** A ranked apartment: the card, with why it ranked where it did. */
export type VibeCard = UnitCard & {
  score: number;
  /** The photo closest to the vibe; first in `photos`. Null when ranked on ad text. */
  bestPhotoUrl: string | null;
  /** The query's tags found on this apartment's photos. */
  matchedTags: string[];
  /** "text": its photos have no vectors yet, so it was ranked on its ad text and tags. */
  rankedOn: "photos" | "text";
};
type VibeRow = UnitRow & {
  score: number | string;
  best_photo_url: string | null;
  matched_tags: string[] | null;
  ranked_on: "photos" | "text";
};

/**
 * The top K apartments for a vibe (vibe_rank, AGE-53), best first, with the same rule filters as
 * the deck. Passed apartments never appear; liked ones only with `showLiked`. vibe_rank has no
 * city, max rent or distance parameters, so those UnitFilters fields are not sent.
 */
export async function vibeRank(
  searchId: string,
  q: VibeQuery,
  f: Partial<UnitFilters>,
): Promise<{ units: VibeCard[]; total: number }> {
  if (!(VIBE_KS as readonly number[]).includes(q.k)) throw new Error(`Show 20, 50 or 100 matches, not ${q.k}.`);
  const { data, error } = await supabase.rpc("vibe_rank", {
    p_search_id: searchId,
    p_query: toQueryVector(q.vector),
    p_tags: q.tags,
    p_k: q.k,
    p_show_liked: q.showLiked ?? false,
    p_collection_id: q.collectionId ?? null,
    p_include_rooms: f.includeRooms ?? false,
    ...ruleArgs({ decision: "all", ...f }),
  });
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as VibeRow[];
  return {
    units: rows.map((r) => {
      const card = toCard(r);
      const best = r.best_photo_url;
      return {
        ...card,
        photos: best ? [best, ...card.photos.filter((p) => p !== best)] : card.photos,
        score: Number(r.score),
        bestPhotoUrl: best,
        matchedTags: r.matched_tags ?? [],
        rankedOn: r.ranked_on === "text" ? "text" : "photos",
      };
    }),
    total: rows.length ? Number(rows[0].total_count) : 0,
  };
}

/** like/pass records the caller's decision; null removes it. */
export async function setDecision(
  unitId: string,
  decision: "like" | "pass" | null,
): Promise<void> {
  if (decision === null) {
    // RLS limits this to the caller's own row.
    const { error } = await supabase
      .from("listing_reviews")
      .delete()
      .eq("unit_id", unitId);
    if (error) throw new Error(error.message);
    return;
  }
  const { error } = await supabase
    .from("listing_reviews")
    .upsert(
      { unit_id: unitId, decision },
      { onConflict: "user_id,unit_id" },
    );
  if (error) throw new Error(error.message);
}

/** The most recent attempt per source, newest first. */
export async function latestRuns(searchId: string): Promise<RunSummary[]> {
  const { data, error } = await supabase
    .from("scrape_runs")
    .select("source,status,run_date,counts,error,started_at,finished_at")
    .eq("search_id", searchId)
    .order("started_at", { ascending: false });
  if (error) throw new Error(error.message);
  // Newest first, so the first ok row seen per source is its latest good run.
  const lastOk = new Map<string, string | null>();
  for (const r of data ?? [])
    if (r.status === "ok" && !lastOk.has(r.source)) lastOk.set(r.source, r.started_at ?? null);
  const seen = new Set<string>();
  const out: RunSummary[] = [];
  for (const r of data ?? []) {
    if (seen.has(r.source)) continue;
    seen.add(r.source);
    out.push({
      source: r.source,
      status: r.status,
      runDate: r.run_date,
      startedAt: r.started_at ?? null,
      lastOkStartedAt: lastOk.get(r.source) ?? null,
      finishedAt: r.finished_at ?? null,
      counts: (r.counts as RunCounts | null) ?? null,
      error: r.error ?? null,
    });
  }
  return out;
}
