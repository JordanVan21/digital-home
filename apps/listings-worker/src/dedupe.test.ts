import type { NormalizedPosting } from "@house/contracts";
import { describe, expect, it, vi } from "vitest";
import { dedupeUnits, formatDedupe } from "./dedupe";
import { DLAT_PER_M, HOME, SEARCH } from "./ingest.test-helpers";
import { createMemoryRepository, type ListingRepository } from "./repository";

const H = 0x0123456789abcdefn;

let seq = 0;
function posting(over: Partial<NormalizedPosting> = {}): NormalizedPosting {
  seq += 1;
  return {
    source: "craigslist",
    sourceListingId: `d-${seq}`,
    url: `https://sfbay.craigslist.org/${seq}.html`,
    title: "Studio",
    priceCents: 210000,
    beds: 0,
    baths: 1,
    sqft: 450,
    street: "39438 Stratton Common",
    unit: null,
    city: "Fremont",
    region: "CA",
    postal: "94538",
    location: { ...HOME },
    photos: [`https://images.craigslist.org/${seq}.jpg`],
    postedAt: null,
    flags: [],
    raw: null,
    ...over,
  };
}

/** A memory repo whose clock moves a minute per call, so units have distinct first-seen times. */
function setup() {
  let t = Date.parse("2026-12-01T00:00:00Z");
  const repo = createMemoryRepository({
    searches: [SEARCH],
    now: () => new Date((t += 60_000)),
  });
  const seed = async (
    over: Partial<NormalizedPosting> = {},
    hash: bigint | null = H,
  ) => {
    const p = posting(over);
    const id = await repo.createUnit(p, null, hash);
    await repo.upsertPosting(id, p);
    await repo.recordMatch(SEARCH.id, id, 1);
    return id;
  };
  return { repo, seed };
}

