import type { NormalizedPosting } from "@house/contracts";
import { describe, expect, it, vi } from "vitest";
import { hammingDistance } from "@house/listings";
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
    title: `Sunny 1 BR, ad ${seq}`,
    priceCents: 230000,
    // A posting that says nothing of its own beds/baths: titles decide (AGE-24 tests name facts).
    beds: null,
    baths: null,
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
  it("moves postings whose own facts contradict the anchor's to new units, at the unit's pin (AGE-23, AGE-25)", async () => {
    const { repo, hashPhoto, seedUnit } = setup({
      [photo("b")]: flip(H, 4), // the same picture, recompressed
      [photo("c")]: flip(H, 40), // a different apartment
    });
    const a = posting({ title: "ESTUDIO DE RENTA", beds: 0, photos: [photo("a")] });
    const b = posting({ title: "Estudio, repost", photos: [photo("b")] });
    const c = posting({ title: "SENIORS 55+", beds: 1, photos: [photo("c")], priceCents: 247500 });
    const d = posting({ title: "no photo", photos: [] });
    const unit = await seedUnit([a, b, c, d], H);

    const r = await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: false });
    expect(r.counts).toMatchObject({ checked: 1, split: 1, created: 1, moved: 1, matches: 1 });
    // The unit's own photo is reused, not fetched.
    expect(hashPhoto).not.toHaveBeenCalledWith(photo("a"));

    const s = repo.inspect();
    const on = (sid: string) => s.postings.find((p) => p.sourceListingId === sid)!.unitId;
    expect(on(a.sourceListingId)).toBe(unit);
    expect(on(b.sourceListingId)).toBe(unit);
    expect(on(c.sourceListingId)).not.toBe(unit);
    // No photo, no facts: no proof it is a different ad, so it stays (AGE-24).
    expect(on(d.sourceListingId)).toBe(unit);

    const cUnit = s.units.find((u) => u.id === on(c.sourceListingId))!;
    expect(cUnit).toMatchObject({
      fingerprint: null,
      lat: HOME.lat,
      lon: HOME.lon,
      city: "San Bruno",
      beds: 1, // its own posting's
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
      posting({ title: "Sunny 2 BR", photos: [photo("x")] }),
      posting({ title: "Sunny 2 BR again", photos: [photo("x2")] }),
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
    expect(on(bare.sourceListingId)).toBe(unit); // nothing to contradict the unit
  });

  it("--dry-run reports the groups and changes nothing", async () => {
    const { repo, hashPhoto, seedUnit } = setup({ [photo("a")]: H, [photo("far")]: flip(H, 40) });
    await seedUnit([posting({ photos: [photo("a")] }), posting({ title: "other 2 BR", photos: [photo("far")] })]);
    const before = repo.inspect();
    const r = await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: true });
    expect(r.counts).toMatchObject({ split: 1, created: 0, moved: 0 });
    expect(r.units[0]!.groups).toHaveLength(2);
    expect(repo.inspect()).toEqual(before);
    expect(formatSplit(r)).toMatch(/dry run: 1 of 1 units would split into 2/);
  });

  it("leaves fixtures and units whose postings all agree alone, address-identified or not", async () => {
    const { repo, hashPhoto, seedUnit } = setup({ [photo("a")]: H, [photo("b")]: H });
    const mine = { street: "1 Oak St", beds: 1, baths: 1 };
    const addr = await repo.createUnit(posting(mine), "addr:x|1 oak st||b1|ba1", null);
    await repo.upsertPosting(addr, posting(mine));
    await repo.upsertPosting(addr, posting(mine));
    await seedUnit([posting({ source: "fixture" }), posting({ source: "fixture" })]);
    await seedUnit([posting({ photos: [photo("a")] }), posting({ photos: [photo("b")] })]);
    const r = await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: false });
    expect(r.counts).toMatchObject({ checked: 2, split: 0, created: 0 });
    // Every posting has its own street, so no photo was fetched for that unit.
    expect(hashPhoto).toHaveBeenCalledTimes(2);
  });

  it("re-checks an address-identified unit by its postings' own facts (AGE-24)", async () => {
    const { repo, hashPhoto } = setup();
    const oak = { street: "1 Oak St", beds: 2, baths: 1, sqft: 900 };
    const unit = await repo.createUnit(posting(oak), "addr:x|1 oak st||b2|ba1", null);
    await repo.upsertPosting(unit, posting(oak));
    await repo.upsertPosting(unit, posting(oak));
    const stray = posting({ street: "77 Elm Ave", beds: 2, baths: 1, sqft: 900 });
    await repo.upsertPosting(unit, stray);
    const r = await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: false });
    expect(r.counts).toMatchObject({ checked: 1, split: 1, created: 1, moved: 1, hashed: 0 });
    const s = repo.inspect();
    const moved = s.postings.find((p) => p.sourceListingId === stray.sourceListingId)!;
    expect(moved.unitId).not.toBe(unit);
    expect(s.units.find((u) => u.id === moved.unitId)).toMatchObject({ street: "77 Elm Ave", beds: 2, sqft: 900 });
    expect(s.units.find((u) => u.id === unit)).toMatchObject({ street: "1 Oak St" });
  });

  it("a fingerprinted unit of fact-less, photo-less postings stays whole (AGE-24)", async () => {
    const { repo, hashPhoto } = setup();
    const unit = await repo.createUnit(
      posting({ street: "1520 Branham Ln", beds: 2, baths: 1 }),
      "addr:san jose|1520 branham ln||b2|ba1",
      null,
    );
    // Older postings kept no facts of their own and the search pages gave no photos.
    for (let i = 0; i < 4; i++) await repo.upsertPosting(unit, posting({ title: "Branham Ln", priceCents: 200000 + i * 40000 }));
    const r = await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: false });
    expect(r.counts).toMatchObject({ checked: 1, split: 0, created: 0, moved: 0 });
    expect(repo.inspect().units).toHaveLength(1);
  });

  it("but a posting whose own facts contradict the unit's anchor is regrouped (AGE-24)", async () => {
    const { repo, hashPhoto } = setup();
    const unit = await repo.createUnit(posting({ street: "1 Oak St", beds: 2 }), "addr:x", null);
    await repo.upsertPosting(unit, posting({ street: "1 Oak St", beds: 2, baths: 1 }));
    await repo.upsertPosting(unit, posting({ title: "fact-less" }));
    const other = posting({ street: "9 Elm Ave", beds: 2, baths: 1 });
    await repo.upsertPosting(unit, other);
    const r = await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: false });
    expect(r.counts).toMatchObject({ split: 1, created: 1, moved: 1 });
    const moved = repo.inspect().postings.find((p) => p.sourceListingId === other.sourceListingId)!;
    expect(moved.unitId).not.toBe(unit);
  });

  it("the unit's beds fallback never makes a fact-less posting contradict (AGE-24)", async () => {
    const { repo, hashPhoto } = setup();
    const unit = await repo.createUnit(posting({ street: "1 Oak St", beds: 2 }), "addr:x", null);
    // The anchor says 1 bed itself; the unit's own beds are 2; the third posting says nothing.
    await repo.upsertPosting(unit, posting({ street: "1 Oak St", beds: 1, baths: 1, photos: [photo("q")] }));
    await repo.upsertPosting(unit, posting({ title: "Oak St" }));
    const r = await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: false });
    expect(r.counts).toMatchObject({ split: 0, created: 0 });
  });

  it("fills the kept unit's unknown facts from its postings and corrects a value they all contradict (AGE-25)", async () => {
    const log = vi.fn();
    const { repo, hashPhoto } = setup();
    const facts = { street: "1 Oak St", beds: 2, baths: 1, sqft: 900, location: { lat: 37.5486, lon: -121.9886 } };
    const unit = await repo.createUnit(posting({ beds: 3, location: { ...HOME } }), "addr:x|1 oak st||b3|ba?", null);
    await repo.upsertPosting(unit, posting(facts));
    await repo.upsertPosting(unit, posting(facts));
    const dry = await splitUnits({ repo, hashPhoto, searches: [SEARCH], log }, { dryRun: true });
    expect(dry.counts).toMatchObject({ split: 0, factsFilled: 1, factsCorrected: 1, conflicts: 0 });
    expect(repo.inspect().units[0]).toMatchObject({ street: null, sqft: null, beds: 3 });
    expect(formatSplit(dry)).toMatch(/1 units would get facts corrected to their postings'/);
    await splitUnits({ repo, hashPhoto, searches: [SEARCH], log }, { dryRun: false });
    // Filled where unknown; the known beds every (sourced) posting contradicts follows them.
    expect(repo.inspect().units[0]).toMatchObject({ street: "1 Oak St", baths: 1, sqft: 900, beds: 2 });
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/beds 3 -> 2/));
  });

  it("a recheck's exact counts correct the unit; unsourced ones are only logged (AGE-25)", async () => {
    const log = vi.fn();
    const { repo, hashPhoto } = setup();
    const oak = { street: "1 Oak St", beds: 2, baths: 3 };
    const unit = await repo.createUnit(posting(oak), "addr:x|1 oak st||b2|ba3", null);
    const ids = [
      (await repo.upsertPosting(unit, posting(oak))).postingId,
      (await repo.upsertPosting(unit, posting(oak))).postingId,
    ];
    for (const id of ids) await repo.correctPostingCounts(id, { beds: null, baths: 2.5 }, "exact");
    const old = await repo.createUnit(posting({ ...oak, street: "2 Oak St" }), "addr:x|2 oak st||b2|ba3", null);
    for (let i = 0; i < 2; i++) {
      const { postingId } = await repo.upsertPosting(old, posting({ ...oak, street: "2 Oak St" }));
      repo.writeUnsourcedFact(postingId, "baths", 2.5);
    }
    const r = await splitUnits({ repo, hashPhoto, searches: [SEARCH], log }, { dryRun: false });
    expect(r.counts).toMatchObject({ split: 0, factsCorrected: 1, conflicts: 1 });
    const s = repo.inspect();
    expect(s.units.find((u) => u.id === unit)).toMatchObject({ baths: 2.5, beds: 2 });
    expect(s.units.find((u) => u.id === old)).toMatchObject({ baths: 3 });
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/baths is 3 but every posting says 2.5; left as it is/));
  });

  it("a split-off posting over a search's budget gets no match for it", async () => {
    const { repo, hashPhoto, seedUnit } = setup({ [photo("a")]: H, [photo("z")]: flip(H, 40) });
    await seedUnit([posting({ photos: [photo("a")] }), posting({ title: "Big 2 BR", priceCents: 900000, photos: [photo("z")] })]);
    const r = await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: false });
    expect(r.counts).toMatchObject({ created: 1, matches: 0 });
  });
});

