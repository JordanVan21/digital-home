// The scrape-listings skill (Claude in Chrome) writes inbox JSON shaped like these
// hand-written fixtures; they must validate and merge with Craigslist units.
import { readFileSync } from "node:fs";
import { RawListingSchema } from "@house/contracts";
import { describe, expect, it } from "vitest";
import { HOME, NOW, SEARCH, makeCtx, rawListing } from "./ingest.test-helpers";
import { createMemoryRepository, type SearchWithId } from "./repository";
import { execute, type RunDeps } from "./run";

const fixture = (name: string): unknown[] =>
  JSON.parse(
    readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), "utf8"),
  );
const ZILLOW = fixture("zillow-cards.json");
const APARTMENTS = fixture("apartments-com-floorplans.json");

/** Craigslist-style units already in the repo at the same addresses the fixtures use. */
const CRAIGSLIST = [
  rawListing({
    sourceListingId: "7801234567",
    title: "2BR/1BA in central Fremont",
    priceText: "$2,600",
    beds: 2,
    baths: 1,
    address: {
      street: "39800 Fremont Blvd #214",
      city: "Fremont",
      region: "CA",
      postal: "94538",
    },
  }),
  rawListing({
    sourceListingId: "7807654321",
    title: "Avalon 2x2 near BART",
    priceText: "$2,950",
    beds: 2,
    baths: 2,
    // The B1 plan's size (1,020 sq ft) within 10%: a size more than 10% off is another plan (AGE-30).
    sqft: 1000,
    address: {
      street: "39410 Fremont Blvd",
      city: "Fremont",
      region: "CA",
      postal: "94538",
    },
  }),
];

function setup() {
  const ctx = makeCtx();
  const files: Record<string, unknown> = {
    "craigslist.json": CRAIGSLIST,
    "zillow.json": ZILLOW,
    "apartments_com.json": APARTMENTS,
  };
  const deps: RunDeps = {
    repo: ctx.repo,
    adapters: [],
    geocode: ctx.geocode,
    reverseGeocodeCity: ctx.reverseGeocodeCity,
    hashPhoto: ctx.hashPhoto,
    readFile: async (p) => JSON.stringify(files[p]),
    now: ctx.now,
  };
  const ingest = (
    source: "craigslist" | "zillow" | "apartments_com",
    complete = false,
  ) =>
    execute(
      {
        kind: "ingest",
        file: `${source}.json`,
        source,
        force: false,
        complete,
        deadlineMinutes: 5,
      },
      deps,
    );
  return { repo: ctx.repo, ingest, files, ctx };
}

