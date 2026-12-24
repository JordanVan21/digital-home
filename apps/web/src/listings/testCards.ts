import type { RunSummary, UnitCard } from "./data";

/** Test apartment with sensible defaults. */
export function makeCard(over: Partial<UnitCard> = {}): UnitCard {
  return {
    id: "u1",
    title: "1234 N 1st St",
    priceCents: 245000,
    priceMinCents: 245000,
    priceMaxCents: 245000,
    beds: 2,
    baths: 1,
    sqft: 850,
    city: "San Jose",
    street: "1234 N 1st St",
    distanceMiles: 8.43,
    lat: 37.3382,
    lon: -121.8863,
    photos: ["https://img/1.jpg", "https://img/2.jpg", "https://img/3.jpg"],
    placeId: null,
    placeKind: null,
    status: "active",
    postings: [
      {
        source: "craigslist",
        url: "https://sfbay.craigslist.org/1",
        title: "Sunny 2bd",
        priceCents: 245000,
      },
    ],
    flags: [],
    decision: null,
    firstSeenAt: "2026-12-20T18:00:00Z",
    kind: "apartment",
    ...over,
  };
}

export function makeRun(over: Partial<RunSummary> = {}): RunSummary {
  return {
    source: "craigslist",
    status: "ok",
    runDate: "2026-12-22",
    startedAt: "2026-12-22T16:00:00Z",
    lastOkStartedAt: "2026-12-22T16:00:00Z",
    finishedAt: "2026-12-22T16:09:00Z",
    counts: {
      found: 4612,
      new: 42,
      updated: 37,
      merged: 9,
      filtered: { over_budget: 100, outside_radius: 20 },
      parseFailures: 12,
      skippedDetails: 0,
      gaps: {},
    },
    error: null,
    ...over,
  };
}