describe("splitUnits beds/baths from titles (AGE-23)", () => {
  it("a 1 BR and a 2 BR sharing the building photo are split", async () => {
    const { repo, hashPhoto, seedUnit } = setup({ [photo("w1")]: H, [photo("w2")]: H });
    await seedUnit([
      posting({ title: "Rare Find! 1 BR Comfort Near Trails & Shopping", photos: [photo("w1")] }),
      posting({ title: "Above & Beyond! 2 BR w/ Quartz Counters", photos: [photo("w2")] }),
    ]);
    const r = await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: false });
    expect(r.counts).toMatchObject({ split: 1, created: 1 });
    const beds = repo.inspect().units.map((u) => u.beds).sort();
    expect(beds).toEqual([1, 2]);
  });

  it("photo-identical reposts whose titles name no beds stay together on the unit's beds", async () => {
    const { repo, hashPhoto, seedUnit } = setup({ [photo("n1")]: H, [photo("n2")]: flip(H, 2) });
    const title = "Nice San Leandro Apartment...Available Now!";
    await seedUnit([
      posting({ title, beds: 2, photos: [photo("n1")] }),
      posting({ title, photos: [photo("n2")] }),
    ]);
    const r = await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: false });
    expect(r.counts).toMatchObject({ checked: 1, split: 0 });
  });

  it("a posting's own beds decide before its title", async () => {
    const { repo, hashPhoto, seedUnit } = setup({ [photo("o1")]: H, [photo("o2")]: H });
    await seedUnit([
      posting({ title: "Cozy", beds: 1, photos: [photo("o1")] }),
      posting({ title: "Cozy", beds: 2, photos: [photo("o2")] }),
    ]);
    const r = await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: false });
    expect(r.counts).toMatchObject({ split: 1, created: 1 });
  });

  it("--exclude keeps a unit whole", async () => {
    const { repo, hashPhoto, seedUnit } = setup({ [photo("e1")]: H });
    const unit = await seedUnit([posting({ photos: [photo("e1")] }), posting({ title: "other 2 BR" })]);
    const r = await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: false, exclude: [unit] });
    expect(r.counts).toMatchObject({ split: 0, created: 0 });
  });

  it("the kept unit fills unknown beds from its remaining postings' titles", async () => {
    const { repo, hashPhoto, seedUnit } = setup({ [photo("s1")]: H, [photo("s2")]: H });
    const unit = await seedUnit([
      posting({ title: "Fully Furnished Studio", beds: null, photos: [photo("s1")] }),
      posting({ title: "Fully Furnished Studio", photos: [photo("s2")] }),
      posting({ title: "Spacious 2 BR" }),
    ]);
    await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: false });
    expect(repo.inspect().units.find((u) => u.id === unit)).toMatchObject({ beds: 0 });
  });

  it("a unit keeps its known beds/baths even when titles say otherwise (review fix)", async () => {
    const { repo, hashPhoto, seedUnit } = setup({ [photo("k1")]: H, [photo("k2")]: H });
    // Does not split (same photo; the titles name no beds, so the unit's 1 bed applies).
    const unit = await seedUnit([
      posting({ title: "Cozy place", beds: 1, baths: 2, photos: [photo("k1")] }),
      posting({ title: "Cozy place", photos: [photo("k2")] }),
    ]);
    const studio = await seedUnit([
      posting({ title: "Fully Furnished Studio", beds: 1, photos: [photo("k1")] }),
      posting({ title: "Fully Furnished Studio 1.5 bath", photos: [photo("k2")] }),
    ]);
    const r = await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: false });
    const s = repo.inspect();
    expect(s.units.find((u) => u.id === unit)).toMatchObject({ beds: 1, baths: 2 });
    expect(s.units.find((u) => u.id === studio)).toMatchObject({ beds: 1 });
    expect(r.counts.countsSet).toBe(0);
  });

  it("a rerun gives a unit left without search matches (an interrupted split) its matches", async () => {
    const { repo, hashPhoto } = setup();
    // As if split stopped after moving the posting, before recording the match.
    const orphan = await repo.createUnit(posting(), null, null);
    await repo.upsertPosting(orphan, posting());
    const far = await repo.createUnit(posting({ location: { lat: 0.5, lon: 0.5 } }), null, null);
    await repo.upsertPosting(far, posting());
    const dry = await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: true });
    expect(dry.counts).toMatchObject({ healed: 2, matches: 1 });
    expect(repo.inspect().matches).toEqual([]);
    await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: false });
    expect(repo.inspect().matches.map((m) => m.unitId)).toEqual([orphan]);
  });

  it("fills, never overwrites, a one-posting unit's beds/baths from its title", async () => {
    const { repo, hashPhoto } = setup();
    const blank = await repo.createUnit(posting({ title: "2 bed 1 bath condo", beds: null, baths: null }), null, null);
    await repo.upsertPosting(blank, posting({ title: "2 bed 1 bath condo" }));
    const known = await repo.createUnit(posting({ title: "2 bed condo", beds: 3 }), null, null);
    await repo.upsertPosting(known, posting({ title: "2 bed condo" }));
    const dry = await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: true });
    expect(dry.counts.countsSet).toBe(1);
    expect(repo.inspect().units.find((u) => u.id === blank)).toMatchObject({ beds: null });
    await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: false });
    const s = repo.inspect();
    expect(s.units.find((u) => u.id === blank)).toMatchObject({ beds: 2, baths: 1 });
    expect(s.units.find((u) => u.id === known)).toMatchObject({ beds: 3 });
  });
});

