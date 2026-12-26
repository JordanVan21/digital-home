// Full photo galleries for Zillow / Apartments.com listings (AGE-58): what the plan asks the
// Chrome run to visit, and how its gallery file is merged into the stored postings.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { RawListing } from "@house/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  GALLERY_CAP_PER_SOURCE,
  GALLERY_PHOTO_CAP,
  GALLERY_SNIPPET_FILE,
  galleryCapFromEnv,
  galleryPageAllowed,
  galleryPlan,
  mergeGalleryPhotos,
  parseGalleryFile,
  readGallerySnippet,
} from "./gallery";
import { makeCtx, rawListing, SEARCH } from "./ingest.test-helpers";
import { SourceBusyError } from "./lock";
import { createMemoryRepository } from "./repository";
import { execute, parseArgs, UsageError, type RunDeps } from "./run";

const zpid = (n: number) => `https://www.zillow.com/homedetails/${n}_zpid/`;
const zphoto = (hash: string, size = "cc_ft_1536") => `https://photos.zillowstatic.com/fp/${hash}-${size}.jpg`;
const aphoto = (n: number) => `https://images1.apartments.com/i2/p${n}/117/x.jpg`;

const zillow = (n: number, over: Partial<RawListing> = {}) =>
  rawListing({
    source: "zillow",
    sourceListingId: String(n),
    url: zpid(n),
    photos: [],
    address: { street: `${100 + n} Main St`, city: "Fremont", region: "CA", postal: "94538" },
    ...over,
  });

function setup(files: Record<string, unknown> = {}) {
  const ctx = makeCtx({ hashPhoto: vi.fn(async (url: string) => (url.includes("first") ? 7n : 9n)) });
  const deps: RunDeps = {
    repo: ctx.repo,
    adapters: [],
    geocode: ctx.geocode,
    reverseGeocodeCity: ctx.reverseGeocodeCity,
    hashPhoto: ctx.hashPhoto,
    readFile: async (p) => (typeof files[p] === "string" ? (files[p] as string) : JSON.stringify(files[p])),
    now: ctx.now,
  };
  const ingest = (source: "zillow" | "apartments_com", listings: RawListing[]) => {
    files[`${source}.json`] = listings;
    return execute({ kind: "ingest", file: `${source}.json`, source, force: false, complete: false, deadlineMinutes: 5 }, deps);
  };
  const gallery = (source: "zillow" | "apartments_com", entries: unknown) => {
    files[`${source}-gallery.json`] = entries;
    return execute({ kind: "gallery", file: `${source}-gallery.json`, source, deadlineMinutes: 5 }, deps);
  };
  const posting = (id: string) => ctx.repo.inspect().postings.find((p) => p.sourceListingId === id)!;
  const unitOf = (id: string) => ctx.repo.inspect().units.find((u) => u.id === posting(id).unitId)!;
  return { ctx, deps, files, ingest, gallery, posting, unitOf };
}

describe("parseArgs: ingest --gallery", () => {
  it("parses a gallery ingest for a Chrome source", () => {
    expect(parseArgs(["ingest", "z.json", "--source", "zillow", "--gallery"])).toEqual({
      kind: "gallery",
      file: "z.json",
      source: "zillow",
      deadlineMinutes: 360,
    });
  });

  it.each([
    [["ingest", "z.json", "--source", "zillow", "--gallery", "--complete"], /--complete/],
    [["ingest", "--skip", "zillow", "--reason", "x", "--gallery"], /--gallery/],
    [["ingest", "z.json", "--source", "craigslist", "--gallery"], /zillow, apartments_com/],
    [["once", "--gallery"], /--gallery is only for ingest/],
    [["ingest", "--source", "zillow", "--gallery"], /exactly one file/],
  ])("rejects %j", (argv, msg) => {
    expect(() => parseArgs(argv)).toThrow(UsageError);
    expect(() => parseArgs(argv)).toThrow(msg);
  });
});

