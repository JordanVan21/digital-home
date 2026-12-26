import type { RawListing } from "@house/contracts";
import { describe, expect, it, vi } from "vitest";
import { criteriaHash, normalizeRaw } from "@house/listings";
import { RunFailedError, ingestListing, runSource } from "./ingest";
import {
  DLAT_PER_M,
  HOME,
  NOW,
  SEARCH,
  fakeAdapter,
  makeCtx,
  rawListing,
} from "./ingest.test-helpers";
import { emptyRunCounts } from "./repository";
import { splitUnits } from "./split";

const geoOnly = (over: Partial<RawListing> = {}) =>
  rawListing({ address: null, ...over });

describe("ingestListing", () => {
  it("the same source ID twice: the second is an update, one unit", async () => {
    const ctx = makeCtx();
    const raw = rawListing();
    expect(await ingestListing(raw, ctx)).toBe("new");
    expect(await ingestListing(raw, ctx)).toBe("updated");
    const s = ctx.repo.inspect();
    expect(s.units).toHaveLength(1);
    expect(s.postings).toHaveLength(1);
  });

  it("a known posting re-seen on a search page (no photos) keeps its stored photos (AGE-21)", async () => {
    const ctx = makeCtx();
    const detailed = rawListing({ photos: ["https://images.craigslist.org/a_1200x900.jpg"] });
    await ingestListing(detailed, ctx);
    expect(await ingestListing({ ...detailed, photos: [] }, ctx)).toBe("updated");
    const s = ctx.repo.inspect();
    expect(s.postings[0]!.photos).toEqual(["https://images.craigslist.org/a_1200x900.jpg"]);
    expect(s.units[0]!.primaryPhoto).toBe("https://images.craigslist.org/a_1200x900.jpg");
  });

  it("a known posting re-seen with new photos takes the new photos", async () => {
    const ctx = makeCtx();
    const raw = rawListing({ photos: ["https://images.craigslist.org/a_1200x900.jpg"] });
    await ingestListing(raw, ctx);
    await ingestListing({ ...raw, photos: ["https://images.craigslist.org/b_1200x900.jpg"] }, ctx);
    expect(ctx.repo.inspect().postings[0]!.photos).toEqual(["https://images.craigslist.org/b_1200x900.jpg"]);
  });

  it("a price change on a known posting is recorded in price history", async () => {
    const ctx = makeCtx();
    const raw = rawListing();
    await ingestListing(raw, ctx);
    expect(await ingestListing({ ...raw, priceText: "$2,400" }, ctx)).toBe("updated");
    const s = ctx.repo.inspect();
    expect(s.priceHistory.map((h) => h.priceCents)).toEqual([250000, 240000]);
    expect(s.units[0]!.priceCents).toBe(240000);
  });

  it("a repost with a new ID, same street and price +2% merges and keeps the user's Pass", async () => {
    const ctx = makeCtx();
    expect(await ingestListing(rawListing(), ctx)).toBe("new");
    const unitId = ctx.repo.inspect().units[0]!.id;
    ctx.repo.addReview("user-1", unitId, "pass");

    expect(await ingestListing(rawListing({ priceText: "$2,550" }), ctx)).toBe("merged");
    const s = ctx.repo.inspect();
    expect(s.units).toHaveLength(1);
    expect(s.postings).toHaveLength(2);
    expect(s.postings.every((p) => p.unitId === unitId)).toBe(true);
    expect(s.reviews).toMatchObject([{ userId: "user-1", unitId, decision: "pass" }]);
  });

  it("a repost missing beds, with a zip instead of a city, merges into the ad missing baths (AGE-22)", async () => {
    const ctx = makeCtx({ hashPhoto: vi.fn(async () => 0x0123456789abcdefn) });
    const street = "39438 Stratton Common";
    const title = "Sunny place near BART"; // names no beds, so the title cannot fill them
    const first = rawListing({ title, beds: null, baths: 1, address: { street, city: "Fremont" } });
    expect(await ingestListing(first, ctx)).toBe("new");
    const repost = rawListing({
      title,
      beds: 0,
      baths: null,
      address: { street, postal: "94538" },
      lat: HOME.lat + 20 * DLAT_PER_M,
    });
    expect(await ingestListing(repost, ctx)).toBe("merged");
    const s = ctx.repo.inspect();
    expect(s.units).toHaveLength(1);
    expect(s.units[0]).toMatchObject({ beds: 0, baths: 1 });
  });

  it("a different floor plan sharing the building photo stays a separate unit", async () => {
    const ctx = makeCtx({ hashPhoto: vi.fn(async () => 0x0123456789abcdefn) });
    expect(await ingestListing(rawListing({ beds: 1 }), ctx)).toBe("new");
    expect(await ingestListing(rawListing({ beds: 2 }), ctx)).toBe("new");
    expect(ctx.repo.inspect().units).toHaveLength(2);
  });

  it("a jittered geo-only repost 60 m away with the same beds/baths and photo merges", async () => {
    const ctx = makeCtx({ hashPhoto: vi.fn(async () => 0xabcdn) });
    expect(await ingestListing(geoOnly(), ctx)).toBe("new");
    const moved = geoOnly({ lat: HOME.lat + 60 * DLAT_PER_M });
    expect(await ingestListing(moved, ctx)).toBe("merged");
    const s = ctx.repo.inspect();
    expect(s.units).toHaveLength(1);
    expect(s.postings).toHaveLength(2);
  });

  it("unrelated address-less ads at the same city pin stay apart without a photo match (AGE-23)", async () => {
    const ctx = makeCtx(); // photos never hash
    expect(await ingestListing(geoOnly({ title: "ESTUDIO DE RENTA" }), ctx)).toBe("new");
    // Same pin, same beds/baths, same price: no longer fingerprint-merged, and no proof otherwise.
    expect(await ingestListing(geoOnly({ title: "SENIORS 55+" }), ctx)).toBe("new");
    const s = ctx.repo.inspect();
    expect(s.units).toHaveLength(2);
    expect(s.units.every((u) => u.fingerprint === null)).toBe(true);
  });

  it("a geo-only listing nearby with different beds is a separate unit", async () => {
    const ctx = makeCtx();
    await ingestListing(geoOnly(), ctx);
    expect(await ingestListing(geoOnly({ lat: HOME.lat + 60 * DLAT_PER_M, beds: 3 }), ctx)).toBe("new");
    expect(ctx.repo.inspect().units).toHaveLength(2);
  });

  it("different known streets at the same pin and size are two units", async () => {
    const ctx = makeCtx();
    ctx.hashPhoto.mockResolvedValue(0xabcn); // even identical photos do not override the street
    expect(await ingestListing(rawListing({ address: { street: "123 Main St", city: "Fremont" } }), ctx)).toBe("new");
    expect(await ingestListing(rawListing({ address: { street: "200 Oak Ave", city: "Fremont" } }), ctx)).toBe("new");
    expect(ctx.repo.inspect().units).toHaveLength(2);
  });

  it("over budget is filtered and nothing is stored", async () => {
    const ctx = makeCtx();
    expect(await ingestListing(rawListing({ priceText: "$3,500" }), ctx)).toEqual({
      filtered: "over_budget",
    });
    const s = ctx.repo.inspect();
    expect(s.units).toEqual([]);
    expect(s.postings).toEqual([]);
    expect(s.matches).toEqual([]);
  });

  it("hashPhoto is not called for source-ID updates or fingerprint merges", async () => {
    const ctx = makeCtx();
    const raw = rawListing();
    await ingestListing(raw, ctx);
    ctx.hashPhoto.mockClear();
    expect(await ingestListing(raw, ctx)).toBe("updated");
    expect(await ingestListing(rawListing(), ctx)).toBe("merged");
    expect(ctx.hashPhoto).not.toHaveBeenCalled();
  });

  it("a posting stores its own facts and photo hash; a later sighting never blanks them (AGE-24)", async () => {
    const ctx = makeCtx();
    ctx.hashPhoto.mockResolvedValue(0xf00dn);
    const raw = rawListing({ beds: 2, baths: 1.5, sqft: 910, address: { street: "9 Oak Ave", unit: "4", city: "Fremont" } });
    await ingestListing(raw, ctx);
    const first = ctx.repo.inspect().postings[0]!;
    expect(first).toMatchObject({
      beds: 2, baths: 1.5, sqft: 910, street: "9 Oak Ave", unit: "4", lat: HOME.lat, lon: HOME.lon, photoHash: 0xf00dn,
    });
    // The same ad again, now saying less: facts and hash stay.
    const bare = { ...raw, beds: null, baths: null, sqft: null, address: { city: "Fremont" }, lat: null, lon: null, photos: [] };
    expect(await ingestListing(bare, ctx)).toBe("updated");
    expect(ctx.repo.inspect().postings[0]).toMatchObject({
      beds: 2, baths: 1.5, sqft: 910, street: "9 Oak Ave", unit: "4", lat: HOME.lat, photoHash: 0xf00dn,
    });
  });

  it("beds/baths read from the title are not stored on the posting, and never replace structured ones (AGE-24)", async () => {
    const ctx = makeCtx();
    const raw = rawListing({ title: "Sunny 3 BR 2 BA", beds: null, baths: null });
    await ingestListing(raw, ctx);
    expect(ctx.repo.inspect().postings[0]).toMatchObject({ beds: null, baths: null, factsSource: { sqft: "structured" } });
    // A page then gives structured counts; a later title-only sighting must not undo them.
    await ingestListing({ ...raw, beds: 2, baths: 1 }, ctx);
    await ingestListing(raw, ctx);
    expect(ctx.repo.inspect().postings[0]).toMatchObject({ beds: 2, baths: 1 });
  });

  it("a score-merged posting keeps its own facts apart from the unit's (AGE-24)", async () => {
    const ctx = makeCtx();
    ctx.hashPhoto.mockResolvedValue(0xf00dn);
    await ingestListing(rawListing({ address: { city: "Fremont" } }), ctx);
    const raw = rawListing({ title: "Lovely home", beds: null, baths: null, sqft: 905, address: { city: "Fremont" } });
    expect(await ingestListing(raw, ctx)).toBe("merged");
    const posting = ctx.repo.inspect().postings.find((p) => p.sourceListingId === raw.sourceListingId)!;
    expect(posting).toMatchObject({ beds: null, sqft: 905, photoHash: 0xf00dn });
  });

  it("a new unit stores its photo hash", async () => {
    const ctx = makeCtx();
    ctx.hashPhoto.mockResolvedValue(0xf00dn);
    const raw = rawListing();
    expect(await ingestListing(raw, ctx)).toBe("new");
    expect(ctx.hashPhoto).toHaveBeenCalledWith(raw.photos[0]);
    expect(ctx.repo.inspect().units[0]!.photoHash).toBe(0xf00dn);
  });

  it("photos can tell apart two nearby same-size units", async () => {
    const ctx = makeCtx();
    ctx.hashPhoto.mockResolvedValueOnce(0n).mockResolvedValueOnce(0xffffffffffffffffn);
    await ingestListing(geoOnly(), ctx);
    expect(await ingestListing(geoOnly({ lat: HOME.lat + 60 * DLAT_PER_M }), ctx)).toBe("new");
    expect(ctx.repo.inspect().units).toHaveLength(2);
  });

  it("records a search match with the distance for kept listings", async () => {
    const ctx = makeCtx();
    await ingestListing(rawListing({ lat: HOME.lat + 0.01 }), ctx);
    const s = ctx.repo.inspect();
    expect(s.matches).toHaveLength(1);
    expect(s.matches[0]).toMatchObject({ searchId: SEARCH.id, unitId: s.units[0]!.id });
    expect(s.matches[0]!.distanceMiles).toBeCloseTo(0.69, 1);
  });

  it("a listing whose normalisation throws is a parse failure, nothing stored", async () => {
    const ctx = makeCtx();
    const bad = rawListing({ address: { street: 5 } } as unknown as Partial<RawListing>);
    expect(await ingestListing(bad, ctx)).toBe("parse_failure");
    expect(ctx.repo.inspect().units).toEqual([]);
  });

  it("geocodes a located-less listing with a street, filling location and city", async () => {
    const ctx = makeCtx();
    ctx.geocode.mockResolvedValue({ lat: HOME.lat, lon: HOME.lon, city: "Fremont", provider: "census" });
    const raw = rawListing({
      lat: null,
      lon: null,
      address: { street: "123 Main St", region: "CA", postal: "94538" },
    });
    expect(await ingestListing(raw, ctx)).toBe("new");
    expect(ctx.geocode).toHaveBeenCalledWith("123 Main St, CA 94538", ctx.repo.geocodeCache);
    const u = ctx.repo.inspect().units[0]!;
    expect(u).toMatchObject({ lat: HOME.lat, lon: HOME.lon, city: "Fremont" });
    expect(ctx.repo.inspect().matches[0]!.distanceMiles).toBeCloseTo(0, 5);
  });

  it("a geocode hit outside the radius filters the listing", async () => {
    const ctx = makeCtx();
    ctx.geocode.mockResolvedValue({ lat: 34.05, lon: -118.24, city: "Los Angeles", provider: "census" });
    const raw = rawListing({ lat: null, lon: null });
    expect(await ingestListing(raw, ctx)).toEqual({ filtered: "outside_radius" });
    expect(ctx.geocode).toHaveBeenCalledWith("123 Main St, Fremont, CA 94538", ctx.repo.geocodeCache);
  });

  it("a geocode miss keeps the listing as location_unknown", async () => {
    const ctx = makeCtx();
    expect(await ingestListing(rawListing({ lat: null, lon: null }), ctx)).toBe("new");
    const s = ctx.repo.inspect();
    expect(s.units[0]!.lat).toBeNull();
    expect(s.matches[0]!.distanceMiles).toBeNull();
  });

  it("does not geocode when location is known or no street is given", async () => {
    const ctx = makeCtx();
    await ingestListing(rawListing(), ctx);
    await ingestListing(rawListing({ lat: null, lon: null, address: { city: "Fremont" } }), ctx);
    expect(ctx.geocode).not.toHaveBeenCalled();
  });

  it("fills a missing city from the pin; only for kept listings, never over a named city (AGE-26)", async () => {
    const ctx = makeCtx();
    ctx.reverseGeocodeCity.mockResolvedValue("San Jose");
    expect(await ingestListing(geoOnly({ sourceListingId: "nocity" }), ctx)).toBe("new");
    expect(ctx.reverseGeocodeCity).toHaveBeenCalledWith(HOME.lat, HOME.lon, ctx.repo.geocodeCache);
    expect(ctx.repo.inspect().units[0]!.city).toBe("San Jose");

    ctx.reverseGeocodeCity.mockClear();
    await ingestListing(rawListing({ sourceListingId: "named" }), ctx);
    await ingestListing(geoOnly({ sourceListingId: "far", lat: 34.05, lon: -118.24 }), ctx);
    expect(ctx.reverseGeocodeCity).not.toHaveBeenCalled();
  });

  it("a pin's city is shown but not used in the address fingerprint (AGE-26)", async () => {
    const ctx = makeCtx();
    ctx.reverseGeocodeCity.mockResolvedValue("Milpitas");
    await ingestListing(rawListing({ address: { street: "755 E Capitol Ave", postal: "95131" } }), ctx);
    const u = ctx.repo.inspect().units[0]!;
    expect(u.city).toBe("Milpitas");
    expect(u.fingerprint).toMatch(/^addr:zip:95131\|/);
  });

  it("a known posting's sighting fills its unit's missing city (AGE-26)", async () => {
    const ctx = makeCtx();
    const raw = geoOnly();
    await ingestListing(raw, ctx);
    expect(ctx.repo.inspect().units[0]!.city).toBeNull();
    ctx.reverseGeocodeCity.mockResolvedValue("Fremont");
    expect(await ingestListing(raw, ctx)).toBe("updated");
    expect(ctx.repo.inspect().units[0]!.city).toBe("Fremont");
  });

  it("never deletes units", async () => {
    const ctx = makeCtx();
    await ingestListing(rawListing(), ctx);
    const before = ctx.repo.inspect().units.map((u) => u.id);
    await ingestListing(rawListing(), ctx);
    await ingestListing(geoOnly({ lat: HOME.lat + 0.0001 }), ctx);
    const after = ctx.repo.inspect().units.map((u) => u.id);
    expect(after).toEqual(expect.arrayContaining(before));
  });
});

