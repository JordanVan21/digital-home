import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
