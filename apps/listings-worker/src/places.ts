import type { LatLon } from "@house/contracts";
import { haversineMiles } from "@house/listings";
import placesFile from "./data/us-places.json";

export { placeLabel } from "./placeLabel";

/** `[label, lat, lon, housingUnits, population]`, e.g. `["San Jose, CA", 37.296933, -121.819306, 314038, 945942]`. */
export type Place = [label: string, lat: number, lon: number, housingUnits: number, population: number];

/**
 * US places with at least 10,000 housing units (Census 2010 Gazetteer; regenerate with
 * scripts/build-places.ts), with their 2010 population. Most people first.
 */
export const US_PLACES = placesFile.places as Place[];

export type Bounds = { south: number; west: number; north: number; east: number };

const round6 = (v: number) => Number(v.toFixed(6));

/** The lat/lon box that just contains the circle of `radiusMiles` around `center`. */
export function searchBounds(center: LatLon, radiusMiles: number): Bounds {
  // One degree of latitude is 69.09 mi (2πR/360, R = 3958.8 mi as in haversineMiles).
  const dLat = radiusMiles / 69.09;
  const dLon = dLat / Math.cos((center.lat * Math.PI) / 180);
  return {
    south: round6(center.lat - dLat),
    west: round6(center.lon - dLon),
    north: round6(center.lat + dLat),
    east: round6(center.lon + dLon),
  };
}

export type NearbyCity = { label: string; distanceMiles: number };

/**
 * Places whose centre lies within `radiusMiles` of `center`, most people first (so a run
 * that hits the source's page cap has covered the biggest markets and drops the smallest),
 * with the distance to one decimal. A population tie goes to the nearer place, then the name.
 */
export function citiesWithin(
  center: LatLon,
  radiusMiles: number,
  places: readonly Place[] = US_PLACES,
): NearbyCity[] {
  return places
    .map(([label, lat, lon, , population]) => ({ label, population, d: haversineMiles(center, { lat, lon }) }))
    .filter((p) => p.d <= radiusMiles)
    .sort((a, b) => b.population - a.population || a.d - b.d || a.label.localeCompare(b.label))
    .map((p) => ({ label: p.label, distanceMiles: Math.round(p.d * 10) / 10 }));
}