/** 64-bit hashes far apart from each other (> 24 bits pairwise): a different picture each. */
const scattered = (n: number) => {
  const out: bigint[] = [];
  let x = 0x243f6a8885a308d3n;
  while (out.length < n) {
    x = BigInt.asUintN(64, x * 0x9e3779b97f4a7c15n + 0x632be59bd9b4e019n);
    if (out.every((h) => hammingDistance(h, x) > 24)) out.push(x);
  }
  return out;
};

describe("splitUnits splits only on a contradiction (AGE-25)", () => {
  it("a complex's many same-plan reposts with different lead photos stay one unit (Branham)", async () => {
    const { repo, hashPhoto } = setup();
    const plan = { street: "1520 Branham Ln", beds: 1, baths: 1, priceCents: 239500 };
    const unit = await repo.createUnit(posting(plan), "addr:san jose|1520 branham ln||b1|ba1", null);
    const hashes = scattered(12);
    for (const [i, h] of hashes.entries())
      await repo.upsertPosting(unit, posting({ ...plan, title: `One Bedroom Available, ad ${i}`, photos: [photo(`br${i}`)] }), h);
    const r = await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: false });
    expect(r.counts).toMatchObject({ checked: 1, split: 0, created: 0, moved: 0 });
    expect(repo.inspect().units).toHaveLength(1);
  });

  it("the same complex's reposts without an address or facts stay too, whatever their photos", async () => {
    const hashes = scattered(6);
    const { repo, hashPhoto, seedUnit } = setup(Object.fromEntries(hashes.map((h, i) => [photo(`p${i}`), h])));
    await seedUnit(hashes.map((_, i) => posting({ title: `You'll Love Living Here! ${i}`, photos: [photo(`p${i}`)] })));
    const r = await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: true });
    expect(r.counts).toMatchObject({ checked: 1, split: 0 });
  });

  it("an identical-title pair with different photos stays one unit (Filbert)", async () => {
    const { repo, hashPhoto } = setup();
    const ad = { title: "Remodeled studio, big closet, laundry", street: "1809 Filbert St", beds: 0, baths: 1, sqft: 350, priceCents: 154500 };
    const unit = await repo.createUnit(posting(ad), "addr:oakland|1809 filbert st||b0|ba1", null);
    const [h1, h2] = scattered(2);
    await repo.upsertPosting(unit, posting({ ...ad, photos: [photo("f1")] }), h1);
    await repo.upsertPosting(unit, posting({ ...ad, photos: [photo("f2")] }), h2);
    const r = await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: true });
    expect(r.counts).toMatchObject({ checked: 1, split: 0 });
  });

  it("postings whose facts contradict split, even at one street (Bernardo)", async () => {
    const { repo, hashPhoto } = setup();
    const at = { street: "425 S Bernardo Avenue", beds: 1, baths: 1 };
    const unit = await repo.createUnit(posting({ ...at, sqft: 700 }), "addr:mountain view|425 s bernardo ave||b1|ba1", null);
    const top = posting({ ...at, sqft: 700, title: "Spacious top floor 1br", priceCents: 274500 });
    const ground = posting({ ...at, sqft: 1000, title: "Ground floor 1br", priceCents: 269500 });
    await repo.upsertPosting(unit, top);
    await repo.upsertPosting(unit, ground);
    const r = await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: false });
    expect(r.counts).toMatchObject({ split: 1, created: 1, moved: 1 });
    const s = repo.inspect();
    const on = (sid: string) => s.postings.find((p) => p.sourceListingId === sid)!.unitId;
    expect(on(top.sourceListingId)).toBe(unit);
    expect(s.units.find((u) => u.id === on(ground.sourceListingId))).toMatchObject({ sqft: 1000 });
  });

  it("a room posting on an apartment's unit is split off", async () => {
    const { repo, hashPhoto } = setup();
    const at = { street: "1 Oak St", beds: 2, baths: 1 };
    const unit = await repo.createUnit(posting(at), "addr:x|1 oak st||b2|ba1", null);
    await repo.upsertPosting(unit, posting({ ...at, kind: "apartment" }));
    const room = posting({ ...at, title: "Room for rent", kind: "room" });
    await repo.upsertPosting(unit, room);
    const r = await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: false });
    expect(r.counts).toMatchObject({ split: 1, created: 1, moved: 1 });
    const moved = repo.inspect().postings.find((p) => p.sourceListingId === room.sourceListingId)!;
    expect(moved.unitId).not.toBe(unit);
  });

  it("the kept unit keeps its kind: a room with more data is not the anchor of an apartment's unit (review minor 2)", async () => {
    const { repo, hashPhoto } = setup();
    const at = { street: "1 Oak St", beds: 2, baths: 1 };
    const unit = await repo.createUnit(posting(at), "addr:x|1 oak st||b2|ba1", null);
    const apt = posting({ ...at, kind: "apartment" });
    await repo.upsertPosting(unit, apt);
    // More data than the apartment ad: it would win the anchor on data alone.
    const room = posting({ ...at, title: "Room for rent", kind: "room", sqft: 900, photos: [photo("r")], postal: "94538" });
    await repo.upsertPosting(unit, room);
    expect(await repo.unitKind(unit)).toBe("apartment");
    const r = await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: false });
    expect(r.counts).toMatchObject({ split: 1, created: 1, moved: 1 });
    const on = (sid: string) => repo.inspect().postings.find((p) => p.sourceListingId === sid)!.unitId;
    expect(on(apt.sourceListingId)).toBe(unit);
    expect(on(room.sourceListingId)).not.toBe(unit);
    expect(await repo.unitKind(unit)).toBe("apartment");
  });

  it("contradicting postings that agree with each other share one new unit, proof or not", async () => {
    const { repo, hashPhoto, seedUnit } = setup();
    await seedUnit([
      posting({ title: "Sunny 1 BR" }),
      posting({ title: "Sunny 2 BR", priceCents: 300000 }),
      posting({ title: "Big 2 BR", priceCents: 250000 }),
    ]);
    const r = await splitUnits({ repo, hashPhoto, searches: [SEARCH] }, { dryRun: true });
    expect(r.units[0]!.groups.map((g) => g.postings.length)).toEqual([1, 2]);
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
