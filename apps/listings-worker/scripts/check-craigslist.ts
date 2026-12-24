/**
 * Manual live check (hits the network, ~2 s per request):
 *   pnpm --filter @house/listings-worker exec tsx scripts/check-craigslist.ts
 * Iterates the whole default search WITHOUT fetching detail pages and compares the
 * count with the site-reported total.
 */
import { DEFAULT_SEARCH } from "@house/contracts";
import {
  craigslistAdapter,
  fetchSiteTotal,
  type SourceGap,
} from "../src/sources/craigslist.js";

const started = Date.now();
const ids = new Set<string>();
let count = 0;
let noLatLon = 0;
let noPrice = 0;

const gaps: SourceGap[] = [];
for await (const l of craigslistAdapter.search(DEFAULT_SEARCH, (g) =>
  gaps.push(g),
)) {
  count++;
  ids.add(l.sourceListingId);
  if (l.lat == null || l.lon == null) noLatLon++;
  if (!l.priceText) noPrice++;
}
const total = await fetchSiteTotal(DEFAULT_SEARCH);

console.log(`listings iterated:  ${count}`);
console.log(`unique ids:         ${ids.size}`);
console.log(`site total:         ${total ?? "unavailable"}`);
if (total)
  console.log(
    `difference:         ${(((count - total) / total) * 100).toFixed(2)}%`,
  );
console.log(`missing lat/lon:    ${noLatLon}`);
console.log(`missing price:      ${noPrice}`);
console.log(
  `elapsed:            ${Math.round((Date.now() - started) / 1000)}s`,
);
