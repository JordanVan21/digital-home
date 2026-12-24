import { describe, expect, it } from "vitest";
import { DEFAULT_SEARCH } from "@house/contracts";
import type { ActiveSearch } from "./repository";
import {
  MAX_SCRAPE_RADIUS_MILES,
  MAX_SEARCHES_PER_RUN,
  scrapeOwnerIdsFromEnv,
  selectScrapeSearches,
} from "./searchPolicy";

const search = (n: number, over: Partial<ActiveSearch> = {}): ActiveSearch => ({
  ...DEFAULT_SEARCH,
  id: `s${n}`,
  ownerId: "owner-a",
  createdAt: new Date(Date.UTC(2026, 11, n)).toISOString(),
  ...over,
});

describe("selectScrapeSearches (AGE-32)", () => {
  it("orders by created_at ascending, oldest first, whatever order they arrive in", () => {
    const { searches } = selectScrapeSearches([search(3), search(1), search(2)]);
    expect(searches.map((s) => s.id)).toEqual(["s1", "s2", "s3"]);
  });

  it("ties on created_at break on id, so the order is deterministic", () => {
    const at = "2026-12-01T00:00:00.000Z";
    const { searches } = selectScrapeSearches([
      search(1, { id: "b", createdAt: at }),
      search(2, { id: "a", createdAt: at }),
    ]);
    expect(searches.map((s) => s.id)).toEqual(["a", "b"]);
  });

  it("scrapes at most 5 per run; the rest are skipped with a reason, newest last", () => {
    expect(MAX_SEARCHES_PER_RUN).toBe(5);
    const all = [7, 6, 5, 4, 3, 2, 1].map((n) => search(n));
    const { searches, skipped } = selectScrapeSearches(all);
    expect(searches.map((s) => s.id)).toEqual(["s1", "s2", "s3", "s4", "s5"]);
    expect(skipped.map((k) => k.search.id)).toEqual(["s6", "s7"]);
    expect(skipped[0]!.reason).toBe("over the 5-search limit per run");
  });

  it("a radius over 50 miles is skipped with a reason and does not use up the cap", () => {
    expect(MAX_SCRAPE_RADIUS_MILES).toBe(50);
    const all = [
      search(1, { radiusMiles: 300 }),
      search(2, { radiusMiles: 50 }), // exactly the limit is fine
      ...[3, 4, 5, 6].map((n) => search(n)),
    ];
    const { searches, skipped } = selectScrapeSearches(all);
    expect(searches.map((s) => s.id)).toEqual(["s2", "s3", "s4", "s5", "s6"]);
    expect(skipped).toEqual([{ search: all[0], reason: "radius 300 mi is over the 50 mi limit" }]);
  });

  it("an allowlist keeps only those owners' searches; others are left out silently", () => {
    const all = [search(1, { ownerId: "owner-a" }), search(2, { ownerId: "jordan" }), search(3, { ownerId: "owner-b" })];
    const { searches, skipped, excludedByOwner } = selectScrapeSearches(all, {
      ownerIds: ["owner-a", "owner-b"],
    });
    expect(searches.map((s) => s.id)).toEqual(["s1", "s3"]);
    expect(skipped).toEqual([]);
    expect(excludedByOwner).toBe(1);
  });

  it("no allowlist (unset or empty) keeps every owner", () => {
    const all = [search(1, { ownerId: "owner-a" }), search(2, { ownerId: "jordan" })];
    expect(selectScrapeSearches(all).searches).toHaveLength(2);
    expect(selectScrapeSearches(all, { ownerIds: [] }).searches).toHaveLength(2);
  });

  it("the allowlist applies before the cap: another owner's searches never take a slot", () => {
    const all = [
      ...[1, 2, 3, 4, 5].map((n) => search(n, { ownerId: "jordan" })),
      search(6, { ownerId: "owner-a" }),
    ];
    const { searches } = selectScrapeSearches(all, { ownerIds: ["owner-a"] });
    expect(searches.map((s) => s.id)).toEqual(["s6"]);
  });
});

describe("scrapeOwnerIdsFromEnv", () => {
  it("splits on commas, trims and drops blanks; unset or blank is no allowlist", () => {
    expect(scrapeOwnerIdsFromEnv({ LISTINGS_SCRAPE_USER_IDS: " a , b,,c " })).toEqual(["a", "b", "c"]);
    expect(scrapeOwnerIdsFromEnv({})).toBeUndefined();
    expect(scrapeOwnerIdsFromEnv({ LISTINGS_SCRAPE_USER_IDS: " , " })).toBeUndefined();
  });
});
