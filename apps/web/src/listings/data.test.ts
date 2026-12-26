import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  rpc: vi.fn(),
  calls: [] as { op: string; args: unknown[] }[],
  result: { data: null as unknown, error: null as null | { message: string } },
}));

/** A chainable, awaitable stand-in for a PostgREST query builder. */
function builder(table: string) {
  const b: Record<string, unknown> = {};
  for (const op of [
    "select",
    "insert",
    "update",
    "upsert",
    "delete",
    "eq",
    "order",
    "single",
  ]) {
    b[op] = (...args: unknown[]) => {
      h.calls.push({ op: `${table}.${op}`, args });
      return b;
    };
  }
  b.then = (res: (v: unknown) => unknown) => res(h.result);
  return b;
}
vi.mock("../state/cloud", () => ({
  supabase: { rpc: h.rpc, from: (t: string) => builder(t) },
}));

import {
  latestRuns,
  listFilterOptions,
  listMySearches,
  listUnits,
  saveSearch,
  setDecision,
  vibeRank,
} from "./data";

const row = (over: Record<string, unknown> = {}) => ({
  id: "u1",
  street: "1 Main St",
  unit: "2B",
  city: "Fremont",
  beds: "2",
  baths: 1,
  sqft: 800,
  status: "active",
  first_seen_at: "2026-12-01T00:00:00Z",
  primary_photo: "a.jpg",
  price_cents: 250000,
  price_min_cents: 240000,
  price_max_cents: 260000,
  distance_miles: "3.5",
  postings: [
    {
      source: "craigslist",
      url: "https://x/1",
      title: "Nice",
      price_cents: 240000,
      photos: ["a.jpg", "b.jpg"],
      flags: ["price_from"],
    },
    {
      source: "zillow",
      url: "https://x/2",
      title: null,
      price_cents: 260000,
      photos: ["b.jpg", "c.jpg"],
      flags: ["price_from", "beds_unknown"],
    },
  ],
  decision: null,
  sort_key: "2026-12-01T00:00:00Z",
  total_count: 7,
  ...over,
});

beforeEach(() => {
  h.rpc.mockReset();
  h.calls.length = 0;
  h.result = { data: null, error: null };
});

