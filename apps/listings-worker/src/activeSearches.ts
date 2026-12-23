import type { SearchWithId } from "./repository";

/** One active search as the scrape-listings skill reads it (scripts/active-searches.ts prints these). */
export type ScrapeSearch = {
  id: string;
  center: { lat: number; lon: number; label: string };
  radiusMiles: number;
  maxRentDollars: number;
  minBeds: number | null;
  minBaths: number | null;
  /** Where to start in each site's own UI before setting filters there. */
  start: { zillow: string; apartments_com: string };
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

export function toScrapeSearches(searches: SearchWithId[]): ScrapeSearch[] {
  return searches.map((s) => {
    const slug = citySlug(s.center.label);
    return {
      id: s.id,
      center: { lat: s.center.lat, lon: s.center.lon, label: s.center.label },
      radiusMiles: s.radiusMiles,
      maxRentDollars: Math.floor(s.maxRentCents / 100),
      minBeds: s.minBeds ?? null,
      minBaths: s.minBaths ?? null,
      start: {
        zillow: `https://www.zillow.com/${slug}/rentals/`,
        apartments_com: `https://www.apartments.com/${slug}/`,
      },
    };
  });
}
