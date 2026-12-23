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
    expect(s.reviews).toEqual([
      { userId: "user", unitId: u, decision: "pass" },
    ]);
    expect(s.staleCalls).toHaveLength(1);
    s.units[0]!.status = "possibly_gone";
    expect(repo.inspect().units[0]!.status).toBe("active");
  });
});