describe("listUnits", () => {
  it("passes filters and paging to the RPC", async () => {
    h.rpc.mockResolvedValue({ data: [], error: null });
    await listUnits(
      "s1",
      { decision: "unreviewed", city: " fremont ", maxPriceCents: 300000, maxMiles: 5 },
      { limit: 10, cursor: { sort: "2026-12-01T00:00:00Z", id: "u9" } },
    );
    expect(h.rpc).toHaveBeenCalledWith("my_listing_units", {
      p_search_id: "s1",
      p_decision: "unreviewed",
      p_city: "fremont",
      p_max_price_cents: 300000,
      p_max_miles: 5,
      p_limit: 10,
      p_after_sort: "2026-12-01T00:00:00Z",
      p_after_id: "u9",
      p_include_rooms: false,
    });
  });

  it("asks for rooms only when told to, and cards carry their kind (AGE-27)", async () => {
    h.rpc.mockResolvedValue({ data: [row({ id: "r1", kind: "room", street: null, unit: null }), row({ id: "a1" })], error: null });
    const { units } = await listUnits("s1", { decision: "all", includeRooms: true });
    expect(h.rpc.mock.calls[0][1]).toMatchObject({ p_include_rooms: true });
    expect(units.map((u) => u.kind)).toEqual(["room", "apartment"]);
    expect(units[0]!.title).toBe("Nice");
  });

  it("passes rule filters (AGE-52): sites, cities, minimums and has photos", async () => {
    h.rpc.mockResolvedValue({ data: [], error: null });
    await listUnits("s1", {
      decision: "all",
      sources: ["zillow", "craigslist"],
      cities: [" San Jose ", "", "Fremont"],
      minBeds: 2,
      minBaths: 1.5,
      minSqft: 750,
      hasPhotos: true,
    });
    expect(h.rpc.mock.calls[0][1]).toMatchObject({
      p_sources: ["zillow", "craigslist"],
      p_cities: ["San Jose", "Fremont"],
      p_min_beds: 2,
      p_min_baths: 1.5,
      p_min_sqft: 750,
      p_has_photos: true,
    });
  });

  it("leaves rule filters out when they are empty", async () => {
    h.rpc.mockResolvedValue({ data: [], error: null });
    await listUnits("s1", { decision: "all", sources: [], cities: [" "], hasPhotos: false });
    const args = h.rpc.mock.calls[0][1] as Record<string, unknown>;
    for (const k of ["p_sources", "p_cities", "p_min_beds", "p_min_baths", "p_min_sqft", "p_has_photos"])
      expect(args).not.toHaveProperty(k);
  });

  it("defaults paging and nulls missing filters", async () => {
    h.rpc.mockResolvedValue({ data: [], error: null });
    const out = await listUnits("s1", { decision: "all" });
    expect(h.rpc.mock.calls[0][1]).toMatchObject({
      p_city: null,
      p_max_price_cents: null,
      p_max_miles: null,
      p_limit: 50,
      p_after_sort: null,
      p_after_id: null,
    });
    expect(out).toEqual({ units: [], total: 0, nextCursor: null });
  });

  it("card flags follow the unit's facts, not stale ad flags (AGE-26)", async () => {
    const ad = (flags: string[]) => ({ source: "craigslist", url: "https://x/9", title: "T", price_cents: null, photos: [], flags });
    h.rpc.mockResolvedValue({
      data: [
        // Known beds/baths/price/distance: no "not listed" chips, though one ad lacked them.
        row({ id: "known", beds: "0", baths: "1.5", postings: [ad(["beds_unknown", "baths_unknown", "price_unknown", "location_unknown", "price_from"])] }),
        // Unknown on the unit: the chip shows, whatever the ads' flags say.
        row({ id: "unknown", beds: null, baths: null, price_cents: null, price_min_cents: null, price_max_cents: null, distance_miles: null, postings: [ad([])] }),
      ],
      error: null,
    });
    const { units } = await listUnits("s1", { decision: "all" });
    expect(units[0]).toMatchObject({ beds: 0, baths: 1.5, flags: ["price_from"] });
    expect(units[1]!.flags.sort()).toEqual(["baths_unknown", "beds_unknown", "price_unknown"]);
  });

  it("maps lat/lon to numbers, and a pinless unit to null (AGE-46)", async () => {
    h.rpc.mockResolvedValue({
      data: [row({ id: "p", lat: 37.5, lon: "-121.98" }), row({ id: "n", lat: null, lon: null }), row({ id: "o" })],
      error: null,
    });
    const { units } = await listUnits("s1", { decision: "all" });
    expect(units[0]).toMatchObject({ lat: 37.5, lon: -121.98 });
    expect(units[1]).toMatchObject({ lat: null, lon: null });
    expect(units[2]).toMatchObject({ lat: null, lon: null });
  });

  it("maps the Google place id and kind; no match is null (AGE-47)", async () => {
    h.rpc.mockResolvedValue({
      data: [
        row({ id: "b", place_id: "ChIJb", place_kind: "building" }),
        row({ id: "a", place_id: "ChIJa", place_kind: "address" }),
        row({ id: "n", place_id: null, place_kind: null }),
        row({ id: "o" }),
      ],
      error: null,
    });
    const { units } = await listUnits("s1", { decision: "all" });
    expect(units.map((u) => [u.placeId, u.placeKind])).toEqual([
      ["ChIJb", "building"],
      ["ChIJa", "address"],
      [null, null],
      [null, null],
    ]);
  });

  it("maps rows: price range, deduped photos, flag union, total", async () => {
    h.rpc.mockResolvedValue({ data: [row()], error: null });
    const { units, total } = await listUnits("s1", { decision: "all" });
    expect(total).toBe(7);
    expect(units[0]).toMatchObject({
      id: "u1",
      title: "1 Main St 2B",
      priceCents: 250000,
      priceMinCents: 240000,
      priceMaxCents: 260000,
      beds: 2,
      baths: 1,
      distanceMiles: 3.5,
      photos: ["a.jpg", "b.jpg", "c.jpg"],
      // beds_unknown from one ad is dropped: the unit knows its beds (AGE-26).
      flags: ["price_from"],
      decision: null,
    });
    expect(units[0].postings).toEqual([
      { source: "craigslist", url: "https://x/1", title: "Nice", priceCents: 240000 },
      { source: "zillow", url: "https://x/2", title: "", priceCents: 260000 },
    ]);
  });

  it("nextCursor comes from the last row of a full page, null on a short page", async () => {
    h.rpc.mockResolvedValue({
      data: [row({ id: "a" }), row({ id: "b", sort_key: "2026-11-30T00:00:00Z" })],
      error: null,
    });
    const full = await listUnits("s1", { decision: "all" }, { limit: 2 });
    expect(full.nextCursor).toEqual({ sort: "2026-11-30T00:00:00Z", id: "b" });
    const short = await listUnits("s1", { decision: "all" }, { limit: 3 });
    expect(short.nextCursor).toBeNull();
  });

  it("throws on RPC error", async () => {
    h.rpc.mockResolvedValue({ data: null, error: { message: "nope" } });
    await expect(listUnits("s1", { decision: "all" })).rejects.toThrow("nope");
  });
});

