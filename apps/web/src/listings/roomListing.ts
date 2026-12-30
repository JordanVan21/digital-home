import { cloudRoomIds, designParents, supabase } from "../state/cloud";
import { houseViewOf } from "../state/house";

/** What the editor shows beside an apartment that was rebuilt from a saved listing. */
export type RoomListing = {
  unitId: string;
  building: string;
  address: string | null;
  sourceUrl: string | null;
  website: string | null;
  photos: string[];
  unitLabel: string;
  beds: number | null;
  baths: number | null;
  sqftMin: number | null;
  sqftMax: number | null;
  rentMinCents: number | null;
  /** Storage paths in the private listing-media bucket. */
  planImages: string[];
};

/** Signed links stay valid for ten minutes: long enough to look, short enough to leak little. */
export const SIGNED_URL_SECONDS = 600;

const num = (v: unknown) => (v == null || v === "" ? null : Number(v));

/**
 * room -> house -> unit -> saved listing, all through the signed-in user's
 * session (row level security). Null when the room is not a reconstructed unit
 * (scanned rooms, fixtures, signed out).
 */
export async function loadRoomListing(
  roomId: string,
): Promise<RoomListing | null> {
  // A saved design opens under its own id; the listing hangs off the room it came from.
  // A house view's listing is its apartment's: any of its rooms leads there.
  const baseId =
    designParents.get(roomId) ??
    houseViewOf(roomId)?.house.rooms[0]?.roomId ??
    roomId;
  if (!cloudRoomIds.has(baseId)) return null;
  const room = await supabase
    .from("rooms")
    .select("house_id")
    .eq("id", baseId)
    .maybeSingle();
  if (room.error) throw new Error(room.error.message);
  const houseId = room.data?.house_id as string | null | undefined;
  if (!houseId) return null;

  const units = await supabase
    .from("saved_listing_units")
    .select(
      "id,saved_listing_id,label,beds,baths,sqft_min,sqft_max,rent_min_cents,plan_images",
    )
    .eq("house_id", houseId)
    .order("created_at", { ascending: true })
    .limit(1);
  if (units.error) throw new Error(units.error.message);
  const unit = units.data?.[0];
  if (!unit) return null;

  const listing = await supabase
    .from("saved_listings")
    .select("name,address,source_url,website,photos")
    .eq("id", unit.saved_listing_id)
    .maybeSingle();
  if (listing.error) throw new Error(listing.error.message);
  if (!listing.data) return null;
  const l = listing.data;
  return {
    unitId: unit.id,
    building: l.name,
    address: l.address ?? null,
    sourceUrl: l.source_url ?? null,
    website: l.website ?? null,
    photos: Array.isArray(l.photos) ? l.photos : [],
    unitLabel: unit.label,
    beds: num(unit.beds),
    baths: num(unit.baths),
    sqftMin: num(unit.sqft_min),
    sqftMax: num(unit.sqft_max),
    rentMinCents: num(unit.rent_min_cents),
    planImages: Array.isArray(unit.plan_images) ? unit.plan_images : [],
  };
}

/** A short-lived link to the first floor-plan image; null when there is none or it can't be signed. */
export async function signPlanImage(paths: string[]): Promise<string | null> {
  const path = paths[0];
  if (!path) return null;
  const { data, error } = await supabase.storage
    .from("listing-media")
    .createSignedUrl(path, SIGNED_URL_SECONDS);
  if (error || !data?.signedUrl) return null;
  return data.signedUrl;
}