describe("dedupeUnits", () => {
  it("merges a newer unit missing beds into the older one missing baths (AGE-22)", async () => {
    const { repo, seed } = setup();
    const older = await seed({ beds: null, baths: 1 });
    const newer = await seed({
      beds: 0,
      baths: null,
      city: null,
      location: { lat: HOME.lat + 20 * DLAT_PER_M, lon: HOME.lon },
    });
    repo.addReview("user-1", newer, "like");

    const r = await dedupeUnits(repo, { dryRun: false });
    expect(r.pairs).toHaveLength(1);
    expect(r.pairs[0]).toMatchObject({ keep: { id: older }, drop: { id: newer } });
    expect(r.pairs[0]!.score).toBeGreaterThanOrEqual(0.75);
    expect(r.counts).toMatchObject({ merged: 1, postings: 1, reviews: 1, failed: 0 });

    const s = repo.inspect();
    expect(s.units.map((u) => u.id)).toEqual([older]);
    expect(s.units[0]).toMatchObject({ beds: 0, baths: 1 });
    expect(s.postings.every((p) => p.unitId === older)).toBe(true);
    expect(s.matches).toEqual([{ searchId: SEARCH.id, unitId: older, distanceMiles: 1 }]);
    expect(s.reviews).toMatchObject([{ userId: "user-1", unitId: older, decision: "like" }]);
  });

  it("the merged unit refills unknown facts from all its postings, never overwriting (AGE-24)", async () => {
    const log = vi.fn();
    const { repo, seed } = setup();
    const older = await seed({ sqft: null });
    // A posting on the older unit knows a size its unit never took.
    await repo.upsertPosting(older, posting({ sqft: 450 }));
    await seed({ sqft: null });
    const r = await dedupeUnits(repo, { dryRun: false, log });
    expect(r.counts).toMatchObject({ merged: 1, factsFilled: 1, conflicts: 0 });
    expect(repo.inspect().units[0]).toMatchObject({ id: older, sqft: 450 });
  });

  it("--dry-run proposes the same pairs and changes nothing", async () => {
    const { repo, seed } = setup();
    await seed({ beds: null });
    await seed({ baths: null });
    const before = repo.inspect();
    const r = await dedupeUnits(repo, { dryRun: true });
    expect(r.pairs).toHaveLength(1);
    expect(r.counts).toMatchObject({ proposed: 1, merged: 0 });
    expect(repo.inspect()).toEqual(before);
  });

  it("keeps different floor plans that share a building photo apart", async () => {
    const { repo, seed } = setup();
    await seed({ beds: 1, baths: 1 });
    await seed({ beds: 2, baths: 1 });
    await seed({ beds: 1, baths: 2 });
    const r = await dedupeUnits(repo, { dryRun: false });
    expect(r.pairs).toEqual([]);
    expect(repo.inspect().units).toHaveLength(3);
  });

  it("keeps known floor-plan sizes more than 10% apart separate, even with beds unknown", async () => {
    const { repo, seed } = setup();
    await seed({ beds: null, sqft: 377, priceCents: 253200 });
    await seed({ beds: 1, sqft: 537, priceCents: 270700 });
    await seed({ beds: 2, sqft: 1350, priceCents: 280000, location: { lat: HOME.lat + 1000 * DLAT_PER_M, lon: HOME.lon } });
    await seed({ beds: 2, sqft: 600, priceCents: 270000, location: { lat: HOME.lat + 1000 * DLAT_PER_M, lon: HOME.lon } });
    expect((await dedupeUnits(repo, { dryRun: true })).pairs).toEqual([]);
  });

  it("merges when one size is unknown or the sizes are within 10%", async () => {
    const { repo, seed } = setup();
    await seed({ beds: null, sqft: 900 });
    await seed({ sqft: 850 });
    const far = { lat: HOME.lat + 1000 * DLAT_PER_M, lon: HOME.lon };
    await seed({ beds: null, sqft: null, location: far });
    await seed({ sqft: 450, location: far });
    expect((await dedupeUnits(repo, { dryRun: false })).counts.merged).toBe(2);
  });

  it("merges a repost that leads with a different photo at the same numbered street (AGE-35)", async () => {
    // 100 Callan St.: the same studio, $2,695, 480 sq ft, photos 28+ bits apart.
    const { repo, seed } = setup();
    const at = { street: "100 Callan St.", city: "San Leandro", beds: 0, baths: 1, sqft: 480, priceCents: 269500 };
    const older = await seed(at, 0n);
    const newer = await seed({ ...at, location: { lat: HOME.lat + 5 * DLAT_PER_M, lon: HOME.lon } }, 0xffffffffffffffffn);
    // Another plan at the address, also with its own photo, stays apart.
    await seed({ ...at, sqft: 419, beds: null, priceCents: 235100 }, 0x0f0f0f0f0f0f0f0fn);
    const r = await dedupeUnits(repo, { dryRun: true });
    expect(r.pairs.map((p) => [p.keep.id, p.drop.id])).toEqual([[older, newer]]);
  });

  it("merges a street spelled without its suffix", async () => {
    const { repo, seed } = setup();
    const older = await seed({ street: "42000 Osgood Rd" });
    await seed({ street: "42000 Osgood", beds: null });
    const r = await dedupeUnits(repo, { dryRun: false });
    expect(r.counts.merged).toBe(1);
    expect(repo.inspect().units.map((u) => u.id)).toEqual([older]);
  });

  it("leaves a different street at the same pin alone", async () => {
    const { repo, seed } = setup();
    await seed({ street: "100 Main St" });
    await seed({ street: "100 Main Ave", beds: null });
    expect((await dedupeUnits(repo, { dryRun: false })).pairs).toEqual([]);
  });

  it("never touches test fixtures", async () => {
    const { repo, seed } = setup();
    await seed({ source: "fixture", beds: null });
    await seed({ source: "fixture" });
    const r = await dedupeUnits(repo, { dryRun: false });
    expect(r.counts.examined).toBe(0);
    expect(repo.inspect().units).toHaveLength(2);
  });

  it("folds a chain of reposts into the oldest unit, re-reading each unit after earlier merges", async () => {
    const { repo, seed } = setup();
    const oldest = await seed({ beds: null, baths: null });
    await seed({ beds: null, baths: 1 });
    await seed({ beds: 0, baths: null });
    const r = await dedupeUnits(repo, { dryRun: false });
    expect(r.counts.merged).toBe(2);
    const s = repo.inspect();
    expect(s.units.map((u) => u.id)).toEqual([oldest]);
    expect(s.units[0]).toMatchObject({ beds: 0, baths: 1 });
    expect(s.postings).toHaveLength(3);
  });

  it("a merged unit's filled beds stop it merging into a different plan", async () => {
    const { repo, seed } = setup();
    const oneBed = await seed({ beds: 1 });
    const middle = await seed({ beds: null });
    const newest = await seed({ beds: 0 });
    const r = await dedupeUnits(repo, { dryRun: false });
    // newest (0-bed) clashes with the 1-bed, so it joins `middle`; `middle`, now known to
    // be a 0-bed, no longer fits the 1-bed either.
    expect(r.pairs.map((p) => [p.keep.id, p.drop.id])).toEqual([[middle, newest]]);
    expect(repo.inspect().units.map((u) => u.id).sort()).toEqual([oneBed, middle].sort());
  });

  it("--exclude keeps the listed units out of every pair", async () => {
    const { repo, seed } = setup();
    const older = await seed({ beds: null });
    const newer = await seed({ baths: null });
    expect((await dedupeUnits(repo, { dryRun: false, exclude: [older] })).pairs).toEqual([]);
    expect((await dedupeUnits(repo, { dryRun: false, exclude: [newer] })).pairs).toEqual([]);
    expect((await dedupeUnits(repo, { dryRun: false })).counts.merged).toBe(1);
  });

  it("stops after --limit pairs", async () => {
    const { repo, seed } = setup();
    for (const lat of [0, 1000, 2000]) {
      const location = { lat: HOME.lat + lat * DLAT_PER_M, lon: HOME.lon };
      await seed({ location, beds: null });
      await seed({ location });
    }
    const r = await dedupeUnits(repo, { dryRun: false, limit: 2 });
    expect(r.counts.merged).toBe(2);
    expect(repo.inspect().units).toHaveLength(4);
  });

  it("counts a failed merge and carries on; three in a row stop the pass", async () => {
    const fourPairs = async () => {
      const { repo, seed } = setup();
      for (const lat of [0, 1000, 2000, 3000]) {
        const location = { lat: HOME.lat + lat * DLAT_PER_M, lon: HOME.lon };
        await seed({ location, beds: null });
        await seed({ location });
      }
      return repo;
    };
    const repo = await fourPairs();
    let calls = 0;
    const flaky: ListingRepository = {
      ...repo,
      async mergeUnits(k, d) {
        if (++calls === 1) throw new Error("boom");
        return repo.mergeUnits(k, d);
      },
    };
    const r = await dedupeUnits(flaky, { dryRun: false });
    expect(r.counts).toMatchObject({ merged: 3, failed: 1 });
    expect(r.stopped).toBeUndefined();

    const broken: ListingRepository = {
      ...(await fourPairs()),
      async mergeUnits() {
        throw new Error("down");
      },
    };
    const r2 = await dedupeUnits(broken, { dryRun: false });
    expect(r2.counts).toMatchObject({ merged: 0, failed: 3 });
    expect(r2.stopped).toMatch(/3 failures in a row .*down/);
  });
});

describe("formatDedupe", () => {
  it("prints one line per pair and the totals", async () => {
    const { repo, seed } = setup();
    await seed({ beds: null, baths: 1 });
    await seed({ beds: 0, baths: null });
    const out = formatDedupe(await dedupeUnits(repo, { dryRun: true }));
    expect(out).toMatch(/\d\.\d\d\s+39438 Stratton Common, Fremont .*\?bd\/1ba .*\$2100.*<= .*0bd\/\?ba/);
    expect(out).toMatch(/dry run: 1 pair/);
  });
});