describe("parseGalleryFile", () => {
  it("reads a JSON array of { url, photos }, counting bad elements", () => {
    const r = parseGalleryFile(
      JSON.stringify([{ url: zpid(1), photos: [zphoto("a")] }, { url: zpid(2) }, "x", { url: zpid(3), photos: [] }]),
    );
    expect(r.entries).toEqual([
      { url: zpid(1), photos: [zphoto("a")] },
      { url: zpid(3), photos: [] },
    ]);
    expect(r.parseFailures).toBe(2);
  });

  it("falls back to one entry per line when the array is broken (a bad append)", () => {
    const text = `[\n${JSON.stringify({ url: zpid(1), photos: [zphoto("a")] })},\n${JSON.stringify({ url: zpid(2), photos: [] })}\n,\n{"url": "half`;
    const r = parseGalleryFile(text);
    expect(r.entries.map((e) => e.url)).toEqual([zpid(1), zpid(2)]);
    expect(r.parseFailures).toBe(1);
  });

  it("throws on a file with nothing readable", () => {
    expect(() => parseGalleryFile("not json")).toThrow(/gallery/);
    expect(() => parseGalleryFile(JSON.stringify({ url: zpid(1) }))).toThrow(/gallery/);
  });
});

describe("mergeGalleryPhotos", () => {
  it("keeps every existing photo first, adds new ones once, up to 40", () => {
    const existing = [zphoto("a"), zphoto("b")];
    const found = [zphoto("b"), zphoto("c"), ...Array.from({ length: 50 }, (_, i) => zphoto(`n${i}`))];
    const r = mergeGalleryPhotos("zillow", existing, found);
    expect(r.photos.slice(0, 3)).toEqual([zphoto("a"), zphoto("b"), zphoto("c")]);
    expect(r.photos).toHaveLength(GALLERY_PHOTO_CAP);
    expect(r.added).toBe(38);
    expect(r.rejected).toEqual([]);
  });

  it("treats another size of a stored Zillow photo as the same photo, keeping the stored one", () => {
    const r = mergeGalleryPhotos("zillow", [zphoto("a", "p_e")], [zphoto("a", "cc_ft_1536"), zphoto("b")]);
    expect(r.photos).toEqual([zphoto("a", "p_e"), zphoto("b")]);
  });

  it("never drops existing photos, even past the cap", () => {
    const existing = Array.from({ length: 45 }, (_, i) => aphoto(i));
    const r = mergeGalleryPhotos("apartments_com", existing, [aphoto(99)]);
    expect(r.photos).toEqual(existing);
    expect(r.added).toBe(0);
  });

  it("refuses photos off the source's image host", () => {
    const r = mergeGalleryPhotos("zillow", [], [
      "https://attacker.io/x.jpg",
      "http://photos.zillowstatic.com/fp/x-1.jpg",
      aphoto(1),
      zphoto("ok"),
    ]);
    expect(r.photos).toEqual([zphoto("ok")]);
    expect(r.rejected).toHaveLength(3);
  });
});

