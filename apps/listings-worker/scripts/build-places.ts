/**
 * Regenerate src/data/us-places.json (AGE-43), the place list the scrape plan picks
 * Apartments.com (and Zillow fallback) city searches from. Input is the Census 2010
 * Gazetteer places file (it is the last one with housing-unit counts, which order the
 * cities; coordinates are the Census internal points):
 *   curl -O https://www2.census.gov/geo/docs/maps-data/data/gazetteer/Gaz_places_national.zip
 *   unzip Gaz_places_national.zip -d /tmp/gaz
 *   pnpm --filter @house/listings-worker exec tsx scripts/build-places.ts /tmp/gaz/Gaz_places_national.txt
 * Offline and deterministic: same input, same output.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { placeLabel } from "../src/placeLabel.js";

/** Places with fewer housing units are left out; a neighbour's city search covers them. */
const MIN_HOUSING_UNITS = 10_000;

const input = process.argv[2];
if (!input) {
  console.error("usage: build-places.ts <Gaz_places_national.txt>");
  process.exit(2);
}
const [header, ...lines] = readFileSync(input, "latin1").split(/\r?\n/);
const cols = header!.split("\t").map((c) => c.trim());
const col = (name: string) => {
  const i = cols.indexOf(name);
  if (i < 0) throw new Error(`column ${name} missing; is this the 2010 places Gazetteer?`);
  return i;
};
const [usps, name, hu, lat, lon] = ["USPS", "NAME", "HU10", "INTPTLAT", "INTPTLONG"].map(col);

const places: [string, number, number, number][] = [];
for (const line of lines) {
  if (!line.trim()) continue;
  const f = line.split("\t").map((s) => s.trim());
  const units = Number(f[hu!]);
  if (!(units >= MIN_HOUSING_UNITS)) continue;
  const label = placeLabel(f[name!]!, f[usps!]!);
  if (!label) continue;
  places.push([label, Number(f[lat!]), Number(f[lon!]), units]);
}
places.sort((a, b) => b[3] - a[3] || a[0].localeCompare(b[0]));

const out = fileURLToPath(new URL("../src/data/us-places.json", import.meta.url));
writeFileSync(
  out,
  `{\n"source": "US Census 2010 Gazetteer, places with at least ${MIN_HOUSING_UNITS} housing units: [label, lat, lon, housingUnits]",\n"places": [\n${places.map((p) => JSON.stringify(p)).join(",\n")}\n]\n}\n`,
);
console.log(`wrote ${places.length} places to ${out}`);
