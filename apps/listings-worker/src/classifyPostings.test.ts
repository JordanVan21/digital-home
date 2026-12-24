import { describe, expect, it } from "vitest";
import { normalizeRaw } from "@house/listings";
import { formatClassify, classifyPostings } from "./classifyPostings";
import { rawListing } from "./ingest.test-helpers";
import { createMemoryRepository } from "./repository";

async function seed(titles: Record<string, string[]>) {
  const repo = createMemoryRepository({ searches: [] });
  const units: string[] = [];
  for (const group of Object.values(titles)) {
    const first = normalizeRaw(rawListing({ title: group[0]! }));
    const unitId = await repo.createUnit(first, null, null);
    units.push(unitId);
    for (const title of group) await repo.upsertPosting(unitId, normalizeRaw(rawListing({ title })));
  }
  return { repo, units };
}

describe("classifyPostings (AGE-27)", () => {
  it("a dry run counts every kind and changes nothing", async () => {
    const { repo, units } = await seed({
      a: ["Sunny 2BR near BART"],
      b: ["Office Space Available"],
      c: ["Private room in a shared house"],
    });
    const r = await classifyPostings({ repo }, { dryRun: true });
    expect(r).toMatchObject({
      dryRun: true,
      postings: { apartment: 1, room: 1, not_housing: 1 },
      units: { apartment: 1, room: 1, not_housing: 1 },
      changed: 2,
      samples: { room: ["Private room in a shared house"], not_housing: ["Office Space Available"] },
    });
    for (const u of units) expect(await repo.unitKind(u)).toBe("apartment");
    expect(formatClassify(r)).toContain("(dry run: nothing written)");
  });

  it("the real run stores post kinds, derives unit kinds, and a rerun changes nothing", async () => {
    const { repo, units } = await seed({
      a: ["Sunny 2BR near BART"],
      b: ["Office Space Available"],
      c: ["Private room in a shared house"],
      mixed: ["Private room in a shared house", "Sunny 1BR with parking"],
    });
    const r = await classifyPostings({ repo }, { dryRun: false });
    expect(r.changed).toBe(3);
    expect(r.units).toEqual({ apartment: 2, room: 1, not_housing: 1 });
    expect(await Promise.all(units.map((u) => repo.unitKind(u)))).toEqual([
      "apartment",
      "not_housing",
      "room",
      "apartment",
    ]);
    expect((await classifyPostings({ repo }, { dryRun: false })).changed).toBe(0);
  });

  it("uses the stored housing type", async () => {
    const repo = createMemoryRepository({ searches: [] });
    const p = normalizeRaw(rawListing({ title: "Great place", raw: { housingType: "land" } }));
    const unitId = await repo.createUnit(p, null, null);
    await repo.upsertPosting(unitId, p);
    await repo.setPostingKind((await repo.postingBySourceId(p.source, p.sourceListingId))!.id, "apartment");
    const r = await classifyPostings({ repo }, { dryRun: false });
    expect(r.postings.not_housing).toBe(1);
    expect(await repo.unitKind(unitId)).toBe("not_housing");
  });

  it("reads the posting's own beds and size: a room word on a size too small for its bedrooms is a room (AGE-37)", async () => {
    const repo = createMemoryRepository({ searches: [] });
    const room = normalizeRaw(rawListing({ title: "Mountain Room", beds: 4, baths: 1, sqft: 132, raw: { housingType: "house" } }));
    const flat = normalizeRaw(rawListing({ title: "Mountain Room", beds: 1, baths: 1, sqft: 600 }));
    const units: string[] = [];
    for (const p of [room, flat]) {
      const unitId = await repo.createUnit(p, null, null);
      await repo.upsertPosting(unitId, p);
      await repo.setPostingKind((await repo.postingBySourceId(p.source, p.sourceListingId))!.id, "apartment");
      units.push(unitId);
    }
    const r = await classifyPostings({ repo }, { dryRun: false });
    expect(r.changed).toBe(1);
    expect(await Promise.all(units.map((u) => repo.unitKind(u)))).toEqual(["room", "apartment"]);
  });

  it("caps and de-duplicates the samples", async () => {
    const { repo } = await seed({
      a: Array.from({ length: 5 }, () => "Office Space Available"),
      b: Array.from({ length: 5 }, (_, i) => `Room for rent #${i}`),
    });
    const r = await classifyPostings({ repo }, { dryRun: true, sampleSize: 3 });
    expect(r.samples.not_housing).toEqual(["Office Space Available"]);
    expect(r.samples.room).toHaveLength(3);
  });
});