describe("gallery ingest", () => {
  it("merges a gallery into the posting, fills the unit's lead photo, and writes no run or stale mark", async () => {
    const t = setup();
    await t.ingest("zillow", [zillow(1)]);
    const runsBefore = t.ctx.repo.inspect().runs.length;
    const staleBefore = t.ctx.repo.inspect().staleCalls.length;
    const r = await t.gallery("zillow", [{ url: zpid(1), photos: [zphoto("first"), zphoto("b")] }]);
    expect(r.exitCode).toBe(0);
    expect(r.gallery!.counts).toMatchObject({ entries: 1, postingsUpdated: 1, photosAdded: 2, unitsFilled: 1 });
    expect(t.posting("1").photos).toEqual([zphoto("first"), zphoto("b")]);
    expect(t.posting("1").photoHash).toBe(7n);
    expect(t.unitOf("1").primaryPhoto).toBe(zphoto("first"));
    expect(t.unitOf("1").photoHash).toBe(7n);
    expect(t.ctx.repo.inspect().runs).toHaveLength(runsBefore);
    expect(t.ctx.repo.inspect().staleCalls).toHaveLength(staleBefore);
    expect(r.rows).toEqual([]);
  });

  it("never erases photos a posting already has, and a re-ingest adds nothing", async () => {
    const t = setup();
    await t.ingest("zillow", [zillow(1, { photos: [zphoto("card", "p_e")] })]);
    const first = await t.gallery("zillow", [{ url: zpid(1), photos: [zphoto("card"), zphoto("x")] }]);
    expect(t.posting("1").photos).toEqual([zphoto("card", "p_e"), zphoto("x")]);
    expect(first.gallery!.counts.photosAdded).toBe(1);
    const again = await t.gallery("zillow", [{ url: zpid(1), photos: [] }]);
    expect(t.posting("1").photos).toEqual([zphoto("card", "p_e"), zphoto("x")]);
    expect(again.gallery!.counts).toMatchObject({ postingsUpdated: 0, photosAdded: 0 });
  });

  it("gives every posting at a building's URL the gallery", async () => {
    const t = setup();
    const url = "https://www.apartments.com/the-verve-fremont-ca/k3x9mzq/";
    await t.ingest("apartments_com", [
      rawListing({ source: "apartments_com", sourceListingId: "k3x9mzq:A1", url, beds: 1, photos: [] }),
      rawListing({ source: "apartments_com", sourceListingId: "k3x9mzq:B2", url, beds: 2, photos: [] }),
    ]);
    const r = await t.gallery("apartments_com", [{ url, photos: [aphoto(1), aphoto(2)] }]);
    expect(r.gallery!.counts).toMatchObject({ postingsUpdated: 2, photosAdded: 4 });
    expect(t.posting("k3x9mzq:A1").photos).toEqual([aphoto(1), aphoto(2)]);
    expect(t.posting("k3x9mzq:B2").photos).toEqual([aphoto(1), aphoto(2)]);
  });

  it("counts entries it cannot use: unknown URLs, disallowed pages, refused photos, bad elements", async () => {
    const t = setup();
    await t.ingest("zillow", [zillow(1)]);
    const r = await t.gallery("zillow", [
      { url: zpid(999), photos: [zphoto("a")] },
      { url: "https://attacker.io/homedetails/1_zpid/", photos: [zphoto("a")] },
      { url: zpid(1), photos: ["https://attacker.io/x.jpg", zphoto("ok")] },
      { nope: true },
    ]);
    expect(r.exitCode).toBe(0);
    expect(r.gallery!.counts).toMatchObject({
      entries: 3,
      unknownUrls: 1,
      refusedPages: 1,
      rejectedPhotos: 1,
      parseFailures: 1,
      postingsUpdated: 1,
    });
    expect(t.posting("1").photos).toEqual([zphoto("ok")]);
  });

  it("marks a page whose gallery was empty, but only when the file shows the snippet worked", async () => {
    const t = setup();
    await t.ingest("zillow", [zillow(1), zillow(2), zillow(3)]);
    // Every entry empty: maybe the snippet broke, so nothing is marked and all are retried.
    await t.gallery("zillow", [{ url: zpid(1), photos: [] }]);
    expect(t.posting("1").checks.detailsCheckedAt).toBeNull();
    const r = await t.gallery("zillow", [
      { url: zpid(1), photos: [] },
      { url: zpid(2), photos: [zphoto("a")] },
    ]);
    expect(r.gallery!.counts).toMatchObject({ empty: 1, markedNoPhotos: 1 });
    expect(t.posting("1").checks.detailsCheckedAt).not.toBeNull();
    const plan = await galleryPlan(t.ctx.repo, { cap: 10, snippet: "x" });
    expect(plan.sources.zillow).toEqual([zpid(3)]);
  });

  it("is skipped (exit 1) while another job holds the source's lock", async () => {
    const t = setup();
    t.deps.lock = async () => {
      throw new SourceBusyError("zillow", { command: "ingest", pid: 1, startedAt: "2026-12-25T08:00:00Z" });
    };
    const r = await t.gallery("zillow", [{ url: zpid(1), photos: [zphoto("a")] }]);
    expect(r.exitCode).toBe(1);
    expect(r.gallery!.stopped).toMatch(/busy/);
  });

  it("rejects a file it cannot read as a usage error", async () => {
    const t = setup({ "zillow-gallery.json": "not json" });
    await expect(
      execute({ kind: "gallery", file: "zillow-gallery.json", source: "zillow", deadlineMinutes: 5 }, t.deps),
    ).rejects.toThrow(UsageError);
  });
});

