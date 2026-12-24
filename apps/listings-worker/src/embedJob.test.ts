import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NormalizedPosting } from "@house/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  createFileFailureMemory,
  parseEmbedArgs,
  runEmbedJob,
  textModelId,
  textSourceHash,
  type EmbedModel,
} from "./embedJob";
import { createMemoryRepository, type MemoryRepository } from "./repository";

const DIM = 4;
const photo = (n: string) => `https://images.craigslist.org/${n}_1200x900.jpg`;

function posting(id: string, over: Partial<NormalizedPosting> = {}): NormalizedPosting {
  return {
    source: "craigslist",
    sourceListingId: id,
    url: `https://sfbay.craigslist.org/view/d/x/${id}`,
    title: `Title ${id}`,
    priceCents: 250000,
    beds: 1,
    baths: 1,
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
    raw: null,
    ...over,
  };
}

/** A fake model: a photo's vector is its first byte; a buffer reading "bad" cannot be decoded. */
function fakeModel(): EmbedModel & { imageCalls: number[]; textCalls: string[][] } {
  const imageCalls: number[] = [];
  const textCalls: string[][] = [];
  const vec = (x: number) => Float32Array.from({ length: DIM }, (_, i) => (i === 0 ? x : 0));
  return {
    id: "fake-model",
    imageCalls,
    textCalls,
    async embedImages(images) {
      imageCalls.push(images.length);
      if (images.some((b) => b.toString() === "bad")) throw new Error("unsupported image format");
      return images.map((b) => vec(b[0]!));
    },
    async embedTexts(texts) {
      textCalls.push(texts);
      return texts.map(() => vec(1));
    },
  };
}

/** Photos served by the fake fetch, by URL: bytes, or an HTTP status. */
function fakeFetch(served: Record<string, string | number>) {
  return vi.fn(async (url: string) => {
    const v = served[url];
    if (typeof v === "string") return { status: 200, body: Buffer.from(v) };
    return { status: v ?? 404, body: Buffer.alloc(0) };
  });
}

const noFailures = () => ({ skip: () => false, record: vi.fn() });

async function seed(repo: MemoryRepository, ps: NormalizedPosting[]) {
  const unitId = await repo.createUnit(ps[0]!, null, null);
  for (const p of ps) await repo.upsertPosting(unitId, p);
  return unitId;
}

