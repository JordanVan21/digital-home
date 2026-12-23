/**
 * Keyless geocoder: US Census one-line address first, Nominatim (OSM) fallback.
 * Results, including "no match", are cached by normalised query text. A network
 * or server failure is never cached as a negative.
 */
export type GeocodeHit = {
  lat: number;
  lon: number;
  city: string | null;
  provider: "census" | "nominatim";
};

export interface GeocodeCache {
  /** `undefined` = not cached, `null` = cached negative. */
  get(q: string): Promise<GeocodeHit | null | undefined>;
  set(q: string, hit: GeocodeHit | null): Promise<void>;
}

const NOMINATIM_USER_AGENT =
  "DigitalHomeBot/0.1 (+personal apartment search; github.com/JordanVan21/digital-home)";
const NOMINATIM_MIN_INTERVAL_MS = 1000;
const REQUEST_TIMEOUT_MS = 15_000;

/** Earliest time the next Nominatim request may start. */
let nextNominatimSlot = 0;

export function resetGeocodeThrottle(): void {
  nextNominatimSlot = 0;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function normalizeGeocodeQuery(q: string): string {
  return q.trim().toLowerCase().replace(/\s+/g, " ");
}

const titleCase = (s: string) =>
  s.toLowerCase().replace(/\b\p{L}/gu, (c) => c.toUpperCase());

/** "answered" with a hit/null, or "failed" when the provider could not be reached. */
type Outcome = { failed: false; hit: GeocodeHit | null } | { failed: true };
const FAILED: Outcome = { failed: true };

async function getJson(url: string, headers?: Record<string, string>) {
  const res = await fetch(url, {
    headers: { accept: "application/json", ...headers },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`geocoder HTTP ${res.status}`);
  return (await res.json()) as unknown;
}

async function viaCensus(q: string): Promise<Outcome> {
  const url =
    "https://geocoding.geo.census.gov/geocoder/locations/onelineaddress" +
    `?address=${encodeURIComponent(q)}&benchmark=Public_AR_Current&format=json`;
  try {
    const body = (await getJson(url)) as {
      result?: {
        addressMatches?: {
          coordinates?: { x?: number; y?: number };
          addressComponents?: { city?: string };
        }[];
      };
    };
    const m = body.result?.addressMatches?.[0];
    const { x, y } = m?.coordinates ?? {};
    if (typeof x !== "number" || typeof y !== "number")
      return { failed: false, hit: null };
    const city = m?.addressComponents?.city;
    return {
      failed: false,
      hit: {
        lat: y,
        lon: x,
        city: city ? titleCase(city) : null,
        provider: "census",
      },
    };
  } catch {
    return FAILED;
  }
}

async function viaNominatim(q: string): Promise<Outcome> {
  const url =
    "https://nominatim.openstreetmap.org/search" +
    `?q=${encodeURIComponent(q)}&format=jsonv2&addressdetails=1&limit=1&countrycodes=us`;
  // Reserve the slot synchronously so concurrent callers queue behind each other.
  const now = Date.now();
  const start = Math.max(now, nextNominatimSlot);
  nextNominatimSlot = start + NOMINATIM_MIN_INTERVAL_MS;
  if (start > now) await sleep(start - now);
  try {
    const body = (await getJson(url, {
      "User-Agent": NOMINATIM_USER_AGENT,
    })) as {
      lat?: string;
      lon?: string;
      address?: { city?: string; town?: string; village?: string };
    }[];
    const m = Array.isArray(body) ? body[0] : undefined;
    const lat = m ? Number(m.lat) : NaN;
    const lon = m ? Number(m.lon) : NaN;
    if (!m || !Number.isFinite(lat) || !Number.isFinite(lon))
      return { failed: false, hit: null };
    const a = m.address;
    return {
      failed: false,
      hit: {
        lat,
        lon,
        city: a?.city ?? a?.town ?? a?.village ?? null,
        provider: "nominatim",
      },
    };
  } catch {
    return FAILED;
  }
}

/** Cache failures must never break geocoding: a bad `get` is a miss, a bad `set` is dropped. */
async function safeGet(cache: GeocodeCache, q: string) {
  try {
    return await cache.get(q);
  } catch (err) {
    console.warn("geocode cache get failed", err);
    return undefined;
  }
}

async function safeSet(cache: GeocodeCache, q: string, hit: GeocodeHit | null) {
  try {
    await cache.set(q, hit);
  } catch (err) {
    console.warn("geocode cache set failed", err);
  }
}

export async function geocode(
  address: string,
  cache: GeocodeCache,
): Promise<GeocodeHit | null> {
  const q = normalizeGeocodeQuery(address);
  const cached = await safeGet(cache, q);
  if (cached !== undefined) return cached;

  const census = await viaCensus(q);
  if (!census.failed && census.hit) {
    await safeSet(cache, q, census.hit);
    return census.hit;
  }
  const nominatim = await viaNominatim(q);
  if (!nominatim.failed && nominatim.hit) {
    await safeSet(cache, q, nominatim.hit);
    return nominatim.hit;
  }
  // Only a definitive "no match" from both providers is worth remembering.
  if (!census.failed && !nominatim.failed) await safeSet(cache, q, null);
  return null;
}
