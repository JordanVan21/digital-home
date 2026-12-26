import type {
  ListingSource,
  NormalizedPosting,
  SearchCriteria,
} from "@house/contracts";
import { afterAll, describe, expect, it } from "vitest";
import { emptyRunCounts, type ListingRepository } from "./repository";

export type ContractHarness = {
  repo: ListingRepository;
  /** An active search the repo knows about. */
  searchId: string;
  /** The criteria that search was created with. */
  search: SearchCriteria;
  /** Reads back rows the interface itself cannot expose. */
  inspect: ContractInspect;
};

export type ContractInspect = {
  /** The stored photo list of a posting, or null when there is no such posting. */
  postingPhotos(source: ListingSource, id: string): Promise<string[] | null>;
  /** The stored flags of a posting, or null when there is no such posting. */
  postingFlags(source: ListingSource, id: string): Promise<string[] | null>;
  matches(
    searchId: string,
    unitId: string,
  ): Promise<{ distanceMiles: number | null }[]>;
  /** Record a Like/Pass by the harness's test user, decided at `decidedAt`. */
  addReview(
    unitId: string,
    decision: "like" | "pass",
    decidedAt: Date,
  ): Promise<void>;
  reviews(unitId: string): Promise<{ decision: string; decidedAt: Date }[]>;
  /**
   * Give a posting's fact a value of unknown source (no facts_source key), as rows written
   * before facts_source existed have. Test-only, for the precedence rules (AGE-26).
   */
  writeUnsourcedFact(postingId: string, col: "beds" | "baths", value: number): Promise<void>;
  /** A posting's price history, oldest first. */
  priceHistory(source: ListingSource, id: string): Promise<number[]>;
  run(runId: string): Promise<{
    status: string;
    counts: unknown;
    error: string | null;
    finished: boolean;
  } | null>;
};

/** A spot in the south Pacific: no real listing is ever within 100 m of it. */
const BASE = { lat: -45.0, lon: -170.0 };
/** ~0.0009 degrees of latitude is about 100 m. */
const DLAT_50M = 0.00045;
const DLAT_1KM = 0.009;

const run = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let seq = 0;

function posting(over: Partial<NormalizedPosting> = {}): NormalizedPosting {
  seq += 1;
  return {
    source: "fixture",
    sourceListingId: `${run}-${seq}`,
    url: `https://fixture.test/${run}/${seq}`,
    title: "Fixture listing",
    priceCents: 250000,
    beds: 2,
    baths: 1,
    sqft: 900,
    street: "1 Fixture Way",
    unit: null,
    city: "Fixtureville",
    region: "CA",
    postal: "00000",
    location: { ...BASE },
    photos: ["https://fixture.test/p1.jpg"],
    postedAt: null,
    flags: [],
    raw: { n: seq },
    ...over,
  };
}

const fp = (s: string) => `__contract_test__:${run}:${s}`;
const TOP_BIT_HASH = 0xf000000000000001n;