describe("setDecision", () => {
  it("like upserts on (user_id, unit_id)", async () => {
    await setDecision("u1", "like");
    expect(h.calls).toContainEqual({
      op: "listing_reviews.upsert",
      args: [{ unit_id: "u1", decision: "like" }, { onConflict: "user_id,unit_id" }],
    });
  });
  it("null deletes the review row", async () => {
    await setDecision("u1", null);
    expect(h.calls.map((c) => c.op)).toEqual([
      "listing_reviews.delete",
      "listing_reviews.eq",
    ]);
    expect(h.calls[1].args).toEqual(["unit_id", "u1"]);
  });
  it("surfaces errors", async () => {
    h.result = { data: null, error: { message: "denied" } };
    await expect(setDecision("u1", "pass")).rejects.toThrow("denied");
  });
});

describe("latestRuns", () => {
  it("keeps the latest attempt per source, newest first", async () => {
    h.result = {
      error: null,
      data: [
        { source: "zillow", status: "failed", run_date: "2026-12-22", counts: null, error: "boom", started_at: "2026-12-22T16:00:00Z" },
        { source: "craigslist", status: "ok", run_date: "2026-12-22", counts: { found: 3 }, error: null },
        { source: "zillow", status: "ok", run_date: "2026-12-22", counts: { found: 9 }, error: null },
      ],
    };
    const runs = await latestRuns("s1");
    expect(runs.map((r) => [r.source, r.status])).toEqual([
      ["zillow", "failed"],
      ["craigslist", "ok"],
    ]);
    expect(runs[0].error).toBe("boom");
    expect(runs[0].startedAt).toBe("2026-12-22T16:00:00Z");
    expect(runs[1].startedAt).toBeNull();
  });

  it("reports each source's last ok start even when a newer attempt failed or is running", async () => {
    h.result = {
      error: null,
      data: [
        { source: "craigslist", status: "running", run_date: "2026-12-23", counts: null, error: null, started_at: "2026-12-23T10:00:00Z" },
        { source: "craigslist", status: "failed", run_date: "2026-12-23", counts: null, error: "x", started_at: "2026-12-23T08:00:00Z" },
        { source: "craigslist", status: "ok", run_date: "2026-12-22", counts: null, error: null, started_at: "2026-12-22T16:00:00Z" },
        { source: "craigslist", status: "ok", run_date: "2026-12-21", counts: null, error: null, started_at: "2026-12-21T16:00:00Z" },
        { source: "zillow", status: "failed", run_date: "2026-12-22", counts: null, error: "x", started_at: "2026-12-22T12:00:00Z" },
      ],
    };
    const runs = await latestRuns("s1");
    expect(runs.map((r) => [r.source, r.status, r.lastOkStartedAt])).toEqual([
      ["craigslist", "running", "2026-12-22T16:00:00Z"],
      ["zillow", "failed", null],
    ]);
  });
});

describe("searches", () => {
  const criteria = {
    center: { lat: 37.5, lon: -122, label: "Fremont, CA" },
    radiusMiles: 25,
    maxRentCents: 300000,
  };
  it("maps rows to criteria", async () => {
    h.result = {
      error: null,
      data: [
        {
          id: "s1", label: "Home", center_label: "Fremont, CA", center_lat: 37.5,
          center_lon: -122, radius_miles: "25", max_rent_cents: 300000,
          min_beds: "2", min_baths: null,
        },
      ],
    };
    expect(await listMySearches()).toEqual([
      { id: "s1", label: "Home", ...criteria, minBeds: 2 },
    ]);
  });
  it("saveSearch validates before writing", async () => {
    await expect(
      saveSearch({ ...criteria, maxRentCents: -1, label: "x" }),
    ).rejects.toThrow();
    expect(h.calls).toHaveLength(0);
  });
  it("saveSearch inserts snake_case and returns the id", async () => {
    h.result = { error: null, data: { id: "new" } };
    expect(await saveSearch({ ...criteria, label: "Home" })).toBe("new");
    expect(h.calls[0]).toEqual({
      op: "listing_searches.insert",
      args: [
        {
          label: "Home", center_label: "Fremont, CA", center_lat: 37.5, center_lon: -122,
          radius_miles: 25, max_rent_cents: 300000, min_beds: null, min_baths: null,
        },
      ],
    });
  });
  it("saveSearch with id updates that row", async () => {
    expect(await saveSearch({ ...criteria, label: "Home", id: "s1" })).toBe("s1");
    expect(h.calls.map((c) => c.op)).toEqual([
      "listing_searches.update",
      "listing_searches.eq",
    ]);
  });
});

