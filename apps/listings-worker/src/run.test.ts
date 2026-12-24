import { readFileSync } from "node:fs";
import type { RawListing } from "@house/contracts";
import { normalizeRaw } from "@house/listings";
import { describe, expect, it, vi } from "vitest";
import { SourceBusyError } from "./lock";
import {
  NOW,
  SEARCH,
  fakeAdapter,
  makeCtx,
  rawListing,
} from "./ingest.test-helpers";
import {
  DEFAULT_SPLIT_KEEP_FILE,
  UsageError,
  execute,
  parseKeepList,
  formatTable,
  parseArgs,
  type RunDeps,
} from "./run";
import { createMemoryRepository, type ActiveSearch } from "./repository";

const at = (street: string, priceText: string) =>
  rawListing({
    address: { street, city: "Fremont", region: "CA", postal: "94538" },
    priceText,
  });
const two = () => [at("1 Oak St", "$2,500"), at("2 Elm St", "$1,800")];

function deps(
  over: Partial<RunDeps> & { adapters?: RunDeps["adapters"] } = {},
) {
  const ctx = makeCtx();
  const d: RunDeps = {
    repo: ctx.repo,
    adapters: [fakeAdapter(two())],
    geocode: ctx.geocode,
    reverseGeocodeCity: ctx.reverseGeocodeCity,
    hashPhoto: ctx.hashPhoto,
    readFile: async () => "[]",
    now: () => NOW,
    ...over,
  };
  return { d, repo: ctx.repo };
}