describe("runEmbedJob", () => {
  it("embeds only missing photos, skips a 404 photo (counted as failed), writes text only when it changed", async () => {
    let t = Date.parse("2026-12-20T00:00:00Z");
    const repo = createMemoryRepository({ now: () => new Date((t += 60_000)) });
    const unitId = await seed(repo, [
      posting("old", { photos: [photo("a"), photo("gone")], description: "Old ad text." }),
      posting("new", { photos: [photo("b"), photo("a")], description: "Corner unit, big windows." }),
    ]);
    const postingId = (id: string) => repo.inspect().postings.find((p) => p.sourceListingId === id)!.id;
    // Already embedded with this model: never fetched again.
    await repo.upsertPhotoEmbeddings([
      { photoUrl: photo("b"), postingId: postingId("new"), unitId, embedding: new Float32Array(DIM), model: "fake-model" },
    ]);
    const fetchPhoto = fakeFetch({ [photo("a")]: "\x02a", [photo("gone")]: 404 });
    const model = fakeModel();
    const failures = noFailures();

    const r = await runEmbedJob(repo, model, { limit: 10, fetchPhoto, failures });
    expect(r).toMatchObject({ units: 1, photos: 1, failed: 1, texts: 1 });
    expect(fetchPhoto.mock.calls.map(([u]) => u)).toEqual([photo("a"), photo("gone")]);
    expect(failures.record).toHaveBeenCalledWith(photo("gone"));

    const state = repo.inspect();
    const a = state.photoEmbeddings.find((e) => e.photoUrl === photo("a"))!;
    // Taken from the newest posting that shows it.
    expect(a).toMatchObject({ postingId: postingId("new"), unitId, model: "fake-model", dims: DIM });
    expect(state.photoEmbeddings.map((e) => e.photoUrl).sort()).toEqual([photo("a"), photo("b")]);
    // One batch of chunks: the title, then the ad text and other titles.
    expect(model.textCalls).toEqual([["Title new", "Corner unit, big windows. Title old"]]);
    expect(state.textEmbeddings).toEqual([
      {
        unitId,
        model: "fake-model@chunked-v2",
        sourceHash: textSourceHash("Title new\nCorner unit, big windows.\nTitle old"),
        dims: DIM,
      },
    ]);

    // Nothing changed (and the dead photo is remembered): no work at all.
    const rerun = await runEmbedJob(repo, model, {
      limit: 10,
      fetchPhoto,
      failures: { skip: (u) => u === photo("gone"), record: vi.fn() },
    });
    expect(rerun).toMatchObject({ units: 0, photos: 0, failed: 0, texts: 0 });
    expect(model.textCalls).toHaveLength(1);

    // New ad text: only the text vector is redone.
    const p = posting("new", { photos: [photo("b"), photo("a")], description: "Now with parking." });
    await repo.upsertPosting(unitId, p);
    const third = await runEmbedJob(repo, model, { limit: 10, fetchPhoto, failures: { skip: (u) => u === photo("gone"), record: vi.fn() } });
    expect(third).toMatchObject({ units: 1, photos: 0, texts: 1 });
    expect(repo.inspect().textEmbeddings[0]!.sourceHash).toBe(
      textSourceHash("Title new\nNow with parking.\nTitle old"),
    );
  });

  it("retries a failed batch one image at a time: an undecodable image fails alone", async () => {
    const repo = createMemoryRepository();
    await seed(repo, [posting("p", { photos: [photo("ok1"), photo("bad"), photo("ok2")] })]);
    const model = fakeModel();
    const failures = noFailures();
    const r = await runEmbedJob(repo, model, {
      limit: 10,
      fetchPhoto: fakeFetch({ [photo("ok1")]: "\x01", [photo("bad")]: "bad", [photo("ok2")]: "\x03" }),
      failures,
      probeImage: Buffer.from("\x09"),
    });
    expect(r).toMatchObject({ photos: 2, failed: 1 });
    expect(r.stopped).toBeUndefined();
    // The batch, then each alone; the bad one's failure is checked on the known-good probe.
    expect(model.imageCalls).toEqual([3, 1, 1, 1, 1]);
    expect(repo.inspect().photoEmbeddings.map((e) => e.photoUrl).sort()).toEqual([photo("ok1"), photo("ok2")]);
    expect(failures.record).toHaveBeenCalledWith(photo("bad"));
  });

  it("a network error or 5xx is counted but not remembered, so the next run retries it", async () => {
    const repo = createMemoryRepository();
    await seed(repo, [posting("p", { photos: [photo("busy")] })]);
    const failures = noFailures();
    const r = await runEmbedJob(repo, fakeModel(), { limit: 10, fetchPhoto: fakeFetch({ [photo("busy")]: 503 }), failures });
    expect(r).toMatchObject({ photos: 0, failed: 1 });
    expect(failures.record).not.toHaveBeenCalled();
  });

  it("stops when downloads keep failing (a block), instead of knocking on", async () => {
    const repo = createMemoryRepository();
    await seed(repo, [posting("a", { photos: [photo("a1"), photo("a2"), photo("a3")] })]);
    await seed(repo, [posting("b", { photos: [photo("b1"), photo("b2"), photo("b3")] })]);
    const fetchPhoto = fakeFetch({});
    fetchPhoto.mockImplementation(async () => ({ status: 429, body: Buffer.alloc(0) }));
    const r = await runEmbedJob(repo, fakeModel(), { limit: 10, fetchPhoto, failures: noFailures() });
    expect(fetchPhoto).toHaveBeenCalledTimes(5);
    expect(r.stopped).toMatch(/blocked by host: 5 photo downloads failed in a row \(last: HTTP 429\)/);
    // A gone photo is no sign of a block.
    const gone = fakeFetch({});
    const r2 = await runEmbedJob(repo, fakeModel(), { limit: 10, fetchPhoto: gone, failures: noFailures() });
    expect(gone).toHaveBeenCalledTimes(6);
    expect(r2.stopped).toBeUndefined();
  });

  it("a run of 403s is a block: the run stops and nothing is cached", async () => {
    const repo = createMemoryRepository();
    await seed(repo, [posting("a", { photos: [photo("a1"), photo("a2"), photo("a3")] })]);
    await seed(repo, [posting("b", { photos: [photo("b1"), photo("b2"), photo("b3")] })]);
    const fetchPhoto = fakeFetch({});
    fetchPhoto.mockImplementation(async () => ({ status: 403, body: Buffer.alloc(0) }));
    const failures = noFailures();
    const r = await runEmbedJob(repo, fakeModel(), { limit: 10, fetchPhoto, failures });
    expect(fetchPhoto).toHaveBeenCalledTimes(5);
    expect(r.stopped).toMatch(/blocked by host.*HTTP 403/);
    expect(failures.record).not.toHaveBeenCalled();
  });

  it("a 404, and a response that is not an image, are cached as dead photos", async () => {
    const repo = createMemoryRepository();
    await seed(repo, [posting("a", { photos: [photo("gone"), photo("html")] })]);
    const fetchPhoto = vi.fn(async (url: string) =>
      url === photo("gone")
        ? { status: 404, body: Buffer.alloc(0) }
        : { status: 200, body: Buffer.from("<html>"), contentType: "text/html" },
    );
    const failures = noFailures();
    const r = await runEmbedJob(repo, fakeModel(), { limit: 10, fetchPhoto, failures });
    expect(r).toMatchObject({ failed: 2, photos: 0 });
    expect(failures.record.mock.calls.map(([u]) => u)).toEqual([photo("gone"), photo("html")]);
  });

  it("a model error stops the run and caches nothing", async () => {
    const repo = createMemoryRepository();
    await seed(repo, [posting("a", { photos: [photo("a1"), photo("a2")] })]);
    await seed(repo, [posting("b", { photos: [photo("b1")] })]);
    const broken: EmbedModel = {
      id: "fake-model",
      embedImages: async () => {
        throw new Error("onnxruntime: failed to allocate memory");
      },
      embedTexts: async (t) => t.map(() => new Float32Array(DIM)),
    };
    const served = { [photo("a1")]: "\x01", [photo("a2")]: "\x01", [photo("b1")]: "\x01" };
    const failures = noFailures();
    const r = await runEmbedJob(repo, broken, { limit: 10, fetchPhoto: fakeFetch(served), failures, probeImage: Buffer.from("\x09") });
    expect(r.stopped).toMatch(/model error: onnxruntime: failed to allocate memory/);
    expect(failures.record).not.toHaveBeenCalled();
    expect(r.units).toBe(0);
    expect(repo.inspect().photoEmbeddings).toEqual([]);
  });

  it("without a probe, several single-image failures in a row are taken as the model's", async () => {
    const repo = createMemoryRepository();
    await seed(repo, [posting("a", { photos: [photo("1"), photo("2"), photo("3"), photo("4")] })]);
    const served = Object.fromEntries(["1", "2", "3", "4"].map((n) => [photo(n), "bad"]));
    const failures = noFailures();
    const r = await runEmbedJob(repo, fakeModel(), { limit: 10, fetchPhoto: fakeFetch(served), failures });
    expect(r.stopped).toMatch(/model error/);
    expect(failures.record).not.toHaveBeenCalled();
  });

  it("a photo two units share is embedded once and never bounces between them", async () => {
    const repo = createMemoryRepository();
    // A building's stock photo on two different units' ads (one row per photo URL).
    await seed(repo, [posting("u1", { photos: [photo("stock"), photo("own1")] })]);
    await seed(repo, [posting("u2", { photos: [photo("stock"), photo("own2")] })]);
    const served = { [photo("stock")]: "\x01", [photo("own1")]: "\x01", [photo("own2")]: "\x01" };
    const fetchPhoto = fakeFetch(served);
    const first = await runEmbedJob(repo, fakeModel(), { limit: 10, fetchPhoto, failures: noFailures() });
    expect(first).toMatchObject({ units: 2, photos: 3 });
    expect(fetchPhoto.mock.calls.filter(([u]) => u === photo("stock"))).toHaveLength(1);
    const again = await runEmbedJob(repo, fakeModel(), { limit: 10, fetchPhoto, failures: noFailures() });
    expect(again).toMatchObject({ units: 0, photos: 0, pruned: 0 });
  });

  it("caps the units per run, units never embedded first; drops vectors of photos no longer selected", async () => {
    const repo = createMemoryRepository();
    const done = await seed(repo, [posting("done", { photos: [photo("d1")] })]);
    await runEmbedJob(repo, fakeModel(), { limit: 10, fetchPhoto: fakeFetch({ [photo("d1")]: "\x01" }), failures: noFailures() });
    // A stale vector: d0 is not among the unit's photos.
    await repo.upsertPhotoEmbeddings([
      { photoUrl: photo("d0"), postingId: repo.inspect().postings[0]!.id, unitId: done, embedding: new Float32Array(DIM), model: "fake-model" },
    ]);
    await seed(repo, [posting("n1", { photos: [photo("n1")] })]);
    await seed(repo, [posting("n2", { photos: [photo("n2")] })]);
    const served = { [photo("n1")]: "\x01", [photo("n2")]: "\x01" };

    const first = await runEmbedJob(repo, fakeModel(), { limit: 2, fetchPhoto: fakeFetch(served), failures: noFailures() });
    expect(first).toMatchObject({ units: 2, photos: 2, pruned: 0 });
    const second = await runEmbedJob(repo, fakeModel(), { limit: 2, fetchPhoto: fakeFetch(served), failures: noFailures() });
    expect(second).toMatchObject({ units: 1, photos: 0, pruned: 1 });
    expect(repo.inspect().photoEmbeddings.some((e) => e.photoUrl === photo("d0"))).toBe(false);
  });

  it("stops at the deadline between units", async () => {
    const repo = createMemoryRepository();
    await seed(repo, [posting("a", { photos: [] })]);
    await seed(repo, [posting("b", { photos: [] })]);
    let now = 0;
    const r = await runEmbedJob(
      {
        ...repo,
        upsertTextEmbedding: async (row) => {
          now += 61_000;
          await repo.upsertTextEmbedding(row);
        },
      },
      fakeModel(),
      { limit: 10, deadlineMinutes: 1, clock: () => now, fetchPhoto: fakeFetch({}), failures: noFailures() },
    );
    expect(r.units).toBe(1);
    expect(r.stopped).toMatch(/deadline/);
  });
});

