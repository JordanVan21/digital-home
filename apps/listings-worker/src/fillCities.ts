import type { reverseGeocodeCity as reverseGeocodeCityFn } from "./geocode";
import type { ListingRepository } from "./repository";

export type FillCitiesCounts = {
  /** Real units with a pin and no city that this pass looked up. */
  selected: number;
  /** Of those, units that got a city (in a dry run: would have). */
  filled: number;
  /** Pins no geocoder could place in a city (or a provider was down; a rerun retries those). */
  noCity: number;
};

export type FillCitiesResult = {
  dryRun: boolean;
  counts: FillCitiesCounts;
  /** Units filled per city. */
  cities: Record<string, number>;
  stopped?: string;
};

/**
 * Give real units that have a map pin but no city the city the pin lies in (AGE-26):
 * an ad without a city never matches the city filter. Keyless reverse geocoding (Census,
 * Nominatim fallback), cached by rounded pin. A known city is never overwritten. Reads no
 * listing site, so it takes no source lock. A dry run still looks pins up (filling the
 * geocode cache, so the real run is quick) but changes no unit.
 */
export async function fillCities(
  deps: { repo: ListingRepository; reverseGeocodeCity: typeof reverseGeocodeCityFn },
  opts: { dryRun: boolean; limit?: number; deadlineAt?: number; clock?: () => number },
): Promise<FillCitiesResult> {
  const counts: FillCitiesCounts = { selected: 0, filled: 0, noCity: 0 };
  const cities: Record<string, number> = {};
  const units = (await deps.repo.realUnitsNewestFirst()).filter(
    (u) => !u.city && u.lat !== null && u.lon !== null,
  );
  const clock = opts.clock ?? Date.now;
  for (const u of units.slice(0, opts.limit ?? units.length)) {
    if (opts.deadlineAt !== undefined && clock() >= opts.deadlineAt)
      return { dryRun: opts.dryRun, counts, cities, stopped: "deadline exceeded" };
    counts.selected++;
    const city = await deps.reverseGeocodeCity(u.lat!, u.lon!, deps.repo.geocodeCache);
    if (!city) {
      counts.noCity++;
      continue;
    }
    if (!opts.dryRun && (await deps.repo.fillUnit(u.id, { city })).length === 0) continue;
    counts.filled++;
    cities[city] = (cities[city] ?? 0) + 1;
  }
  return { dryRun: opts.dryRun, counts, cities };
}

export function formatFillCities(r: FillCitiesResult): string {
  const rows: [string, number][] = [
    ["selected", r.counts.selected],
    ["filled", r.counts.filled],
    ["no_city", r.counts.noCity],
  ];
  const byCity = Object.entries(r.cities).sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
  const width = Math.max(...[...rows, ...byCity].map(([k]) => k.length)) + 2;
  const line = ([k, v]: [string, number]) => `${k.padEnd(width)}${v}`;
  return [
    ...(r.dryRun ? ["(dry run: nothing written)"] : []),
    ...rows.map(line),
    ...(byCity.length ? ["", ...byCity.map(line)] : []),
    ...(r.stopped ? ["", `stopped early: ${r.stopped}`] : []),
  ].join("\n");
}
