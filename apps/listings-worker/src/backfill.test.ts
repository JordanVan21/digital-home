import { readFileSync } from "node:fs";
import type { NormalizedPosting } from "@house/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as http from "./http.js";
import { backfillDetails, formatBackfill } from "./backfill";
import { createMemoryRepository, type MemoryRepository } from "./repository";
import { craigslistAdapter } from "./sources/craigslist";

vi.mock("./http.js", () => ({ politeFetch: vi.fn() }));

const detailHtml = readFileSync(
  new URL("./sources/__fixtures__/craigslist-detail.html", import.meta.url),
  "utf8",
);
/** A real post page with no `imgList` (an ad without photos). */
const noPhotosHtml = detailHtml.replace(/var imgList = \[[\s\S]*?\];/, "");

const url = (id: string) => `https://sfbay.craigslist.org/view/d/x/${id}`;

function posting(
  id: string,
  over: Partial<NormalizedPosting> = {},
): NormalizedPosting {
  return {
    source: "craigslist",
    sourceListingId: id,
    url: url(id),
    title: `post ${id}`,
    priceCents: 225500,
    beds: 1,
    baths: 1,
    sqft: null,
    street: null,
    unit: null,
    city: "Pleasanton",
    region: "CA",
    postal: null,
    location: null,
    photos: [],
    postedAt: null,
    flags: [],
    raw: { location: "pleasanton" },
    ...over,
  };
}

/** Pages served by the mocked politeFetch, by post id: HTML, an HTTP status, or a network error. */
let pages: Record<string, string | number | Error>;

beforeEach(() => {
  pages = {};
  vi.mocked(http.politeFetch).mockReset();
  vi.mocked(http.politeFetch).mockImplementation(async (u: string) => {
    const page = pages[u.split("/").pop()!];
    if (page instanceof Error) throw page;
    if (typeof page === "number") return { status: page, text: "", url: u };
    if (page === undefined) return { status: 404, text: "", url: u };
    return { status: 200, text: page, url: u };
  });
});

async function seed(repo: MemoryRepository, p: NormalizedPosting) {
  const unitId = await repo.createUnit(p, null, null);
  await repo.upsertPosting(unitId, p);
  return unitId;
}

function deps(repo: MemoryRepository) {
  return {
    repo,
    adapters: [craigslistAdapter],
    hashPhoto: vi.fn(async () => 0x8000_0000_0000_0001n),
  };
}

