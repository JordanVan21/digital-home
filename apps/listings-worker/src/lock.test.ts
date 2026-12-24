import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { SourceBusyError, acquireSourceLock, withSourceLock } from "./lock";

let dir: string;
beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), "dh-lock-")), "nested");
});

const lockFile = () => join(dir, "craigslist.lock");

describe("source lock", () => {
  it("creates the directory and writes pid, command and start time", async () => {
    const lock = await acquireSourceLock("craigslist", "once --force", { dir });
    const held = JSON.parse(readFileSync(lockFile(), "utf8"));
    expect(held).toMatchObject({ pid: process.pid, command: "once --force" });
    expect(Number.isNaN(Date.parse(held.startedAt))).toBe(false);
    await lock.release();
    expect(existsSync(lockFile())).toBe(false);
  });

  it("a second acquirer fails while the first holds it, with a clear message", async () => {
    const first = await acquireSourceLock("craigslist", "once", { dir });
    const err = await acquireSourceLock("craigslist", "backfill-details", {
      dir,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SourceBusyError);
    expect((err as Error).message).toMatch(
      new RegExp(`^Craigslist is busy: once pid ${process.pid} since \\d{4}-`),
    );
    await first.release();
    const again = await acquireSourceLock("craigslist", "backfill-details", {
      dir,
    });
    await again.release();
  });

  it("takes over a stale lock whose pid is not alive", async () => {
    const first = await acquireSourceLock("craigslist", "once", { dir });
    writeFileSync(
      lockFile(),
      JSON.stringify({
        pid: 999_999_999,
        command: "once",
        startedAt: "2026-01-01T00:00:00Z",
      }),
    );
    const taken = await acquireSourceLock("craigslist", "backfill-details", {
      dir,
    });
    expect(JSON.parse(readFileSync(lockFile(), "utf8")).command).toBe(
      "backfill-details",
    );
    await taken.release();
    await first.release(); // releasing a lock someone else now owns leaves it alone
  });

  it("does not remove a lock another process took over", async () => {
    const mine = await acquireSourceLock("craigslist", "once", { dir });
    const theirs = JSON.stringify({
      pid: process.ppid,
      command: "other",
      startedAt: "x",
    });
    writeFileSync(lockFile(), theirs);
    await mine.release();
    expect(readFileSync(lockFile(), "utf8")).toBe(theirs);
  });

  const dead = JSON.stringify({
    pid: 999_999_999,
    command: "once",
    startedAt: "2026-01-01T00:00:00Z",
  });
  const leftovers = () =>
    readdirSync(dir).filter((f) => f !== "craigslist.lock");

  it.each([
    ["a dead-pid lock", dead],
    ["a garbage lock", "not json"],
  ])(
    "two contenders racing to take over %s: exactly one holds it",
    async (_label, stale) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(lockFile(), stale);
      let b: Awaited<ReturnType<typeof acquireSourceLock>> | undefined;
      // A judges the lock stale; before A acts, B takes it over completely.
      const a = acquireSourceLock("craigslist", "contender-a", {
        dir,
        beforeTakeover: async () => {
          b ??= await acquireSourceLock("craigslist", "contender-b", { dir });
        },
      });
      await expect(a).rejects.toBeInstanceOf(SourceBusyError);
      expect(b).toBeDefined();
      expect(JSON.parse(readFileSync(lockFile(), "utf8")).command).toBe(
        "contender-b",
      );
      expect(leftovers()).toEqual([]);
      await b!.release();
      expect(existsSync(lockFile())).toBe(false);
    },
  );

  it("a contender whose rename loses (the stale lock already moved) creates the lock normally", async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(lockFile(), dead);
    // Another contender has just moved the stale lock aside but not created its own yet.
    const a = await acquireSourceLock("craigslist", "contender-a", {
      dir,
      beforeTakeover: async () => {
        renameSync(lockFile(), join(dir, "moved-by-other"));
      },
    });
    expect(JSON.parse(readFileSync(lockFile(), "utf8")).command).toBe(
      "contender-a",
    );
    // The other contender now fails against A's live lock.
    await expect(
      acquireSourceLock("craigslist", "contender-b", { dir }),
    ).rejects.toBeInstanceOf(SourceBusyError);
    await a.release();
  });

  it("withSourceLock releases the lock when the job throws", async () => {
    await expect(
      withSourceLock("craigslist", "once", { dir }, async () => {
        expect(existsSync(lockFile())).toBe(true);
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(existsSync(lockFile())).toBe(false);
  });
});
