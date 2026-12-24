import { normalizeCity } from "@house/listings";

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
        city: normalizeCity(city),
        provider: "census",
      },
    };
  } catch {
    return FAILED;
  }
}

/** Wait for this caller's Nominatim slot (at most one request per second, process-wide). */
async function nominatimTurn(): Promise<void> {
  // Reserve the slot synchronously so concurrent callers queue behind each other.
  const now = Date.now();
  const start = Math.max(now, nextNominatimSlot);
  nextNominatimSlot = start + NOMINATIM_MIN_INTERVAL_MS;
  if (start > now) await sleep(start - now);
}

async function viaNominatim(q: string): Promise<Outcome> {
  const url =
    "https://nominatim.openstreetmap.org/search" +
    `?q=${encodeURIComponent(q)}&format=jsonv2&addressdetails=1&limit=1&countrycodes=us`;
  await nominatimTurn();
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
        city: normalizeCity(a?.city ?? a?.town ?? a?.village),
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

/** Cache key of a reverse lookup: the pin rounded to 4 decimals (about 11 m). */
export const reverseGeocodeKey = (lat: number, lon: number) =>
  `reverse:${lat.toFixed(4)},${lon.toFixed(4)}`;

type CityOutcome = { failed: false; city: string | null } | { failed: true };

type CensusPlace = { BASENAME?: string };

/** Census: the incorporated place (city/town) at the pin, else the census-designated place. */
async function reverseViaCensus(lat: number, lon: number): Promise<CityOutcome> {
  const url =
    "https://geocoding.geo.census.gov/geocoder/geographies/coordinates" +
    `?x=${lon}&y=${lat}&benchmark=Public_AR_Current&vintage=Current_Current` +
    `&layers=${encodeURIComponent("Incorporated Places,Census Designated Places")}&format=json`;
  try {
    const body = (await getJson(url)) as {
      result?: { geographies?: Record<string, CensusPlace[] | undefined> };
    };
    const g = body.result?.geographies ?? {};
    const name =
      g["Incorporated Places"]?.[0]?.BASENAME ??
      g["Census Designated Places"]?.[0]?.BASENAME;
    return { failed: false, city: normalizeCity(name) };
  } catch {
    return { failed: true };
  }
}

async function reverseViaNominatim(lat: number, lon: number): Promise<CityOutcome> {
  const url =
    "https://nominatim.openstreetmap.org/reverse" +
    `?lat=${lat}&lon=${lon}&format=jsonv2&zoom=10&addressdetails=1`;
  await nominatimTurn();
  try {
    const body = (await getJson(url, { "User-Agent": NOMINATIM_USER_AGENT })) as {
      address?: { city?: string; town?: string; village?: string; hamlet?: string };
    };
    const a = body.address;
    return { failed: false, city: normalizeCity(a?.city ?? a?.town ?? a?.village ?? a?.hamlet) };
  } catch {
    return { failed: true };
  }
}

/**
 * The city a map pin lies in (AGE-26), for units whose ads name no city: Census first,
 * Nominatim fallback, cached in the geocode cache by rounded pin. As with `geocode`, a
 * definitive "no city" is cached and a provider failure is not.
 */
export async function reverseGeocodeCity(
  lat: number,
  lon: number,
  cache: GeocodeCache,
): Promise<string | null> {
  const key = reverseGeocodeKey(lat, lon);
  const cached = await safeGet(cache, key);
  if (cached !== undefined) return cached?.city ?? null;
  const census = await reverseViaCensus(lat, lon);
  const answer =
    !census.failed && census.city ? census : await reverseViaNominatim(lat, lon);
  if (!answer.failed && answer.city) {
    const provider = answer === census ? "census" : "nominatim";
    await safeSet(cache, key, { lat, lon, city: answer.city, provider });
    return answer.city;
  }
  if (!census.failed && !answer.failed) await safeSet(cache, key, null);
  return null;
}