describe("chunked text vectors", () => {
  it("stores the normalized mean of the chunk vectors", async () => {
    const repo = createMemoryRepository();
    await seed(repo, [posting("p", { description: "Ad text." })]);
    const stored: Float32Array[] = [];
    const model: EmbedModel = {
      id: "m",
      embedImages: async () => [],
      // Chunk 1 along x, chunk 2 along y: the mean, normalized, is (1, 1) / sqrt 2.
      embedTexts: async (texts) => texts.map((_, i) => Float32Array.from([i === 0 ? 1 : 0, i === 1 ? 1 : 0])),
    };
    await runEmbedJob(
      { ...repo, upsertTextEmbedding: async (row) => void stored.push(row.embedding) },
      model,
      { limit: 10, fetchPhoto: fakeFetch({}), failures: noFailures() },
    );
    expect([...stored[0]!].map((x) => x.toFixed(4))).toEqual(["0.7071", "0.7071"]);
  });

  it("re-embeds a text row written before chunking (plain model id)", async () => {
    const repo = createMemoryRepository();
    const unitId = await seed(repo, [posting("p", { description: "Ad text." })]);
    const text = "Title p\nAd text.";
    await repo.upsertTextEmbedding({ unitId, embedding: new Float32Array(DIM), model: "fake-model", sourceHash: textSourceHash(text) });
    const r = await runEmbedJob(repo, fakeModel(), { limit: 10, fetchPhoto: fakeFetch({}), failures: noFailures() });
    expect(r.texts).toBe(1);
    expect(repo.inspect().textEmbeddings.map((t) => t.model)).toEqual([textModelId("fake-model")]);
    expect(textModelId("fake-model")).toBe("fake-model@chunked-v2");
  });
});

