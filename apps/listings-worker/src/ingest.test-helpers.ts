import { DEFAULT_SEARCH, type RawListing } from "@house/contracts";
import { vi } from "vitest";
import type { GeocodeHit } from "./geocode";
import type { IngestContext } from "./ingest";
import { createMemoryRepository, type MemoryRepository, type SearchWithId } from "./repository";
import type { SourceAdapter, SourceGap } from "./sources/types";

/** Fremont, the default search centre. */
export const HOME = { lat: DEFAULT_SEARCH.center.lat, lon: DEFAULT_SEARCH.center.lon };
/** ~0.0009 degrees of latitude is about 100 m. */
export const DLAT_PER_M = 0.0009 / 100;

export const SEARCH: SearchWithId = {
  id: "00000000-0000-4000-8000-0000000000aa",
  ...DEFAULT_SEARCH,
};

let seq = 0;

/** A plausible search-page listing inside the default search; override anything. */
export function rawListing(over: Partial<RawListing> = {}): RawListing {
  seq += 1;
  return {
    source: "craigslist",
    sourceListingId: `cl-${seq}`,
    url: `https://sfbay.craigslist.org/eby/apa/d/fremont/${seq}.html`,
    title: "Sunny 2BR near BART",
    priceText: "$2,500",
    beds: 2,
    baths: 1,
    sqft: 900,
    address: { street: "123 Main St", city: "Fremont", region: "CA", postal: "94538" },
    lat: HOME.lat,
    lon: HOME.lon,
    photos: [`https://images.craigslist.org/${seq}_600x450.jpg`],
    postedAt: null,
    ...over,
  };
}

/** Yields `listings` (reporting `gaps` first), then throws `failWith` if given. */
export function fakeAdapter(
  listings: RawListing[],
  opts: {
    failWith?: Error;
    gaps?: SourceGap[];
    detail?: (r: RawListing) => Promise<RawListing>;
  } = {},
): SourceAdapter & { searched: number } {
  const adapter = {
    source: "craigslist" as const,
    searched: 0,
    async *search(_c: unknown, onGap?: (g: SourceGap) => void) {
      adapter.searched++;
      for (const g of opts.gaps ?? []) onGap?.(g);
      for (const l of listings) yield l;
      if (opts.failWith) throw opts.failWith;
    },
    ...(opts.detail ? { detail: opts.detail } : {}),
  };
  return adapter;
}

export const NOW = new Date("2026-12-22T18:00:00Z");

export type TestContext = IngestContext & {
  repo: MemoryRepository;
  geocode: ReturnType<typeof vi.fn<(address: string) => Promise<GeocodeHit | null>>>;
  reverseGeocodeCity: ReturnType<typeof vi.fn<(lat: number, lon: number) => Promise<string | null>>>;
  hashPhoto: ReturnType<typeof vi.fn<(url: string) => Promise<bigint | null>>>;
};

/** Memory repo, the default search, geocoders that never match and photos that never hash. */
export function makeCtx(over: Partial<IngestContext> = {}): TestContext {
  const repo = createMemoryRepository({ searches: [SEARCH], now: () => NOW });
  return {
    repo,
    search: SEARCH,
    geocode: vi.fn<(address: string) => Promise<GeocodeHit | null>>(async () => null),
    reverseGeocodeCity: vi.fn<(lat: number, lon: number) => Promise<string | null>>(async () => null),
    hashPhoto: vi.fn<(url: string) => Promise<bigint | null>>(async () => null),
    now: () => NOW,
    ...over,
  } as TestContext;
}
