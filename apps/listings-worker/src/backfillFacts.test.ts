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

/** A unit made from `unit`'s facts holding postings that say nothing of their own. */
async function seed(repo: ReturnType<typeof createMemoryRepository>, unit: Partial<NormalizedPosting>, posts: Partial<NormalizedPosting>[]) {
  const id = await repo.createUnit(posting(unit), null, unit.photos?.[0] ? H : null);
  for (const o of posts) await repo.upsertPosting(id, posting(o));
  return id;
}
const stored = (repo: ReturnType<typeof createMemoryRepository>) => repo.inspect().postings;

describe("backfillFacts", () => {
  it("copies a one-posting unit's own values, and its photo hash with its photo", async () => {
    const repo = createMemoryRepository();
    const photos = ["https://x.test/a.jpg"];
    await seed(
      repo,
      { beds: 2, baths: 1, sqft: 800, street: "5 Elm St", unit: "3", location: { lat: 37.5, lon: -122 }, photos },
      [{ photos }],
    );
    const r = await backfillFacts(repo);
    expect(r.counts).toMatchObject({ selected: 1, filled: 1 });
    expect(stored(repo)[0]).toMatchObject({
      beds: 2, baths: 1, sqft: 800, street: "5 Elm St", unit: "3", lat: 37.5, lon: -122, photoHash: H,
    });
    expect(r.counts.columns).toMatchObject({ beds: 1, street: 1, lat: 1, lon: 1, photo_hash: 1 });
  });

  it("does not copy a unit's values onto the postings of a multi-posting unit, but reads titles", async () => {
    const repo = createMemoryRepository();
    await seed(repo, { beds: 1, street: "5 Elm St" }, [{ title: "Sunny 2 BR 1 BA" }, { title: "Lovely home" }]);
    await backfillFacts(repo);
    const [a, b] = stored(repo);
    expect(a).toMatchObject({ beds: 2, baths: 1, street: null });
    expect(b).toMatchObject({ beds: null, baths: null, street: null });
  });

  it("reads structured raw data and never lets a title override it", async () => {
    const repo = createMemoryRepository();
    await seed(repo, {}, [
      { title: "3 BR", raw: { ld: { numberOfBedrooms: 1, address: { streetAddress: "9 Oak Ave" } } } },
      { title: "x" },
    ]);
    await backfillFacts(repo);
    expect(stored(repo)[0]).toMatchObject({ beds: 1, street: "9 Oak Ave" });
  });

  it("never overwrites a fact the posting already has and is idempotent", async () => {
    const repo = createMemoryRepository();
    await seed(repo, { beds: 3 }, [{ beds: 1, title: "2 BR" }]);
    const first = await backfillFacts(repo);
    expect(stored(repo)[0]!.beds).toBe(1);
    const again = await backfillFacts(repo);
    expect(again.counts.filled).toBe(0);
    expect(first.counts.selected).toBe(again.counts.selected); // still missing facts nobody knows
  });

  it("leaves fixtures alone and honours --limit", async () => {
    const repo = createMemoryRepository();
    await seed(repo, { source: "fixture" }, [{ source: "fixture", title: "2 BR" }]);
    await seed(repo, {}, [{ title: "1 BR" }]);
    await seed(repo, {}, [{ title: "2 BR" }]);
    const r = await backfillFacts(repo, { limit: 1 });
    expect(r.counts.selected).toBe(1);
    expect(stored(repo).filter((p) => p.beds !== null)).toHaveLength(1);
    expect(stored(repo).find((p) => p.source === "fixture")!.beds).toBeNull();
  });

  it("stops at its deadline", async () => {
    const repo = createMemoryRepository();
    await seed(repo, {}, [{ title: "1 BR" }]);
    const r = await backfillFacts(repo, { deadlineAt: 0, clock: () => 1 });
    expect(r.stopped).toMatch(/deadline/);
    expect(formatFacts(r)).toMatch(/stopped early/);
  });

  it("prints the counts per column", async () => {
    const repo = createMemoryRepository();
    await seed(repo, {}, [{ title: "1 BR 1 BA" }]);
    const out = formatFacts(await backfillFacts(repo));
    expect(out).toMatch(/selected\s+1/);
    expect(out).toMatch(/beds\s+1/);
  });
});
