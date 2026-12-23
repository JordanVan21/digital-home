import type { NormalizedPosting } from "@house/contracts";
import { describe, expect, it, vi } from "vitest";
import { formatSplit, spaced, splitUnits } from "./split";
import { HOME, SEARCH } from "./ingest.test-helpers";
import { createMemoryRepository } from "./repository";

const H = 0x0f0f0f0f0f0f0f0fn;
/** Flip the lowest `bits` bits. */
const flip = (h: bigint, bits: number) => h ^ ((1n << BigInt(bits)) - 1n);

let seq = 0;
function posting(over: Partial<NormalizedPosting> = {}): NormalizedPosting {
  seq += 1;
  return {
    source: "craigslist",
    sourceListingId: `s-${seq}`,
    url: `https://sfbay.craigslist.org/${seq}.html`,
    title: `ad ${seq}`,
    priceCents: 230000,
    beds: 1,
    baths: 1,
    sqft: null,
    street: null,
    unit: null,
    city: "San Bruno",
    region: "CA",
    postal: null,
    location: { ...HOME },
    photos: [],
    postedAt: null,
    flags: [],
    raw: { location: "san bruno" },
    ...over,
  };
}

/**
 * A memory repo whose clock moves a minute per call, and a hasher that knows `hashes`.
 * `seedUnit` stores one address-less unit holding all `posts` (oldest first), the way
 * the old pin fingerprint used to.
 */
function setup(hashes: Record<string, bigint> = {}) {
  let t = Date.parse("2026-12-01T00:00:00Z");
  const repo = createMemoryRepository({
    searches: [SEARCH],
    now: () => new Date((t += 60_000)),
  });
  const hashPhoto = vi.fn(async (url: string) => hashes[url] ?? null);
  const seedUnit = async (posts: NormalizedPosting[], unitHash: bigint | null = null) => {
    const id = await repo.createUnit(posts[0]!, null, unitHash);
    for (const p of posts) await repo.upsertPosting(id, p);
    await repo.recordMatch(SEARCH.id, id, 1);
    return id;
  };
  return { repo, hashPhoto, seedUnit };
}

const photo = (n: string) => `https://images.craigslist.org/${n}_1200x900.jpg`;

