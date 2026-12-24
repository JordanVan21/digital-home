import type { NormalizedPosting } from "@house/contracts";
import { describe, expect, it } from "vitest";
import { backfillFacts, formatFacts } from "./backfillFacts";
import { createMemoryRepository } from "./repository";

const H = 0x8000_0000_0000_0001n;
let seq = 0;
const posting = (over: Partial<NormalizedPosting> = {}): NormalizedPosting => {
  seq += 1;
  return {
    source: "craigslist",
    sourceListingId: `f-${seq}`,
    url: `https://sfbay.craigslist.org/${seq}.html`,
    title: "Cozy place",
    priceCents: 200000,
    beds: null,
    baths: null,
    sqft: null,
    street: null,
    unit: null,
    city: "Fremont",
    region: "CA",
    postal: null,
    location: null,
    photos: [],
    postedAt: null,
    flags: [],
    raw: { location: "fremont" },
    ...over,
  };
};

type Repo = ReturnType<typeof createMemoryRepository>;
/** A unit holding postings that carry only a title and `raw`. */
async function seed(repo: Repo, unit: Partial<NormalizedPosting>, posts: Partial<NormalizedPosting>[]) {
  const id = await repo.createUnit(posting(unit), null, unit.photos?.[0] ? H : null);
  for (const o of posts) await repo.upsertPosting(id, posting(o));
  return id;
}
const stored = (repo: Repo) => repo.inspect().postings;

describe("backfillFacts", () => {
  it("stores structured facts found in raw, with their source", async () => {
    const repo = createMemoryRepository();
    await seed(repo, {}, [
      { raw: { ld: { numberOfBedrooms: 1, floorSize: { value: 700 }, address: { streetAddress: "9 Oak Ave" }, latitude: 37.5, longitude: -122 } } },
    ]);
    const r = await backfillFacts(repo);
    expect(r.counts).toMatchObject({ selected: 1, filled: 1 });
    expect(stored(repo)[0]).toMatchObject({
      beds: 1, sqft: 700, street: "9 Oak Ave", lat: 37.5, lon: -122,
      factsSource: { beds: "raw", sqft: "raw", street: "raw", pin: "raw" },
    });
    expect(r.counts.columns).toMatchObject({ beds: 1, sqft: 1, street: 1, lat: 1, lon: 1 });
  });

  it("never copies a unit's own values or a title's beds/baths onto a posting", async () => {
    const repo = createMemoryRepository();
    const photos = ["https://x.test/a.jpg"];
    await seed(
      repo,
      { beds: 2, baths: 1, sqft: 800, street: "5 Elm St", location: { lat: 37.5, lon: -122 }, photos },
      [{ photos, title: "Sunny 2 BR 1 BA" }],
    );
    const r = await backfillFacts(repo);
    expect(r.counts.filled).toBe(0);
    expect(stored(repo)[0]).toMatchObject({
      beds: null, baths: null, sqft: null, street: null, lat: null, photoHash: null, factsSource: {},
    });
  });

  it("is idempotent and leaves a sourced fact alone", async () => {
    const repo = createMemoryRepository();
    await seed(repo, {}, [{ beds: 1, raw: { beds: 3, sqft: 600 } }]);
    await backfillFacts(repo);
    expect(stored(repo)[0]).toMatchObject({ beds: 1, sqft: 600 });
    const again = await backfillFacts(repo);
    expect(again.counts.filled).toBe(0);
  });

  it("leaves fixtures alone and honours --limit", async () => {
    const repo = createMemoryRepository();
    await seed(repo, { source: "fixture" }, [{ source: "fixture", raw: { beds: 2 } }]);
    await seed(repo, {}, [{ raw: { beds: 1 } }]);
    await seed(repo, {}, [{ raw: { beds: 2 } }]);
    const r = await backfillFacts(repo, { limit: 1 });
    expect(r.counts).toMatchObject({ selected: 1, filled: 1 });
    expect(stored(repo).find((p) => p.source === "fixture")!.beds).toBeNull();
  });

  it("stops at its deadline", async () => {
    const repo = createMemoryRepository();
    await seed(repo, {}, [{ raw: { beds: 1 } }]);
    const r = await backfillFacts(repo, { deadlineAt: 0, clock: () => 1 });
    expect(r.stopped).toMatch(/deadline/);
    expect(formatFacts(r)).toMatch(/stopped early/);
  });

  it("prints the counts per column", async () => {
    const repo = createMemoryRepository();
    await seed(repo, {}, [{ raw: { beds: 1 } }]);
    const out = formatFacts(await backfillFacts(repo));
    expect(out).toMatch(/selected\s+1/);
    expect(out).toMatch(/beds\s+1/);
  });
});
