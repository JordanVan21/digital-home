import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import { createSupabaseRepository, isTransient, withRetry } from "./repository";

type Res = {
  data: unknown;
  error: { message: string; code?: string } | null;
  status?: number;
};
const netErr: Res = {
  data: null,
  error: { message: "TypeError: fetch failed" },
};
const good: Res = { data: { ok: 1 }, error: null, status: 200 };

const opts = () => {
  const sleeps: number[] = [];
  const logs: string[] = [];
  return {
    sleeps,
    logs,
    o: {
      sleep: async (ms: number) => void sleeps.push(ms),
      log: (l: string) => void logs.push(l),
    },
  };
};
const seq = (...rs: Res[]) => {
  const op = vi.fn();
  rs.forEach((r) => op.mockResolvedValueOnce(r));
  return op;
};

describe("withRetry", () => {
  it("succeeds after two transient failures, backing off 1s then 4s and logging each retry", async () => {
    const { sleeps, logs, o } = opts();
    const op = seq(netErr, netErr, good);
    expect(await withRetry("thing", op, o)).toBe(good);
    expect(op).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([1000, 4000]);
    expect(logs).toHaveLength(2);
    expect(logs[0]).toContain("thing");
    expect(logs[0]).toContain("retry 1/3");
  });

  it("gives up after 3 retries and returns the final error result", async () => {
    const { sleeps, o } = opts();
    const op = vi.fn().mockResolvedValue(netErr);
    expect(await withRetry("thing", op, o)).toBe(netErr);
    expect(op).toHaveBeenCalledTimes(4);
    expect(sleeps).toEqual([1000, 4000, 15000]);
  });

  it("retries a thrown fetch error, and rethrows it when retries run out", async () => {
    const { o } = opts();
    const op = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
    await expect(withRetry("thing", op, o)).rejects.toThrow("fetch failed");
    expect(op).toHaveBeenCalledTimes(4);
  });

  it.each([
    [
      "23505 unique violation",
      { data: null, error: { message: "dup", code: "23505" }, status: 409 },
    ],
    [
      "403 forbidden",
      { data: null, error: { message: "denied", code: "42501" }, status: 403 },
    ],
    ["400 bad request", { data: null, error: { message: "bad" }, status: 400 }],
    [
      "PGRST116 no rows",
      { data: null, error: { message: "none", code: "PGRST116" }, status: 406 },
    ],
  ] as [string, Res][])("does not retry %s", async (_n, res) => {
    const { sleeps, o } = opts();
    const op = vi.fn().mockResolvedValue(res);
    expect(await withRetry("thing", op, o)).toBe(res);
    expect(op).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });
});

describe("isTransient", () => {
  it.each([
    [{ message: "TypeError: fetch failed" }, undefined],
    [{ message: "read ECONNRESET" }, undefined],
    [{ message: "connect ETIMEDOUT" }, undefined],
    [{ message: "x UND_ERR_SOCKET" }, undefined],
    [{ message: "Bad Gateway" }, 502],
    [{ message: "slow down" }, 429],
    [{ message: "no connection", code: "PGRST000" }, undefined],
  ])("%j (status %s) is transient", (e, status) => {
    expect(isTransient(e, status)).toBe(true);
  });
  it("null error is not", () => expect(isTransient(null)).toBe(false));
});

