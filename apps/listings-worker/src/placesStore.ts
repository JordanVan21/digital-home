import type { SupabaseClient } from "@supabase/supabase-js";
import type { PlaceMatchRow, PlacesMatchStore, PlacesUnit } from "./placesMatch";

const PAGE = 1000;
/** Sources whose posting titles lead with the building name ("Beacon - Studio"). */
const NAMED_SOURCES = new Set(["zillow", "apartments_com"]);

type UnitRow = {
  id: string;
  street: string | null;
  city: string | null;
  region: string | null;
  lat: number | null;
  lon: number | null;
  listing_postings: { source: string; title: string | null }[];
};

async function pages<T>(fetchPage: (from: number) => PromiseLike<{ data: T[] | null; error: unknown }>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await fetchPage(from);
    if (error) throw new Error(`listing_place_matches store: ${(error as { message?: string }).message ?? String(error)}`);
    out.push(...(data ?? []));
    if ((data ?? []).length < PAGE) return out;
  }
}

/** places-match's reads and writes, with the service-role client (AGE-47). */
export function createSupabasePlacesStore(db: SupabaseClient): PlacesMatchStore {
  return {
    async apartmentUnits(): Promise<PlacesUnit[]> {
      const rows = await pages<UnitRow>((from) =>
        db
          .from("listing_units")
          .select("id,street,city,region,lat,lon,listing_postings(source,title)")
          .eq("kind", "apartment")
          .eq("is_fixture", false)
          .order("first_seen_at", { ascending: false })
          .order("id", { ascending: false })
          .range(from, from + PAGE - 1),
      );
      return rows.map((u) => ({
        id: u.id,
        street: u.street,
        city: u.city,
        region: u.region,
        location: u.lat !== null && u.lon !== null ? { lat: u.lat, lon: u.lon } : null,
        titles: u.listing_postings.filter((p) => NAMED_SOURCES.has(p.source) && p.title).map((p) => p.title!),
      }));
    },
    async matchedAt() {
      const rows = await pages<{ unit_id: string; matched_at: string }>((from) =>
        db.from("listing_place_matches").select("unit_id,matched_at").order("unit_id").range(from, from + PAGE - 1),
      );
      return new Map(rows.map((r) => [r.unit_id, r.matched_at]));
    },
    async save(row: PlaceMatchRow) {
      const { error } = await db.from("listing_place_matches").upsert(
        {
          unit_id: row.unitId,
          status: row.status,
          place_id: row.placeId,
          display_name: row.displayName,
          matched_by: row.matchedBy,
          place_kind: row.placeKind,
          confidence: row.confidence,
          distance_m: row.distanceM,
          reason: row.reason,
          query: row.query,
          matched_at: row.matchedAt,
        },
        { onConflict: "unit_id" },
      );
      // A unit merged away (deleted) mid-run fails the foreign key: skip it, the rest go on.
      if (error && (error as { code?: string }).code !== "23503")
        throw new Error(`listing_place_matches save: ${error.message}`);
    },
  };
}
