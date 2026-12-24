import { existsSync } from "node:fs";
import { DEFAULT_SEARCH, type NormalizedPosting } from "@house/contracts";
import type { Limits } from "@house/listings";
import { describe, expect, it, vi } from "vitest";
import { collectionItemKey, createMemoryRepository, storagePhotoKey, uploadPathOwned, type PhotoTagRow, type TagPhoto } from "./repository";
import { formatTag, parseTagArgs, runTagJob, type CodexRunner, type TagOptions } from "./tagJob";

const photo = (n: number | string) => `https://images.craigslist.org/${n}_1200x900.jpg`;
const line = (image: number, tags: string[] = ["modern"]) =>
  JSON.stringify({ image, room: "living", tags, caption: `Photo ${image}.` });
const answer = (n: number, skip: number[] = []) =>
  Array.from({ length: n }, (_, i) => i + 1)
    .map((i) => (skip.includes(i) ? "{oops" : line(i)))
    .join("\n");

/** A repo serving `count` photos (or the given ones) and recording what is stored. */
function fakeRepo(photos: TagPhoto[]) {
  const stored: PhotoTagRow[] = [];
  return {
    stored,
    untaggedPhotos: vi.fn(async ({ limit }: { limit: number }) => photos.slice(0, limit)),
    upsertPhotoTags: vi.fn(async (rows: PhotoTagRow[]) => {
      stored.push(...rows);
    }),
  };
}
const photos = (n: number): TagPhoto[] =>
  Array.from({ length: n }, (_, i) => ({ photoUrl: photo(i + 1), fetchUrl: photo(i + 1), ownerUserId: null }));

type Call = { dir: string; images: string[]; prompt: string };
function fakeCodex(
  reply: (call: Call, n: number) => Partial<Awaited<ReturnType<CodexRunner>>>,
): CodexRunner & { calls: Call[] } {
  const calls: Call[] = [];
  const run = (async (dir: string, images: string[], prompt: string) => {
    const call = { dir, images, prompt };
    calls.push(call);
    // The images are in the batch's own directory when Codex runs.
    for (const i of images) expect(existsSync(i)).toBe(true);
    return {
      exitCode: 0,
      lastMessage: "",
      stderr: "",
      tokens: 20_000,
      model: "gpt-test",
      // The usage reading from the run's own session log.
      limits: { primary: 10, secondary: 35 },
      ...reply(call, calls.length),
    };
  }) as CodexRunner & { calls: Call[] };
  run.calls = calls;
  return run;
}

function opts(over: Partial<TagOptions> = {}): TagOptions {
  return {
    searches: [],
    budget: 400_000,
    readLimits: () => ({ primary: 10, secondary: 35 }),
    fetchPhoto: async () => ({ status: 200, body: Buffer.from("jpeg"), contentType: "image/jpeg" }),
    prepareImage: async (b) => b,
    failures: { skip: () => false, record: vi.fn() },
    ...over,
  };
}

