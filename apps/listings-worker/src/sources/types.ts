import type {
  ListingSource,
  RawListing,
  SearchCriteria,
} from "@house/contracts";

export type GapKind = "parse_failure" | "supplement_failed" | "band_saturated";

/** Listings an adapter knows or suspects it missed. Never silent: the caller records these. */
export type SourceGap = { kind: GapKind; detail: string; count: number };

/** One scraping source. `search` must page until exhausted; `detail` enriches a single listing. */
export interface SourceAdapter {
  source: ListingSource;
  /** Gaps that do not stop the search are reported through `onGap`; fatal failures throw. */
  search(
    c: SearchCriteria,
    onGap?: (g: SourceGap) => void,
  ): AsyncIterable<RawListing>;
  detail?(r: RawListing): Promise<RawListing>;
}
