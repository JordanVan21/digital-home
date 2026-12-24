import { randomBytes } from "node:crypto";
import { link, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { linkSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * One job per source at a time, across processes (AGE-21). politeFetch spaces
 * requests per host only within one process, so a backfill running beside a scrape
 * would hit Craigslist twice as often. The lock is a file created exclusively; a lock
 * whose process is gone is stale and taken over by an atomic rename, so two
 * contenders racing for the same stale lock never both end up holding it.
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

export type LockOptions = {
  dir?: string;
  /** Test seam: runs after a lock is judged stale, before it is taken over. */
  beforeTakeover?: () => Promise<void>;
};

const code = (err: unknown) => (err as NodeJS.ErrnoException).code;

/** A unique name beside the lock to move a file aside to (rename is atomic). */
const asideName = (path: string, tag: string) =>
  `${path}.${tag}-${process.pid}-${randomBytes(6).toString("hex")}`;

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

/**
 * Remove the lock only if it is ours: move it aside atomically, check the content,
 * then delete it. Anything else that was moved is put back if the path is still free.
 */
function releaseIfOurs(path: string, mine: string): void {
  const aside = asideName(path, "release");
  try {
    renameSync(path, aside);
  } catch {
    return; // nothing there
  }
  let moved: string | null = null;
  try {
    moved = readFileSync(aside, "utf8");
  } catch {
    // unreadable: treat as not ours
  }
  if (moved !== mine) {
    try {
      linkSync(aside, path); // fails if someone created a lock meanwhile
    } catch {
      // the path is taken: the moved file cannot go back
    }
  }
  try {
    unlinkSync(aside);
  } catch {
    // already gone
  }
}

/**
 * Take over a lock judged stale (its content was `judged`). Only one contender's
 * rename of the lock can succeed; the winner checks it moved the very file it judged
 * and puts anything else back (only if the path is still free, via link). Returns
 * normally when the caller should try the exclusive create again.
 */
async function takeOver(
  source: string,
  path: string,
  judged: string,
): Promise<void> {
  const aside = asideName(path, "stale");
  try {
    await rename(path, aside);
  } catch (err) {
    if (code(err) === "ENOENT") return; // another contender moved it first
    throw err;
  }
  const moved = await readFile(aside, "utf8").catch(() => null);
  if (moved === judged) {
    await unlink(aside).catch(() => {});
    return;
  }
  // Someone replaced the stale lock in between: we moved their lock. Put it back.
  try {
    await link(aside, path);
  } catch (err) {
    if (code(err) !== "EEXIST") throw err;
    // A third contender holds the path now: theirs is the lock.
    await unlink(aside).catch(() => {});
    const now = await readFile(path, "utf8").catch(() => null);
    const holder = now === null ? null : readHolder(now);
    if (holder) throw new SourceBusyError(source, holder);
    return;
  }
  await unlink(aside).catch(() => {});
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
    if (attempt >= 6)
      throw new Error(`could not take the lock ${path} (it keeps changing)`);
    try {
      const fh = await open(path, "wx");
      try {
        await fh.writeFile(mine);
      } finally {
        await fh.close();
      }
      break;
    } catch (err) {
      if (code(err) !== "EEXIST") throw err;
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
      // Stale (dead pid or garbage): take it over atomically, then create ours.
      await opts.beforeTakeover?.();
      await takeOver(source, path, text);
    }
  }

  let released = false;
  const releaseSync = () => {
    if (released) return;
    released = true;
    process.off("exit", releaseSync);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    releaseIfOurs(path, mine);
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
