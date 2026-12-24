import {
  SearchCriteriaSchema,
  type ListingFlag,
  type ListingKind,
  type ListingSource,
  type RunCounts,
  type SearchCriteria,
} from "@house/contracts";
import { supabase } from "../state/cloud";
import { SUPABASE_ANON_KEY, SUPABASE_URL } from "../state/cloudConfig";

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
};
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

/** Looks a place up through the `geocode` Edge Function (OpenStreetMap); [] when nothing matches. */
export async function geocodePlace(q: string, signal?: AbortSignal): Promise<GeoMatch[]> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error("Sign in to look up places.");
  const res = await fetch(`${SUPABASE_URL}/functions/v1/geocode?${new URLSearchParams({ q })}`, {
    headers: { authorization: `Bearer ${token}`, apikey: SUPABASE_ANON_KEY },
    signal,
  });
  if (!res.ok) throw new Error(`Place lookup failed (${res.status}).`);
  const rows = (await res.json()) as unknown;
  if (!Array.isArray(rows)) throw new Error("Place lookup failed.");
  return rows.filter(
    (r): r is GeoMatch =>
      typeof r?.label === "string" && Number.isFinite(r?.lat) && Number.isFinite(r?.lon),
  );
}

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