describe("parseArgs", () => {
  it("parses once, with and without --force", () => {
    expect(parseArgs(["once"])).toEqual({
      kind: "once",
      force: false,
      deadlineMinutes: 360,
    });
    expect(parseArgs(["once", "--force"])).toEqual({
      kind: "once",
      force: true,
      deadlineMinutes: 360,
    });
  });
  it("ignores a stray -- separator", () => {
    expect(parseArgs(["--", "once"])).toEqual({
      kind: "once",
      force: false,
      deadlineMinutes: 360,
    });
  });
  it("parses backfill-details with --limit and --source", () => {
    expect(parseArgs(["backfill-details"])).toEqual({
      kind: "backfill",
      limit: 100,
      deadlineMinutes: 360,
    });
    expect(
      parseArgs([
        "backfill-details",
        "--limit",
        "20",
        "--source",
        "craigslist",
      ]),
    ).toEqual({
      kind: "backfill",
      limit: 20,
      source: "craigslist",
      deadlineMinutes: 360,
    });
    for (const bad of [
      ["backfill-details", "--limit", "0"],
      ["backfill-details", "--limit", "2.5"],
      ["backfill-details", "--source", "nope"],
      ["backfill-details", "--force"],
      ["backfill-details", "x"],
      ["once", "--limit", "3"],
    ])
      expect(() => parseArgs(bad)).toThrow(UsageError);
  });
  it("parses dedupe with --dry-run and --limit", () => {
    expect(parseArgs(["dedupe"])).toEqual({
      kind: "dedupe",
      dryRun: false,
      deadlineMinutes: 360,
    });
    expect(parseArgs(["dedupe", "--dry-run", "--limit", "15"])).toEqual({
      kind: "dedupe",
      dryRun: true,
      limit: 15,
      deadlineMinutes: 360,
    });
    for (const bad of [
      ["dedupe", "--limit", "0"],
      ["dedupe", "--force"],
      ["dedupe", "--source", "craigslist"],
      ["dedupe", "x"],
      ["once", "--dry-run"],
    ])
      expect(() => parseArgs(bad)).toThrow(UsageError);
  });
  it("parses backfill-details --units-since and dedupe --exclude", () => {
    expect(parseArgs(["backfill-details", "--units-since", "2026-12-23T09:46:00Z"])).toEqual({
      kind: "backfill",
      limit: 100,
      unitsSince: new Date("2026-12-23T09:46:00Z"),
      deadlineMinutes: 360,
    });
    expect(() => parseArgs(["backfill-details", "--units-since", "yesterday"])).toThrow(UsageError);
    expect(parseArgs(["dedupe", "--dry-run", "--exclude", "a,b"])).toEqual({
      kind: "dedupe",
      dryRun: true,
      exclude: ["a", "b"],
      deadlineMinutes: 360,
    });
    expect(() => parseArgs(["once", "--exclude", "a"])).toThrow(UsageError);
  });
  it("parses split with --dry-run", () => {
    expect(parseArgs(["split"])).toEqual({ kind: "split", dryRun: false, deadlineMinutes: 360 });
    expect(parseArgs(["split", "--dry-run"])).toEqual({ kind: "split", dryRun: true, deadlineMinutes: 360 });
    expect(parseArgs(["split", "--exclude", "u1"])).toEqual({
      kind: "split",
      dryRun: false,
      exclude: ["u1"],
      deadlineMinutes: 360,
    });
    for (const bad of [["split", "--limit", "3"], ["split", "x"], ["split", "--force"]])
      expect(() => parseArgs(bad)).toThrow(UsageError);
  });
  it("parses backfill-details --missing-facts", () => {
    expect(parseArgs(["backfill-details", "--missing-facts", "--limit", "50"])).toEqual({
      kind: "backfill",
      limit: 50,
      missingFacts: true,
      deadlineMinutes: 360,
    });
    expect(() => parseArgs(["dedupe", "--missing-facts"])).toThrow(UsageError);
  });
  it("parses backfill-details --descriptions [--dry-run] (AGE-50)", () => {
    expect(parseArgs(["backfill-details", "--descriptions", "--limit", "50", "--dry-run"])).toEqual({
      kind: "backfill",
      limit: 50,
      descriptions: true,
      dryRun: true,
      deadlineMinutes: 360,
    });
    expect(parseArgs(["backfill-details", "--descriptions"])).toEqual({
      kind: "backfill",
      limit: 100,
      descriptions: true,
      deadlineMinutes: 360,
    });
    for (const bad of [
      ["backfill-details", "--dry-run"],
      ["backfill-details", "--descriptions", "--missing-facts"],
      ["backfill-details", "--descriptions", "--recheck-counts"],
      ["dedupe", "--descriptions"],
    ])
      expect(() => parseArgs(bad)).toThrow(UsageError);
  });
  it("parses backfill-details --recheck-counts and fill-cities (AGE-26)", () => {
    expect(parseArgs(["backfill-details", "--recheck-counts", "--limit", "500"])).toEqual({
      kind: "backfill",
      limit: 500,
      recheckCounts: true,
      deadlineMinutes: 360,
    });
    expect(() => parseArgs(["backfill-details", "--recheck-counts", "--missing-facts"])).toThrow(UsageError);
    expect(() => parseArgs(["dedupe", "--recheck-counts"])).toThrow(UsageError);
    expect(parseArgs(["fill-cities"])).toEqual({ kind: "fill-cities", dryRun: false, deadlineMinutes: 360 });
    expect(parseArgs(["fill-cities", "--dry-run", "--limit", "5"])).toEqual({
      kind: "fill-cities",
      dryRun: true,
      limit: 5,
      deadlineMinutes: 360,
    });
    for (const bad of [["fill-cities", "--limit", "0"], ["fill-cities", "--source", "craigslist"], ["fill-cities", "x"]])
      expect(() => parseArgs(bad)).toThrow(UsageError);
  });
  it("parses classify (AGE-27)", () => {
    expect(parseArgs(["classify"])).toEqual({ kind: "classify", dryRun: false, deadlineMinutes: 360 });
    expect(parseArgs(["classify", "--dry-run"])).toEqual({ kind: "classify", dryRun: true, deadlineMinutes: 360 });
    for (const bad of [["classify", "--limit", "5"], ["classify", "x"]]) expect(() => parseArgs(bad)).toThrow(UsageError);
  });
  it("parses split --exclude-file and backfill-facts", () => {
    expect(parseArgs(["split", "--dry-run", "--exclude-file", "keep.txt"])).toEqual({
      kind: "split",
      dryRun: true,
      excludeFile: "keep.txt",
      deadlineMinutes: 360,
    });
    expect(() => parseArgs(["dedupe", "--exclude-file", "keep.txt"])).toThrow(UsageError);
    expect(parseArgs(["backfill-facts"])).toEqual({ kind: "backfill-facts", deadlineMinutes: 360 });
    expect(parseArgs(["backfill-facts", "--limit", "50"])).toEqual({
      kind: "backfill-facts",
      limit: 50,
      deadlineMinutes: 360,
    });
    for (const bad of [["backfill-facts", "--limit", "0"], ["backfill-facts", "--source", "zillow"], ["backfill-facts", "x"]])
      expect(() => parseArgs(bad)).toThrow(UsageError);
  });
  it("parses ingest and --skip", () => {
    expect(parseArgs(["ingest", "f.json", "--source", "zillow"])).toEqual({
      kind: "ingest",
      file: "f.json",
      source: "zillow",
      force: false,
      complete: false,
      deadlineMinutes: 360,
    });
    expect(
      parseArgs(["ingest", "f.json", "--source", "zillow", "--complete"]),
    ).toMatchObject({ kind: "ingest", complete: true });
    expect(
      parseArgs(["ingest", "--skip", "zillow", "--reason", "blocked"]),
    ).toEqual({
      kind: "skip",
      source: "zillow",
      reason: "blocked",
    });
  });
  it.each([
    [[]],
    [["nope"]],
    [["once", "x"]],
    [["ingest", "f.json"]],
    [["ingest", "f.json", "--source", "bogus"]],
    [["ingest", "--source", "zillow"]],
    [["ingest", "--skip", "zillow"]],
    [["ingest", "f.json", "--source", "zillow", "--wat"]],
    [["once", "--complete"]],
    [["ingest", "--skip", "zillow", "--reason", "x", "--complete"]],
  ])("rejects %j", (argv) => {
    expect(() => parseArgs(argv)).toThrow(UsageError);
  });
});