describe("backfillDetails", () => {
  it("fills photos, sqft and street from the detail page; counts gone, no-photo and failed posts", async () => {
    const repo = createMemoryRepository();
    const withPhotos = await seed(repo, posting("a"));
    await seed(repo, posting("gone"));
    await seed(repo, posting("bare"));
    await seed(repo, posting("down"));
    pages = {
      a: detailHtml,
      gone: 404,
      bare: noPhotosHtml,
      down: new Error("ECONNRESET"),
    };
    const d = deps(repo);

    const result = await backfillDetails(d, { limit: 10 });

    expect(result.counts).toEqual({
      selected: 4,
      fetched: 2,
      updated: 1,
      noPhotos: 1,
      gone: 1,
      failed: 1,
      unitsFilled: 2,
    });
    expect(result.stopped).toBeUndefined();
    const s = repo.inspect();
    const a = s.postings.find((p) => p.sourceListingId === "a")!;
    expect(a.photos.length).toBeGreaterThan(0);
    expect(a.photos.every((p) => p.endsWith("_1200x900.jpg"))).toBe(true);
    const unit = s.units.find((u) => u.id === withPhotos)!;
    expect(unit).toMatchObject({
      sqft: 583,
      street: "5000 Owens Dr",
      primaryPhoto: a.photos[0],
      photoHash: 0x8000_0000_0000_0001n,
    });
    expect(unit.lat).toBeCloseTo(37.692534, 5);
    expect(d.hashPhoto).toHaveBeenCalledWith(a.photos[0]);
    // The posting without photos still contributes its sqft and street.
    const bare = s.postings.find((p) => p.sourceListingId === "bare")!;
    expect(s.units.find((u) => u.id === bare.unitId)!.sqft).toBe(583);
    // A gone post is left as it is.
    const gone = s.postings.find((p) => p.sourceListingId === "gone")!;
    expect(gone.photos).toEqual([]);
  });

  it("fills unknown beds and baths from the detail page (AGE-23)", async () => {
    const repo = createMemoryRepository();
    const unit = await seed(repo, posting("nb", { beds: null, baths: null }));
    pages = { nb: detailHtml };
    await backfillDetails(deps(repo), { limit: 10 });
    expect(repo.inspect().units.find((u) => u.id === unit)).toMatchObject({ beds: 1, baths: 1 });
  });

  it("with unitsSince, only looks at postings on units first seen since then", async () => {
    let t = Date.parse("2026-12-23T09:00:00Z");
    const repo = createMemoryRepository({ now: () => new Date((t += 60_000)) });
    await seed(repo, posting("old"));
    const since = new Date(t + 1);
    await seed(repo, posting("new"));
    pages = { old: detailHtml, new: detailHtml };
    const r = await backfillDetails(deps(repo), { limit: 10, unitsSince: since });
    expect(r.counts.selected).toBe(1);
    expect(repo.inspect().postings.find((p) => p.sourceListingId === "old")!.photos).toEqual([]);
  });

  it("is idempotent and resumable: a second pass only retries the failure", async () => {
    const repo = createMemoryRepository();
    for (const id of ["a", "gone", "bare", "down"])
      await seed(repo, posting(id));
    pages = { a: detailHtml, gone: 410, bare: noPhotosHtml, down: 503 };
    await backfillDetails(deps(repo), { limit: 10 });

    pages.down = detailHtml;
    const again = await backfillDetails(deps(repo), { limit: 10 });
    expect(again.counts).toMatchObject({ selected: 1, fetched: 1, updated: 1 });
    expect(vi.mocked(http.politeFetch).mock.calls.at(-1)![0]).toBe(url("down"));

    const third = await backfillDetails(deps(repo), { limit: 10 });
    expect(third.counts.selected).toBe(0);
  });

  it("never overwrites a unit's known fields", async () => {
    const repo = createMemoryRepository();
    const unitId = await seed(
      repo,
      posting("a", { sqft: 700, street: "1 Known St", photos: [] }),
    );
    // A unit photo from a sibling posting is kept, so no unit hash is computed (the posting's own is).
    await repo.touchUnit(
      unitId,
      posting("sib", { photos: ["https://x.test/sib.jpg"] }),
    );
    pages = { a: detailHtml };
    const d = deps(repo);
    const r = await backfillDetails(d, { limit: 10 });
    expect(r.counts.updated).toBe(1);
    expect(repo.inspect().units[0]).toMatchObject({
      sqft: 700,
      street: "1 Known St",
      primaryPhoto: "https://x.test/sib.jpg",
      photoHash: null,
    });
  });

  it("stores the detail page's facts on the posting, never overwriting known ones (AGE-24)", async () => {
    const repo = createMemoryRepository();
    const unitId = await seed(repo, posting("a", { sqft: 700, street: "1 Known St", beds: null }));
    await repo.touchUnit(unitId, posting("sib", { photos: ["https://x.test/sib.jpg"] }));
    pages = { a: detailHtml };
    const d = deps(repo);
    await backfillDetails(d, { limit: 10 });
    const stored = repo.inspect().postings[0]!;
    // What the page adds is filled; what the posting knew stays.
    expect(stored).toMatchObject({ sqft: 700, street: "1 Known St", baths: 1 });
    expect(stored.beds).not.toBeNull();
    expect(stored.photoHash).not.toBeNull();
    expect(d.hashPhoto).toHaveBeenCalledTimes(1); // the unit has a photo: only the posting's own is hashed
  });

  it("--missing-facts reads postings with no sourced beds, photos or not, once (AGE-24)", async () => {
    const repo = createMemoryRepository();
    await seed(repo, posting("nophoto", { beds: null }));
    await seed(repo, posting("photo", { beds: null, photos: ["https://x.test/p.jpg"] }));
    const sourced = await seed(repo, posting("sourced", { beds: null, photos: ["https://x.test/s.jpg"] }));
    const sid = repo.inspect().postings.find((p) => p.unitId === sourced)!.id;
    await repo.fillPostingFacts(sid, { beds: 2 }, "detail");
    await seed(repo, posting("checked", { beds: null }));
    const checked = repo.inspect().postings.find((p) => p.sourceListingId === "checked")!;
    await repo.markDetailsChecked({ ...checked, unitNeedsPhoto: false }, "no_photos");
    pages = { nophoto: detailHtml, photo: detailHtml, checked: detailHtml };
    const r = await backfillDetails(deps(repo), { limit: 10, missingFacts: true });
    // The details-checked marker is ignored in this mode; the sourced posting is not read.
    expect(r.counts).toMatchObject({ selected: 3, fetched: 3 });
    const stored = repo.inspect().postings;
    expect(stored.find((p) => p.sourceListingId === "photo")!.factsSource.beds).toBe("detail");
    expect(stored.find((p) => p.sourceListingId === "sourced")!.factsSource.beds).toBe("detail");
    expect(vi.mocked(http.politeFetch).mock.calls.map((c) => c[0].split("/").pop()).sort()).toEqual(["checked", "nophoto", "photo"]);
    // Resumable: read once, then skipped even where the page gave no beds.
    const again = await backfillDetails(deps(repo), { limit: 10, missingFacts: true });
    expect(again.counts.selected).toBe(0);
  });

  describe("--recheck-counts (AGE-26)", () => {
    const fx = (name: string) =>
      readFileSync(new URL(`./sources/__fixtures__/${name}`, import.meta.url), "utf8");
    const halfBath = fx("craigslist-detail-half-bath.html"); // "2BR / 1.5Ba", JSON-LD says 2
    const studio = fx("craigslist-detail-studio.html"); // "0BR / 1Ba", JSON-LD has no beds

    it("corrects a rounded-up half bath and a studio's unknown beds on posting and unit", async () => {
      const repo = createMemoryRepository();
      const half = await seed(repo, posting("half", { beds: 2, baths: 2 }));
      const stud = await seed(repo, posting("stud", { beds: null, baths: 1 }));
      pages = { half: halfBath, stud: studio };
      const r = await backfillDetails(deps(repo), { limit: 10, recheckCounts: true });
      expect(r.counts).toMatchObject({ selected: 2, fetched: 2, corrected: 2 });
      const s = repo.inspect();
      expect(s.units.find((u) => u.id === half)).toMatchObject({ beds: 2, baths: 1.5 });
      expect(s.units.find((u) => u.id === stud)).toMatchObject({ beds: 0, baths: 1 });
      const hp = s.postings.find((p) => p.sourceListingId === "half")!;
      expect(hp).toMatchObject({ baths: 1.5 });
      expect(hp.factsSource.baths).toBe("exact");
      expect(s.postings.find((p) => p.sourceListingId === "stud")).toMatchObject({ beds: 0 });
      // Read once: a rerun selects nothing.
      expect((await backfillDetails(deps(repo), { limit: 10, recheckCounts: true })).counts.selected).toBe(0);
    });

    it("selects only postings that may be wrong: unknown beds or baths, or 2+ whole baths; not gone ones", async () => {
      const repo = createMemoryRepository();
      await seed(repo, posting("one", { beds: 1, baths: 1 }));
      await seed(repo, posting("onehalf", { beds: 1, baths: 1.5 }));
      await seed(repo, posting("two", { beds: 2, baths: 2 }));
      await seed(repo, posting("nobeds", { beds: null, baths: 1 }));
      await seed(repo, posting("gone", { beds: null }));
      const gone = repo.inspect().postings.find((p) => p.sourceListingId === "gone")!;
      await repo.markDetailsChecked({ ...gone, unitNeedsPhoto: false }, "gone");
      const r = await backfillDetails(deps(repo), { limit: 10, recheckCounts: true });
      expect(r.counts.selected).toBe(2);
      expect(vi.mocked(http.politeFetch).mock.calls.map((c) => c[0].split("/").pop()).sort()).toEqual(["nobeds", "two"]);
    });

    const twoBath = halfBath.replace("1.5Ba", "2Ba"); // a genuine "2BR / 2Ba" ad

    /** A unit merged from two ads that both stored the rounded 2 baths, in the given order. */
    async function merged(repo: MemoryRepository, first: string, second: string) {
      const unit = await seed(repo, posting(first, { beds: 2, baths: 2 }));
      await repo.upsertPosting(unit, posting(second, { beds: 2, baths: 2 }));
      return unit;
    }

    for (const [first, second] of [["a2", "b15"], ["b15", "a2"]])
      it(`a merged 2-bath and 1.5-bath pair never flips the unit (order ${first}, ${second}); it is a merge suspect`, async () => {
        const repo = createMemoryRepository();
        const unit = await merged(repo, first, second);
        pages = { a2: twoBath, b15: halfBath };
        const r = await backfillDetails(deps(repo), { limit: 10, recheckCounts: true });
        const s = repo.inspect();
        expect(s.units.find((u) => u.id === unit)).toMatchObject({ baths: 2 });
        // Each posting still gets its own exact value.
        expect(s.postings.find((p) => p.sourceListingId === "b15")).toMatchObject({ baths: 1.5 });
        expect(s.postings.find((p) => p.sourceListingId === "a2")).toMatchObject({ baths: 2 });
        expect(r.mergeSuspects).toEqual([unit]);
        expect(r.counts.conflicts).toBe(1);
      });

    // A page without a "NBR / NBa" line (and no exact JSON-LD baths) says nothing exact.
    const noBaths = halfBath
      .replace("2BR / 1.5Ba", "")
      .replace(/"numberOfBathroomsTotal":\s*\d+,?/, "");

    for (const [label, page] of [["gone", 404], ["bath-less", noBaths]] as const)
      it(`a ${label} page's stored 2 is not exact: the unit waits instead of reporting a conflict`, async () => {
        const repo = createMemoryRepository();
        const unit = await merged(repo, "old", "live");
        pages = { old: page, live: halfBath };
        const r = await backfillDetails(deps(repo), { limit: 10, recheckCounts: true });
        expect(repo.inspect().units.find((u) => u.id === unit)).toMatchObject({ baths: 2 });
        expect(r.counts.conflicts).toBe(0);
        expect(r.mergeSuspects).toEqual([]);
        const old = repo.inspect().postings.find((p) => p.sourceListingId === "old")!;
        // A gone post is not marked as re-read (only as gone).
        if (label === "gone") expect(old.checks).toMatchObject({ countsCheckedAt: null, goneAt: expect.any(Date) });
      });

    it("a page without the BR/Ba line labels no rounded bath exact; the unit is untouched", async () => {
      const repo = createMemoryRepository();
      const unit = await merged(repo, "noline", "live");
      // JSON-LD still says 2 (rounded); no "2BR / 1.5Ba" line.
      pages = { noline: halfBath.replace("2BR / 1.5Ba", ""), live: halfBath };
      const r = await backfillDetails(deps(repo), { limit: 10, recheckCounts: true });
      const s = repo.inspect();
      const noline = s.postings.find((p) => p.sourceListingId === "noline")!;
      expect(noline.baths).toBe(2);
      expect(noline.factsSource.baths).not.toBe("exact");
      expect(noline.factsSource.beds).toBe("exact"); // JSON-LD bedrooms are exact
      // The unread-able 2 stays unsure, so the unit waits: no flip, no conflict.
      expect(s.units.find((u) => u.id === unit)).toMatchObject({ baths: 2 });
      expect(r.counts.conflicts).toBe(0);
    });

    it("flips the unit to 1.5 only once every ad that might say 2 has been read and agrees", async () => {
      const repo = createMemoryRepository();
      const unit = await merged(repo, "x", "y");
      pages = { x: halfBath, y: halfBath };
      await backfillDetails(deps(repo), { limit: 1, recheckCounts: true });
      // y is unread and still holds an ambiguous 2: the unit waits.
      expect(repo.inspect().units.find((u) => u.id === unit)).toMatchObject({ baths: 2 });
      const r = await backfillDetails(deps(repo), { limit: 10, recheckCounts: true });
      expect(repo.inspect().units.find((u) => u.id === unit)).toMatchObject({ baths: 1.5 });
      expect(r.mergeSuspects ?? []).toEqual([]);
      expect(r.counts.conflicts).toBe(0);
    });

    it("leaves a unit's different count alone (another ad may say it), but fixes the posting", async () => {
      const repo = createMemoryRepository();
      const unit = await seed(repo, posting("other", { beds: 2, baths: 1 }));
      await repo.upsertPosting(unit, posting("half", { beds: 2, baths: 2 }));
      pages = { half: halfBath };
      await backfillDetails(deps(repo), { limit: 10, recheckCounts: true });
      const s = repo.inspect();
      expect(s.units[0]).toMatchObject({ beds: 2, baths: 1 });
      expect(s.postings.find((p) => p.sourceListingId === "half")).toMatchObject({ baths: 1.5 });
    });
  });

  it("check markers survive later sightings and each other; gone posts are never fetched again (AGE-26)", async () => {
    const repo = createMemoryRepository();
    const p = posting("g", { beds: null, baths: 2 });
    const unitId = await seed(repo, p);
    pages = {}; // 404
    await backfillDetails(deps(repo), { limit: 10, missingFacts: true });
    expect(repo.inspect().postings[0]!.checks.goneAt).not.toBeNull();
    // A daily sighting rewrites raw; the markers are columns it never touches.
    await repo.upsertPosting(unitId, { ...p, raw: { location: "pleasanton" } });
    vi.mocked(http.politeFetch).mockClear();
    for (const mode of [{}, { missingFacts: true }, { recheckCounts: true }]) {
      const r = await backfillDetails(deps(repo), { limit: 10, ...mode });
      expect(r.counts.selected).toBe(0);
    }
    expect(http.politeFetch).not.toHaveBeenCalled();

    const q = posting("c", { beds: 2, baths: 2 });
    const u2 = await seed(repo, q);
    pages = { c: detailHtml };
    await backfillDetails(deps(repo), { limit: 10, recheckCounts: true });
    await repo.upsertPosting(u2, { ...q, raw: { location: "x" } });
    expect((await backfillDetails(deps(repo), { limit: 10, recheckCounts: true })).counts.selected).toBe(0);
    const stored = repo.inspect().postings.find((x) => x.sourceListingId === "c")!;
    expect(stored.checks.countsCheckedAt).not.toBeNull();
    expect(stored.raw).toEqual({ location: "x" });
  });

  it("takes the oldest postings first, honours --limit and skips fixtures, postings with photos and other sources", async () => {
    const repo = createMemoryRepository();
    await seed(repo, posting("old"));
    await seed(repo, posting("has", { photos: ["https://x.test/1.jpg"] }));
    await seed(repo, {
      ...posting("fx"),
      source: "fixture",
      url: "https://fixture.test/fx",
    });
    await seed(repo, {
      ...posting("z"),
      source: "zillow",
      url: "https://zillow.test/z",
    });
    await seed(repo, posting("new"));
    pages = { old: detailHtml, new: detailHtml };
    const r = await backfillDetails(deps(repo), { limit: 1 });
    expect(r.counts).toMatchObject({ selected: 1, updated: 1 });
    expect(vi.mocked(http.politeFetch).mock.calls.map(([u]) => u)).toEqual([
      url("old"),
    ]);

    const zillowOnly = await backfillDetails(deps(repo), {
      limit: 10,
      source: "zillow",
    });
    // No zillow adapter can fetch details: selected, but counted as failed, never fetched.
    expect(zillowOnly.counts).toMatchObject({
      selected: 1,
      fetched: 0,
      failed: 1,
    });
  });

  it("stops after three failures in a row (a block), without marking anything", async () => {
    const repo = createMemoryRepository();
    for (const id of ["a", "b", "c", "d", "e"]) await seed(repo, posting(id));
    pages = { a: 403, b: 403, c: 403, d: detailHtml, e: detailHtml };
    const r = await backfillDetails(deps(repo), { limit: 10 });
    expect(r.counts).toMatchObject({ selected: 5, fetched: 0, failed: 3 });
    expect(r.stopped).toMatch(/3 failures in a row/);
    expect(vi.mocked(http.politeFetch)).toHaveBeenCalledTimes(3);
  });

  it("stops at the deadline", async () => {
    const repo = createMemoryRepository();
    for (const id of ["a", "b"]) await seed(repo, posting(id));
    pages = { a: detailHtml, b: detailHtml };
    let t = 0;
    const r = await backfillDetails(
      { ...deps(repo), clock: () => (t += 60_000) },
      { limit: 10, deadlineMinutes: 1.5 },
    );
    expect(r.counts.fetched).toBe(1);
    expect(r.stopped).toMatch(/deadline/);
  });

  it("formats the counts as one line per count", () => {
    expect(
      formatBackfill({
        counts: {
          selected: 3,
          fetched: 2,
          updated: 1,
          noPhotos: 1,
          gone: 1,
          failed: 0,
          unitsFilled: 2,
        },
        stopped: "deadline exceeded",
      }),
    ).toBe(
      [
        "selected      3",
        "fetched       2",
        "updated       1",
        "no_photos     1",
        "gone          1",
        "failed        0",
        "units_filled  2",
        "",
        "stopped early: deadline exceeded",
      ].join("\n"),
    );
  });
});

