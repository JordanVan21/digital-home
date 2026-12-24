// Place lookup for the Search editor: Photon (OpenStreetMap-based, built for search-as-you-type),
// called straight from the browser. No Google (its terms forbid keeping coordinates).
import type { GeoMatch } from "./data";

export const PHOTON_URL = "https://photon.komoot.io/api/";

const STATES: Record<string, string> = {
  Alabama: "AL", Alaska: "AK", Arizona: "AZ", Arkansas: "AR", California: "CA", Colorado: "CO", Connecticut: "CT",
  Delaware: "DE", "District of Columbia": "DC", Florida: "FL", Georgia: "GA", Hawaii: "HI", Idaho: "ID", Illinois: "IL",
  Indiana: "IN", Iowa: "IA", Kansas: "KS", Kentucky: "KY", Louisiana: "LA", Maine: "ME", Maryland: "MD",
  Massachusetts: "MA", Michigan: "MI", Minnesota: "MN", Mississippi: "MS", Missouri: "MO", Montana: "MT",
  Nebraska: "NE", Nevada: "NV", "New Hampshire": "NH", "New Jersey": "NJ", "New Mexico": "NM", "New York": "NY",
  "North Carolina": "NC", "North Dakota": "ND", Ohio: "OH", Oklahoma: "OK", Oregon: "OR", Pennsylvania: "PA",
  "Rhode Island": "RI", "South Carolina": "SC", "South Dakota": "SD", Tennessee: "TN", Texas: "TX", Utah: "UT",
  Vermont: "VT", Virginia: "VA", Washington: "WA", "West Virginia": "WV", Wisconsin: "WI", Wyoming: "WY",
};
const CITY = new Set(["city", "town", "village", "county", "state", "locality"]);
const NEIGHBORHOOD = new Set(["district", "neighbourhood", "suburb", "quarter"]);
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** Untrusted Photon GeoJSON -> US-only matches, labelled like "San Jose, Santa Clara County, CA". */
export function parsePhoton(json: unknown): GeoMatch[] {
  const features = (json as { features?: unknown } | null)?.features;
  if (!Array.isArray(features)) return [];
  const out: GeoMatch[] = [];
  const seen = new Set<string>();
  for (const f of features as Record<string, unknown>[]) {
    const p = (f?.properties ?? {}) as Record<string, unknown>;
    const c = (f?.geometry as { coordinates?: unknown } | undefined)?.coordinates;
    if (p.countrycode !== "US" || !Array.isArray(c)) continue;
    const [lon, lat] = c as number[];
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const name = str(p.name);
    const city = str(p.city);
    const county = str(p.county);
    const stateName = str(p.state);
    const state = (stateName && STATES[stateName]) || stateName;
    const type = str(p.type) ?? "";
    const isCity = CITY.has(type);
    const kind: GeoMatch["kind"] = isCity ? "city" : NEIGHBORHOOD.has(type) ? "neighborhood" : "address";
    const street = str(p.street);
    const house = str(p.housenumber);
    const first = name ?? (street ? `${house ? `${house} ` : ""}${street}` : null);
    const parts = isCity
      ? [first, type === "city" || type === "town" || type === "village" ? (county && !/county$/i.test(county) ? `${county} County` : county) : null, state]
      : [first, city && city !== first ? city : null, state];
    const clean = parts.filter((x): x is string => Boolean(x));
    if (clean.length === 0) continue;
    const label = clean.join(", ");
    if (seen.has(label)) continue;
    seen.add(label);
    out.push({ label, lat: Math.round(lat * 1e6) / 1e6, lon: Math.round(lon * 1e6) / 1e6, kind });
  }
  return out;
}

const cache = new Map<string, GeoMatch[]>();

/** One lookup; answers are kept for the page session. Throws when Photon can't be reached. */
export async function searchPhoton(
  q: string,
  near: { lat: number; lon: number } | undefined,
  signal?: AbortSignal,
  doFetch: typeof fetch = fetch,
): Promise<GeoMatch[]> {
  const key = q.trim().toLowerCase().replace(/\s+/g, " ");
  const hit = cache.get(key);
  if (hit) return hit;
  const params = new URLSearchParams({ q: q.trim(), limit: "5", lang: "en" });
  if (near) {
    params.set("lat", String(near.lat));
    params.set("lon", String(near.lon));
  }
  const res = await doFetch(`${PHOTON_URL}?${params}`, { signal });
  if (!res.ok) throw new Error(`Place lookup failed (${res.status}).`);
  const matches = parsePhoton(await res.json());
  cache.set(key, matches);
  return matches;
}
export const clearPhotonCache = () => cache.clear();