describe("gallery plan", () => {
  it("lists URLs of postings without photos, newest first, once each, capped per source", async () => {
    let clock = Date.parse("2026-12-20T00:00:00Z");
    const repo = createMemoryRepository({ searches: [SEARCH], now: () => new Date((clock += 60_000)) });
    const ctx = makeCtx({ repo });
    const deps: RunDeps = {
      repo,
      adapters: [],
      geocode: ctx.geocode,
      reverseGeocodeCity: ctx.reverseGeocodeCity,
      hashPhoto: ctx.hashPhoto,
      readFile: async (p) => p,
    };
    const ingest = (source: "zillow" | "apartments_com", listings: RawListing[]) =>
      execute(
        { kind: "ingest", file: JSON.stringify(listings), source, force: false, complete: false, deadlineMinutes: 5 },
        deps,
      );
    await ingest("zillow", [
      zillow(1),
      zillow(2, { photos: [zphoto("has")] }),
      zillow(3),
      zillow(4, { url: zpid(3), beds: 3 }),
      zillow(5),
      zillow(6, { url: "https://attacker.io/6_zpid/" }),
    ]);
    await ingest("apartments_com", [
      rawListing({ source: "apartments_com", sourceListingId: "a1", url: "https://www.apartments.com/a1/", photos: [] }),
    ]);
    const plan = await galleryPlan(repo, { cap: 3, snippet: "SNIP" });
    expect(plan).toEqual({
      capPerSource: 3,
      snippet: "SNIP",
      sources: {
        zillow: [zpid(5), zpid(3), zpid(1)],
        apartments_com: ["https://www.apartments.com/a1/"],
      },
    });
    expect((await galleryPlan(repo, { cap: 0, snippet: "SNIP" })).sources).toEqual({ zillow: [], apartments_com: [] });
  });

  it("leaves out gone posts, units marked possibly gone and fixtures", async () => {
    const t = setup();
    await t.ingest("zillow", [zillow(1), zillow(2)]);
    await t.ctx.repo.markDetailsChecked({ ...(await t.ctx.repo.postingsAtUrl("zillow", zpid(1)))[0]! }, "gone");
    expect((await galleryPlan(t.ctx.repo, { cap: 10, snippet: "x" })).sources.zillow).toEqual([zpid(2)]);
    await t.ctx.repo.markStale("zillow", new Date("2030-01-01"));
    expect((await galleryPlan(t.ctx.repo, { cap: 10, snippet: "x" })).sources.zillow).toEqual([]);
  });

  it("reads the cap from GALLERY_CAP_PER_SOURCE (default 150; 0 turns galleries off)", () => {
    expect(GALLERY_CAP_PER_SOURCE).toBe(150);
    expect(galleryCapFromEnv({})).toBe(150);
    expect(galleryCapFromEnv({ GALLERY_CAP_PER_SOURCE: "" })).toBe(150);
    expect(galleryCapFromEnv({ GALLERY_CAP_PER_SOURCE: "40" })).toBe(40);
    expect(galleryCapFromEnv({ GALLERY_CAP_PER_SOURCE: "0" })).toBe(0);
    expect(() => galleryCapFromEnv({ GALLERY_CAP_PER_SOURCE: "lots" })).toThrow(/GALLERY_CAP_PER_SOURCE/);
    expect(() => galleryCapFromEnv({ GALLERY_CAP_PER_SOURCE: "-1" })).toThrow(/GALLERY_CAP_PER_SOURCE/);
  });

  it("opens only the sites' own https pages", () => {
    expect(galleryPageAllowed(zpid(1))).toBe(true);
    expect(galleryPageAllowed("https://apartments.com/x/")).toBe(true);
    for (const bad of ["http://www.zillow.com/x", "https://maps.zillow.com/", "https://www.zillow.com:8443/", "file:///etc/passwd", "nope"])
      expect(galleryPageAllowed(bad), bad).toBe(false);
  });

  it("the snippet file is the one the guard allows (the plan passes it without its final newline)", () => {
    expect(GALLERY_SNIPPET_FILE).toMatch(/scripts[/]chrome-snippets[/]gallery-photos[.]js$/);
    expect(readFileSync(GALLERY_SNIPPET_FILE, "utf8").endsWith("\n")).toBe(true);
    const guard = new URL("../scripts/chrome-url-guard.mjs", import.meta.url).pathname;
    const verdict = (text: string) =>
      spawnSync(process.execPath, [guard], {
        input: JSON.stringify({
          tool_name: "mcp__claude-in-chrome__javascript_tool",
          tool_input: { action: "javascript_exec", text, tabId: 1 },
        }),
        encoding: "utf8",
      }).stdout;
    // The plan's text, after a JSON round trip as the model reads it, passes the real guard.
    const planText = JSON.parse(JSON.stringify({ snippet: readGallerySnippet() })).snippet as string;
    expect(planText.endsWith("\n")).toBe(false);
    expect(verdict(planText)).toBe("");
    expect(verdict(`${planText} `)).toMatch(/"deny"/);
  });
});
