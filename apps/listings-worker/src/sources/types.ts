import type {
  ListingSource,
  RawListing,
  SearchCriteria,
} from "@house/contracts";

/** One scraping source. `search` must page until exhausted; `detail` enriches a single listing. */
export interface SourceAdapter {
  source: ListingSource;
  search(c: SearchCriteria): AsyncIterable<RawListing>;
  detail?(r: RawListing): Promise<RawListing>;
}