describe("runTagJob", () => {
  it("tags batches of 15 and stores each photo's tags under its URL", async () => {
    const repo = fakeRepo(photos(20));
    const codex = fakeCodex((c) => ({ lastMessage: answer(c.images.length) }));
    const r = await runTagJob(repo, codex, opts());
    expect(codex.calls.map((c) => c.images.length)).toEqual([15, 5]);
    expect(codex.calls[0]!.images[0]).toMatch(/\/1\.jpg$/);
    expect(codex.calls[0]!.prompt).toContain("15 images");
    expect(r).toMatchObject({ tagged: 20, batches: 2, stoppedBecause: "done" });
    expect(repo.stored[0]).toEqual({
      photoUrl: photo(1),
      room: "living",
      tags: ["modern"],
      caption: "Photo 1.",
      model: "codex:gpt-test",
      ownerUserId: null,
    });
    // Every batch directory is removed afterwards.
    for (const c of codex.calls) expect(existsSync(c.dir)).toBe(false);
  });

  it("stores a collection image's tags with its owner", async () => {
    const repo = fakeRepo([{ photoUrl: collectionItemKey("i1"), fetchUrl: "https://example.com/x.jpg", ownerUserId: "alice" }]);
    await runTagJob(repo, fakeCodex((c) => ({ lastMessage: answer(c.images.length) })), opts());
    expect(repo.stored).toMatchObject([{ photoUrl: collectionItemKey("i1"), ownerUserId: "alice" }]);
  });

  describe("stops on limit / not logged in; keeps valid lines of a partly malformed batch", () => {
    it("a usage limit: stop and record a skip", async () => {
      const repo = fakeRepo(photos(30));
      const codex = fakeCodex(() => ({
        exitCode: 1,
        stderr: "ERROR: You've hit your usage limit. Upgrade to Pro or try again in 3 hours.",
      }));
      const r = await runTagJob(repo, codex, opts());
      expect(codex.calls).toHaveLength(1);
      expect(r).toMatchObject({ tagged: 0, batches: 1, stoppedBecause: "usage_limit" });
      expect(r.skipped).toMatch(/usage limit/);
      expect(repo.stored).toEqual([]);
    });

    it("not logged in: stop", async () => {
      const repo = fakeRepo(photos(30));
      const codex = fakeCodex(() => ({ exitCode: 1, stderr: "Not logged in. Run `codex login`." }));
      const r = await runTagJob(repo, codex, opts());
      expect(codex.calls).toHaveLength(1);
      expect(r).toMatchObject({ tagged: 0, stoppedBecause: "not_logged_in" });
      expect(r.skipped).toMatch(/not logged in/i);
    });

    it("a batch with 1 bad line: 14 stored, then that batch is retried once for the missing image only", async () => {
      const repo = fakeRepo(photos(15));
      const codex = fakeCodex((c, n) =>
        n === 1 ? { lastMessage: answer(15, [7]) } : { lastMessage: answer(c.images.length) },
      );
      const r = await runTagJob(repo, codex, opts());
      expect(codex.calls.map((c) => c.images.length)).toEqual([15, 1]);
      expect(codex.calls[1]!.prompt).toContain("1 images");
      expect(repo.stored.slice(0, 14).map((s) => s.photoUrl)).toEqual(photos(15).filter((_, i) => i !== 6).map((p) => p.photoUrl));
      // The retry's image 1 is the batch's image 7.
      expect(repo.stored[14]!.photoUrl).toBe(photo(7));
      expect(r).toMatchObject({ tagged: 15, batches: 1, stoppedBecause: "done", malformed: 1 });
    });

    it("a retry that is still malformed is skipped, never retried again", async () => {
      const repo = fakeRepo(photos(15));
      const codex = fakeCodex((_, n) => ({ lastMessage: n === 1 ? answer(15, [7]) : "{oops" }));
      const r = await runTagJob(repo, codex, opts());
      expect(codex.calls).toHaveLength(2);
      expect(r).toMatchObject({ tagged: 14, unparsed: 1, stoppedBecause: "done" });
    });

    it("answer text never counts as an error: 'Unauthorized vehicles ... unit 401' with exit 0 is stored and the run goes on", async () => {
      const repo = fakeRepo(photos(30));
      const caption = "Unauthorized vehicles will be towed; usage limit 2 hours; door of unit 401.";
      const codex = fakeCodex((c) => ({
        lastMessage: Array.from({ length: c.images.length }, (_, i) =>
          JSON.stringify({ image: i + 1, room: "exterior", tags: ["exterior"], caption }),
        ).join("\n"),
      }));
      const r = await runTagJob(repo, codex, opts());
      expect(r).toMatchObject({ tagged: 30, batches: 2, stoppedBecause: "done" });
      expect(r.skipped).toBeUndefined();
      expect(repo.stored[0]!.caption).toBe(caption);
    });

    it("a non-zero exit is read from stderr only, never from the answer", async () => {
      const codex = fakeCodex(() => ({ exitCode: 1, stderr: "boom", lastMessage: "You've hit your usage limit. Not logged in." }));
      const r = await runTagJob(fakeRepo(photos(15)), codex, opts());
      expect(r.stoppedBecause).toBe("codex_error");
    });

    it("a timeout or other Codex failure: stop, never loop", async () => {
      const repo = fakeRepo(photos(30));
      const codex = fakeCodex(() => ({ exitCode: -1, stderr: "codex timed out after 600 s" }));
      const r = await runTagJob(repo, codex, opts());
      expect(codex.calls).toHaveLength(1);
      expect(r.stoppedBecause).toBe("timeout");
    });
  });

  it("stops after the batch that takes the 5-hour window to 50%", async () => {
    const readings: (Limits | null)[] = [{ primary: 45, secondary: 35 }, { primary: 50, secondary: 36 }];
    const repo = fakeRepo(photos(60));
    const codex = fakeCodex((c) => ({ lastMessage: answer(c.images.length), limits: readings.shift() ?? null }));
    const r = await runTagJob(repo, codex, opts({ readLimits: () => ({ primary: 40, secondary: 35 }) }));
    expect(r).toMatchObject({ batches: 2, tagged: 30, stoppedBecause: "stop_primary" });
    // The baseline is the run's own first reading.
    expect(r.limits).toEqual({
      start: { primary: 45, secondary: 35 },
      end: { primary: 50, secondary: 36 },
      before: { primary: 40, secondary: 35 },
    });
  });

  it("caps on the run's own reading, never on a newer foreign session's lower one", async () => {
    // The executive's concurrent session is the newest rollout and reads 12%; ours reads 50%.
    const readLimits = vi.fn(() => ({ primary: 12, secondary: 35 }));
    const codex = fakeCodex((c) => ({ lastMessage: answer(c.images.length), limits: { primary: 50, secondary: 36 } }));
    const r = await runTagJob(fakeRepo(photos(60)), codex, opts({ readLimits }));
    expect(r).toMatchObject({ batches: 1, stoppedBecause: "stop_primary" });
    expect(r.limits.end).toEqual({ primary: 50, secondary: 36 });
    // The any-session reading is taken once, before the first batch only.
    expect(readLimits).toHaveBeenCalledTimes(1);
  });

  describe("the pre-start reading only gates the 5-hour window, and only when fresh", () => {
    const NOW = Date.parse("2026-12-24T08:00:00Z");
    /** A foreign session's reading written at `at`: visible only to a look-back reaching it. */
    const foreign = (at: number, l: Limits) => vi.fn((sinceMs: number) => (at >= sinceMs ? l : null));

    it("a fresh foreign reading (inside the 5-hour window) of 50% or more prevents the start", async () => {
      const readLimits = foreign(NOW - 3_600_000, { primary: 55, secondary: 30 });
      const codex = fakeCodex(() => ({}));
      const r = await runTagJob(fakeRepo(photos(15)), codex, opts({ readLimits, clock: () => NOW }));
      expect(codex.calls).toHaveLength(0);
      expect(r).toMatchObject({ batches: 0, stoppedBecause: "stop_primary" });
      expect(readLimits).toHaveBeenCalledWith(NOW - 6 * 3_600_000);
    });

    it("a stale foreign reading days old does not stop night 2 after one batch", async () => {
      // Sunday: the executive's last session, weekly 30 (and 60% of a long-gone 5-hour window).
      const readLimits = foreign(NOW - 3 * 86_400_000, { primary: 60, secondary: 30 });
      // Monday's run took weekly to 37; tonight's own batches read 38, 38, 39.
      const own: Limits[] = [{ primary: 1, secondary: 38 }, { primary: 2, secondary: 38 }, { primary: 3, secondary: 39 }];
      const codex = fakeCodex((c) => ({ lastMessage: answer(c.images.length), limits: own.shift() ?? null }));
      const r = await runTagJob(fakeRepo(photos(60)), codex, opts({ readLimits, clock: () => NOW, maxBatches: 3 }));
      expect(r).toMatchObject({ batches: 3, tagged: 45, stoppedBecause: "max_batches" });
      expect(r.limits.start).toEqual({ primary: 1, secondary: 38 });
    });

    it("the weekly rise is measured from the first own batch", async () => {
      const own: Limits[] = [{ primary: 0, secondary: 35 }, { primary: 1, secondary: 38 }, { primary: 2, secondary: 42 }];
      const codex = fakeCodex((c) => ({ lastMessage: answer(c.images.length), limits: own.shift() ?? null }));
      const r = await runTagJob(fakeRepo(photos(90)), codex, opts({ readLimits: () => ({ primary: 0, secondary: 20 }) }));
      expect(r).toMatchObject({ batches: 3, stoppedBecause: "stop_weekly" });
      expect(r.limits).toEqual({
        start: { primary: 0, secondary: 35 },
        end: { primary: 2, secondary: 42 },
        before: { primary: 0, secondary: 20 },
      });
    });
  });

  it("does not start when the 5-hour window is already half used", async () => {
    const repo = fakeRepo(photos(15));
    const codex = fakeCodex(() => ({}));
    const r = await runTagJob(repo, codex, opts({ readLimits: () => ({ primary: 55, secondary: 35 }) }));
    expect(codex.calls).toHaveLength(0);
    expect(r).toMatchObject({ batches: 0, stoppedBecause: "stop_primary" });
  });

  it("falls back to the token budget when the run's own sessions carry no reading", async () => {
    const r = await runTagJob(
      fakeRepo(photos(90)),
      fakeCodex((c) => ({ lastMessage: answer(c.images.length), tokens: 150_000, limits: null })),
      opts({ readLimits: () => null }),
    );
    expect(r).toMatchObject({ batches: 3, tokens: 450_000, stoppedBecause: "stop_budget" });
  });

  it("honours --max-batches and the deadline", async () => {
    const codex = fakeCodex((c) => ({ lastMessage: answer(c.images.length) }));
    const r = await runTagJob(fakeRepo(photos(60)), codex, opts({ maxBatches: 2 }));
    expect(r).toMatchObject({ batches: 2, tagged: 30, stoppedBecause: "max_batches" });

    let t = 0;
    const late = await runTagJob(
      fakeRepo(photos(60)),
      fakeCodex((c) => ({ lastMessage: answer(c.images.length) })),
      opts({ deadlineMinutes: 1, clock: () => (t += 40_000) }),
    );
    expect(late.stoppedBecause).toBe("deadline");
    expect(late.batches).toBeLessThan(4);
  });

  it("leaves out photos that fail to download, remembers gone ones, and fills the batch from the next", async () => {
    const record = vi.fn();
    const fetchPhoto = vi.fn(async (url: string) =>
      url === photo(2)
        ? { status: 404, body: Buffer.alloc(0), contentType: null }
        : url === photo(3)
          ? { status: 200, body: Buffer.from("<html>"), contentType: "text/html" }
          : { status: 200, body: Buffer.from("jpeg"), contentType: "image/jpeg" },
    );
    const repo = fakeRepo(photos(17));
    const codex = fakeCodex((c) => ({ lastMessage: answer(c.images.length) }));
    const r = await runTagJob(repo, codex, opts({ fetchPhoto, failures: { skip: (u) => u === photo(4), record } }));
    expect(codex.calls.map((c) => c.images.length)).toEqual([14]);
    expect(record.mock.calls.map((c) => c[0])).toEqual([photo(2), photo(3)]);
    expect(r).toMatchObject({ tagged: 14, failed: 2, skippedPhotos: 1 });
    expect(repo.stored.map((s) => s.photoUrl)).not.toContain(photo(2));
  });

  it("a refused URL (private address, not https, too big) is remembered as failed and never counts as a block", async () => {
    const record = vi.fn();
    const fetchPhoto = vi.fn(async (url: string) =>
      url === photo(15)
        ? { status: 200, body: Buffer.from("jpeg"), contentType: "image/jpeg" }
        : { status: 0, body: Buffer.alloc(0), contentType: null, refused: "192.168.1.20 is not a public address" },
    );
    const codex = fakeCodex((c) => ({ lastMessage: answer(c.images.length) }));
    const r = await runTagJob(fakeRepo(photos(15)), codex, opts({ fetchPhoto, failures: { skip: () => false, record } }));
    expect(r).toMatchObject({ tagged: 1, failed: 14, stoppedBecause: "done" });
    expect(record).toHaveBeenCalledTimes(14);
  });

  it("refused URLs between real download failures do not reset the block count", async () => {
    const fetchPhoto = vi.fn(async (url: string) =>
      [2, 4, 6].map(photo).includes(url)
        ? { status: 0, body: Buffer.alloc(0), contentType: null, refused: "not https" }
        : { status: 503, body: Buffer.alloc(0), contentType: null },
    );
    const codex = fakeCodex(() => ({}));
    const r = await runTagJob(fakeRepo(photos(30)), codex, opts({ fetchPhoto }));
    expect(r.stoppedBecause).toBe("blocked_by_host");
    expect(fetchPhoto).toHaveBeenCalledTimes(8); // 5 failures, 3 refusals between them
  });

  it("stops when photo downloads look blocked", async () => {
    const codex = fakeCodex(() => ({}));
    const r = await runTagJob(
      fakeRepo(photos(30)),
      codex,
      opts({ fetchPhoto: async () => ({ status: 403, body: Buffer.alloc(0), contentType: null }) }),
    );
    expect(codex.calls).toHaveLength(0);
    expect(r.stoppedBecause).toBe("blocked_by_host");
  });
});