describe("listFilterOptions", () => {
  it("returns the sites (in site order) and cities (A to Z) in the deck", async () => {
    h.rpc.mockResolvedValue({
      data: [
        { facet: "city", value: "San Jose", units: 9 },
        { facet: "source", value: "zillow", units: 3 },
        { facet: "city", value: "Fremont", units: 4 },
        { facet: "source", value: "craigslist", units: 8 },
        { facet: "source", value: "somewhere_else", units: 1 },
      ],
      error: null,
    });
    const out = await listFilterOptions("s1", true);
    expect(h.rpc).toHaveBeenCalledWith("my_listing_filter_options", {
      p_search_id: "s1",
      p_include_rooms: true,
    });
    expect(out).toEqual({ sources: ["craigslist", "zillow"], cities: ["Fremont", "San Jose"] });
  });

  it("throws the RPC error", async () => {
    h.rpc.mockResolvedValue({ data: null, error: { message: "boom" } });
    await expect(listFilterOptions("s1", false)).rejects.toThrow("boom");
  });
});

describe("vibeRank", () => {
  const q = { vector: new Float32Array([0.5, -0.25]), tags: ["high_rise", "large_windows"], k: 50 as const };

  it("sends the vector as text, the tags, K and the rule filters, and drops what vibe_rank lacks", async () => {
    h.rpc.mockResolvedValue({ data: [], error: null });
    await vibeRank("s1", { ...q, showLiked: true }, {
      decision: "unreviewed",
      city: "Fremont",
      maxPriceCents: 300000,
      maxMiles: 5,
      includeRooms: true,
      sources: ["craigslist"],
      cities: [" San Jose "],
      minBeds: 2,
      minBaths: 1,
      minSqft: 700,
      hasPhotos: true,
    });
    expect(h.rpc).toHaveBeenCalledWith("vibe_rank", {
      p_search_id: "s1",
      p_query: "[0.5,-0.25]",
      p_tags: ["high_rise", "large_windows"],
      p_k: 50,
      p_show_liked: true,
      p_collection_id: null,
      p_include_rooms: true,
      p_sources: ["craigslist"],
      p_cities: ["San Jose"],
      p_min_beds: 2,
      p_min_baths: 1,
      p_min_sqft: 700,
      p_has_photos: true,
    });
  });

  it("defaults: liked hidden, no collection, no rooms, no rule filters", async () => {
    h.rpc.mockResolvedValue({ data: [], error: null });
    const out = await vibeRank("s1", q, {});
    expect(h.rpc.mock.calls[0][1]).toEqual({
      p_search_id: "s1",
      p_query: "[0.5,-0.25]",
      p_tags: ["high_rise", "large_windows"],
      p_k: 50,
      p_show_liked: false,
      p_collection_id: null,
      p_include_rooms: false,
    });
    expect(out).toEqual({ units: [], total: 0 });
  });

  it("refuses a K other than 20, 50 or 100 without calling the server", async () => {
    await expect(vibeRank("s1", { ...q, k: 30 as never }, {})).rejects.toThrow(/20, 50 or 100/);
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it("cards lead with the best-matching photo and carry score, matched tags and what they were ranked on", async () => {
    h.rpc.mockResolvedValue({
      data: [
        row({ id: "p", score: 0.91, best_photo_url: "c.jpg", matched_tags: ["city_view", "high_rise"], ranked_on: "photos", total_count: 12 }),
        row({ id: "t", score: 0.4, best_photo_url: null, matched_tags: null, ranked_on: "text", total_count: 12 }),
      ],
      error: null,
    });
    const { units, total } = await vibeRank("s1", q, {});
    expect(total).toBe(12);
    expect(units[0]).toMatchObject({
      id: "p",
      score: 0.91,
      bestPhotoUrl: "c.jpg",
      matchedTags: ["city_view", "high_rise"],
      rankedOn: "photos",
      photos: ["c.jpg", "a.jpg", "b.jpg"],
      street: "1 Main St",
    });
    expect(units[1]).toMatchObject({ rankedOn: "text", bestPhotoUrl: null, matchedTags: [], photos: ["a.jpg", "b.jpg", "c.jpg"] });
  });

  it("passes on the server's message", async () => {
    h.rpc.mockResolvedValue({ data: null, error: { message: "boom" } });
    await expect(vibeRank("s1", q, {})).rejects.toThrow("boom");
  });
});
