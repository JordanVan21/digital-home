import type {
  GapKind,
  ListingSource,
  RawListing,
  SearchCriteria,
} from "@house/contracts";

export type { GapKind };

/** Listings an adapter knows or suspects it missed. Never silent: the caller records these. */
export type SourceGap = { kind: GapKind; detail: string; count: number };

/**
 * A detail page that could not be read. `status` is the HTTP status (null for a
 * network error); `gone` means the source says the posting no longer exists.
 */
export class DetailError extends Error {
  readonly gone: boolean;
  constructor(
    message: string,
    readonly status: number | null,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "DetailError";
    this.gone = status === 404 || status === 410;
  }
}

/** One scraping source. `search` must page until exhausted; `detail` enriches a single listing. */
export interface SourceAdapter {
  source: ListingSource;
  /** Gaps that do not stop the search are reported through `onGap`; fatal failures throw. */
  search(
    c: SearchCriteria,
    onGap?: (g: SourceGap) => void,
  ): AsyncIterable<RawListing>;
  /** Rejects (preferably with a DetailError) when the page cannot be read; never fakes success. */
  detail?(r: RawListing): Promise<RawListing>;
}