describe("backfillDetails --descriptions (AGE-50)", () => {
  const noBodyHtml = detailHtml.replace(/<section id="postingbody">[\s\S]*?<\/section>/, "");

  it("stores the ad text of postings that have none, photos or not, and nothing else", async () => {
    const repo = createMemoryRepository();
    await seed(repo, posting("a", { photos: ["https://images.craigslist.org/kept.jpg"] }));
    await seed(repo, posting("done", { description: "Already read." }));
    await seed(repo, posting("bare"));
    await seed(repo, posting("gone"));
    pages = { a: detailHtml, done: detailHtml, bare: noBodyHtml };
    const d = deps(repo);
    const r = await backfillDetails(d, { limit: 10, descriptions: true });
    expect(r.counts).toMatchObject({ selected: 3, fetched: 2, gone: 1, failed: 0, described: 1, noDescription: 1 });
    const byId = new Map(repo.inspect().postings.map((p) => [p.sourceListingId, p]));
    expect(byId.get("a")!.description).toMatch(/^5000 Owens Dr, Pleasanton, CA 94588 Meet Hacienda Commons/);
    // Only the text: photos, facts and the unit stay as they were.
    expect(byId.get("a")!.photos).toEqual(["https://images.craigslist.org/kept.jpg"]);
    expect(byId.get("a")!.sqft).toBeNull();
    expect(d.hashPhoto).not.toHaveBeenCalled();
    expect(byId.get("done")!.description).toBe("Already read.");
    // A page without a body is recorded as read (""), so a rerun skips it.
    expect(byId.get("bare")!.description).toBe("");
    expect(byId.get("gone")!.checks.goneAt).not.toBeNull();
    expect(formatBackfill(r)).toMatch(/described\s+1/);

    const again = await backfillDetails(d, { limit: 10, descriptions: true });
    expect(again.counts.selected).toBe(0);
  });

  it("--dry-run reads the pages, writes nothing, and shows what it would store", async () => {
    const repo = createMemoryRepository();
    await seed(repo, posting("a"));
    await seed(repo, posting("gone"));
    pages = { a: detailHtml };
    const r = await backfillDetails(deps(repo), { limit: 10, descriptions: true, dryRun: true });
    expect(r.counts).toMatchObject({ selected: 2, fetched: 1, gone: 1, described: 1 });
    expect(r.samples).toEqual([{ url: url("a"), description: expect.stringMatching(/^5000 Owens Dr/) }]);
    expect(repo.inspect().postings.every((p) => p.description === null && p.checks.goneAt === null)).toBe(true);
    expect(formatBackfill(r)).toContain(url("a"));
  });
});