describe("splitUnits", () => {
  it("moves postings without the anchor's photo to new units, at the unit's pin (AGE-23)", async () => {
    const { repo, hashPhoto, seedUnit } = setup({
      [photo("b")]: flip(H, 4), // the same picture, recompressed
      [photo("c")]: flip(H, 40), // a different apartment
    });
    const a = posting({ title: "ESTUDIO DE RENTA", photos: [photo("a")] });
    const b = posting({ title: "Estudio, repost", photos: [photo("b")] });
    const c = posting({ title: "SENIORS 55+", photos: [photo("c")], priceCents: 247500 });
    const d = posting({ title: "no photo", photos: [] });
    const unit = await seedUnit([a, b, c, d], H);

    const r = await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: false });
    expect(r.counts).toMatchObject({ checked: 1, split: 1, created: 2, moved: 2, matches: 2 });
    // The unit's own photo is reused, not fetched.
    expect(hashPhoto).not.toHaveBeenCalledWith(photo("a"));

    const s = repo.inspect();
    const on = (sid: string) => s.postings.find((p) => p.sourceListingId === sid)!.unitId;
    expect(on(a.sourceListingId)).toBe(unit);
    expect(on(b.sourceListingId)).toBe(unit);
    expect(on(c.sourceListingId)).not.toBe(unit);
    expect(on(d.sourceListingId)).not.toBe(unit);
    expect(on(c.sourceListingId)).not.toBe(on(d.sourceListingId));

    const cUnit = s.units.find((u) => u.id === on(c.sourceListingId))!;
    expect(cUnit).toMatchObject({
      fingerprint: null,
      lat: HOME.lat,
      lon: HOME.lon,
      city: "San Bruno",
      beds: null, // a posting keeps no beds of its own: unknown, not borrowed
      priceCents: 247500,
      primaryPhoto: photo("c"),
      photoHash: flip(H, 40),
    });
    expect(s.matches.filter((m) => m.unitId === cUnit.id)).toHaveLength(1);
    expect(s.units.find((u) => u.id === unit)).toMatchObject({ primaryPhoto: photo("a"), photoHash: H });
  });

  it("split-off postings with the same photo form one new unit", async () => {
    const { repo, hashPhoto, seedUnit } = setup({
      [photo("a")]: H,
      [photo("x")]: flip(H, 40),
      [photo("x2")]: flip(flip(H, 40), 3),
    });
    const unit = await seedUnit([
      posting({ photos: [photo("a")] }),
      posting({ photos: [photo("x")] }),
      posting({ photos: [photo("x2")] }),
    ]);
    const r = await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: false });
    expect(r.counts).toMatchObject({ created: 1, moved: 2 });
    expect(repo.inspect().units).toHaveLength(2);
    expect(r.units[0]!.groups.map((g) => g.postings.length)).toEqual([1, 2]);
    expect(r.units[0]!.unitId).toBe(unit);
  });

  it("anchors on the oldest posting with the most data", async () => {
    const { repo, hashPhoto, seedUnit } = setup({ [photo("p")]: H, [photo("q")]: H });
    const bare = posting({ photos: [], priceCents: null });
    const withPhoto = posting({ photos: [photo("p")] });
    const twin = posting({ photos: [photo("q")] });
    const unit = await seedUnit([bare, withPhoto, twin]);
    await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: false });
    const s = repo.inspect();
    const on = (sid: string) => s.postings.find((p) => p.sourceListingId === sid)!.unitId;
    expect(on(withPhoto.sourceListingId)).toBe(unit);
    expect(on(twin.sourceListingId)).toBe(unit);
    expect(on(bare.sourceListingId)).not.toBe(unit);
  });

  it("--dry-run reports the groups and changes nothing", async () => {
    const { repo, hashPhoto, seedUnit } = setup({ [photo("a")]: H });
    await seedUnit([posting({ photos: [photo("a")] }), posting({ title: "other" })]);
    const before = repo.inspect();
    const r = await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: true });
    expect(r.counts).toMatchObject({ split: 1, created: 0, moved: 0 });
    expect(r.units[0]!.groups).toHaveLength(2);
    expect(repo.inspect()).toEqual(before);
    expect(formatSplit(r)).toMatch(/dry run: 1 of 1 units would split into 2/);
  });

  it("leaves address-identified units, fixtures and units whose postings all agree alone", async () => {
    const { repo, hashPhoto, seedUnit } = setup({ [photo("a")]: H, [photo("b")]: H });
    const addr = await repo.createUnit(posting({ street: "1 Oak St" }), "addr:x|1 oak st||b1|ba1", null);
    await repo.upsertPosting(addr, posting());
    await repo.upsertPosting(addr, posting());
    await seedUnit([posting({ source: "fixture" }), posting({ source: "fixture" })]);
    await seedUnit([posting({ photos: [photo("a")] }), posting({ photos: [photo("b")] })]);
    const r = await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: false });
    expect(r.counts).toMatchObject({ checked: 1, split: 0, created: 0 });
  });

  it("a split-off posting over a search's budget gets no match for it", async () => {
    const { repo, hashPhoto, seedUnit } = setup({ [photo("a")]: H });
    await seedUnit([posting({ photos: [photo("a")] }), posting({ priceCents: 900000 })]);
    const r = await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: false });
    expect(r.counts).toMatchObject({ created: 1, matches: 0 });
  });
});

describe("spaced", () => {
  it("starts calls at least `gapMs` apart", async () => {
    let t = 0;
    const waits: number[] = [];
    const sleep = async (ms: number) => {
      waits.push(ms);
      t += ms;
    };
    const f = spaced(async (x: number) => x * 2, 1000, { sleep, clock: () => t });
    expect(await f(1)).toBe(2);
    t += 300;
    expect(await f(2)).toBe(4);
    expect(waits).toEqual([700]);
  });
});