describe("untaggedPhotos (memory repository)", () => {
  const owner = "owner-1";
  const search = { ...DEFAULT_SEARCH, id: "s1", ownerId: owner };
  function posting(id: string, ps: string[]): NormalizedPosting {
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
      photos: ps,
      postedAt: null,
      flags: [],
      raw: null,
    };
  }

  it("collection images first, then the search's units (collection units, unreviewed, liked, passed); embedded, untagged only", async () => {
    const repo = createMemoryRepository({ searches: [search] });
    const unit = async (id: string, ps: string[]) => {
      const p = posting(id, ps);
      const u = await repo.createUnit(p, null, null);
      const { postingId } = await repo.upsertPosting(u, p);
      await repo.upsertPhotoEmbeddings(
        ps.map((url) => ({ photoUrl: url, postingId, unitId: u, embedding: new Float32Array(4), model: "m" })),
      );
      return u;
    };
    const passed = await unit("p", [photo("p1")]);
    const liked = await unit("l", [photo("l1")]);
    const fresh = await unit("f", [photo("f1"), photo("f2"), photo("f3")]);
    const inCollection = await unit("c", [photo("c1")]);
    await unit("x", [photo("x1")]); // in no search
    for (const u of [passed, liked, fresh, inCollection]) await repo.recordMatch("s1", u, 1);
    repo.addReview(owner, passed, "pass");
    repo.addReview(owner, liked, "like");
    repo.addCollectionItem({ id: "i1", ownerUserId: "alice", collectionId: "c1", imagePath: "alice/c1/ref.jpg" });
    // Bob's item pointing at Alice's upload: never signed or tagged, marked failed.
    repo.addCollectionItem({ id: "i5", ownerUserId: "bob", collectionId: "c2", imagePath: "alice/c1/ref.jpg" });
    // Bob's own folder, but another collection's: the same.
    repo.addCollectionItem({ id: "i6", ownerUserId: "bob", collectionId: "c2", imagePath: "bob/c3/x.jpg" });
    repo.addCollectionItem({ id: "i2", ownerUserId: "bob", imageUrl: "https://example.com/ref.png" });
    repo.addCollectionItem({ id: "i3", ownerUserId: "bob", imageUrl: "https://example.com/pending.png", status: "pending" });
    repo.addCollectionItem({ id: "i4", ownerUserId: "alice", unitId: inCollection });
    await repo.upsertPhotoTags([{ photoUrl: photo("f2"), room: "living", tags: [], caption: "", model: "codex", ownerUserId: null }]);
    // f3 is not embedded: not worth tagging (ranking uses embedded photos only).
    await repo.prunePhotoEmbeddings(fresh, [photo("f1"), photo("f2")]);

    const got = await repo.untaggedPhotos({ limit: 10, searches: [search] });
    expect(got).toEqual([
      // Collection images belong to their collection's owner: only they may read the tags.
      { photoUrl: storagePhotoKey("alice/c1/ref.jpg"), fetchUrl: expect.stringContaining("alice/c1/ref.jpg"), ownerUserId: "alice" },
      // A pasted link is keyed by its item, so the same URL as a listing photo never takes that row.
      { photoUrl: collectionItemKey("i2"), fetchUrl: "https://example.com/ref.png", ownerUserId: "bob" },
      // Listing photos are public, even of a unit someone put in a collection.
      { photoUrl: photo("c1"), fetchUrl: photo("c1"), ownerUserId: null },
      { photoUrl: photo("f1"), fetchUrl: photo("f1"), ownerUserId: null },
      { photoUrl: photo("l1"), fetchUrl: photo("l1"), ownerUserId: null },
      { photoUrl: photo("p1"), fetchUrl: photo("p1"), ownerUserId: null },
    ]);
    expect(collectionItemKey("i2")).toBe("collection-item://i2");
    expect(await repo.untaggedPhotos({ limit: 2, searches: [search] })).toHaveLength(2);
    expect(storagePhotoKey("alice/c1/ref.jpg")).toBe("storage://style-references/alice/c1/ref.jpg");
    const items = repo.inspect().collectionItems;
    expect(items.filter((i) => i.status === "failed").map((i) => [i.id, i.error])).toEqual([
      ["i5", "path not owned"],
      ["i6", "path not owned"],
    ]);
    expect(repo.inspect().photoTags.map((t) => t.photoUrl)).toEqual([photo("f2")]);
  });
});