/** A fake source lock: `busy` sources refuse, others record acquire/release. */
function fakeLock(busy: string[] = []) {
  const events: string[] = [];
  const lock: RunDeps["lock"] = async (source, command) => {
    if (busy.includes(source))
      throw new SourceBusyError(source, {
        pid: 42,
        command: "once --force",
        startedAt: "2026-12-23T07:14:34.608Z",
      });
    events.push(`acquire ${source} ${command}`);
    return { release: async () => void events.push(`release ${source}`) };
  };
  return { lock, events };
}

describe("source lock in execute", () => {
  it("once holds the source lock for the run and releases it", async () => {
    const { lock, events } = fakeLock();
    const { d } = deps({ lock });
    const r = await execute(
      { kind: "once", force: true, deadlineMinutes: 360 },
      d,
    );
    expect(r.rows[0]).toMatchObject({ status: "ok" });
    expect(events).toEqual([
      "acquire craigslist close-stale-runs",
      "release craigslist",
      "acquire craigslist once --force",
      "release craigslist",
    ]);
  });

  it("once records a skipped run and exits non-zero when the source is busy", async () => {
    const adapter = fakeAdapter(two());
    const { d, repo } = deps({
      adapters: [adapter],
      lock: fakeLock(["craigslist"]).lock,
    });
    const r = await execute(
      { kind: "once", force: false, deadlineMinutes: 360 },
      d,
    );
    const note =
      "Craigslist is busy: once --force pid 42 since 2026-12-23T07:14:34.608Z";
    expect(r.exitCode).toBe(1);
    expect(r.rows[0]).toMatchObject({ status: "skipped", note });
    expect(adapter.searched).toBe(0);
    expect(repo.inspect().runs).toMatchObject([
      { status: "skipped", error: note },
    ]);
  });

  it("backfill takes the craigslist lock, and stops without fetching when it is busy", async () => {
    const detail = vi.fn(async (r: RawListing) => r);
    const adapters = [fakeAdapter([], { detail })];
    const { lock, events } = fakeLock();
    const ok = await execute(
      {
        kind: "backfill",
        limit: 5,
        source: "craigslist",
        deadlineMinutes: 360,
      },
      deps({ adapters, lock }).d,
    );
    expect(ok.exitCode).toBe(0);
    expect(events).toEqual([
      "acquire craigslist backfill-details",
      "release craigslist",
    ]);

    const busy = await execute(
      { kind: "backfill", limit: 5, deadlineMinutes: 360 },
      deps({ adapters, lock: fakeLock(["craigslist"]).lock }).d,
    );
    expect(busy.exitCode).toBe(1);
    expect(busy.backfill?.stopped).toMatch(
      /^Craigslist is busy: once --force pid 42/,
    );
    expect(detail).not.toHaveBeenCalled();
  });
});

describe("execute dedupe", () => {
  it("a real pass holds every source's lock; a dry run takes none", async () => {
    const { lock, events } = fakeLock();
    const r = await execute(
      { kind: "dedupe", dryRun: false, deadlineMinutes: 360 },
      deps({ lock }).d,
    );
    expect(r).toMatchObject({
      rows: [],
      exitCode: 0,
      dedupe: { dryRun: false, counts: { merged: 0 } },
    });
    expect(events).toEqual([
      "acquire craigslist dedupe",
      "acquire zillow dedupe",
      "acquire apartments_com dedupe",
      "release craigslist",
      "release zillow",
      "release apartments_com",
    ]);

    const dry = fakeLock();
    const d2 = await execute(
      { kind: "dedupe", dryRun: true, deadlineMinutes: 360 },
      deps({ lock: dry.lock }).d,
    );
    expect(d2).toMatchObject({ exitCode: 0, dedupe: { dryRun: true } });
    expect(dry.events).toEqual([]);
  });

  it("a real pass stops without merging while a scrape holds a source", async () => {
    const { d, repo } = deps({ lock: fakeLock(["craigslist"]).lock });
    const merge = vi.spyOn(repo, "mergeUnits");
    const r = await execute(
      { kind: "dedupe", dryRun: false, deadlineMinutes: 360 },
      d,
    );
    expect(r.exitCode).toBe(1);
    expect(r.dedupe?.stopped).toMatch(/^Craigslist is busy/);
    expect(merge).not.toHaveBeenCalled();
  });
});

