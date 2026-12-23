import { describe, expect, it } from "vitest";
import {
  NOW,
  SEARCH,
  fakeAdapter,
  makeCtx,
  rawListing,
} from "./ingest.test-helpers";
import {
  UsageError,
  execute,
  formatTable,
  parseArgs,
  type RunDeps,
} from "./run";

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
    hashPhoto: ctx.hashPhoto,
    readFile: async () => "[]",
    now: () => NOW,
    ...over,
  };
  return { d, repo: ctx.repo };
}

describe("parseArgs", () => {
  it("parses once, with and without --force", () => {
    expect(parseArgs(["once"])).toEqual({ kind: "once", force: false });
    expect(parseArgs(["once", "--force"])).toEqual({
      kind: "once",
      force: true,
    });
  });
  it("ignores a stray -- separator", () => {
    expect(parseArgs(["--", "once"])).toEqual({ kind: "once", force: false });
  });
  it("parses ingest and --skip", () => {
    expect(parseArgs(["ingest", "f.json", "--source", "zillow"])).toEqual({
      kind: "ingest",
      file: "f.json",
      source: "zillow",
      force: false,
    });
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
  ])("rejects %j", (argv) => {
    expect(() => parseArgs(argv)).toThrow(UsageError);
  });
});

describe("execute once", () => {
  it("runs each active search x adapter and exits 0", async () => {
    const { d } = deps();
    const r = await execute({ kind: "once", force: false }, d);
    expect(r.exitCode).toBe(0);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({ status: "ok", source: "craigslist" });
    expect(r.rows[0]!.counts).toMatchObject({ found: 2, new: 2 });
  });

  it("skips a source that already ran ok today, unless --force", async () => {
    const adapter = fakeAdapter(two());
    const { d } = deps({ adapters: [adapter] });
    await execute({ kind: "once", force: false }, d);
    const second = await execute({ kind: "once", force: false }, d);
    expect(second.rows[0]).toMatchObject({
      status: "skipped",
      note: "already ran ok today",
    });
    expect(adapter.searched).toBe(1);
    const forced = await execute({ kind: "once", force: true }, d);
    expect(forced.rows[0]).toMatchObject({ status: "ok" });
    expect(adapter.searched).toBe(2);
  });

  it("exits 1 when a run fails, and still reports it", async () => {
    const { d } = deps({
      adapters: [fakeAdapter([], { failWith: new Error("boom") })],
    });
    const r = await execute({ kind: "once", force: false }, d);
    expect(r.exitCode).toBe(1);
    expect(r.rows[0]).toMatchObject({ status: "failed", note: "boom" });
  });

  it("a suspiciously empty run is a failure", async () => {
    const { d } = deps({ adapters: [fakeAdapter([])] });
    expect((await execute({ kind: "once", force: false }, d)).exitCode).toBe(1);
  });
});

describe("execute ingest file", () => {
  const cmd = {
    kind: "ingest",
    file: "f.json",
    source: "zillow",
    force: false,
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

  it("a file that is not an array fails the run", async () => {
    const { d } = deps({ readFile: async () => "{}" });
    expect((await execute(cmd, d)).exitCode).toBe(1);
  });

  it("unreadable JSON is a usage error", async () => {
    const { d } = deps({ readFile: async () => "not json" });
    await expect(execute(cmd, d)).rejects.toThrow(UsageError);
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
      (await execute({ kind: "once", force: false }, d)).rows,
    );
    const [head, row] = out.split("\n");
    expect(head).toMatch(/^search\s+source\s+status\s+found\s+new/);
    expect(row).toMatch(
      /Fremont, CA\s+craigslist\s+ok\s+2\s+1\s+0\s+0\s+1\s+3\s+0\s+0/,
    );
  });
});
