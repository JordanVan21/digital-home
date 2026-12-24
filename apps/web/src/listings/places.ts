import { supabase } from "../state/cloud";
import { SUPABASE_ANON_KEY, SUPABASE_URL } from "../state/cloudConfig";

/**
 * Google rating and photos for an apartment's matched building (AGE-47), fetched on demand from
 * the `places` Edge Function with the signed-in user's token. Google's terms: nothing here is
 * stored, neither in localStorage nor the database; it lives in this module's memory for the
 * session only. Every failure (signed out, error status, timeout, bad JSON) resolves to null or
 * drops that photo, so the card simply shows nothing from Google.
 */

export type PlaceAttribution = { displayName: string; uri: string | null };
export type PlacePhoto = { src: string; attributions: PlaceAttribution[] };
export type PlaceInfo = {
  rating: number | null;
  userRatingCount: number | null;
  googleMapsUri: string | null;
  /** Resolved photo URLs (only when asked for: a unit with no photos of its own). */
  photos: PlacePhoto[];
};

type DetailsJson = {
  rating?: unknown;
  userRatingCount?: unknown;
  googleMapsUri?: unknown;
  photos?: { name?: unknown; authorAttributions?: { displayName?: unknown; uri?: unknown }[] }[];
};

/**
 * In dev the function is reached through Vite's proxy (vite.config.ts), so any local port works
 * (the function's CORS allows only :5173 and the configured production origins).
 */
export const PLACES_BASE = import.meta.env.DEV
  ? "/places-fn"
  : `${SUPABASE_URL}/functions/v1/places`;
export const PLACES_TIMEOUT_MS = 8000;
export const MAX_GOOGLE_PHOTOS = 6;
const PHOTO_WIDTH = 1200;

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

async function getJson(path: string): Promise<unknown> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error("signed out");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PLACES_TIMEOUT_MS);
  try {
    const res = await fetch(`${PLACES_BASE}/${path}`, {
      headers: { authorization: `Bearer ${token}`, apikey: SUPABASE_ANON_KEY },
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`places ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

type Details = Omit<PlaceInfo, "photos"> & { photoRefs: { name: string; attributions: PlaceAttribution[] }[] };

const details = new Map<string, Promise<Details | null>>();
const photoUris = new Map<string, Promise<string | null>>();
const infos = new Map<string, Promise<PlaceInfo | null>>();
const settled = new Map<string, PlaceInfo | null>();

function loadDetails(placeId: string): Promise<Details | null> {
  let p = details.get(placeId);
  if (!p) {
    p = getJson(`details?place_id=${encodeURIComponent(placeId)}`)
      .then((raw): Details => {
        const j = (raw ?? {}) as DetailsJson;
        return {
          rating: num(j.rating),
          userRatingCount: num(j.userRatingCount),
          googleMapsUri: str(j.googleMapsUri),
          photoRefs: (Array.isArray(j.photos) ? j.photos : [])
            .map((ph) => ({
              name: str(ph?.name) ?? "",
              attributions: (Array.isArray(ph?.authorAttributions) ? ph.authorAttributions : [])
                .map((a) => ({ displayName: str(a?.displayName) ?? "", uri: str(a?.uri) }))
                .filter((a) => a.displayName),
            }))
            .filter((ph) => ph.name)
            .slice(0, MAX_GOOGLE_PHOTOS),
        };
      })
      .catch(() => null);
    details.set(placeId, p);
  }
  return p;
}

function loadPhotoUri(name: string): Promise<string | null> {
  let p = photoUris.get(name);
  if (!p) {
    p = getJson(`photo?name=${encodeURIComponent(name)}&maxWidthPx=${PHOTO_WIDTH}&format=json`)
      .then((raw) => {
        const uri = str((raw as { photoUri?: unknown } | null)?.photoUri);
        return uri && /^https:\/\//.test(uri) ? uri : null;
      })
      .catch(() => null);
    photoUris.set(name, p);
  }
  return p;
}

/** Rating and maps link for a place, plus its photos when `withPhotos`. Null when nothing could be read. */
export function loadPlace(placeId: string, withPhotos: boolean): Promise<PlaceInfo | null> {
  const key = `${placeId}|${withPhotos ? 1 : 0}`;
  let p = infos.get(key);
  if (!p) {
    p = loadDetails(placeId).then(async (d) => {
      if (!d) return null;
      const photos: PlacePhoto[] = [];
      if (withPhotos) {
        const srcs = await Promise.all(d.photoRefs.map((r) => loadPhotoUri(r.name)));
        d.photoRefs.forEach((r, i) => {
          const src = srcs[i];
          if (src) photos.push({ src, attributions: r.attributions });
        });
      }
      return {
        rating: d.rating,
        userRatingCount: d.userRatingCount,
        googleMapsUri: d.googleMapsUri,
        photos,
      };
    }).then((info) => {
      settled.set(key, info);
      return info;
    });
    infos.set(key, p);
  }
  return p;
}

/** A finished load, without waiting (so a remounted card shows cached data at once). */
export function cachedPlace(placeId: string, withPhotos: boolean): PlaceInfo | null | undefined {
  return settled.get(`${placeId}|${withPhotos ? 1 : 0}`);
}

/** Tests only: forget the session cache. */
export function resetPlacesCache() {
  details.clear();
  photoUris.clear();
  infos.clear();
  settled.clear();
}
