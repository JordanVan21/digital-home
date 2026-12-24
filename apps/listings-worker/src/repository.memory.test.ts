import { describe, expect, it } from "vitest";
import { runRepositoryContract } from "./repository.contract";
import { createMemoryRepository } from "./repository";
import { DEFAULT_SEARCH, type NormalizedPosting } from "@house/contracts";

runRepositoryContract(
  "memory repository",
  async () => {
    const searchId = "00000000-0000-4000-8000-000000000001";
    const repo = createMemoryRepository({
      searches: [{ id: searchId, ...DEFAULT_SEARCH, minBeds: 1 }],
    });
    return {
      repo,
      searchId,
      search: { ...DEFAULT_SEARCH, minBeds: 1 },
      inspect: {
        async matches(s, u) {
          return repo
            .inspect()
            .matches.filter((x) => x.searchId === s && x.unitId === u);
        },
        async postingPhotos(source, id) {
          const p = repo
            .inspect()
            .postings.find(
              (x) => x.source === source && x.sourceListingId === id,
            );
          return p ? p.photos : null;
        },
        async postingFlags(source, id) {
          const p = repo
            .inspect()
            .postings.find(
              (x) => x.source === source && x.sourceListingId === id,
            );
          return p ? p.flags : null;
        },
        async writeUnsourcedFact(postingId, col, value) {
          repo.writeUnsourcedFact(postingId, col, value);
        },
        async addReview(unitId, decision, decidedAt) {
          repo.addReview("test-user", unitId, decision, decidedAt);
        },
        async reviews(unitId) {
          return repo
            .inspect()
            .reviews.filter((r) => r.unitId === unitId)
            .map((r) => ({ decision: r.decision, decidedAt: r.decidedAt }));
        },
        async priceHistory(source, id) {
          const s = repo.inspect();
          const p = s.postings.find(
            (x) => x.source === source && x.sourceListingId === id,
          );
          return s.priceHistory
            .filter((h) => h.postingId === p?.id)
            .map((h) => h.priceCents);
        },
        async run(id) {
          const r = repo.inspect().runs.find((x) => x.id === id);
          return r
            ? {
                status: r.status,
                counts: r.counts,
                error: r.error,
                finished: r.status !== "running",
              }
            : null;
        },
      },
    };
  },
  async () => {},
);

describe("memory repository inspect()", () => {
  it("exposes snapshots, reviews, price history and stale calls", async () => {
    const repo = createMemoryRepository();
    const p: NormalizedPosting = {
      source: "fixture",
      sourceListingId: "x1",
      url: "https://f.test/1",
      title: "t",
      priceCents: 100,
      beds: 1,
      baths: 1,
      sqft: null,
      street: null,
      unit: null,
      city: null,
      region: null,
      postal: null,
      location: null,
      photos: [],
      postedAt: null,
      flags: [],
      raw: null,
    };
    const u = await repo.createUnit(p, "fp", null);
    await repo.upsertPosting(u, p);
    await repo.upsertPosting(u, { ...p, priceCents: 90 });
    repo.addReview("user", u, "like");
    repo.addReview("user", u, "pass");
    await repo.markStale("fixture", new Date(0));
    const s = repo.inspect();
    expect(s.units).toHaveLength(1);
    expect(s.priceHistory.map((h) => h.priceCents)).toEqual([100, 90]);
    expect(s.reviews).toMatchObject([
      { userId: "user", unitId: u, decision: "pass" },
    ]);
    expect(s.reviews[0]!.decidedAt).toBeInstanceOf(Date);
    expect(s.staleCalls).toHaveLength(1);
    s.units[0]!.status = "possibly_gone";
    expect(repo.inspect().units[0]!.status).toBe("active");
  });
});

describe("markStale per-source windows (AGE-42)", () => {
  const DAY = 24 * 3600 * 1000;
  const posting = (source: NormalizedPosting["source"], id: string): NormalizedPosting => ({
    source,
    sourceListingId: id,
    url: `https://example.test/${id}`,
    title: "t",
    priceCents: 250000,
    beds: 1,
    baths: 1,
    sqft: null,
    street: "1 A St",
    unit: null,
    city: "Fremont",
    region: "CA",
    postal: null,
    location: null,
    photos: [],
    postedAt: null,
    flags: [],
    raw: null,
  });

  it("a posting from a twice-weekly source counts as current for its own longer window", async () => {
    let t = new Date("2026-12-17T16:30:00Z"); // Thursday: Zillow and Craigslist see it
    const repo = createMemoryRepository({ now: () => t });
    const u = await repo.createUnit(posting("craigslist", "cl1"), "fp", null);
    await repo.upsertPosting(u, posting("craigslist", "cl1"));
    await repo.upsertPosting(u, posting("zillow", "z1"));

    // Monday 08:00, Craigslist's complete run (before the Chrome step): its ad is gone,
    // Zillow last showed it 4 days ago.
    t = new Date(t.getTime() + 4 * DAY);
    const cut = (days: number) => new Date(t.getTime() - days * DAY);
    expect(await repo.markStale("craigslist", cut(3), { zillow: cut(8) })).toBe(0);
    expect(repo.inspect().units[0]!.status).toBe("active");
    // The single-window sweep would have retired it.
    expect(await repo.markStale("craigslist", cut(3))).toBe(1);
  });

  it("still retires the unit once the longer window has passed too", async () => {
    let t = new Date("2026-12-17T16:30:00Z");
    const repo = createMemoryRepository({ now: () => t });
    const u = await repo.createUnit(posting("craigslist", "cl1"), "fp", null);
    await repo.upsertPosting(u, posting("craigslist", "cl1"));
    await repo.upsertPosting(u, posting("zillow", "z1"));
    t = new Date(t.getTime() + 9 * DAY);
    const cut = (days: number) => new Date(t.getTime() - days * DAY);
    expect(await repo.markStale("craigslist", cut(3), { zillow: cut(8) })).toBe(1);
    expect(repo.inspect().staleCalls).toEqual([
      { source: "craigslist", notSeenSince: cut(3), bySource: { zillow: cut(8) } },
    ]);
  });
});