describe("supabase repository retry", () => {
  it("retries a transient failure inside upsertPosting and still completes", async () => {
    let calls = 0;
    const builder = (res: () => Res) => {
      const b: Record<string, unknown> = {};
      for (const m of ["select", "eq", "upsert", "insert"]) b[m] = () => b;
      b.maybeSingle = () => Promise.resolve(res());
      b.single = () => Promise.resolve(res());
      b.then = (f: (r: Res) => unknown) => Promise.resolve(res()).then(f);
      return b;
    };
    const db = {
      from: (table: string) =>
        table === "listing_postings"
          ? builder(() => {
              calls++;
              // call 1: prev select fails transiently; 2: prev ok (none); 3: upsert
              if (calls === 1) return netErr;
              if (calls === 2) return { data: null, error: null };
              return { data: { id: "p1" }, error: null };
            })
          : builder(() => ({ data: null, error: null })),
    } as unknown as SupabaseClient;
    const { sleeps, o } = opts();
    const repo = createSupabaseRepository(db, o);
    const r = await repo.upsertPosting("u1", {
      source: "craigslist",
      sourceListingId: "1",
      url: "u",
      title: "t",
      priceCents: 1,
      photos: [],
      flags: [],
    } as never);
    expect(r.postingId).toBe("p1");
    expect(sleeps).toEqual([1000]);
  });

  it("createUnit's 23505 re-select path is not retried", async () => {
    const seen: string[] = [];
    const db = {
      from: () => {
        const b: Record<string, unknown> = {};
        for (const m of ["select", "eq", "insert"]) b[m] = () => b;
        b.single = () => {
          seen.push("single");
          return Promise.resolve(
            seen.length === 1
              ? {
                  data: null,
                  error: { message: "dup", code: "23505" },
                  status: 409,
                }
              : { data: { id: "theirs" }, error: null },
          );
        };
        return b;
      },
    } as unknown as SupabaseClient;
    const { sleeps, o } = opts();
    const repo = createSupabaseRepository(db, o);
    const id = await repo.createUnit(
      { source: "craigslist", photos: [] } as never,
      "fp",
      null,
    );
    expect(id).toBe("theirs");
    expect(sleeps).toEqual([]);
  });

  it("createUnit with a null fingerprint: a lost response is retried once, one unit, same id", async () => {
    const units = new Map<string, unknown>();
    let lost = true;
    const db = {
      from: () => {
        let row: { id: string } | undefined;
        const b: Record<string, unknown> = {};
        b.insert = (r: { id: string }) => ((row = r), b);
        b.select = () => b;
        b.single = async () => {
          if (units.has(row!.id))
            return {
              data: null,
              error: {
                message:
                  'duplicate key value violates unique constraint "listing_units_pkey"',
                code: "23505",
              },
              status: 409,
            };
          units.set(row!.id, row);
          if (lost) {
            lost = false;
            return netErr; // row written, response lost
          }
          return { data: { id: row!.id }, error: null };
        };
        return b;
      },
    } as unknown as SupabaseClient;
    const { sleeps, o } = opts();
    const repo = createSupabaseRepository(db, o);
    const id = await repo.createUnit(
      { source: "craigslist", photos: [] } as never,
      null,
      null,
    );
    expect(units.size).toBe(1);
    expect([...units.keys()]).toEqual([id]);
    expect(sleeps).toEqual([1000]);
  });

  it("price history insert: a lost response is retried without a duplicate row", async () => {
    const history = new Map<string, unknown>();
    let lost = true;
    const mk = (res: () => Res) => {
      const b: Record<string, unknown> = {};
      for (const m of ["select", "eq", "upsert"]) b[m] = () => b;
      b.maybeSingle = () => Promise.resolve(res());
      b.single = () => Promise.resolve(res());
      return b;
    };
    const db = {
      from: (table: string) => {
        if (table === "listing_price_history")
          return {
            insert: async (r: { id: string }) => {
              if (history.has(r.id))
                return {
                  data: null,
                  error: {
                    message: 'violates "listing_price_history_pkey"',
                    code: "23505",
                  },
                  status: 409,
                };
              history.set(r.id, r);
              if (lost) {
                lost = false;
                return netErr;
              }
              return { data: null, error: null };
            },
          };
        return mk(() => ({
          data: table === "listing_postings" ? { id: "p1" } : null,
          error: null,
        }));
      },
    } as unknown as SupabaseClient;
    const { o } = opts();
    const repo = createSupabaseRepository(db, o);
    const r = await repo.upsertPosting("u1", {
      source: "craigslist",
      sourceListingId: "1",
      url: "u",
      title: "t",
      priceCents: 1,
      photos: [],
      flags: [],
    } as never);
    expect(r.priceChanged).toBe(true);
    expect(history.size).toBe(1);
  });
});

describe("supabase markStale per-source cutoffs (AGE-42)", () => {
  const cut = new Date("2026-12-18T16:00:00Z");
  const slow = new Date("2026-12-13T16:00:00Z");

  it("sends the per-source cutoffs to mark_stale_units_by_source", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: 2, error: null, status: 200 });
    const repo = createSupabaseRepository({ rpc } as unknown as SupabaseClient, opts().o);
    expect(await repo.markStale("craigslist", cut, { zillow: slow })).toBe(2);
    expect(rpc.mock.calls).toEqual([
      [
        "mark_stale_units_by_source",
        {
          p_source: "craigslist",
          p_cutoff: cut.toISOString(),
          p_source_cutoffs: { zillow: slow.toISOString() },
        },
      ],
    ]);
  });

  it("falls back to mark_stale_units with the oldest cutoff while the migration is not pushed", async () => {
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({ data: null, error: { message: "no function", code: "PGRST202" }, status: 404 })
      .mockResolvedValueOnce({ data: 0, error: null, status: 200 });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const repo = createSupabaseRepository({ rpc } as unknown as SupabaseClient, opts().o);
    expect(await repo.markStale("craigslist", cut, { zillow: slow })).toBe(0);
    expect(rpc.mock.calls[1]).toEqual([
      "mark_stale_units",
      { p_source: "craigslist", p_cutoff: slow.toISOString() },
    ]);
    expect(err).toHaveBeenCalledWith(expect.stringMatching(/push supabase migrations/));
    err.mockRestore();
  });

  it("without per-source cutoffs calls mark_stale_units as before", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: 1, error: null, status: 200 });
    const repo = createSupabaseRepository({ rpc } as unknown as SupabaseClient, opts().o);
    expect(await repo.markStale("zillow", cut)).toBe(1);
    expect(rpc.mock.calls).toEqual([
      ["mark_stale_units", { p_source: "zillow", p_cutoff: cut.toISOString() }],
    ]);
  });
});