describe("Claude-in-Chrome inbox fixtures", () => {
  it.each([
    ["zillow-cards.json", ZILLOW],
    ["apartments-com-floorplans.json", APARTMENTS],
  ])("%s passes RawListingSchema", (_name, rows) => {
    for (const row of rows) expect(RawListingSchema.safeParse(row).success).toBe(true);
  });

  it("Zillow cards ingest and merge with the Craigslist unit at the same address", async () => {
    const { repo, ingest } = setup();
    await ingest("craigslist");
    const { rows, exitCode } = await ingest("zillow");
    expect(exitCode).toBe(0);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: "zillow", status: "ok" });
    expect(rows[0]!.counts).toMatchObject({
      found: 3,
      new: 1,
      merged: 1,
      parseFailures: 0,
      filtered: { over_budget: 1 },
    });

    const state = repo.inspect();
    const cl = state.postings.find((p) => p.sourceListingId === "7801234567")!;
    const z = state.postings.find((p) => p.sourceListingId === "2061458803")!;
    expect(z.unitId).toBe(cl.unitId);
  });

  it("Apartments.com floorplans ingest one posting each; the matching floorplan merges", async () => {
    const { repo, ingest } = setup();
    await ingest("craigslist");
    const { rows, exitCode } = await ingest("apartments_com");
    expect(exitCode).toBe(0);
    expect(rows[0]).toMatchObject({ source: "apartments_com", status: "ok" });
    expect(rows[0]!.counts).toMatchObject({
      found: 4,
      new: 3,
      merged: 1,
      parseFailures: 0,
    });

    const state = repo.inspect();
    const cl = state.postings.find((p) => p.sourceListingId === "7807654321")!;
    const b1 = state.postings.find((p) => p.sourceListingId === "k3x9mzq:B1")!;
    expect(b1.unitId).toBe(cl.unitId);
    // "Call for Rent" is kept and flagged, never dropped.
    const c2 = state.postings.find((p) => p.sourceListingId === "k3x9mzq:C2")!;
    expect(c2.flags).toContain("price_unknown");
    // A price range is the lowest figure, flagged as "from".
    const a1 = state.postings.find((p) => p.sourceListingId === "k3x9mzq:A1")!;
    expect(a1.flags).toContain("price_from");
  });

  it("a card's description text is stored with its posting; null means none (AGE-50)", async () => {
    const { repo, ingest, files } = setup();
    const [first, second, ...rest] = ZILLOW as Record<string, unknown>[];
    files["zillow.json"] = [
      { ...first, description: "  Renovated kitchen,\n in-unit laundry. " },
      { ...second, description: null },
      ...rest,
    ];
    await ingest("zillow");
    const byId = new Map(repo.inspect().postings.map((p) => [p.sourceListingId, p.description]));
    expect(byId.get(String(first!.sourceListingId))).toBe("Renovated kitchen, in-unit laundry.");
    expect(byId.get(String(second!.sourceListingId))).toBeNull();
  });

  it("a file ingest marks stale only when the scrape was complete", async () => {
    const partial = setup();
    expect((await partial.ingest("zillow")).rows[0]!.status).toBe("ok");
    expect(partial.repo.inspect().staleCalls).toEqual([]);

    const complete = setup();
    expect((await complete.ingest("zillow", true)).rows[0]!.status).toBe("ok");
    expect(complete.repo.inspect().staleCalls).toHaveLength(1);
  });

  it("re-ingesting the same inbox file is idempotent", async () => {
    const { ingest } = setup();
    await ingest("zillow");
    const { rows } = await ingest("zillow");
    expect(rows[0]!.counts).toMatchObject({ found: 3, new: 0, updated: 2 });
  });

  describe("card photos (AGE-44)", () => {
    const zillowCard = (photos: string[]) => ({
      ...(ZILLOW[0] as Record<string, unknown>),
      photos,
    });

    it("keeps photo URLs on the site's own image host and hashes the first one", async () => {
      const { repo, ingest, files, ctx } = setup();
      const photo = "https://photos.zillowstatic.com/fp/abc123-p_e.jpg";
      files["zillow.json"] = [zillowCard([photo, "https://photos.zillowstatic.com/fp/def-p_e.jpg"])];
      await ingest("zillow");
      const z = repo.inspect().postings.find((p) => p.source === "zillow")!;
      expect(z.photos).toEqual([photo, "https://photos.zillowstatic.com/fp/def-p_e.jpg"]);
      expect(ctx.hashPhoto).toHaveBeenCalledWith(photo);
    });

    it("never fetches or stores a photo URL off the site's image host; keeps it in raw", async () => {
      const { repo, ingest, files, ctx } = setup();
      const bad = [
        "http://photos.zillowstatic.com/fp/plain-http.jpg",
        "https://169.254.169.254/latest/meta-data/",
        "https://localhost:5432/x.jpg",
        "https://evil.example/zillowstatic.com.jpg",
        "https://photos.zillowstatic.com.evil.example/x.jpg",
        "https://user:pw@photos.zillowstatic.com/x.jpg",
        "file:///etc/passwd",
        "/fp/relative.jpg",
      ];
      const good = "https://photos.zillowstatic.com/fp/ok-p_e.jpg";
      files["zillow.json"] = [zillowCard([...bad, good])];
      await ingest("zillow");
      const z = repo.inspect().postings.find((p) => p.source === "zillow")!;
      expect(z.photos).toEqual([good]);
      expect(ctx.hashPhoto.mock.calls.map(([u]) => u)).toEqual([good]);
      expect(z.raw).toMatchObject({ rejectedPhotos: bad });
    });

    it("accepts Apartments.com's numbered image hosts", async () => {
      const { repo, ingest, files } = setup();
      const photo = "https://images1.apartments.com/i2/AbC/111/beacon-fremont-ca-primary-photo.jpg";
      files["apartments_com.json"] = [
        { ...(APARTMENTS[0] as Record<string, unknown>), photos: [photo, "https://www.zillow.com/x.jpg"] },
      ];
      await ingest("apartments_com");
      const a = repo.inspect().postings.find((p) => p.source === "apartments_com")!;
      expect(a.photos).toEqual([photo]);
    });
  });
});

describe("the suspiciously-few guard after a search edit (AGE-60)", () => {
  /** A repo whose one search the test can edit in place, as the web app does. */
  function editable() {
    const searches: SearchWithId[] = [{ ...SEARCH }];
    const ctx = makeCtx({ repo: createMemoryRepository({ searches, now: () => NOW }) });
    let file: unknown[] = [];
    const deps: RunDeps = {
      repo: ctx.repo,
      adapters: [],
      geocode: ctx.geocode,
      reverseGeocodeCity: ctx.reverseGeocodeCity,
      hashPhoto: ctx.hashPhoto,
      readFile: async () => JSON.stringify(file),
      now: ctx.now,
    };
    const cards = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        rawListing({
          source: "zillow",
          url: `https://www.zillow.com/homedetails/${i}_zpid/`,
          photos: [],
          address: { street: `${i + 1} Oak St`, city: "Fremont" },
          lat: HOME.lat + 0.01 * (i + 1),
        }),
      );
    const ingest = async (n: number) => {
      file = cards(n);
      const r = await execute(
        { kind: "ingest", file: "zillow.json", source: "zillow", force: false, complete: true, deadlineMinutes: 5 },
        deps,
      );
      return r.rows[0]!;
    };
    const edit = (over: Partial<SearchWithId>) => (searches[0] = { ...searches[0]!, ...over });
    return { ingest, edit, repo: ctx.repo };
  }

  it("a smaller ingest after the search is edited is ok", async () => {
    const t = editable();
    expect((await t.ingest(10)).status).toBe("ok");
    t.edit({ radiusMiles: 15, center: { lat: HOME.lat + 0.001, lon: HOME.lon, label: "Near Fremont" } });
    expect(await t.ingest(3)).toMatchObject({ status: "ok", counts: { found: 3 } });
    expect(t.repo.inspect().staleCalls).toHaveLength(2);
  });

  it("the same criteria with a 60% drop still fails", async () => {
    const t = editable();
    await t.ingest(10);
    expect(await t.ingest(4)).toMatchObject({
      status: "failed",
      note: "suspiciously few results (4 vs 10 last time)",
    });
  });

  it("an empty ingest after an edit still fails", async () => {
    const t = editable();
    await t.ingest(10);
    t.edit({ maxRentCents: 250000 });
    expect((await t.ingest(0)).status).toBe("failed");
  });
});
