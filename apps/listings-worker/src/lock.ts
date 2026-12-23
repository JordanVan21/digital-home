import { mkdir, open, readFile, unlink } from "node:fs/promises";
import { readFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * One job per source at a time, across processes (AGE-21). politeFetch spaces
 * requests per host only within one process, so a backfill running beside a scrape
 * would hit Craigslist twice as often. The lock is a file created exclusively; a lock
 * whose process is gone is stale and taken over.
 */
export const DEFAULT_LOCK_DIR = join(
  homedir(),
  "Library",
  "Caches",
  "digital-home",
);

export type LockHolder = { pid: number; command: string; startedAt: string };

const LABELS: Record<string, string> = {
  craigslist: "Craigslist",
  zillow: "Zillow",
  apartments_com: "Apartments.com",
};

export class SourceBusyError extends Error {
  constructor(
    readonly source: string,
    readonly holder: LockHolder,
  ) {
    super(
      `${LABELS[source] ?? source} is busy: ${holder.command} pid ${holder.pid} since ${holder.startedAt}`,
    );
    this.name = "SourceBusyError";
  }
}

export type SourceLock = { release(): Promise<void> };

export type LockOptions = { dir?: string };

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readHolder(text: string): LockHolder | null {
  try {
    const h = JSON.parse(text) as Partial<LockHolder>;
    return typeof h.pid === "number" && Number.isInteger(h.pid) && h.pid > 0
      ? {
          pid: h.pid,
          command: String(h.command ?? "?"),
          startedAt: String(h.startedAt ?? "?"),
        }
      : null;
  } catch {
    return null;
  }
}

/** Only remove the file while it is still ours (a stale takeover may have replaced it). */
function ownsFile(path: string, mine: string): boolean {
  try {
    return readFileSync(path, "utf8") === mine;
  } catch {
    return false;
  }
}

/**
 * Take the lock for `source` or reject with SourceBusyError. The lock is released by
 * `release()`, and in any case when the process exits (normally, on error, or on
 * SIGINT/SIGTERM).
 */
export async function acquireSourceLock(
  source: string,
  command: string,
  opts: LockOptions = {},
): Promise<SourceLock> {
  const dir = opts.dir ?? DEFAULT_LOCK_DIR;
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${source}.lock`);
  const mine = JSON.stringify({
    pid: process.pid,
    command,
    startedAt: new Date().toISOString(),
  } satisfies LockHolder);

  for (let attempt = 0; ; attempt++) {
    try {
      const fh = await open(path, "wx");
      try {
        await fh.writeFile(mine);
      } finally {
        await fh.close();
      }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const text = await readFile(path, "utf8").catch(() => null);
      if (text === null) continue; // removed meanwhile: try again
      const holder = readHolder(text);
      // An unreadable lock may be mid-write by its creator: busy, but only once.
      if (holder === null && attempt === 0) {
        await new Promise((r) => setTimeout(r, 100));
        continue;
      }
      if (holder && alive(holder.pid))
        throw new SourceBusyError(source, holder);
      if (attempt >= 3)
        throw new Error(`could not take over the stale lock ${path}`);
      // Stale (dead pid or garbage): remove it and try again.
      await unlink(path).catch(() => {});
    }
  }

  let released = false;
  const releaseSync = () => {
    if (released) return;
    released = true;
    process.off("exit", releaseSync);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    if (ownsFile(path, mine)) {
      try {
        unlinkSync(path);
      } catch {
        // already gone
      }
    }
  };
  const onSignal = (signal: NodeJS.Signals) => {
    releaseSync();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.on("exit", releaseSync);
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  return { release: async () => releaseSync() };
}

/** Run `job` holding the source lock; the lock is released however the job ends. */
export async function withSourceLock<T>(
  source: string,
  command: string,
  opts: LockOptions,
  job: () => Promise<T>,
): Promise<T> {
  const lock = await acquireSourceLock(source, command, opts);
  try {
    return await job();
  } finally {
    await lock.release();
  }
}