describe("runSource", () => {
  /** Distinct apartments: different streets, pins ~1 km apart. */
  const listings = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      rawListing({ address: { street: `${i + 1} Oak St`, city: "Fremont" }, lat: HOME.lat + 0.01 * (i + 1) }),
    );

  it("a successful run finishes ok and calls markStale once with now - 3 days (8 for Chrome sources)", async () => {
    const ctx = makeCtx();
    const counts = await runSource(fakeAdapter(listings(3)), SEARCH, ctx);
    expect(counts).toMatchObject({ found: 3, new: 3 });
    const s = ctx.repo.inspect();
    expect(s.runs).toHaveLength(1);
    expect(s.runs[0]).toMatchObject({ status: "ok", counts, error: null });
    const daysAgo = (d: number) => new Date(NOW.getTime() - d * 24 * 3600 * 1000);
    // Postings from the twice-weekly Chrome sources stay current for 8 days (AGE-42).
    expect(s.staleCalls).toEqual([
      {
        source: "craigslist",
        notSeenSince: daysAgo(3),
        bySource: { zillow: daysAgo(8), apartments_com: daysAgo(8) },
      },
    ]);
  });

  it("an adapter error is rethrown as a RunFailedError carrying the partial counts", async () => {
    const ctx = makeCtx();
    const adapter = fakeAdapter(listings(5), { failWith: new Error("HTTP 503 from craigslist") });
    const err = await runSource(adapter, SEARCH, ctx).catch((e) => e);
    expect(err).toBeInstanceOf(RunFailedError);
    expect(err.message).toBe("HTTP 503 from craigslist");
    expect(err.counts.found).toBe(5);
    expect(err.counts.new).toBe(5);
  });

  it("an adapter throwing after 5 listings fails the run with partial counts and no markStale", async () => {
    const ctx = makeCtx();
    const adapter = fakeAdapter(listings(5), { failWith: new Error("HTTP 503 from craigslist") });
    await expect(runSource(adapter, SEARCH, ctx)).rejects.toThrow("HTTP 503 from craigslist");
    const s = ctx.repo.inspect();
    expect(s.runs[0]).toMatchObject({ status: "failed", error: "HTTP 503 from craigslist" });
    expect(s.runs[0]!.counts!.found).toBe(5);
    expect(s.runs[0]!.counts!.new).toBe(5);
    expect(s.staleCalls).toEqual([]);
  });

  it("tallies new, updated, merged, filtered and parse failures", async () => {
    const ctx = makeCtx();
    const known = rawListing({ address: { street: "9 Elm St", city: "Fremont" } });
    await ingestListing(known, ctx);
    const batch = [
      known, // updated
      rawListing({ address: { street: "9 Elm St", city: "Fremont" } }), // merged
      rawListing({ address: { street: "1 Pine St", city: "Fremont" }, lat: HOME.lat + 0.02 }), // new
      rawListing({ priceText: "$9,000" }), // over_budget
      rawListing({ lat: 34.05, lon: -118.24 }), // outside_radius
      rawListing({ address: { street: 5 } } as unknown as Partial<RawListing>), // parse failure
    ];
    const counts = await runSource(fakeAdapter(batch), SEARCH, ctx);
    expect(counts).toEqual({
      ...emptyRunCounts(),
      found: 6,
      new: 1,
      updated: 1,
      merged: 1,
      filtered: { over_budget: 1, outside_radius: 1 },
      parseFailures: 1,
    });
  });

  it("records gaps without failing the run; parse_failure gaps count as parse failures", async () => {
    const ctx = makeCtx();
    const adapter = fakeAdapter(listings(2), {
      gaps: [
        { kind: "band_saturated", detail: "$2000-2500", count: 1 },
        { kind: "parse_failure", detail: "bad card", count: 2 },
        { kind: "band_saturated", detail: "$2500-3000", count: 1 },
      ],
    });
    const counts = await runSource(adapter, SEARCH, ctx);
    expect(counts.gaps).toEqual({ band_saturated: 2, parse_failure: 2 });
    expect(counts.parseFailures).toBe(2);
    expect(ctx.repo.inspect().runs[0]!.status).toBe("ok");
    expect(ctx.repo.inspect().staleCalls).toHaveLength(1);
  });

  it("zero results fails the run as suspicious and does not mark stale", async () => {
    const ctx = makeCtx();
    await expect(runSource(fakeAdapter([]), SEARCH, ctx)).rejects.toThrow(/suspiciously few results/);
    const s = ctx.repo.inspect();
    expect(s.runs[0]).toMatchObject({ status: "failed" });
    expect(s.runs[0]!.error).toMatch(/^suspiciously few results \(0 /);
    expect(s.staleCalls).toEqual([]);
  });

  it("fewer than half the last ok run's results fails; failed retries never erase that baseline", async () => {
    const ctx = makeCtx();
    await runSource(fakeAdapter(listings(10)), SEARCH, ctx);
    expect(ctx.repo.inspect().staleCalls).toHaveLength(1);

    const msg = "suspiciously few results (4 vs 10 last time)";
    await expect(runSource(fakeAdapter(listings(4)), SEARCH, ctx)).rejects.toThrow(msg);
    // The retry is compared with the last *ok* run, not the failed attempt before it.
    await expect(runSource(fakeAdapter(listings(4)), SEARCH, ctx)).rejects.toThrow(msg);
    const s = ctx.repo.inspect();
    expect(s.runs.map((r) => r.status)).toEqual(["ok", "failed", "failed"]);
    expect(s.runs[1]).toMatchObject({ error: msg, counts: { found: 4 } });
    expect(s.runs[2]).toMatchObject({ error: msg, counts: { found: 4 } });
    expect(s.staleCalls).toHaveLength(1);
  });

  describe("after the search is edited (AGE-60)", () => {
    /** The same search (same id) moved and narrowed, as when Fremont 25 mi became San Jose 15 mi. */
    const EDITED = {
      ...SEARCH,
      center: { lat: HOME.lat + 0.001, lon: HOME.lon, label: "Near Fremont" },
      radiusMiles: 15,
    };

    it("records the criteria hash on the run", async () => {
      const ctx = makeCtx();
      await runSource(fakeAdapter(listings(3)), SEARCH, ctx);
      await runSource(fakeAdapter(listings(3)), EDITED, ctx);
      expect(ctx.repo.inspect().runs.map((r) => r.criteriaHash)).toEqual([
        criteriaHash(SEARCH),
        criteriaHash(EDITED),
      ]);
    });

    it("a much smaller first run under the new criteria is ok and marks stale", async () => {
      const ctx = makeCtx();
      await runSource(fakeAdapter(listings(10)), SEARCH, ctx);
      await expect(runSource(fakeAdapter(listings(3)), EDITED, ctx)).resolves.toMatchObject({ found: 3 });
      const s = ctx.repo.inspect();
      expect(s.runs.map((r) => r.status)).toEqual(["ok", "ok"]);
      expect(s.staleCalls).toHaveLength(2);
    });

    it("a 60% drop under unchanged criteria still fails, against the new criteria's baseline", async () => {
      const ctx = makeCtx();
      await runSource(fakeAdapter(listings(20)), SEARCH, ctx);
      await runSource(fakeAdapter(listings(10)), EDITED, ctx);
      // A label-only edit keeps the criteria.
      const relabelled = { ...EDITED, center: { ...EDITED.center, label: "San Jose" } };
      await expect(runSource(fakeAdapter(listings(4)), relabelled, ctx)).rejects.toThrow(
        "suspiciously few results (4 vs 10 last time)",
      );
      expect(ctx.repo.inspect().runs.map((r) => r.status)).toEqual(["ok", "ok", "failed"]);
    });

    it("zero results under new criteria still fails", async () => {
      const ctx = makeCtx();
      await runSource(fakeAdapter(listings(10)), SEARCH, ctx);
      await expect(runSource(fakeAdapter([]), EDITED, ctx)).rejects.toThrow(
        /^suspiciously few results \(0 vs no earlier ok run/,
      );
      expect(ctx.repo.inspect().staleCalls).toHaveLength(1);
    });

    it("an ok run recorded before hashes existed is never a baseline", async () => {
      const ctx = makeCtx();
      const old = await ctx.repo.startRun(SEARCH.id, "craigslist");
      await ctx.repo.finishRun(old, "ok", { ...emptyRunCounts(), found: 100 });
      await expect(runSource(fakeAdapter(listings(3)), SEARCH, ctx)).resolves.toMatchObject({ found: 3 });
    });
  });

  it("exactly half the last ok run's results is fine", async () => {
    const ctx = makeCtx();
    await runSource(fakeAdapter(listings(10)), SEARCH, ctx);
    await expect(runSource(fakeAdapter(listings(5)), SEARCH, ctx)).resolves.toMatchObject({ found: 5 });
    const s = ctx.repo.inspect();
    expect(s.runs.map((r) => r.status)).toEqual(["ok", "ok"]);
    expect(s.staleCalls).toHaveLength(2);
  });

  it("fetches details only for unknown listings that pass the search", async () => {
    const ctx = makeCtx();
    const known = rawListing({ address: { street: "9 Elm St", city: "Fremont" } });
    await ingestListing(known, ctx);
    const fresh = rawListing({ address: { street: "1 Pine St", city: "Fremont" }, lat: HOME.lat + 0.02 });
    const pricey = rawListing({ priceText: "$9,000" });
    const detail = vi.fn(async (r: RawListing) => ({ ...r, sqft: 1234 }));
    await runSource(fakeAdapter([known, fresh, pricey], { detail }), SEARCH, ctx);
    expect(detail.mock.calls.map(([r]) => r.sourceListingId)).toEqual([fresh.sourceListingId]);
    const unit = ctx.repo.inspect().units.find((u) => u.street === "1 Pine St")!;
    expect(unit.sqft).toBe(1234);
  });

  it("skips detail fetches when details: false", async () => {
    const ctx = makeCtx();
    const detail = vi.fn(async (r: RawListing) => r);
    await runSource(fakeAdapter(listings(2), { detail }), SEARCH, ctx, { details: false });
    expect(detail).not.toHaveBeenCalled();
  });

  it("a failing detail fetch is counted and the search-page data is ingested", async () => {
    const ctx = makeCtx();
    const detail = vi.fn(async (): Promise<RawListing> => {
      throw new Error("detail 404");
    });
    const counts = await runSource(fakeAdapter(listings(2), { detail }), SEARCH, ctx);
    expect(counts).toMatchObject({ found: 2, new: 2, skippedDetails: 2 });
    expect(ctx.repo.inspect().runs[0]!.status).toBe("ok");
  });
});

// AGE-27: office space, land, parking and rooms are not apartments.
describe("listing kinds (AGE-27)", () => {
  it("an ordinary ad is an apartment, matched as before", async () => {
    const ctx = makeCtx();
    expect(await ingestListing(rawListing(), ctx)).toBe("new");
    const s = ctx.repo.inspect();
    expect(s.postings[0]).toMatchObject({ kind: "apartment" });
    expect(await ctx.repo.unitKind(s.units[0]!.id)).toBe("apartment");
    expect(s.matches).toHaveLength(1);
  });

  it("a not-housing ad is stored as not_housing, counted as filtered, and never matched", async () => {
    const ctx = makeCtx();
    const raw = rawListing({ title: "Office Space Available" });
    expect(await ingestListing(raw, ctx)).toEqual({ filtered: "not_housing" });
    const s = ctx.repo.inspect();
    expect(s.postings).toHaveLength(1);
    expect(s.postings[0]).toMatchObject({ kind: "not_housing" });
    expect(await ctx.repo.unitKind(s.units[0]!.id)).toBe("not_housing");
    expect(s.matches).toHaveLength(0);
    // A rerun updates the posting; it makes no unit and no match.
    expect(await ingestListing(raw, ctx)).toBe("updated");
    expect(ctx.repo.inspect().units).toHaveLength(1);
    expect(ctx.repo.inspect().matches).toHaveLength(0);
  });

  it("a not-housing ad is never merged into the apartment at the same address", async () => {
    const ctx = makeCtx();
    await ingestListing(rawListing(), ctx);
    await ingestListing(rawListing({ title: "Parking space for rent" }), ctx);
    const s = ctx.repo.inspect();
    expect(s.units).toHaveLength(2);
    expect(s.matches).toHaveLength(1);
  });

  it("a room is kept and matched, but in its own unit", async () => {
    const ctx = makeCtx();
    await ingestListing(rawListing(), ctx);
    expect(await ingestListing(rawListing({ title: "Private room in a shared house" }), ctx)).toBe("new");
    const s = ctx.repo.inspect();
    expect(s.units).toHaveLength(2);
    expect(s.matches).toHaveLength(2);
    const room = s.postings.find((p) => p.kind === "room")!;
    expect(await ctx.repo.unitKind(room.unitId)).toBe("room");
  });

  it("a room in a shared house listed with the house's bedrooms is a room (AGE-37)", async () => {
    const ctx = makeCtx();
    await ingestListing(rawListing(), ctx);
    const ad = { beds: 4, baths: 1, sqft: 132, priceText: "$985", raw: { housingType: "house" } };
    expect(await ingestListing(rawListing({ ...ad, title: "furnished or unfurnished room with a view" }), ctx)).toBe("new");
    expect(await ingestListing(rawListing({ ...ad, title: "Mountain Room" }), ctx)).toBe("new");
    const rooms = ctx.repo.inspect().postings.filter((p) => p.kind === "room");
    expect(rooms).toHaveLength(2);
  });

  it("the detail page's housing type decides, and a later search-page sighting keeps it", async () => {
    const ctx = makeCtx();
    const detailed = rawListing({ title: "Great space", raw: { housingType: "land" } });
    expect(await ingestListing(detailed, ctx)).toEqual({ filtered: "not_housing" });
    // The search-page sighting has no housing type: the stored one still classifies it.
    expect(await ingestListing({ ...detailed, raw: { location: "Fremont" } }, ctx)).toBe("updated");
    const s = ctx.repo.inspect();
    expect(s.postings[0]).toMatchObject({ kind: "not_housing", housingType: "land" });
  });

  it("an already-matched posting that turns out not to be housing stops being matched", async () => {
    const ctx = makeCtx();
    const raw = rawListing({ title: "Cozy place" });
    await ingestListing(raw, ctx);
    expect(ctx.repo.inspect().matches).toHaveLength(1);
    expect(await ingestListing({ ...raw, raw: { housingType: "office/commercial" } }, ctx)).toBe("updated");
    const s = ctx.repo.inspect();
    expect(s.postings[0]).toMatchObject({ kind: "not_housing" });
    expect(await ctx.repo.unitKind(s.units[0]!.id)).toBe("not_housing");
  });

  it("a run counts not-housing ads under filtered.not_housing and fetches no detail page for them", async () => {
    const ctx = makeCtx();
    const detail = vi.fn(async (r: RawListing) => r);
    const adapter = fakeAdapter(
      [rawListing(), rawListing({ title: "Helping You Fill Your Rental Vacancies" }), rawListing({ title: "RV Space for rent" })],
      { detail },
    );
    const counts = await runSource(adapter, SEARCH, ctx);
    expect(counts).toMatchObject({ found: 3, new: 1, filtered: { not_housing: 2 } });
    expect(detail).toHaveBeenCalledTimes(1);
  });

  it("an apartment ad whose fingerprint a now-room unit once held gets its own unit; the room is untouched (AGE-27)", async () => {
    const ctx = makeCtx();
    // Same address, beds and baths: the same fingerprint as the apartment below.
    const shared = { address: { street: "9 Shared Way", city: "Fremont", region: "CA", postal: "94538" } };
    await ingestListing(rawListing({ ...shared, title: "Sunny 2BR near BART" }), ctx);
    const first = ctx.repo.inspect();
    const unitId = first.units[0]!.id;
    // Later knowledge says that posting is a room: the unit becomes a room and loses its fingerprint.
    await ctx.repo.setPostingKind(first.postings[0]!.id, "room");
    expect(await ctx.repo.unitKind(unitId)).toBe("room");
    expect(await ingestListing(rawListing({ ...shared, title: "Lovely 2BR apartment" }), ctx)).toBe("new");
    const s = ctx.repo.inspect();
    expect(s.units).toHaveLength(2);
    expect(await ctx.repo.unitKind(unitId)).toBe("room");
    expect(s.postings.filter((p) => p.unitId === unitId)).toHaveLength(1);
    const apt = s.units.find((u) => u.id !== unitId)!;
    expect(await ctx.repo.unitKind(apt.id)).toBe("apartment");
  });
});

describe("fingerprint merges obey the contradiction rules (AGE-30)", () => {
  // One address without unit numbers: every 1BR/1BA plan there shares a fingerprint.
  const plan = (sqft: number) => rawListing({ beds: 1, baths: 1, sqft, title: "1BR apartment" });

  it("a second floor plan at the address (sizes > 10% apart) is its own unit, not a fingerprint merge", async () => {
    const ctx = makeCtx();
    expect(await ingestListing(plan(700), ctx)).toBe("new");
    expect(await ingestListing(plan(900), ctx)).toBe("new");
    const s = ctx.repo.inspect();
    expect(s.units).toHaveLength(2);
    // The original keeps the fingerprint; the new plan has none (the key is taken).
    expect(s.units.filter((u) => u.fingerprint !== null)).toHaveLength(1);
  });

  it("a second plan's repost leading with another photo joins that plan's unit (AGE-35)", async () => {
    // 39867 Fremont Blvd: the 880 sq ft plan holds the address key; the 744 sq ft plan is
    // reposted daily, each time with a different lead photo.
    const ctx = makeCtx();
    ctx.hashPhoto
      .mockResolvedValueOnce(0x0123456789abcdefn)
      .mockResolvedValueOnce(0n)
      .mockResolvedValueOnce(0xffffffffffffffffn);
    expect(await ingestListing(plan(880), ctx)).toBe("new");
    expect(await ingestListing(plan(744), ctx)).toBe("new");
    const second = ctx.repo.inspect().units[1]!.id;
    expect(await ingestListing({ ...plan(744), lat: HOME.lat + 80 * DLAT_PER_M, priceText: "$2,600" }, ctx)).toBe("merged");
    const s = ctx.repo.inspect();
    expect(s.units).toHaveLength(2);
    expect(s.postings.filter((p) => p.unitId === second)).toHaveLength(2);
  });

  it("a fingerprint hit that contradicts nothing still merges", async () => {
    const ctx = makeCtx();
    expect(await ingestListing(plan(700), ctx)).toBe("new");
    expect(await ingestListing(plan(720), ctx)).toBe("merged");
    expect(await ingestListing(rawListing({ beds: 1, baths: 1, sqft: undefined, title: "1BR apartment" }), ctx)).toBe("merged");
    expect(ctx.repo.inspect().units).toHaveLength(1);
  });

  it("after a split, the split-off plan's repost joins the split-off unit; a second split creates nothing", async () => {
    const ctx = makeCtx();
    const hashPhoto = vi.fn(async () => null);
    expect(await ingestListing(plan(700), ctx)).toBe("new");
    const original = ctx.repo.inspect().units[0]!.id;
    // An older run's fingerprint merge left the 900 sqft plan on the 700 sqft unit.
    await ctx.repo.upsertPosting(original, normalizeRaw(plan(900)), null);
    const first = await splitUnits({ repo: ctx.repo, hashPhoto, searches: [SEARCH] }, { dryRun: false });
    expect(first.counts.created).toBe(1);
    const splitOff = ctx.repo.inspect().units.find((u) => u.id !== original)!.id;

    // Tomorrow's repost of the 900 sqft plan, under a new id.
    expect(await ingestListing(plan(900), ctx)).toBe("merged");
    const s = ctx.repo.inspect();
    expect(s.units).toHaveLength(2);
    expect(s.postings.filter((p) => p.unitId === original)).toHaveLength(1);
    expect(s.postings.filter((p) => p.unitId === splitOff)).toHaveLength(2);

    const second = await splitUnits({ repo: ctx.repo, hashPhoto, searches: [SEARCH] }, { dryRun: false });
    expect(second.counts.created).toBe(0);
    expect(ctx.repo.inspect().units).toHaveLength(2);
  });
});