describe("uploadPathOwned", () => {
  it("is true only under <owner id>/<collection id>/", () => {
    expect(uploadPathOwned("alice/c1/ref.jpg", "alice", "c1")).toBe(true);
    expect(uploadPathOwned("alice/c1/sub/ref.jpg", "alice", "c1")).toBe(true);
    expect(uploadPathOwned("alice/c2/ref.jpg", "alice", "c1")).toBe(false);
    expect(uploadPathOwned("bob/c1/ref.jpg", "alice", "c1")).toBe(false);
    expect(uploadPathOwned("alice/c1", "alice", "c1")).toBe(false);
    expect(uploadPathOwned("alicex/c1/ref.jpg", "alice", "c1")).toBe(false);
    expect(uploadPathOwned("alice/c1/../../bob/c9/x.jpg", "alice", "c1")).toBe(false);
  });
});

describe("parseTagArgs / formatTag", () => {
  it("reads --max-batches and --deadline-minutes", () => {
    expect(parseTagArgs([])).toEqual({ maxBatches: Infinity, deadlineMinutes: 120 });
    expect(parseTagArgs(["--", "--max-batches", "2", "--deadline-minutes", "30"])).toEqual({
      maxBatches: 2,
      deadlineMinutes: 30,
    });
    expect(() => parseTagArgs(["--max-batches", "0"])).toThrow(/positive/);
    expect(() => parseTagArgs(["--what"])).toThrow(/Unknown argument/);
  });

  it("prints the counts, the readings and why it stopped", () => {
    const out = formatTag({
      tagged: 30,
      batches: 2,
      failed: 0,
      skippedPhotos: 0,
      malformed: 0,
      unparsed: 0,
      tokens: 40_000,
      stoppedBecause: "max_batches",
      limits: { start: { primary: 0, secondary: 35 }, end: { primary: 3, secondary: 36 } },
    });
    expect(out).toContain("tagged");
    expect(out).toContain("max_batches");
    expect(out).toContain("primary 0% -> 3%");
  });
});
