import type { GalleryPlan } from "./gallery";
import { citiesWithin, searchBounds, type Bounds, type NearbyCity } from "./places";
import type { SearchWithId } from "./repository";

/** A results page to open, with what it covers. */
export type SiteUrl = { label: string; url: string };

/** One active search as the scrape-listings skill reads it (scripts/active-searches.ts prints these). */
export type ScrapeSearch = {
  id: string;
  center: { lat: number; lon: number; label: string };
  radiusMiles: number;
  maxRentDollars: number;
  minBeds: number | null;
  minBaths: number | null;
  /**
   * The whole radius (AGE-43): neither site has a radius filter, so the plan, not the
   * model, decides what is searched. `cities` are the listed places whose centre lies in
   * the radius, most people first; ingest still drops listings outside it.
   */
  coverage: { bounds: Bounds; cities: NearbyCity[] };
  /** The searches to run per site, in order, built here so the model never writes a URL. */
  sites: {
    /** One map-bounds search over `coverage.bounds`; the city searches if it fails. */
    zillow: { mode: "map_bounds"; urls: SiteUrl[]; fallbackUrls: SiteUrl[] };
    /** No usable bounds URL is known, so one city search per `coverage.cities`, in order. */
    apartments_com: { mode: "cities"; urls: SiteUrl[] };
  };
};

/** "San José, CA" -> "san-jose-ca", the city path both sites use. */
export function citySlug(label: string): string {
  return label
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Result pages the skill may read per source and run, all searches together (`perRun`),
 * and per results URL (`perUrl`). Apartments.com: 5 per city search, 80 per run
 * (orchestrator ruling on AGE-43), so with cities most people first the run cap cuts the
 * smallest ones. A source that stops at either cap is incomplete (no stale marking).
 */
export type PageCaps = {
  zillow: { perRun: number };
  apartments_com: { perUrl: number; perRun: number };
};
export const PAGE_CAPS: PageCaps = {
  zillow: { perRun: 25 },
  apartments_com: { perUrl: 5, perRun: 80 },
};

/** What scripts/active-searches.ts prints: where to write, for which day, and the searches. */
export type ScrapePlan = {
  /** Absolute path of apps/listings-worker/inbox. */
  inboxDir: string;
  /** Local run date (America/Los_Angeles), YYYY-MM-DD, for the inbox file names. */
  today: string;
  pageCaps: PageCaps;
  searches: ScrapeSearch[];
  /**
   * The gallery phase (AGE-58), after every source's search pages: the exact snippet the
   * JavaScript tool may run, and per source the detail pages to open, in order.
   */
  gallery?: GalleryPlan;
};

export function scrapePlan(
  searches: SearchWithId[],
  where: { inboxDir: string; today: string },
  gallery?: GalleryPlan,
): ScrapePlan {
  return {
    ...where,
    pageCaps: PAGE_CAPS,
    searches: toScrapeSearches(searches),
    ...(gallery ? { gallery } : {}),
  };
}

/** Zillow's map zoom for a box `lonSpan` degrees wide in a ~800 px map. */
function zillowZoom(lonSpan: number): number {
  return Math.max(1, Math.min(18, Math.floor(Math.log2((800 * 360) / (256 * lonSpan)))));
}

/**
 * A Zillow rentals search over a map area: `searchQueryState` with `mapBounds` and no
 * `usersSearchTerm` (a search term would replace the area with that place's boundary).
 */
export function zillowMapUrl(
  bounds: Bounds,
  f: { maxRentDollars: number; minBeds: number | null; minBaths: number | null },
): string {
  const off = { value: false };
  const state = {
    pagination: {},
    isMapVisible: true,
    isListVisible: true,
    mapBounds: { west: bounds.west, east: bounds.east, south: bounds.south, north: bounds.north },
    mapZoom: zillowZoom(bounds.east - bounds.west),
    filterState: {
      fr: { value: true },
      fsba: off,
      fsbo: off,
      nc: off,
      cmsn: off,
      auc: off,
      fore: off,
      mp: { max: f.maxRentDollars },
      ...(f.minBeds !== null ? { beds: { min: f.minBeds } } : {}),
      ...(f.minBaths !== null ? { baths: { min: f.minBaths } } : {}),
    },
  };
  return `https://www.zillow.com/homes/for_rent/?searchQueryState=${encodeURIComponent(JSON.stringify(state))}`;
}

export function toScrapeSearches(searches: SearchWithId[]): ScrapeSearch[] {
  return searches.map((s) => {
    const filters = {
      maxRentDollars: Math.floor(s.maxRentCents / 100),
      minBeds: s.minBeds ?? null,
      minBaths: s.minBaths ?? null,
    };
    const bounds = searchBounds(s.center, s.radiusMiles);
    const found = citiesWithin(s.center, s.radiusMiles);
    const cities = found.length ? found : [{ label: s.center.label, distanceMiles: 0 }];
    const cityUrls = (url: (slug: string) => string) =>
      cities.map((c) => ({ label: c.label, url: url(citySlug(c.label)) }));
    return {
      id: s.id,
      center: { lat: s.center.lat, lon: s.center.lon, label: s.center.label },
      radiusMiles: s.radiusMiles,
      ...filters,
      coverage: { bounds, cities },
      sites: {
        zillow: {
          mode: "map_bounds",
          urls: [
            {
              label: `${s.radiusMiles} mi around ${s.center.label} (map area)`,
              url: zillowMapUrl(bounds, filters),
            },
          ],
          fallbackUrls: cityUrls((slug) => `https://www.zillow.com/${slug}/rentals/`),
        },
        apartments_com: {
          mode: "cities",
          urls: cityUrls((slug) => `https://www.apartments.com/${slug}/`),
        },
      },
    };
  });
}