describe("execute split", () => {
  it("a real pass holds every source's lock and refuses while one is busy; a dry run takes none", async () => {
    const { lock, events } = fakeLock();
    const r = await execute({ kind: "split", dryRun: false, deadlineMinutes: 360 }, deps({ lock, photoGapMs: 0 }).d);
    expect(r).toMatchObject({ exitCode: 0, split: { dryRun: false, counts: { checked: 0 } } });
    expect(events).toEqual([
      "acquire craigslist split",
      "acquire zillow split",
      "acquire apartments_com split",
      "release craigslist",
      "release zillow",
      "release apartments_com",
    ]);

    const dry = fakeLock();
    await execute({ kind: "split", dryRun: true, deadlineMinutes: 360 }, deps({ lock: dry.lock, photoGapMs: 0 }).d);
    expect(dry.events).toEqual([]);

    const busy = await execute(
      { kind: "split", dryRun: false, deadlineMinutes: 360 },
      deps({ lock: fakeLock(["craigslist"]).lock }).d,
    );
    expect(busy.exitCode).toBe(1);
    expect(busy.split?.stopped).toMatch(/^Craigslist is busy/);
  });
});

describe("split keep lists", () => {
  it("parses ids separated by commas, spaces or lines, with # comments", () => {
    expect(parseKeepList("# kept\na, b\n  c d # note\n\n")).toEqual(["a", "b", "c", "d"]);
  });

  it("the committed list holds the earlier keep ids", () => {
    const ids = parseKeepList(readFileSync(DEFAULT_SPLIT_KEEP_FILE, "utf8"));
    expect(ids).toHaveLength(11);
    expect(ids.every((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-/.test(id))).toBe(true);
  });

  it("split reads the default list and --exclude-file, and regroups nothing they name", async () => {
    const { d, repo } = deps({ photoGapMs: 0 });
    const mk = async (n: string) => {
      const p = { ...normalizeRaw(rawListing({ sourceListingId: `k-${n}`, address: { city: "Fremont" } })), street: null };
      const unit = await repo.createUnit(p, null, null);
      await repo.upsertPosting(unit, { ...p, beds: 1 });
      await repo.upsertPosting(unit, { ...p, sourceListingId: `k-${n}-b`, beds: 2 });
      await repo.recordMatch(SEARCH.id, unit, 1);
      return unit;
    };
    const [a, b, c] = [await mk("a"), await mk("b"), await mk("c")];
    const read: string[] = [];
    d.readFile = async (path) => {
      read.push(path);
      return path === DEFAULT_SPLIT_KEEP_FILE ? `# kept\n${a}\n` : `${b}\n`;
    };
    const r = await execute(
      { kind: "split", dryRun: true, excludeFile: "mine.txt", deadlineMinutes: 360 },
      d,
    );
    expect(read).toEqual([DEFAULT_SPLIT_KEEP_FILE, "mine.txt"]);
    // a (default list) and b (--exclude-file) stay whole; c is regrouped.
    expect(r.split?.units.map((u) => u.unitId)).toEqual([c]);
  });

  it("a missing default list is fine; a missing --exclude-file is an error", async () => {
    const { d } = deps({ photoGapMs: 0 });
    d.readFile = async () => {
      throw new Error("ENOENT");
    };
    await expect(execute({ kind: "split", dryRun: true, deadlineMinutes: 360 }, d)).resolves.toMatchObject({ exitCode: 0 });
    await expect(
      execute({ kind: "split", dryRun: true, excludeFile: "nope.txt", deadlineMinutes: 360 }, d),
    ).rejects.toThrow("ENOENT");
  });
});

describe("execute backfill-facts", () => {
  it("takes no source lock: it reads no site and only fills nulls", async () => {
    const { lock, events } = fakeLock();
    const { d } = deps({ lock });
    const r = await execute({ kind: "backfill-facts", deadlineMinutes: 360 }, d);
    expect(r).toMatchObject({ exitCode: 0, facts: { counts: { selected: 0, filled: 0 } } });
    expect(events).toEqual([]);
  });
});

describe("execute classify (AGE-27)", () => {
  it("classifies without taking a source lock", async () => {
    const { lock, events } = fakeLock();
    const { d, repo } = deps({ lock });
    const p = normalizeRaw(rawListing({ title: "RV Space for rent" }));
    const unit = await repo.createUnit(p, null, null);
    await repo.upsertPosting(unit, p);
    const r = await execute({ kind: "classify", dryRun: false, deadlineMinutes: 360 }, d);
    expect(r).toMatchObject({ exitCode: 0, classified: { postings: { not_housing: 1 }, changed: 1 } });
    expect(await repo.unitKind(unit)).toBe("not_housing");
    expect(events).toEqual([]);
  });
});

describe("execute fill-cities (AGE-26)", () => {
  it("fills cities without taking a source lock", async () => {
    const { lock, events } = fakeLock();
    const { d, repo } = deps({ lock, reverseGeocodeCity: vi.fn(async () => "Fremont") });
    const unit = await repo.createUnit(normalizeRaw(rawListing({ address: null })), null, null);
    const r = await execute({ kind: "fill-cities", dryRun: false, deadlineMinutes: 360 }, d);
    expect(r).toMatchObject({ exitCode: 0, cities: { counts: { selected: 1, filled: 1 } } });
    expect(repo.inspect().units.find((u) => u.id === unit)!.city).toBe("Fremont");
    expect(events).toEqual([]);
  });
});

describe("execute backfill", () => {
  it("returns the backfill counts and no run rows", async () => {
    const { d } = deps();
    const r = await execute(
      { kind: "backfill", limit: 5, deadlineMinutes: 360 },
      d,
    );
    expect(r).toMatchObject({
      rows: [],
      exitCode: 0,
      backfill: { counts: { selected: 0, fetched: 0 } },
    });
  });
});

describe("execute once", () => {
  it("runs each active search x adapter and exits 0", async () => {
    const { d } = deps();
    const r = await execute(
      { kind: "once", force: false, deadlineMinutes: 360 },
      d,
    );
    expect(r.exitCode).toBe(0);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({ status: "ok", source: "craigslist" });
    expect(r.rows[0]!.counts).toMatchObject({ found: 2, new: 2 });
  });

  it("skips a source that already ran ok today, unless --force", async () => {
    const adapter = fakeAdapter(two());
    const { d } = deps({ adapters: [adapter] });
    await execute({ kind: "once", force: false, deadlineMinutes: 360 }, d);
    const second = await execute(
      { kind: "once", force: false, deadlineMinutes: 360 },
      d,
    );
    expect(second.rows[0]).toMatchObject({
      status: "skipped",
      note: "already ran ok today",
    });
    expect(adapter.searched).toBe(1);
    const forced = await execute(
      { kind: "once", force: true, deadlineMinutes: 360 },
      d,
    );
    expect(forced.rows[0]).toMatchObject({ status: "ok" });
    expect(adapter.searched).toBe(2);
  });

  it("exits 1 when a run fails, and still reports it", async () => {
    const { d } = deps({
      adapters: [fakeAdapter([], { failWith: new Error("boom") })],
    });
    const r = await execute(
      { kind: "once", force: false, deadlineMinutes: 360 },
      d,
    );
    expect(r.exitCode).toBe(1);
    expect(r.rows[0]).toMatchObject({ status: "failed", note: "boom" });
  });

  it("a failed run reports its partial counts, not zeros", async () => {
    const { d } = deps({
      adapters: [fakeAdapter(two(), { failWith: new Error("fetch failed") })],
    });
    const r = await execute(
      { kind: "once", force: false, deadlineMinutes: 360 },
      d,
    );
    expect(r.rows[0]).toMatchObject({
      status: "failed",
      counts: { found: 2, new: 2 },
    });
    const table = formatTable(r.rows);
    expect(table).toMatch(/failed\s+\S*\s*2\s+2/);
  });

  it("a suspiciously empty run is a failure", async () => {
    const { d } = deps({ adapters: [fakeAdapter([])] });
    expect(
      (await execute({ kind: "once", force: false, deadlineMinutes: 360 }, d))
        .exitCode,
    ).toBe(1);
  });
});

describe("execute ingest file", () => {
  const cmd = {
    kind: "ingest",
    file: "f.json",
    source: "zillow",
    force: false,
    complete: false,
    deadlineMinutes: 360,
  } as const;
  const z = (o = {}) => rawListing({ source: "zillow", ...o });

  it("counts invalid elements and source mismatches as parse failures without aborting", async () => {
    const file = JSON.stringify([
      z({
        address: {
          street: "1 Oak St",
          city: "Fremont",
          region: "CA",
          postal: "94538",
        },
      }),
      { nonsense: true },
      rawListing({ source: "craigslist" }),
      z({
        priceText: "$1,800",
        address: {
          street: "2 Elm St",
          city: "Fremont",
          region: "CA",
          postal: "94538",
        },
      }),
    ]);
    const { d, repo } = deps({ readFile: async () => file });
    const r = await execute(cmd, d);
    expect(r.exitCode).toBe(0);
    expect(r.rows[0]!.counts).toMatchObject({
      found: 2,
      new: 2,
      parseFailures: 2,
    });
    expect(r.rows[0]!.counts.gaps.parse_failure).toBe(2);
    expect(repo.inspect().units).toHaveLength(2);
  });

  it("re-ingesting the same file creates nothing new", async () => {
    const file = JSON.stringify([
      z({
        sourceListingId: "a",
        address: {
          street: "1 Oak St",
          city: "Fremont",
          region: "CA",
          postal: "94538",
        },
      }),
      z({
        sourceListingId: "b",
        priceText: "$1,800",
        address: {
          street: "2 Elm St",
          city: "Fremont",
          region: "CA",
          postal: "94538",
        },
      }),
    ]);
    const { d } = deps({ readFile: async () => file });
    await execute(cmd, d);
    const again = await execute(cmd, d);
    expect(again.rows[0]!.counts).toMatchObject({ new: 0, updated: 2 });
  });

  it("a file that is not an array is a usage error and records no run", async () => {
    const { d, repo } = deps({ readFile: async () => "{}" });
    await expect(execute(cmd, d)).rejects.toThrow(UsageError);
    expect(repo.inspect().runs).toHaveLength(0);
  });

  it("unreadable JSON is a usage error and records no run", async () => {
    const { d, repo } = deps({ readFile: async () => "not json" });
    await expect(execute(cmd, d)).rejects.toThrow(UsageError);
    expect(repo.inspect().runs).toHaveLength(0);
  });
});

describe("deadline", () => {
  const hung = () => ({
    source: "craigslist" as const,
    // eslint-disable-next-line require-yield
    async *search() {
      await new Promise<never>(() => {});
    },
  });
  const tiny = 0.0005; // 30 ms

  it("parses --deadline-minutes and defaults to 360", () => {
    expect(parseArgs(["once", "--deadline-minutes", "5"])).toMatchObject({
      deadlineMinutes: 5,
    });
    expect(parseArgs(["once"])).toMatchObject({ deadlineMinutes: 360 });
    expect(() => parseArgs(["once", "--deadline-minutes", "0"])).toThrow(
      UsageError,
    );
    expect(() => parseArgs(["once", "--deadline-minutes", "x"])).toThrow(
      UsageError,
    );
  });

  it("fails an in-flight run that never yields, records it, and exits 1", async () => {
    const { d, repo } = deps({ adapters: [hung()] });
    const r = await execute(
      { kind: "once", force: false, deadlineMinutes: tiny },
      d,
    );
    expect(r.exitCode).toBe(1);
    expect(r.rows[0]).toMatchObject({
      status: "failed",
      note: "deadline exceeded after 0.0005 min",
    });
    expect(repo.inspect().runs[0]).toMatchObject({
      status: "failed",
      error: "deadline exceeded after 0.0005 min",
    });
  });

  it("starts no further runs after the deadline", async () => {
    const second = fakeAdapter(two());
    const { d } = deps({ adapters: [hung(), second] });
    const r = await execute(
      { kind: "once", force: false, deadlineMinutes: tiny },
      d,
    );
    expect(r.rows).toHaveLength(1);
    expect(second.searched).toBe(0);
  });
});

describe("execute --skip", () => {
  it("records a skipped run with the reason for every active search", async () => {
    const { d, repo } = deps();
    const r = await execute(
      { kind: "skip", source: "zillow", reason: "chrome blocked" },
      d,
    );
    expect(r.exitCode).toBe(0);
    expect(r.rows[0]).toMatchObject({
      status: "skipped",
      source: "zillow",
      note: "chrome blocked",
    });
    expect(await repo.ranOkToday(SEARCH.id, "zillow")).toBe(false);
  });
});

describe("stale running attempts (AGE-28)", () => {
  const minutes = (n: number) => NOW.getTime() + n * 60_000;
  const statuses = (repo: ReturnType<typeof deps>["repo"]) =>
    repo.inspect().runs.map((r) => [r.source, r.status, r.error]);

  it("once closes a running row when it can take the source lock", async () => {
    const { lock } = fakeLock();
    const { d, repo } = deps({ lock, clock: () => minutes(10) });
    await repo.startRun(SEARCH.id, "craigslist");
    await repo.startRun(SEARCH.id, "zillow");
    const r = await execute({ kind: "once", force: true, deadlineMinutes: 360 }, d);
    expect(r.staleClosed).toBe(1);
    expect(statuses(repo)).toContainEqual(["craigslist", "failed", "interrupted (no finish recorded)"]);
    expect(statuses(repo)).toContainEqual(["zillow", "running", null]);
    expect(repo.inspect().runs[0]!.finishedAt).not.toBeNull();
  });

  it("leaves a recent running row alone while another process holds the lock", async () => {
    const { lock } = fakeLock(["craigslist"]);
    const { d, repo } = deps({ lock, clock: () => minutes(10) });
    await repo.startRun(SEARCH.id, "craigslist");
    const r = await execute({ kind: "once", force: true, deadlineMinutes: 360 }, d);
    expect(r.staleClosed).toBeUndefined();
    expect(repo.inspect().runs[0]!.status).toBe("running");
  });

  it("with the lock busy, a 7-hour-old row is kept and a 25-hour-old one is closed", async () => {
    const { lock } = fakeLock(["craigslist"]);
    const seven = deps({ lock, clock: () => minutes(7 * 60) });
    await seven.repo.startRun(SEARCH.id, "craigslist");
    const r7 = await execute({ kind: "once", force: true, deadlineMinutes: 360 }, seven.d);
    expect(r7.staleClosed).toBeUndefined();
    expect(seven.repo.inspect().runs[0]!.status).toBe("running");
    const day = deps({ lock, clock: () => minutes(25 * 60) });
    await day.repo.startRun(SEARCH.id, "craigslist");
    const r25 = await execute({ kind: "once", force: true, deadlineMinutes: 360 }, day.d);
    expect(r25.staleClosed).toBe(1);
    expect(day.repo.inspect().runs[0]!.status).toBe("failed");
  });

  it("ingest and --skip close stale rows of their source", async () => {
    const { lock } = fakeLock();
    for (const cmd of [
      { kind: "skip", source: "zillow", reason: "x" },
      { kind: "ingest", file: "f.json", source: "zillow", force: false, complete: false, deadlineMinutes: 360 },
    ] as const) {
      const { d, repo } = deps({ lock, clock: () => minutes(10) });
      await repo.startRun(SEARCH.id, "zillow");
      const r = await execute(cmd, d);
      expect(r.staleClosed).toBe(1);
    }
  });
});

describe("file ingest and the source lock (review minors 3, 4)", () => {
  const file = (n = 1) => async () => JSON.stringify(Array.from({ length: n }, () => rawListing({ source: "zillow" })));
  const ingest = { kind: "ingest", file: "z.json", source: "zillow", force: false, complete: false, deadlineMinutes: 360 } as const;

  it("a file ingest holds its source's lock for the run", async () => {
    const { lock, events } = fakeLock();
    const r = await execute(ingest, deps({ lock, readFile: file() }).d);
    expect(r.rows[0]).toMatchObject({ status: "ok" });
    expect(events).toEqual([
      "acquire zillow close-stale-runs",
      "release zillow",
      "acquire zillow ingest",
      "release zillow",
    ]);
  });

  it("while another ingest of that source runs: its recent running row stays, this one is skipped and exits 1", async () => {
    const { lock } = fakeLock(["zillow"]);
    const { d, repo } = deps({ lock, readFile: file(), clock: () => NOW.getTime() + 10 * 60_000 });
    await repo.startRun(SEARCH.id, "zillow"); // the other process's attempt
    const r = await execute(ingest, d);
    expect(r.exitCode).toBe(1);
    expect(r.rows[0]).toMatchObject({ status: "skipped", source: "zillow" });
    const runs = repo.inspect().runs;
    expect(runs[0]!.status).toBe("running");
    expect(runs[1]).toMatchObject({ status: "skipped" });
    expect(repo.inspect().postings).toHaveLength(0);
  });

  it("dedupe and split hold every real source's lock, not only Craigslist's", async () => {
    for (const kind of ["dedupe", "split"] as const) {
      const { lock, events } = fakeLock();
      await execute({ kind, dryRun: false, deadlineMinutes: 360 }, deps({ lock, photoGapMs: 0 }).d);
      expect(events.filter((e) => e.startsWith("acquire"))).toEqual([
        `acquire craigslist ${kind}`,
        `acquire zillow ${kind}`,
        `acquire apartments_com ${kind}`,
      ]);
    }
  });

  it("split refuses while a Chrome ingest holds its source", async () => {
    const r = await execute({ kind: "split", dryRun: false, deadlineMinutes: 360 }, deps({ lock: fakeLock(["zillow"]).lock, photoGapMs: 0 }).d);
    expect(r.exitCode).toBe(1);
  });
});

describe("formatTable", () => {
  it("prints one row per run with summed filtered and gaps", async () => {
    const { d } = deps({
      adapters: [
        fakeAdapter([at("1 Oak St", "$2,500"), at("2 Elm St", "$9,000")], {
          gaps: [{ kind: "band_saturated", detail: "x", count: 3 }],
        }),
      ],
    });
    const out = formatTable(
      (await execute({ kind: "once", force: false, deadlineMinutes: 360 }, d))
        .rows,
    );
    const [head, row] = out.split("\n");
    expect(head).toMatch(/^search\s+source\s+status\s+found\s+new/);
    expect(row).toMatch(
      /Fremont, CA\s+craigslist\s+ok\s+2\s+1\s+0\s+0\s+1\s+3\s+0\s+0/,
    );
  });
});

describe("which searches a run scrapes (AGE-32)", () => {
  const owned = (n: number, ownerId: string, over: Partial<ActiveSearch> = {}): ActiveSearch => ({
    ...SEARCH,
    id: `s${n}`,
    center: { ...SEARCH.center, label: `Search ${n}` },
    ownerId,
    createdAt: new Date(Date.UTC(2026, 11, n)).toISOString(),
    ...over,
  });
  // Arrive newest first, as an unordered query might return them.
  const searches = [
    owned(8, "me"),
    owned(7, "me"),
    owned(6, "me"),
    owned(5, "me"),
    owned(4, "jordan"),
    owned(3, "me", { radiusMiles: 300 }),
    owned(2, "me"),
    owned(1, "me"),
  ];
  const withSearches = (over: Partial<RunDeps> = {}) => {
    const repo = createMemoryRepository({ searches, now: () => NOW });
    const seen: string[] = [];
    const adapter = fakeAdapter([]);
    const search = adapter.search.bind(adapter);
    adapter.search = (s, onGap) => {
      seen.push((s as ActiveSearch).id);
      return search(s, onGap);
    };
    return { repo, seen, d: deps({ repo, adapters: [adapter], ...over }).d };
  };

  it("once: the allowlisted owners' searches, oldest first, at most 5; a wide radius is a logged skip", async () => {
    const { repo, seen, d } = withSearches({ scrapeOwnerIds: ["me"] });
    const r = await execute({ kind: "once", force: false, deadlineMinutes: 360 }, d);
    expect(seen).toEqual(["s1", "s2", "s5", "s6", "s7"]);
    const skipped = r.rows.filter((row) => row.status === "skipped");
    expect(skipped).toEqual([
      expect.objectContaining({ search: "Search 3", source: "craigslist", note: "radius 300 mi is over the 50 mi limit" }),
      expect.objectContaining({ search: "Search 8", source: "craigslist", note: "over the 5-search limit per run" }),
    ]);
    // Recorded too, so the owner's run status says why; Jordan's search gets no row at all.
    const runs = repo.inspect().runs;
    expect(runs.filter((x) => x.status === "skipped").map((x) => [x.searchId, x.error])).toEqual([
      ["s3", "radius 300 mi is over the 50 mi limit"],
      ["s8", "over the 5-search limit per run"],
    ]);
    expect(runs.some((x) => x.searchId === "s4")).toBe(false);
  });

  it("no allowlist: every owner counts toward the 5, oldest first", async () => {
    const { seen, d } = withSearches();
    await execute({ kind: "once", force: false, deadlineMinutes: 360 }, d);
    expect(seen).toEqual(["s1", "s2", "s4", "s5", "s6"]);
  });

  it("a file ingest obeys the same policy", async () => {
    const { repo, d } = withSearches({
      scrapeOwnerIds: ["me"],
      readFile: async () => JSON.stringify([rawListing({ source: "zillow" })]),
    });
    const r = await execute({ kind: "ingest", source: "zillow", file: "z.json", force: false, complete: false, deadlineMinutes: 360 }, d);
    expect(r.rows.filter((x) => x.status !== "skipped").map((x) => x.search)).toEqual([
      "Search 1", "Search 2", "Search 5", "Search 6", "Search 7",
    ]);
    expect(r.rows.filter((x) => x.status === "skipped").map((x) => x.search)).toEqual(["Search 3", "Search 8"]);
    expect(repo.inspect().runs.some((x) => x.searchId === "s4")).toBe(false);
  });
});