/** Behaviour every ListingRepository must have. Fixture data only; cleanup removes it. */
export function runRepositoryContract(
  name: string,
  makeRepo: () => Promise<ContractHarness>,
  cleanup: () => Promise<void>,
): void {
  describe(`ListingRepository contract: ${name}`, () => {
    let h: ContractHarness;
    let ready: Promise<void> | undefined;
    const setup = () => (ready ??= makeRepo().then((x) => void (h = x)));

    afterAll(async () => {
      await cleanup();
    });

    it("lists active searches as criteria", async () => {
      await setup();
      const all = await h.repo.activeSearches();
      const mine = all.find((s) => s.id === h.searchId);
      expect(mine).toBeDefined();
      // Oldest first (AGE-32).
      const created = all.map((s) => s.createdAt ?? "");
      expect(created).toEqual([...created].sort());
      expect({ ...mine, id: undefined, ownerId: undefined, createdAt: undefined }).toEqual({
        ...h.search,
        id: undefined,
      });
    });

    it("creates a unit and finds it by fingerprint, with a top-bit photo hash intact", async () => {
      await setup();
      const p = posting();
      const id = await h.repo.createUnit(p, fp("a"), TOP_BIT_HASH);
      const found = await h.repo.unitByFingerprint(fp("a"), "fixture");
      expect(found).toEqual({
        id,
        lat: BASE.lat,
        lon: BASE.lon,
        beds: 2,
        baths: 1,
        priceCents: 250000,
        sqft: 900,
        photoHash: TOP_BIT_HASH,
        street: "1 Fixture Way",
        unit: null,
      });
      expect(await h.repo.unitByFingerprint(fp("nope"), "fixture")).toBeNull();
    });

    it("createUnit on a duplicate fingerprint returns the existing id", async () => {
      await setup();
      const first = await h.repo.createUnit(posting(), fp("dup"), null);
      const second = await h.repo.createUnit(posting(), fp("dup"), null);
      expect(second).toBe(first);
    });

    it("units without a fingerprint may repeat", async () => {
      await setup();
      const a = await h.repo.createUnit(posting(), null, null);
      const b = await h.repo.createUnit(posting(), null, null);
      expect(a).not.toBe(b);
    });

    it("upsertPosting reports price changes and finds postings by source id", async () => {
      await setup();
      const p = posting();
      const unitId = await h.repo.createUnit(p, fp("post"), null);
      expect(
        await h.repo.postingBySourceId(p.source, p.sourceListingId),
      ).toBeNull();

      const first = await h.repo.upsertPosting(unitId, p);
      expect(first.priceChanged).toBe(true);
      const again = await h.repo.upsertPosting(unitId, p);
      expect(again.priceChanged).toBe(false);
      expect(again.postingId).toBe(first.postingId);

      const cheaper = await h.repo.upsertPosting(unitId, {
        ...p,
        priceCents: 240000,
      });
      expect(cheaper.priceChanged).toBe(true);
      expect(
        await h.repo.postingBySourceId(p.source, p.sourceListingId),
      ).toEqual({
        id: first.postingId,
        unitId,
        priceCents: 240000,
        kind: "apartment",
        housingType: null,
      });
    });

    it("stores a posting's kind and housing type; a unit's kind follows its postings (AGE-27)", async () => {
      await setup();
      const a = posting({ kind: "not_housing", housingType: "land" });
      const unitId = await h.repo.createUnit(a, fp("kind"), null);
      expect(await h.repo.unitKind(unitId)).toBe("apartment");
      await h.repo.upsertPosting(unitId, a);
      expect(await h.repo.postingBySourceId(a.source, a.sourceListingId)).toMatchObject({
        kind: "not_housing",
        housingType: "land",
      });
      expect(await h.repo.unitKind(unitId)).toBe("not_housing");

      // A sighting without a housing type keeps the stored one.
      await h.repo.upsertPosting(unitId, { ...a, housingType: null });
      expect(await h.repo.postingBySourceId(a.source, a.sourceListingId)).toMatchObject({ housingType: "land" });

      // A room alongside: all room-or-not-housing is a room; one apartment makes an apartment.
      const room = posting({ kind: "room" });
      await h.repo.upsertPosting(unitId, room);
      expect(await h.repo.unitKind(unitId)).toBe("room");
      const apt = posting();
      const { postingId } = await h.repo.upsertPosting(unitId, apt);
      expect(await h.repo.unitKind(unitId)).toBe("apartment");

      // Reclassifying a posting moves the unit's kind; no change reports false.
      expect(await h.repo.setPostingKind(postingId, "room")).toBe(true);
      expect(await h.repo.setPostingKind(postingId, "room")).toBe(false);
      expect(await h.repo.unitKind(unitId)).toBe("room");
      expect(await h.repo.setPostingKind(postingId, "not_housing")).toBe(true);
      expect(await h.repo.unitKind(unitId)).toBe("room");
    });

    it("only apartment units are found for merging, and units of different kinds never merge (AGE-27)", async () => {
      await setup();
      const room = posting({ kind: "room", beds: 1 });
      const roomUnit = await h.repo.createUnit(room, fp("kind-room"), null);
      await h.repo.upsertPosting(roomUnit, room);
      const apt = posting({ beds: 1 });
      const aptUnit = await h.repo.createUnit(apt, fp("kind-apt"), null);
      await h.repo.upsertPosting(aptUnit, apt);

      expect(await h.repo.unitByFingerprint(fp("kind-room"), "fixture")).toBeNull();
      // The room's fingerprint was cleared, so a new unit may take it; the room is not attached to.
      const taker = posting({ beds: 1 });
      const takerUnit = await h.repo.createUnit(taker, fp("kind-room"), null);
      expect(takerUnit).not.toBe(roomUnit);
      expect((await h.repo.unitByFingerprint(fp("kind-apt"), "fixture"))?.id).toBe(aptUnit);
      const near = await h.repo.unitCandidates(posting({ beds: 1 }));
      expect(near.map((u) => u.id)).toContain(aptUnit);
      expect(near.map((u) => u.id)).not.toContain(roomUnit);
      await expect(h.repo.mergeUnits(aptUnit, roomUnit)).rejects.toThrow();
      expect(await h.repo.unitKind(roomUnit)).toBe("room");
      expect(await h.repo.unitKind(aptUnit)).toBe("apartment");
    });

    it("upsertPosting never overwrites stored photos with an empty list (AGE-21)", async () => {
      await setup();
      const p = posting({ photos: ["https://fixture.test/keep.jpg"] });
      const unitId = await h.repo.createUnit(p, fp("photos"), null);
      await h.repo.upsertPosting(unitId, p);
      await h.repo.upsertPosting(unitId, { ...p, photos: [] });
      expect(
        await h.inspect.postingPhotos(p.source, p.sourceListingId),
      ).toEqual(["https://fixture.test/keep.jpg"]);
      await h.repo.upsertPosting(unitId, {
        ...p,
        photos: ["https://fixture.test/new.jpg"],
      });
      expect(
        await h.inspect.postingPhotos(p.source, p.sourceListingId),
      ).toEqual(["https://fixture.test/new.jpg"]);
      const fresh = posting({ photos: [] });
      await h.repo.upsertPosting(unitId, fresh);
      expect(
        await h.inspect.postingPhotos(fresh.source, fresh.sourceListingId),
      ).toEqual([]);
    });

    it("upsertPosting never overwrites a known price with null (AGE-21)", async () => {
      await setup();
      const p = posting({ priceCents: 250000 });
      const unitId = await h.repo.createUnit(p, fp("price"), null);
      await h.repo.upsertPosting(unitId, p);
      const unknown = await h.repo.upsertPosting(unitId, {
        ...p,
        priceCents: null,
        flags: ["price_unknown", "beds_unknown"],
      });
      expect(unknown.priceChanged).toBe(false);
      expect(
        await h.repo.postingBySourceId(p.source, p.sourceListingId),
      ).toMatchObject({ priceCents: 250000 });
      // The price is known, so it is not flagged unknown; other flags stay.
      expect(await h.inspect.postingFlags(p.source, p.sourceListingId)).toEqual(
        ["beds_unknown"],
      );

      const never = posting({ priceCents: null, flags: ["price_unknown"] });
      await h.repo.upsertPosting(unitId, never);
      await h.repo.upsertPosting(unitId, never);
      expect(
        await h.repo.postingBySourceId(never.source, never.sourceListingId),
      ).toMatchObject({ priceCents: null });
      expect(
        await h.inspect.postingFlags(never.source, never.sourceListingId),
      ).toEqual(["price_unknown"]);
    });

    it("unitCandidates applies the 100 m, beds/baths and price rules (unknown beds/baths are compatible)", async () => {
      await setup();
      const lat0 = BASE.lat + 1; // its own neighbourhood, away from the other tests
      const at = (dLat: number) => ({ lat: lat0 + dLat, lon: BASE.lon });
      const near = await h.repo.createUnit(
        posting({ location: at(0) }),
        fp("c-near"),
        TOP_BIT_HASH,
      );
      const far = await h.repo.createUnit(
        posting({ location: at(DLAT_1KM) }),
        fp("c-far"),
        null,
      );
      const diffBeds = await h.repo.createUnit(
        posting({ location: at(0), beds: 3 }),
        fp("c-beds"),
        null,
      );
      const diffPrice = await h.repo.createUnit(
        posting({ location: at(0), priceCents: 400000 }),
        fp("c-price"),
        null,
      );
      const noPrice = await h.repo.createUnit(
        posting({ location: at(0), priceCents: null }),
        fp("c-noprice"),
        null,
      );
      const nullBeds = await h.repo.createUnit(
        posting({ location: at(0), beds: null }),
        fp("c-nullbeds"),
        null,
      );

      const query = posting({ location: at(DLAT_50M), priceCents: 255000 });
      const ids = (await h.repo.unitCandidates(query)).map((c) => c.id);
      expect(ids).toContain(near);
      expect(ids).toContain(noPrice);
      expect(ids).not.toContain(far);
      expect(ids).not.toContain(diffBeds);
      expect(ids).not.toContain(diffPrice);
      // AGE-22: a unit whose beds are unknown may be the same apartment.
      expect(ids).toContain(nullBeds);

      const cand = (await h.repo.unitCandidates(query)).find(
        (c) => c.id === near,
      )!;
      expect(cand.photoHash).toBe(TOP_BIT_HASH);
      expect(cand.priceCents).toBe(250000);
      expect(cand).toMatchObject({ street: "1 Fixture Way", unit: null, sqft: 900 });
      const withUnit = await h.repo.createUnit(
        posting({ location: at(0), unit: "4B" }),
        fp("c-unit"),
        null,
      );
      const unitCand = (await h.repo.unitCandidates(query)).find(
        (c) => c.id === withUnit,
      )!;
      expect(unitCand).toMatchObject({ street: "1 Fixture Way", unit: "4B" });

      const nullQuery = posting({
        location: at(DLAT_50M),
        beds: null,
        priceCents: null,
      });
      const nullIds = (await h.repo.unitCandidates(nullQuery)).map((c) => c.id);
      expect(nullIds).toContain(nullBeds);
      // Unknown beds on the posting: any known beds are compatible (AGE-22).
      expect(nullIds).toContain(near);
      expect(nullIds).toContain(diffBeds);
      expect(nullIds).not.toContain(far);
    });

    it("keeps test fixtures out of real postings' lookups", async () => {
      await setup();
      const at = { lat: BASE.lat + 2, lon: BASE.lon };
      const unit = await h.repo.createUnit(
        posting({ location: at }),
        fp("fx-only"),
        null,
      );
      const near = { lat: at.lat + 0.00018, lon: at.lon }; // ~20 m
      const real = posting({ source: "craigslist", location: near });
      expect(
        (await h.repo.unitCandidates(real)).map((c) => c.id),
      ).not.toContain(unit);
      expect(
        await h.repo.unitByFingerprint(fp("fx-only"), "craigslist"),
      ).toBeNull();
      const fx = posting({ location: near });
      expect((await h.repo.unitCandidates(fx)).map((c) => c.id)).toContain(
        unit,
      );
      expect(
        (await h.repo.unitByFingerprint(fp("fx-only"), "fixture"))?.id,
      ).toBe(unit);
    });

    it("unitCandidates returns [] for a posting without a location", async () => {
      await setup();
      expect(await h.repo.unitCandidates(posting({ location: null }))).toEqual(
        [],
      );
    });

    it("touchUnit fills only missing fields, refreshes price and reactivates", async () => {
      await setup();
      const sparse = posting({
        street: null,
        city: null,
        location: null,
        beds: null,
        baths: null,
        sqft: null,
        priceCents: null,
        photos: [],
      });
      const id = await h.repo.createUnit(sparse, fp("touch"), null);
      await h.repo.upsertPosting(id, sparse);

      await h.repo.markStale("fixture", new Date(Date.now() + 60_000));
      await h.repo.touchUnit(
        id,
        posting({
          location: { lat: BASE.lat + 2, lon: BASE.lon },
          priceCents: 123000,
        }),
      );

      // Known values are not overwritten by a later, different posting.
      await h.repo.touchUnit(
        id,
        posting({
          location: { lat: BASE.lat + 3, lon: BASE.lon },
          beds: 4,
          baths: 3,
          priceCents: null,
        }),
      );

      // (Filling street and counts recomputes the fingerprint, AGE-26: read it by id.)
      const found = await h.repo.unitById(id);
      expect(found).toMatchObject({
        id,
        lat: BASE.lat + 2,
        lon: BASE.lon,
        beds: 2,
        baths: 1,
        priceCents: 123000,
      });
    });

    it("markStale flags units no source has shown since the cutoff, and touchUnit revives them", async () => {
      await setup();
      const p = posting({ location: { lat: BASE.lat + 4, lon: BASE.lon } });
      const id = await h.repo.createUnit(p, fp("stale"), null);
      await h.repo.upsertPosting(id, p);

      const past = await h.repo.markStale(
        "fixture",
        new Date(Date.now() - 3_600_000),
      );
      expect(past).toBe(0);
      const n = await h.repo.markStale(
        "fixture",
        new Date(Date.now() + 60_000),
      );
      expect(n).toBeGreaterThanOrEqual(1);
      // Already possibly_gone: a second sweep does not count it again.
      expect(
        await h.repo.markStale("fixture", new Date(Date.now() + 60_000)),
      ).toBe(0);

      await h.repo.touchUnit(id, p);
      expect(
        await h.repo.markStale("fixture", new Date(Date.now() + 60_000)),
      ).toBeGreaterThanOrEqual(1);
    });

    it("markStale judges each posting by its own source's cutoff when one is given (AGE-42)", async () => {
      await setup();
      const p = posting({ location: { lat: BASE.lat + 4.5, lon: BASE.lon } });
      const id = await h.repo.createUnit(p, fp("stale-by-source"), null);
      await h.repo.upsertPosting(id, p);
      const future = new Date(Date.now() + 60_000);
      const past = new Date(Date.now() - 3_600_000);
      // The fixture posting's own cutoff (past) keeps it recent despite the default (future).
      expect(await h.repo.markStale("fixture", future, { fixture: past })).toBe(0);
      // Another source's cutoff does not apply to it.
      expect(await h.repo.markStale("fixture", past, { zillow: future })).toBe(0);
    });

    it("realUnitsNewestFirst leaves out fixtures; unitById reads one unit", async () => {
      await setup();
      const p = posting({ location: { lat: BASE.lat + 5, lon: BASE.lon } });
      const id = await h.repo.createUnit(p, fp("byid"), TOP_BIT_HASH);
      expect((await h.repo.realUnitsNewestFirst()).map((u) => u.id)).not.toContain(id);
      const u = await h.repo.unitById(id);
      expect(u).toMatchObject({
        id,
        lat: BASE.lat + 5,
        lon: BASE.lon,
        beds: 2,
        baths: 1,
        sqft: 900,
        priceCents: 250000,
        photoHash: TOP_BIT_HASH,
        street: "1 Fixture Way",
        unit: null,
        city: "Fixtureville",
        postal: "00000",
      });
      expect(u!.firstSeenAt).toBeInstanceOf(Date);
      expect(await h.repo.unitById(crypto.randomUUID())).toBeNull();
    });

    it("mergeUnits moves postings, matches and reviews, fills gaps and deletes the dropped unit (AGE-22)", async () => {
      await setup();
      const at = { lat: BASE.lat + 6, lon: BASE.lon };
      const keepP = posting({ location: at, beds: null, sqft: null, photos: [] });
      const keep = await h.repo.createUnit(keepP, fp("m-keep"), null);
      await h.repo.upsertPosting(keep, keepP);
      const dropP = posting({
        location: at,
        beds: 0,
        baths: null,
        sqft: 450,
        photos: ["https://fixture.test/m.jpg"],
      });
      const drop = await h.repo.createUnit(dropP, fp("m-drop"), TOP_BIT_HASH);
      await h.repo.upsertPosting(drop, dropP);
      await h.repo.upsertPosting(drop, { ...dropP, priceCents: 255000 });
      await h.repo.recordMatch(h.searchId, keep, 2);
      await h.repo.recordMatch(h.searchId, drop, 0.5);
      await h.inspect.addReview(keep, "like", new Date("2026-01-01T00:00:00Z"));
      await h.inspect.addReview(drop, "pass", new Date("2026-02-01T00:00:00Z"));

      expect(await h.repo.mergeUnits(keep, drop)).toEqual({
        postings: 1,
        matches: 1,
        reviews: 1,
      });

      expect(await h.repo.unitById(drop)).toBeNull();
      expect(
        (await h.repo.postingBySourceId("fixture", dropP.sourceListingId))?.unitId,
      ).toBe(keep);
      expect(
        (await h.repo.postingBySourceId("fixture", keepP.sourceListingId))?.unitId,
      ).toBe(keep);
      expect(
        await h.inspect.priceHistory("fixture", dropP.sourceListingId),
      ).toEqual([250000, 255000]);
      const m = await h.inspect.matches(h.searchId, keep);
      expect(m).toHaveLength(1);
      expect(Number(m[0]!.distanceMiles)).toBe(0.5); // the nearer one
      expect(await h.inspect.matches(h.searchId, drop)).toEqual([]);
      // The more recent decision wins, with its original time.
      expect(await h.inspect.reviews(keep)).toEqual([
        { decision: "pass", decidedAt: new Date("2026-02-01T00:00:00Z") },
      ]);
      expect(await h.inspect.reviews(drop)).toEqual([]);
      // Missing fields filled from the dropped unit; known ones kept.
      expect(await h.repo.unitById(keep)).toMatchObject({
        beds: 0,
        baths: 1,
        sqft: 450,
        priceCents: 250000,
        photoHash: TOP_BIT_HASH,
      });

      // The kept unit's own newer decision is not replaced by an older one.
      const k2 = await h.repo.createUnit(posting({ location: at }), fp("m-k2"), null);
      const d2 = await h.repo.createUnit(posting({ location: at }), fp("m-d2"), null);
      await h.inspect.addReview(k2, "pass", new Date("2026-03-01T00:00:00Z"));
      await h.inspect.addReview(d2, "like", new Date("2026-01-15T00:00:00Z"));
      expect(await h.repo.mergeUnits(k2, d2)).toEqual({
        postings: 0,
        matches: 0,
        reviews: 0,
      });
      expect(await h.inspect.reviews(k2)).toEqual([
        { decision: "pass", decidedAt: new Date("2026-03-01T00:00:00Z") },
      ]);
      expect(await h.repo.unitById(d2)).toBeNull();
    });

    it("mergeUnits refuses a unit into itself or a missing unit, changing nothing", async () => {
      await setup();
      const p = posting({ location: { lat: BASE.lat + 7, lon: BASE.lon } });
      const id = await h.repo.createUnit(p, fp("m-self"), null);
      await h.repo.upsertPosting(id, p);
      await expect(h.repo.mergeUnits(id, id)).rejects.toThrow();
      await expect(h.repo.mergeUnits(id, crypto.randomUUID())).rejects.toThrow();
      await expect(h.repo.mergeUnits(crypto.randomUUID(), id)).rejects.toThrow();
      expect(await h.repo.unitById(id)).not.toBeNull();
      expect(
        (await h.repo.postingBySourceId("fixture", p.sourceListingId))?.unitId,
      ).toBe(id);
    });

    it("unitsToSplit lists units with 2+ postings; movePostings and setUnitLead (AGE-23, AGE-24)", async () => {
      await setup();
      const at = { lat: BASE.lat + 8, lon: BASE.lon };
      const a = posting({ location: at, street: null, photos: ["https://fixture.test/a.jpg"] });
      const u = await h.repo.createUnit(a, null, TOP_BIT_HASH);
      await h.repo.upsertPosting(u, a);
      const b = posting({ location: at, street: null, photos: [], priceCents: 199000 });
      await h.repo.upsertPosting(u, b);
      const single = await h.repo.createUnit(posting({ location: at, street: null }), null, null);
      await h.repo.upsertPosting(single, posting({ location: at, street: null }));
      const withFp = await h.repo.createUnit(posting({ location: at }), fp("split-fp"), null);
      await h.repo.upsertPosting(withFp, posting({ location: at }));
      await h.repo.upsertPosting(withFp, posting({ location: at }));

      const list = await h.repo.unitsToSplit({ fixtures: true });
      const ids = list.map((x) => x.unit.id);
      expect(ids).toContain(u);
      expect(ids).not.toContain(single);
      // Address-identified units are re-checked too (AGE-24).
      expect(ids).toContain(withFp);
      const mine = list.find((x) => x.unit.id === u)!;
      expect(mine.unit).toMatchObject({
        id: u,
        lat: at.lat,
        lon: at.lon,
        city: "Fixtureville",
        region: "CA",
        postal: "00000",
        primaryPhoto: "https://fixture.test/a.jpg",
        photoHash: TOP_BIT_HASH,
      });
      expect(mine.postings.map((x) => x.sourceListingId)).toEqual([
        a.sourceListingId,
        b.sourceListingId,
      ]);
      expect(mine.postings[0]).toMatchObject({
        unitId: u,
        source: "fixture",
        url: a.url,
        title: a.title,
        priceCents: 250000,
        photos: ["https://fixture.test/a.jpg"],
        flags: [],
        raw: a.raw,
      });
      expect(mine.postings[1]).toMatchObject({ priceCents: 199000, photos: [] });
      expect(mine.postings[0]!.firstSeenAt).toBeInstanceOf(Date);
      expect((await h.repo.unitsToSplit()).map((x) => x.unit.id)).not.toContain(u);

      const v = await h.repo.createUnit(b, null, null);
      const bId = mine.postings[1]!.id;
      expect(await h.repo.movePostings(u, v, [bId])).toBe(1);
      expect(await h.repo.movePostings(u, v, [bId])).toBe(0); // only postings still on `u` move
      expect((await h.repo.postingBySourceId("fixture", b.sourceListingId))?.unitId).toBe(v);
      expect((await h.repo.postingBySourceId("fixture", a.sourceListingId))?.unitId).toBe(u);

      await h.repo.setUnitLead(u, { primaryPhoto: "https://fixture.test/z.jpg", photoHash: 5n, priceCents: 123400 });
      expect(await h.repo.unitById(u)).toMatchObject({ photoHash: 5n, priceCents: 123400 });
    }, 30_000);

    it("a posting keeps its own facts; a null never replaces a known one (AGE-24)", async () => {
      await setup();
      const at = { lat: BASE.lat + 9, lon: BASE.lon + 1 };
      const p = posting({
        location: at,
        beds: 2,
        baths: 1.5,
        sqft: 880,
        street: "12 Fixture Way",
        unit: "4B",
        photos: ["https://fixture.test/f.jpg"],
      });
      const u = await h.repo.createUnit(p, null, TOP_BIT_HASH);
      await h.repo.upsertPosting(u, p, TOP_BIT_HASH);
      const read = async () =>
        (await h.repo.postingsOfUnit(u)).find((x) => x.sourceListingId === p.sourceListingId)!;
      expect(await read()).toMatchObject({
        beds: 2,
        baths: 1.5,
        sqft: 880,
        street: "12 Fixture Way",
        unit: "4B",
        lat: at.lat,
        lon: at.lon,
        photoHash: TOP_BIT_HASH, // a signed bigint in Postgres, unsigned here
      });
      // A later sighting that says nothing leaves them; one that says more updates them.
      await h.repo.upsertPosting(u, {
        ...p,
        beds: null, baths: null, sqft: null, street: null, unit: null, location: null,
      });
      expect(await read()).toMatchObject({ beds: 2, baths: 1.5, sqft: 880, street: "12 Fixture Way", unit: "4B", lat: at.lat, photoHash: TOP_BIT_HASH });
      await h.repo.upsertPosting(u, { ...p, beds: 3, sqft: 900 }, 5n);
      expect(await read()).toMatchObject({ beds: 3, sqft: 900, photoHash: 5n });
    });

    it("a posting that says nothing has null facts; postingsOfUnit lists oldest first (AGE-24)", async () => {
      await setup();
      const bare = posting({
        location: null, beds: null, baths: null, sqft: null, street: null, unit: null,
      });
      const u = await h.repo.createUnit(posting({ location: { lat: BASE.lat + 10, lon: BASE.lon } }), null, null);
      await h.repo.upsertPosting(u, bare);
      const later = posting({ location: null, beds: 1 });
      await h.repo.upsertPosting(u, later);
      const list = await h.repo.postingsOfUnit(u);
      expect(list.map((x) => x.sourceListingId)).toEqual([bare.sourceListingId, later.sourceListingId]);
      expect(list[0]).toMatchObject({
        beds: null, baths: null, sqft: null, street: null, unit: null, lat: null, lon: null, photoHash: null,
      });
      expect(await h.repo.postingsOfUnit(crypto.randomUUID())).toEqual([]);
    });

    it("a posting keeps only structured facts, each with its source (AGE-24)", async () => {
      await setup();
      const u = await h.repo.createUnit(posting({ location: { lat: BASE.lat + 12, lon: BASE.lon } }), null, null);
      const p = posting({ location: null, beds: 2, baths: 1, sqft: null, street: null, unit: null, titleDerived: ["beds"] });
      await h.repo.upsertPosting(u, p);
      const read = async () => (await h.repo.postingsOfUnit(u))[0]!;
      // The title-derived beds are not stored; the structured baths are.
      expect(await read()).toMatchObject({ beds: null, baths: 1, factsSource: { baths: "structured" } });
      // A later sighting with structured beds overwrites and adds its source.
      await h.repo.upsertPosting(u, { ...p, beds: 3, titleDerived: [] });
      expect(await read()).toMatchObject({ beds: 3, baths: 1, factsSource: { beds: "structured", baths: "structured" } });
      // A title-derived value never replaces it.
      await h.repo.upsertPosting(u, { ...p, beds: 1, titleDerived: ["beds"] });
      expect(await read()).toMatchObject({ beds: 3 });
    });

    it("fillPostingFacts writes only unset facts, records their source, and keeps sourced ones (AGE-24)", async () => {
      await setup();
      const first = posting({ location: null, beds: 2, baths: null, sqft: null, street: null, unit: null });
      const u = await h.repo.createUnit(posting({ location: { lat: BASE.lat + 11, lon: BASE.lon } }), null, null);
      await h.repo.upsertPosting(u, first);
      const id = (await h.repo.postingsOfUnit(u))[0]!.id;
      expect(
        (
          await h.repo.fillPostingFacts(
            id,
            { beds: 4, baths: 1, sqft: 700, street: "9 Fill St", lat: 1.5, lon: 2.5, photoHash: TOP_BIT_HASH },
            "detail",
          )
        ).sort(),
      ).toEqual(["baths", "lat", "lon", "photo_hash", "sqft", "street"]);
      expect(await h.repo.fillPostingFacts(id, { beds: 9, baths: 9, street: "other", lat: 8, lon: 8, photoHash: 7n }, "raw")).toEqual([]);
      expect(await h.repo.fillPostingFacts(id, {}, "raw")).toEqual([]);
      expect((await h.repo.postingsOfUnit(u))[0]).toMatchObject({
        beds: 2, baths: 1, sqft: 700, street: "9 Fill St", lat: 1.5, lon: 2.5, photoHash: TOP_BIT_HASH,
        factsSource: { beds: "structured", baths: "detail", street: "detail", pin: "detail", photo_hash: "detail" },
      });
    });

    it("correctPostingCounts overwrites beds/baths with the page's, marking the source (AGE-26)", async () => {
      await setup();
      const u = await h.repo.createUnit(posting({ location: { lat: BASE.lat + 13, lon: BASE.lon } }), null, null);
      await h.repo.upsertPosting(u, posting({ location: null, beds: 2, baths: 2, sqft: null, street: null }));
      const id = (await h.repo.postingsOfUnit(u))[0]!.id;
      expect(await h.repo.correctPostingCounts(id, { beds: null, baths: 1.5 }, "exact")).toEqual(["baths"]);
      expect((await h.repo.postingsOfUnit(u))[0]).toMatchObject({
        beds: 2,
        baths: 1.5,
        factsSource: { beds: "structured", baths: "exact" },
      });
      // An unchanged value the page confirms is relabelled, though no column changed.
      expect(await h.repo.correctPostingCounts(id, { beds: 2, baths: 1.5 }, "exact")).toEqual([]);
      expect((await h.repo.postingsOfUnit(u))[0]!.factsSource).toMatchObject({ beds: "exact", baths: "exact" });
    });

    it("fact precedence: a rounded sighting never replaces an exact value; structured beats unsourced (AGE-26)", async () => {
      await setup();
      const p = posting({ location: { lat: BASE.lat + 17, lon: BASE.lon }, beds: 2, baths: 2 });
      const u = await h.repo.createUnit(p, null, null);
      await h.repo.upsertPosting(u, p);
      const read = async () => (await h.repo.postingsOfUnit(u))[0]!;
      const id = (await read()).id;
      expect(await h.repo.correctPostingCounts(id, { beds: null, baths: 1.5 }, "exact")).toEqual(["baths"]);
      // The next day's search-page sighting carries JSON-LD's rounded 2 again.
      await h.repo.upsertPosting(u, { ...p, baths: 2, sqft: 950 });
      expect(await read()).toMatchObject({
        baths: 1.5,
        sqft: 950,
        factsSource: { baths: "exact", beds: "structured", sqft: "structured" },
      });
      // An exact value corrected to another exact value keeps its label.
      expect(await h.repo.correctPostingCounts(id, { beds: null, baths: 2.5 }, "exact")).toEqual(["baths"]);
      expect(await read()).toMatchObject({ baths: 2.5, factsSource: { baths: "exact" } });
      // A sighting over an unsourced value replaces it and labels it structured.
      const q = posting({ location: { lat: BASE.lat + 18, lon: BASE.lon }, beds: null, baths: null, sqft: null });
      const u2 = await h.repo.createUnit(q, null, null);
      await h.repo.upsertPosting(u2, q);
      const qid = (await h.repo.postingsOfUnit(u2))[0]!.id;
      await h.inspect.writeUnsourcedFact(qid, "baths", 3);
      expect((await h.repo.postingsOfUnit(u2))[0]!).toMatchObject({ baths: 3 });
      expect((await h.repo.postingsOfUnit(u2))[0]!.factsSource.baths).toBeUndefined();
      await h.repo.upsertPosting(u2, { ...q, baths: 1 });
      expect((await h.repo.postingsOfUnit(u2))[0]!).toMatchObject({ baths: 1, factsSource: { baths: "structured" } });
      // A sighting that repeats a value leaves its label alone.
      await h.repo.fillPostingFacts(qid, { sqft: 600 }, "detail");
      await h.repo.upsertPosting(u2, { ...q, baths: 1, sqft: 600 });
      expect((await h.repo.postingsOfUnit(u2))[0]!.factsSource).toMatchObject({ sqft: "detail" });
    });

    it("check markers are columns: each mark sets its own, and a sighting keeps them (AGE-26)", async () => {
      await setup();
      const p = posting({ location: { lat: BASE.lat + 15, lon: BASE.lon } });
      const u = await h.repo.createUnit(p, null, null);
      await h.repo.upsertPosting(u, p);
      const read = async () => (await h.repo.postingsOfUnit(u))[0]!;
      const sp = await read();
      expect(sp.checks).toEqual({ detailsCheckedAt: null, factsCheckedAt: null, countsCheckedAt: null, goneAt: null });
      const ref = { ...sp, unitNeedsPhoto: false };
      await h.repo.markDetailsChecked(ref, "gone");
      await h.repo.markFactsChecked(ref);
      await h.repo.markCountsChecked(ref);
      await h.repo.markDetailsChecked(ref, "no_photos");
      await h.repo.upsertPosting(u, { ...p, raw: { sighted: true } });
      const after = await read();
      expect(after.raw).toEqual({ sighted: true });
      for (const k of ["detailsCheckedAt", "factsCheckedAt", "countsCheckedAt", "goneAt"] as const)
        expect(after.checks[k]).toBeInstanceOf(Date);
    });

    it("setUnitCounts overwrites a given size and leaves the rest (AGE-25)", async () => {
      await setup();
      const u = await h.repo.createUnit(posting({ beds: 1, baths: 1, sqft: 700, location: { lat: BASE.lat + 17, lon: BASE.lon } }), null, null);
      await h.repo.setUnitCounts(u, { beds: null, baths: null, sqft: 650 });
      expect(await h.repo.unitById(u)).toMatchObject({ beds: 1, baths: 1, sqft: 650 });
      await h.repo.setUnitCounts(u, { beds: null, baths: 2 });
      expect(await h.repo.unitById(u)).toMatchObject({ baths: 2, sqft: 650 });
    });

    it("a unit's fingerprint follows its beds/baths/street; a taken one is kept and reported (AGE-26)", async () => {
      await setup();
      const street = `${seq + 7} ${run} Way`;
      const at = { lat: BASE.lat + 16, lon: BASE.lon };
      const base = { location: at, street, unit: null, city: "Fixtureville", postal: null };
      const a = await h.repo.createUnit(posting({ ...base, beds: 2, baths: 2 }), null, null);
      await h.repo.setUnitCounts(a, { beds: null, baths: 1.5 });
      const fpA = `addr:fixtureville|${street.toLowerCase()}||b2|ba1.5`;
      expect(await h.repo.unitByFingerprint(fpA, "fixture")).toMatchObject({ id: a });
      // Another unit whose corrected counts would take a's fingerprint keeps its own.
      const b = await h.repo.createUnit(posting({ ...base, beds: 2, baths: 2 }), fp("fp-b"), null);
      await h.repo.setUnitCounts(b, { beds: null, baths: 1.5 });
      expect(await h.repo.unitByFingerprint(fp("fp-b"), "fixture")).toMatchObject({ id: b });
      expect(h.repo.fingerprintConflicts()).toContain(b);
      // fillUnit filling a street gives a street-less unit a fingerprint.
      const c = await h.repo.createUnit(posting({ ...base, street: null, beds: 3, baths: 1 }), null, null);
      await h.repo.fillUnit(c, { street });
      expect(await h.repo.unitByFingerprint(`addr:fixtureville|${street.toLowerCase()}||b3|ba1`, "fixture")).toMatchObject({ id: c });
    });

    it("only an apartment unit regains a fingerprint; one reclassified back to apartment does (review minor 1)", async () => {
      await setup();
      const street = `${seq + 9} ${run} Way`;
      const base = { location: { lat: BASE.lat + 18, lon: BASE.lon }, street, unit: null, city: "Fixtureville", postal: null };
      const key = `addr:fixtureville|${street.toLowerCase()}||b2|ba1`;
      // A room whose counts get filled computes the address key but must not take it.
      const room = posting({ ...base, kind: "room", beds: null, baths: null });
      const roomUnit = await h.repo.createUnit(room, null, null);
      await h.repo.upsertPosting(roomUnit, room);
      expect(await h.repo.unitKind(roomUnit)).toBe("room");
      await h.repo.setUnitCounts(roomUnit, { beds: 2, baths: 1 });
      // So an apartment ad at that address takes the key and is found by it.
      const apt = posting({ ...base, beds: 2, baths: 1 });
      const aptUnit = await h.repo.createUnit(apt, key, null);
      expect(aptUnit).not.toBe(roomUnit);
      expect(await h.repo.unitByFingerprint(key, "fixture")).toMatchObject({ id: aptUnit });

      // A room reclassified as an apartment gets its key back when it is free.
      const street2 = `${seq + 10} ${run} Way`;
      const key2 = `addr:fixtureville|${street2.toLowerCase()}||b2|ba1`;
      const room2 = posting({ ...base, street: street2, kind: "room", beds: 2, baths: 1 });
      const room2Unit = await h.repo.createUnit(room2, null, null);
      const { postingId: p2 } = await h.repo.upsertPosting(room2Unit, room2);
      expect(await h.repo.unitKind(room2Unit)).toBe("room");
      expect(await h.repo.setPostingKind(p2, "apartment")).toBe(true);
      expect(await h.repo.unitKind(room2Unit)).toBe("apartment");
      expect(await h.repo.unitByFingerprint(key2, "fixture")).toMatchObject({ id: room2Unit });
    });

    it("fillUnit fills a missing city, never a known one (AGE-26)", async () => {
      await setup();
      const none = await h.repo.createUnit(posting({ city: null, location: { lat: BASE.lat + 14, lon: BASE.lon } }), null, null);
      expect(await h.repo.fillUnit(none, { city: "San Jose" })).toEqual(["city"]);
      expect(await h.repo.fillUnit(none, { city: "Milpitas" })).toEqual([]);
      expect((await h.repo.unitById(none))!.city).toBe("San Jose");
    });

    it("postingsMissingFacts only offers real postings (AGE-24)", async () => {
      await setup();
      const rows = await h.repo.postingsMissingFacts({ limit: 5 });
      expect(rows.length).toBeLessThanOrEqual(5);
      for (const r of rows) expect(r.source).not.toBe("fixture");
    });

    it("recordMatch upserts per (search, unit)", async () => {
      await setup();
      const id = await h.repo.createUnit(posting(), fp("match"), null);
      await h.repo.recordMatch(h.searchId, id, 3.2);
      await h.repo.recordMatch(h.searchId, id, null);
      await h.repo.recordMatch(h.searchId, id, 1.5);
      const rows = await h.inspect.matches(h.searchId, id);
      expect(rows).toHaveLength(1);
      expect(Number(rows[0]!.distanceMiles)).toBe(1.5);
    });

    it("startRun records a new row per attempt; finishRun records the outcome", async () => {
      await setup();
      const a = await h.repo.startRun(h.searchId, "fixture");
      const b = await h.repo.startRun(h.searchId, "fixture");
      expect(b).not.toBe(a);
      expect(await h.inspect.run(a)).toMatchObject({
        status: "running",
        counts: null,
        error: null,
      });
      const counts = {
        ...emptyRunCounts(),
        found: 3,
        new: 1,
        filtered: { over_budget: 2 },
        gaps: { parse_failure: 1 },
      };
      await h.repo.finishRun(a, "ok", counts);
      expect(await h.inspect.run(a)).toEqual({
        status: "ok",
        counts,
        error: null,
        finished: true,
      });
      // A later attempt does not touch the earlier one.
      await h.repo.finishRun(b, "failed", emptyRunCounts(), "boom");
      expect(await h.inspect.run(b)).toMatchObject({
        status: "failed",
        counts: emptyRunCounts(),
        error: "boom",
      });
      expect(await h.inspect.run(a)).toMatchObject({ status: "ok", counts });
    });

    it("lastOkRun returns the latest ok attempt; later failed attempts do not erase it", async () => {
      await setup();
      // Its own source, so the startRun test's fixture runs do not interfere; and its own
      // hash, so ok runs a live database already holds for this source never match.
      const src = "apartments_com" as const;
      const h1 = `contract-${run}-a`;
      expect(await h.repo.lastOkRun(h.searchId, src, h1)).toBeNull();
      const first = await h.repo.startRun(h.searchId, src, h1);
      expect(await h.repo.lastOkRun(h.searchId, src, h1)).toBeNull();
      const ten = { ...emptyRunCounts(), found: 10, new: 3 };
      await h.repo.finishRun(first, "ok", ten);
      expect(await h.repo.lastOkRun(h.searchId, src, h1)).toEqual(ten);
      expect(await h.repo.lastOkRun(h.searchId, "zillow", h1)).toBeNull();

      const retry = await h.repo.startRun(h.searchId, src, h1);
      expect(await h.repo.lastOkRun(h.searchId, src, h1)).toEqual(ten);
      await h.repo.finishRun(
        retry,
        "failed",
        { ...emptyRunCounts(), found: 4 },
        "too few",
      );
      expect(await h.repo.lastOkRun(h.searchId, src, h1)).toEqual(ten);

      const again = await h.repo.startRun(h.searchId, src, h1);
      const twelve = { ...emptyRunCounts(), found: 12 };
      await h.repo.finishRun(again, "ok", twelve);
      expect(await h.repo.lastOkRun(h.searchId, src, h1)).toEqual(twelve);
    });

    it("lastOkRun matches the criteria hash; runs without one are never a baseline (AGE-60)", async () => {
      await setup();
      const src = "apartments_com" as const;
      const before = `contract-${run}-before`;
      const after = `contract-${run}-after`;
      const unhashed = await h.repo.startRun(h.searchId, src);
      await h.repo.finishRun(unhashed, "ok", { ...emptyRunCounts(), found: 99 });
      expect(await h.repo.lastOkRun(h.searchId, src, before)).toBeNull();

      const old = await h.repo.startRun(h.searchId, src, before);
      const forty = { ...emptyRunCounts(), found: 40 };
      await h.repo.finishRun(old, "ok", forty);
      const edited = await h.repo.startRun(h.searchId, src, after);
      const fifteen = { ...emptyRunCounts(), found: 15 };
      await h.repo.finishRun(edited, "ok", fifteen);
      // The later run under other criteria does not displace the earlier criteria's baseline.
      expect(await h.repo.lastOkRun(h.searchId, src, before)).toEqual(forty);
      expect(await h.repo.lastOkRun(h.searchId, src, after)).toEqual(fifteen);
    });

    it("ranOkToday is true only once an attempt today finished ok", async () => {
      await setup();
      const src = "zillow" as const;
      expect(await h.repo.ranOkToday(h.searchId, src)).toBe(false);
      const failed = await h.repo.startRun(h.searchId, src);
      await h.repo.finishRun(failed, "failed", emptyRunCounts(), "boom");
      expect(await h.repo.ranOkToday(h.searchId, src)).toBe(false);
      const ok = await h.repo.startRun(h.searchId, src);
      expect(await h.repo.ranOkToday(h.searchId, src)).toBe(false);
      await h.repo.finishRun(ok, "ok", emptyRunCounts());
      expect(await h.repo.ranOkToday(h.searchId, src)).toBe(true);
      expect(await h.repo.ranOkToday(h.searchId, "craigslist")).toBe(false);
    });

    it("failStaleRuns closes only running attempts that began before the cutoff", async () => {
      await setup();
      // Source "fixture" is never scraped for real, so this can only touch rows this test made.
      const src = "fixture" as const;
      await h.repo.startRun(h.searchId, src);
      const done = await h.repo.startRun(h.searchId, src);
      await h.repo.finishRun(done, "ok", emptyRunCounts());
      expect(await h.repo.failStaleRuns(src, new Date(Date.now() - 3_600_000))).toBe(0);
      expect(await h.repo.failStaleRuns(src, new Date(Date.now() + 60_000))).toBe(1);
      expect(await h.repo.failStaleRuns(src, new Date(Date.now() + 60_000))).toBe(0);
      expect(await h.repo.ranOkToday(h.searchId, src)).toBe(true);
    });

    it("stores a posting's ad text; a sighting without text keeps it (AGE-50)", async () => {
      await setup();
      const p = posting({ description: "Sunny top floor." });
      const unitId = await h.repo.createUnit(p, null, null);
      const { postingId } = await h.repo.upsertPosting(unitId, p);
      const withoutText = { ...p };
      delete withoutText.description;
      await h.repo.upsertPosting(unitId, withoutText);
      expect((await h.repo.postingsOfUnit(unitId)).map((x) => x.description)).toEqual(["Sunny top floor."]);
      await h.repo.setPostingDescription(postingId, "");
      expect((await h.repo.postingsOfUnit(unitId))[0]!.description).toBe("");
    });

    it("embedding rows: what a unit has embedded per model, replaced, pruned (AGE-50)", async () => {
      await setup();
      const photo = (n: number) => `https://fixture.test/${run}/embed/${n}.jpg`;
      const p = posting({ title: "Embed me", description: "Ad text.", photos: [photo(1), photo(2)] });
      const unitId = await h.repo.createUnit(p, null, null);
      const { postingId } = await h.repo.upsertPosting(unitId, p, TOP_BIT_HASH);
      const find = async (model: string) =>
        (await h.repo.unitsNeedingEmbeddings({ model, fixtures: true })).find((u) => u.unitId === unitId);

      const before = await find("m1");
      expect(before).toMatchObject({ embeddedPhotos: [], ownPhotos: [], textHash: null });
      expect(before!.postings).toEqual([
        {
          id: postingId,
          title: "Embed me",
          description: "Ad text.",
          photos: [photo(1), photo(2)],
          photoHash: BigInt.asIntN(64, TOP_BIT_HASH).toString(),
          lastSeenAt: expect.any(String),
        },
      ]);
      expect(Number.isNaN(Date.parse(before!.postings[0]!.lastSeenAt))).toBe(false);
      // Real units only, unless fixtures are asked for.
      expect((await h.repo.unitsNeedingEmbeddings({ model: "m1" })).some((u) => u.unitId === unitId)).toBe(false);

      const vec = (x: number) => Float32Array.from({ length: 768 }, (_, i) => (i === 0 ? x : 0));
      await h.repo.upsertPhotoEmbeddings([
        { photoUrl: photo(1), postingId, unitId, embedding: vec(1), model: "m1" },
        { photoUrl: photo(2), postingId, unitId, embedding: vec(1), model: "m1" },
      ]);
      await h.repo.upsertPhotoEmbeddings([{ photoUrl: photo(2), postingId, unitId, embedding: vec(-1), model: "m1" }]);
      await h.repo.upsertTextEmbedding({ unitId, embedding: vec(1), model: "m1", sourceHash: "h1" });
      await h.repo.upsertTextEmbedding({ unitId, embedding: vec(1), model: "m1", sourceHash: "h2" });
      const after = await find("m1");
      expect([...after!.embeddedPhotos].sort()).toEqual([photo(1), photo(2)]);
      expect([...after!.ownPhotos].sort()).toEqual([photo(1), photo(2)]);
      expect(after!.textHash).toBe("h2");
      // Text rows count only with the text model asked for (chunked vectors are marked).
      const marked = (await h.repo.unitsNeedingEmbeddings({ model: "m1", textModel: "m1@v2", fixtures: true })).find(
        (u) => u.unitId === unitId,
      );
      expect(marked).toMatchObject({ textHash: null, ownPhotos: expect.arrayContaining([photo(1)]) });
      // Another model's vectors do not count.
      expect(await find("m2")).toMatchObject({ embeddedPhotos: [], ownPhotos: [], textHash: null });

      // A photo stored for another unit counts as embedded here, but is not this unit's own.
      const q = posting({ photos: [photo(2), photo(3)] });
      const other = await h.repo.createUnit(q, null, null);
      await h.repo.upsertPosting(other, q);
      const o = (await h.repo.unitsNeedingEmbeddings({ model: "m1", fixtures: true })).find((u) => u.unitId === other);
      expect(o).toMatchObject({ embeddedPhotos: [photo(2)], ownPhotos: [] });

      expect(await h.repo.prunePhotoEmbeddings(unitId, [photo(2)])).toBe(1);
      expect(await h.repo.prunePhotoEmbeddings(unitId, [photo(2)])).toBe(0);
      expect((await find("m1"))!.ownPhotos).toEqual([photo(2)]);
      // Live: each call reads every unit and posting (about 3 s).
    }, 60_000);

    it("geocodeCache distinguishes miss, negative and hit", async () => {
      await setup();
      const q = `__contract_test__ ${run}`;
      expect(await h.repo.geocodeCache.get(q)).toBeUndefined();
      await h.repo.geocodeCache.set(q, null);
      expect(await h.repo.geocodeCache.get(q)).toBeNull();
      const hit = {
        lat: 37.5,
        lon: -122.0,
        city: "Fremont",
        provider: "census" as const,
      };
      await h.repo.geocodeCache.set(q, hit);
      expect(await h.repo.geocodeCache.get(q)).toEqual(hit);
    });
  });
}