describe("createFileFailureMemory", () => {
  it("remembers failed photos for a while, across runs", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "embed-failures-")), "failures.json");
    let now = Date.parse("2026-12-01T00:00:00Z");
    const a = await createFileFailureMemory(file, { days: 30, now: () => now });
    expect(a.skip("u1")).toBe(false);
    a.record("u1");
    await a.save();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ u1: "2026-12-01T00:00:00.000Z" });
    now += 29 * 86_400_000;
    expect((await createFileFailureMemory(file, { days: 30, now: () => now })).skip("u1")).toBe(true);
    now += 2 * 86_400_000;
    const later = await createFileFailureMemory(file, { days: 30, now: () => now });
    expect(later.skip("u1")).toBe(false);
    // An expired entry is dropped on save.
    await later.save();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({});
  });

  it("starts empty when the file is missing or unreadable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "embed-failures-"));
    expect((await createFileFailureMemory(join(dir, "none.json"))).skip("u")).toBe(false);
  });
});

describe("parseEmbedArgs", () => {
  it("takes --limit and --deadline-minutes; no limit means every unit", () => {
    expect(parseEmbedArgs([])).toEqual({ limit: Infinity, deadlineMinutes: 300 });
    expect(parseEmbedArgs(["--limit", "50"])).toEqual({ limit: 50, deadlineMinutes: 300 });
    expect(parseEmbedArgs(["--", "--limit", "400", "--deadline-minutes", "90"])).toEqual({ limit: 400, deadlineMinutes: 90 });
    for (const bad of [["--limit"], ["--limit", "0"], ["--limit", "2.5"], ["--dry-run"], ["x"], ["--deadline-minutes", "-1"]])
      expect(() => parseEmbedArgs(bad)).toThrow(/Usage: listings embed/);
  });
});
