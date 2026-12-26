import { fileURLToPath } from "node:url";
import {
  LISTING_SOURCES,
  RawListingSchema,
  type ListingSource,
  type RawListing,
} from "@house/contracts";
import {
  backfillDetails,
  emptyBackfillCounts,
  type BackfillResult,
} from "./backfill";
import { backfillFacts, type FactsResult } from "./backfillFacts";
import { dedupeUnits, type DedupeCounts, type DedupeResult } from "./dedupe";
import { classifyPostings, type ClassifyResult } from "./classifyPostings";
import { fillCities, type FillCitiesResult } from "./fillCities";
import { emptySplitCounts, spaced, splitUnits, type SplitResult } from "./split";
import { SourceBusyError, type SourceLock } from "./lock";
import { selectScrapeSearches } from "./searchPolicy";
import { guardPhotos } from "./photoUrls";
import {
  GALLERY_SOURCES,
  emptyGalleryCounts,
  ingestGallery,
  parseGalleryFile,
  type GalleryResult,
} from "./gallery";
import { RunFailedError, runSource, type IngestContext } from "./ingest";
import {
  emptyRunCounts,
  type ListingRepository,
  type RunCounts,
  type SearchWithId,
} from "./repository";
import type { SourceAdapter, SourceGap } from "./sources/types";

/** Longest a whole `once` or `ingest` command may run before it is failed. */
export const DEFAULT_DEADLINE_MINUTES = 360;

export type Command =
  | { kind: "once"; force: boolean; deadlineMinutes: number }
  | {
      kind: "ingest";
      file: string;
      source: ListingSource;
      force: boolean;
      /** The scrape covered every result page: only then may unseen units be marked stale. */
      complete: boolean;
      deadlineMinutes: number;
    }
  | { kind: "skip"; source: ListingSource; reason: string }
  | {
      /** A gallery file (AGE-58): photos merged into known postings; no run row, no stale marking. */
      kind: "gallery";
      file: string;
      source: ListingSource;
      deadlineMinutes: number;
    }
  | {
      kind: "backfill";
      /** Most postings to look at in this pass. */
      limit: number;
      source?: ListingSource;
      /** Only postings on units first seen at or after this time (e.g. those `split` made). */
      unitsSince?: Date;
      /** Read the pages of postings with no sourced beds, photos or not (AGE-24). */
      missingFacts?: boolean;
      /** Re-read the pages of postings whose beds/baths may be wrong, and correct them (AGE-26). */
      recheckCounts?: boolean;
      /** Read and store only the ad text of postings that have none (AGE-50). */
      descriptions?: boolean;
      /** `descriptions` only: write nothing, print what would be stored. */
      dryRun?: boolean;
      deadlineMinutes: number;
    }
  | {
      kind: "classify";
      /** Count what would change, change nothing. */
      dryRun: boolean;
      deadlineMinutes: number;
    }
  | {
      kind: "fill-cities";
      /** Look pins up but change no unit. */
      dryRun: boolean;
      /** Most units to look up in this pass (default: all with a pin and no city). */
      limit?: number;
      deadlineMinutes: number;
    }
  | {
      kind: "backfill-facts";
      /** Most postings to look at in this pass (default: all still missing a fact). */
      limit?: number;
      deadlineMinutes: number;
    }
  | {
      kind: "dedupe";
      /** Only report the pairs that would merge. */
      dryRun: boolean;
      /** Most pairs to merge (or report) in this pass. */
      limit?: number;
      /** Units never to merge, either way (pairs a person could not call). */
      exclude?: string[];
      deadlineMinutes: number;
    }
  | {
      kind: "split";
      /** Only report how units would split. */
      dryRun: boolean;
      /** Units not to regroup (their beds/baths may still be filled from titles). */
      exclude?: string[];
      /** A file of unit ids to keep whole (commas, spaces or lines; `#` comments), read in addition to the default keep list. */
      excludeFile?: string;
      deadlineMinutes: number;
    };

/** Unit ids a person kept whole after reviewing a split dry run; `split` reads it unless `--exclude-file` names another. */
export const DEFAULT_SPLIT_KEEP_FILE = fileURLToPath(new URL("../data/split-keep.txt", import.meta.url));

/** Unit ids in a keep file: separated by commas or whitespace, `#` starts a comment. */
export function parseKeepList(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.replace(/#.*/, ""))
    .flatMap((l) => l.split(/[\s,]+/))
    .filter(Boolean);
}

/** Postings a `backfill-details` pass looks at unless `--limit` says otherwise. */
export const DEFAULT_BACKFILL_LIMIT = 100;

export const USAGE = `Usage:
  listings once [--force] [--deadline-minutes <n>]
  listings ingest <file.json> --source <source> [--complete] [--force] [--deadline-minutes <n>]
  listings ingest --skip <source> --reason "<text>"
  listings ingest <gallery.json> --source <zillow|apartments_com> --gallery [--deadline-minutes <n>]
  listings backfill-details [--limit <n>] [--source <source>] [--units-since <iso>] [--missing-facts | --recheck-counts | --descriptions [--dry-run]] [--deadline-minutes <n>]
  listings classify [--dry-run]
  listings fill-cities [--dry-run] [--limit <n>]
  listings backfill-facts [--limit <n>]
  listings dedupe [--dry-run] [--limit <n>] [--exclude <unitId,unitId>]
  listings split [--dry-run] [--exclude <unitId,unitId>] [--exclude-file <path>]
Sources: ${LISTING_SOURCES.join(", ")}`;

export class UsageError extends Error {
  constructor(message: string) {
    super(`${message}\n${USAGE}`);
    this.name = "UsageError";
  }
}

function asSource(value: string | undefined, flag: string): ListingSource {
  if (!value || !(LISTING_SOURCES as readonly string[]).includes(value))
    throw new UsageError(`${flag} needs one of: ${LISTING_SOURCES.join(", ")}`);
  return value as ListingSource;
}

/** Parse `once` / `ingest ...` arguments (everything after the script name). */
export function parseArgs(argv: string[]): Command {
  const args = argv.filter((a) => a !== "--");
  const [name, ...rest] = args;
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--force") flags.set("force", true);
    else if (a === "--dry-run") flags.set("dry-run", true);
    else if (a === "--complete") flags.set("complete", true);
    else if (a === "--gallery") flags.set("gallery", true);
    else if (a === "--missing-facts") flags.set("missing-facts", true);
    else if (a === "--recheck-counts") flags.set("recheck-counts", true);
    else if (a === "--descriptions") flags.set("descriptions", true);
    else if (
      a === "--source" ||
      a === "--skip" ||
      a === "--reason" ||
      a === "--limit" ||
      a === "--units-since" ||
      a === "--exclude" ||
      a === "--exclude-file" ||
      a === "--deadline-minutes"
    ) {
      const v = rest[++i];
      if (v === undefined || v.startsWith("--"))
        throw new UsageError(`${a} needs a value`);
      flags.set(a.slice(2), v);
    } else if (a.startsWith("--")) throw new UsageError(`Unknown option ${a}`);
    else positional.push(a);
  }
  const force = flags.has("force");
  const rawDeadline = flags.get("deadline-minutes");
  const deadlineMinutes =
    rawDeadline === undefined ? DEFAULT_DEADLINE_MINUTES : Number(rawDeadline);
  if (!Number.isFinite(deadlineMinutes) || deadlineMinutes <= 0)
    throw new UsageError("--deadline-minutes needs a positive number");
  flags.delete("deadline-minutes");

  const complete = flags.has("complete");
  if (complete && (name !== "ingest" || flags.has("skip")))
    throw new UsageError("--complete is only for ingest <file>");
  flags.delete("complete");

  const gallery = flags.has("gallery");
  if (gallery && name !== "ingest") throw new UsageError("--gallery is only for ingest <file>");
  if (gallery && flags.has("skip")) throw new UsageError("--gallery takes a file, not --skip");
  if (gallery && complete) throw new UsageError("--gallery never marks anything stale: drop --complete");
  flags.delete("gallery");

  const descriptions = flags.has("descriptions");
  if (descriptions && name !== "backfill-details")
    throw new UsageError("--descriptions is only for backfill-details");
  flags.delete("descriptions");
  const dryRun = flags.has("dry-run");
  if (
    dryRun &&
    name !== "dedupe" &&
    name !== "split" &&
    name !== "fill-cities" &&
    name !== "classify" &&
    !(name === "backfill-details" && descriptions)
  )
    throw new UsageError("--dry-run is only for dedupe, split, fill-cities, classify and backfill-details --descriptions");
  flags.delete("dry-run");



  const rawExclude = flags.get("exclude");
  if (rawExclude !== undefined && name !== "dedupe" && name !== "split")
    throw new UsageError("--exclude is only for dedupe and split");
  flags.delete("exclude");
  const exclude =
    typeof rawExclude === "string"
      ? rawExclude.split(",").map((x) => x.trim()).filter(Boolean)
      : undefined;
  const missingFacts = flags.has("missing-facts");
  if (missingFacts && name !== "backfill-details")
    throw new UsageError("--missing-facts is only for backfill-details");
  flags.delete("missing-facts");
  const recheckCounts = flags.has("recheck-counts");
  if (recheckCounts && name !== "backfill-details")
    throw new UsageError("--recheck-counts is only for backfill-details");
  if ([recheckCounts, missingFacts, descriptions].filter(Boolean).length > 1)
    throw new UsageError("use one of --missing-facts, --recheck-counts and --descriptions");
  flags.delete("recheck-counts");
  const rawExcludeFile = flags.get("exclude-file");
  if (rawExcludeFile !== undefined && name !== "split")
    throw new UsageError("--exclude-file is only for split");
  flags.delete("exclude-file");
  const rawSince = flags.get("units-since");
  if (rawSince !== undefined && name !== "backfill-details")
    throw new UsageError("--units-since is only for backfill-details");
  flags.delete("units-since");

  if (name === "split") {
    if (positional.length > 0 || flags.size > 0)
      throw new UsageError("split takes only --dry-run, --exclude and --exclude-file");
    return {
      kind: "split",
      dryRun,
      ...(exclude ? { exclude } : {}),
      ...(typeof rawExcludeFile === "string" ? { excludeFile: rawExcludeFile } : {}),
      deadlineMinutes,
    };
  }

  if (name === "backfill-facts") {
    const rawLimit = flags.get("limit");
    const limit = rawLimit === undefined ? undefined : Number(rawLimit);
    if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0))
      throw new UsageError("--limit needs a positive whole number");
    flags.delete("limit");
    if (positional.length > 0 || flags.size > 0)
      throw new UsageError("backfill-facts takes only --limit");
    return { kind: "backfill-facts", ...(limit === undefined ? {} : { limit }), deadlineMinutes };
  }

  if (name === "classify") {
    if (positional.length > 0 || flags.size > 0)
      throw new UsageError("classify takes only --dry-run");
    return { kind: "classify", dryRun, deadlineMinutes };
  }

  if (name === "fill-cities") {
    const rawLimit = flags.get("limit");
    const limit = rawLimit === undefined ? undefined : Number(rawLimit);
    if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0))
      throw new UsageError("--limit needs a positive whole number");
    flags.delete("limit");
    if (positional.length > 0 || flags.size > 0)
      throw new UsageError("fill-cities takes only --dry-run and --limit");
    return { kind: "fill-cities", dryRun, ...(limit === undefined ? {} : { limit }), deadlineMinutes };
  }

  if (name === "dedupe") {
    const rawLimit = flags.get("limit");
    const limit = rawLimit === undefined ? undefined : Number(rawLimit);
    if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0))
      throw new UsageError("--limit needs a positive whole number");
    flags.delete("limit");
    if (positional.length > 0 || flags.size > 0)
      throw new UsageError("dedupe takes only --dry-run, --limit and --exclude");
    return {
      kind: "dedupe",
      dryRun,
      ...(limit === undefined ? {} : { limit }),
      ...(exclude ? { exclude } : {}),
      deadlineMinutes,
    };
  }

  if (name === "backfill-details") {
    const rawLimit = flags.get("limit");
    const limit =
      rawLimit === undefined ? DEFAULT_BACKFILL_LIMIT : Number(rawLimit);
    if (!Number.isInteger(limit) || limit <= 0)
      throw new UsageError("--limit needs a positive whole number");
    flags.delete("limit");
    const source = flags.get("source");
    flags.delete("source");
    if (positional.length > 0 || flags.size > 0)
      throw new UsageError(
        "backfill-details takes only --limit, --source, --units-since, --missing-facts, --recheck-counts, --descriptions, --dry-run and --deadline-minutes",
      );
    const unitsSince = typeof rawSince === "string" ? new Date(rawSince) : undefined;
    if (unitsSince && Number.isNaN(unitsSince.getTime()))
      throw new UsageError("--units-since needs an ISO date-time");
    return {
      kind: "backfill",
      limit,
      ...(source === undefined
        ? {}
        : { source: asSource(source as string, "--source") }),
      ...(unitsSince ? { unitsSince } : {}),
      ...(missingFacts ? { missingFacts } : {}),
      ...(recheckCounts ? { recheckCounts } : {}),
      ...(descriptions ? { descriptions } : {}),
      ...(dryRun ? { dryRun } : {}),
      deadlineMinutes,
    };
  }
  if (flags.has("limit"))
    throw new UsageError("--limit is only for backfill-details and dedupe");

  if (name === "once") {
    if (positional.length > 0 || flags.size > (force ? 1 : 0))
      throw new UsageError("once takes only --force");
    return { kind: "once", force, deadlineMinutes };
  }
  if (name === "ingest") {
    if (flags.has("skip")) {
      const reason = flags.get("reason");
      if (typeof reason !== "string" || reason.trim() === "")
        throw new UsageError("--skip needs --reason");
      if (positional.length > 0 || flags.has("source"))
        throw new UsageError("--skip takes no file or --source");
      return {
        kind: "skip",
        source: asSource(flags.get("skip") as string, "--skip"),
        reason,
      };
    }
    if (positional.length !== 1)
      throw new UsageError("ingest needs exactly one file");
    if (gallery) {
      const source = flags.get("source");
      if (typeof source !== "string" || !(GALLERY_SOURCES as readonly string[]).includes(source))
        throw new UsageError(`--gallery needs --source ${GALLERY_SOURCES.join(" or ")} (one of: ${GALLERY_SOURCES.join(", ")})`);
      return { kind: "gallery", file: positional[0]!, source: source as ListingSource, deadlineMinutes };
    }
    return {
      kind: "ingest",
      file: positional[0]!,
      source: asSource(flags.get("source") as string | undefined, "--source"),
      force,
      complete,
      deadlineMinutes,
    };
  }
  throw new UsageError(name ? `Unknown command ${name}` : "Missing command");
}

export type RunRow = {
  search: string;
  source: ListingSource;
  status: "ok" | "failed" | "skipped";
  counts: RunCounts;
  durationMs: number;
  note?: string;
};

export type RunDeps = {
  repo: ListingRepository;
  /** Traditional sources run by `once`. */
  adapters: SourceAdapter[];
  geocode: IngestContext["geocode"];
  reverseGeocodeCity: IngestContext["reverseGeocodeCity"];
  hashPhoto: IngestContext["hashPhoto"];
  readFile: (path: string) => Promise<string>;
  clock?: () => number;
  now?: () => Date;
  /**
   * Cross-process lock for jobs that hit a source's site (`once`, `backfill-details`);
   * rejects with SourceBusyError when another job holds it. Omitted: no locking.
   */
  lock?: (source: ListingSource, command: string) => Promise<SourceLock>;
  /** Gap between photo fetches in `split`; tests set 0. */
  photoGapMs?: number;
  /** `LISTINGS_SCRAPE_USER_IDS`: only these owners' searches are scraped (AGE-32). Omitted: every owner. */
  scrapeOwnerIds?: string[];
};

export type RunResult = {
  rows: RunRow[];
  exitCode: number;
  /** Stale `running` attempts closed as failed before this command recorded its own runs. */
  staleClosed?: number;
  /** Only for `backfill-details`. */
  backfill?: BackfillResult;
  /** Only for `backfill-facts`. */
  facts?: FactsResult;
  /** Only for `dedupe`. */
  dedupe?: DedupeResult;
  /** Only for `split`. */
  split?: SplitResult;
  /** Only for `fill-cities`. */
  cities?: FillCitiesResult;
  /** Only for `classify`. */
  classified?: ClassifyResult;
  /** Only for `ingest --gallery`. */
  gallery?: GalleryResult;
};

const sum = (o: Record<string, number | undefined>) =>
  Object.values(o).reduce<number>((a, n) => a + (n ?? 0), 0);

/** Wrap an already-parsed array as a source. Bad and wrong-source elements become parse-failure gaps. */
export function fileAdapter(
  source: ListingSource,
  json: unknown,
): SourceAdapter {
  return {
    source,
    async *search(_c, onGap?: (g: SourceGap) => void) {
      if (!Array.isArray(json)) {
        throw new Error("file must contain a JSON array of listings");
      }
      for (const [i, el] of json.entries()) {
        const parsed = RawListingSchema.safeParse(el);
        if (!parsed.success) {
          onGap?.({
            kind: "parse_failure",
            detail: `element ${i}: ${parsed.error.issues[0]?.message ?? "invalid"}`,
            count: 1,
          });
        } else if (parsed.data.source !== source) {
          onGap?.({
            kind: "parse_failure",
            detail: `element ${i}: source ${parsed.data.source} is not ${source}`,
            count: 1,
          });
        } else yield guardPhotos(parsed.data as RawListing);
      }
    },
  };
}

export class DeadlineError extends Error {
  constructor(minutes: number) {
    super(`deadline exceeded after ${minutes} min`);
    this.name = "DeadlineError";
  }
}

/** Rejects with DeadlineError once `deadlineAt` passes; `cancel` clears the timer. */
function deadlineTimer(deadlineAt: number, minutes: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new DeadlineError(minutes)),
      Math.max(0, deadlineAt - Date.now()),
    );
  });
  expired.catch(() => {});
  return { expired, cancel: () => clearTimeout(timer) };
}

/** An adapter whose every wait (next listing, detail page) gives up at the deadline. */
function withDeadline(
  adapter: SourceAdapter,
  expired: Promise<never>,
): SourceAdapter {
  return {
    source: adapter.source,
    async *search(c, onGap) {
      const it = adapter.search(c, onGap)[Symbol.asyncIterator]();
      for (;;) {
        const r = await Promise.race([it.next(), expired]);
        if (r.done) return;
        yield r.value;
      }
    },
    ...(adapter.detail
      ? {
          detail: (r) => Promise.race([adapter.detail!(r), expired]),
        }
      : {}),
  };
}

async function runOne(
  deps: RunDeps,
  adapter: SourceAdapter,
  search: SearchWithId,
  opts: { details: boolean; markStale: boolean },
  limit: { deadlineAt: number; minutes: number },
): Promise<RunRow> {
  const clock = deps.clock ?? Date.now;
  const started = clock();
  const base = { search: search.center.label, source: adapter.source };
  const timer = deadlineTimer(limit.deadlineAt, limit.minutes);
  try {
    const counts = await runSource(
      withDeadline(adapter, timer.expired),
      search,
      {
        repo: deps.repo,
        geocode: deps.geocode,
        reverseGeocodeCity: deps.reverseGeocodeCity,
        hashPhoto: deps.hashPhoto,
        now: deps.now,
      },
      opts,
    );
    return { ...base, status: "ok", counts, durationMs: clock() - started };
  } catch (err) {
    return {
      ...base,
      status: "failed",
      counts: err instanceof RunFailedError ? err.counts : emptyRunCounts(),
      durationMs: clock() - started,
      note: err instanceof Error ? err.message : String(err),
    };
  } finally {
    timer.cancel();
  }
}

async function backfillLocked(
  cmd: Extract<Command, { kind: "backfill" }>,
  deps: RunDeps,
): Promise<RunResult> {
  // Every source this pass may fetch from is locked, so no scrape runs beside it.
  const sources = [
    ...new Set(
      deps.adapters
        .filter((a) => a.detail && (!cmd.source || a.source === cmd.source))
        .map((a) => a.source),
    ),
  ];
  const held: SourceLock[] = [];
  try {
    for (const source of sources) {
      try {
        if (deps.lock) held.push(await deps.lock(source, "backfill-details"));
      } catch (err) {
        if (!(err instanceof SourceBusyError)) throw err;
        const backfill = {
          counts: emptyBackfillCounts(),
          stopped: err.message,
        };
        return { rows: [], exitCode: 1, backfill };
      }
    }
    return await runBackfill(cmd, deps);
  } finally {
    for (const l of held) await l.release();
  }
}

async function runBackfill(
  cmd: Extract<Command, { kind: "backfill" }>,
  deps: RunDeps,
): Promise<RunResult> {
  // Not a scrape: no run rows, so it never moves a search's baseline.
  const backfill = await backfillDetails(
    {
      repo: deps.repo,
      adapters: deps.adapters,
      hashPhoto: deps.hashPhoto,
      ...(deps.clock ? { clock: deps.clock } : {}),
    },
    {
      limit: cmd.limit,
      ...(cmd.source ? { source: cmd.source } : {}),
      ...(cmd.unitsSince ? { unitsSince: cmd.unitsSince } : {}),
      ...(cmd.missingFacts ? { missingFacts: true } : {}),
      ...(cmd.recheckCounts ? { recheckCounts: true } : {}),
      ...(cmd.descriptions ? { descriptions: true } : {}),
      ...(cmd.dryRun ? { dryRun: true } : {}),
      deadlineMinutes: cmd.deadlineMinutes,
    },
  );
  return { rows: [], exitCode: backfill.stopped ? 1 : 0, backfill };
}

/** A `once` run of one search x source while holding the source lock; busy becomes a skipped run. */
async function runOneLocked(
  deps: RunDeps,
  adapter: SourceAdapter,
  search: SearchWithId,
  command: string,
  limit: { deadlineAt: number; minutes: number },
): Promise<RunRow & { busy?: true }> {
  let lock: SourceLock | undefined;
  try {
    lock = deps.lock ? await deps.lock(adapter.source, command) : undefined;
  } catch (err) {
    if (!(err instanceof SourceBusyError)) throw err;
    const runId = await deps.repo.startRun(search.id, adapter.source);
    await deps.repo.finishRun(runId, "skipped", emptyRunCounts(), err.message);
    return {
      search: search.center.label,
      source: adapter.source,
      status: "skipped",
      counts: emptyRunCounts(),
      durationMs: 0,
      note: err.message,
      busy: true,
    };
  }
  try {
    return await runOne(
      deps,
      adapter,
      search,
      { details: true, markStale: true },
      limit,
    );
  } finally {
    await lock?.release();
  }
}

const emptyDedupeCounts = (): DedupeCounts => ({
  examined: 0,
  proposed: 0,
  merged: 0,
  failed: 0,
  factsFilled: 0,
  conflicts: 0,
  postings: 0,
  matches: 0,
  reviews: 0,
});

/**
 * `dedupe` and `split` read no source site, but a real pass rewrites units, so it holds
 * every source's lock: no scrape, file ingest or backfill can attach a posting to a unit mid-change,
 * and it refuses to start while one runs (`busy` gets the holder's message). A dry run
 * changes nothing and takes no lock.
 */
async function withWriteLocks(
  deps: RunDeps,
  command: string,
  dryRun: boolean,
  busy: (message: string) => RunResult,
  run: () => Promise<RunResult>,
): Promise<RunResult> {
  // Every real source, not only the traditional adapters': Chrome file ingests attach
  // postings too, and they hold their source's lock (review minor 4).
  const sources = dryRun ? [] : LISTING_SOURCES.filter((s) => s !== "fixture");
  const held: SourceLock[] = [];
  try {
    for (const source of sources) {
      try {
        if (deps.lock) held.push(await deps.lock(source, command));
      } catch (err) {
        if (!(err instanceof SourceBusyError)) throw err;
        return busy(err.message);
      }
    }
    return await run();
  } finally {
    for (const l of held) await l.release();
  }
}

const dedupeLocked = (cmd: Extract<Command, { kind: "dedupe" }>, deps: RunDeps) =>
  withWriteLocks(
    deps,
    "dedupe",
    cmd.dryRun,
    (stopped) => ({
      rows: [],
      exitCode: 1,
      dedupe: { dryRun: false, pairs: [], counts: emptyDedupeCounts(), stopped },
    }),
    async () => {
      const dedupe = await dedupeUnits(deps.repo, {
        dryRun: cmd.dryRun,
        ...(cmd.limit === undefined ? {} : { limit: cmd.limit }),
        ...(cmd.exclude ? { exclude: cmd.exclude } : {}),
      });
      return { rows: [], exitCode: dedupe.stopped ? 1 : 0, dedupe };
    },
  );

/** Photo fetches during `split` (images.craigslist.org) start at least this far apart. */
export const SPLIT_PHOTO_GAP_MS = 1000;

/** The committed keep list (when readable), and the file `--exclude-file` names (which must be readable). */
async function keepList(cmd: Extract<Command, { kind: "split" }>, deps: RunDeps): Promise<string[]> {
  const ids: string[] = [];
  try {
    ids.push(...parseKeepList(await deps.readFile(DEFAULT_SPLIT_KEEP_FILE)));
  } catch {
    // no committed list: nothing is kept by default
  }
  if (cmd.excludeFile !== undefined) ids.push(...parseKeepList(await deps.readFile(cmd.excludeFile)));
  return ids;
}

const splitLocked = (cmd: Extract<Command, { kind: "split" }>, deps: RunDeps) =>
  withWriteLocks(
    deps,
    "split",
    cmd.dryRun,
    (stopped) => ({
      rows: [],
      exitCode: 1,
      split: {
        dryRun: false,
        units: [],
        counts: emptySplitCounts(),
        stopped,
      },
    }),
    async () => {
      const exclude = [...(cmd.exclude ?? []), ...(await keepList(cmd, deps))];
      const split = await splitUnits(
        {
          repo: deps.repo,
          hashPhoto: spaced(deps.hashPhoto, deps.photoGapMs ?? SPLIT_PHOTO_GAP_MS),
          searches: await deps.repo.activeSearches(),
        },
        { dryRun: cmd.dryRun, ...(exclude.length > 0 ? { exclude } : {}) },
      );
      return { rows: [], exitCode: 0, split };
    },
  );

/**
 * `ingest <file> --gallery` (AGE-58): merge a gallery file's photos into the postings at
 * each URL. It writes postings, so it holds the source's lock like a file ingest, but it
 * records no scrape run (a gallery is not a search: it must not move the run baseline or
 * show as the source's run) and never marks anything stale.
 */
async function galleryLocked(
  cmd: Extract<Command, { kind: "gallery" }>,
  deps: RunDeps,
): Promise<RunResult> {
  let parsed;
  try {
    parsed = parseGalleryFile(await deps.readFile(cmd.file));
  } catch (err) {
    throw new UsageError(
      `Cannot read ${cmd.file} as a gallery file: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let lock: SourceLock | undefined;
  try {
    lock = deps.lock ? await deps.lock(cmd.source, "ingest --gallery") : undefined;
  } catch (err) {
    if (!(err instanceof SourceBusyError)) throw err;
    return { rows: [], exitCode: 1, gallery: { counts: emptyGalleryCounts(), stopped: err.message } };
  }
  try {
    const clock = deps.clock ?? Date.now;
    const gallery = await ingestGallery(
      { repo: deps.repo, hashPhoto: deps.hashPhoto, clock },
      cmd.source,
      parsed,
      { deadlineAt: clock() + cmd.deadlineMinutes * 60_000 },
    );
    return { rows: [], exitCode: gallery.stopped ? 1 : 0, gallery };
  } finally {
    await lock?.release();
  }
}

/** A `running` row this old is dead whatever deadline its process had: nothing legitimately runs 24 h. */
export const STALE_RUN_AFTER_MS = 24 * 60 * 60_000;

/**
 * Close attempts an earlier process left `running` (killed, crashed, laptop asleep). Anything
 * older than STALE_RUN_AFTER_MS is dead; and when we can take a source's lock, no live runner
 * holds it, so every `running` row of that source is dead. Returns how many were closed.
 */
export async function closeStaleRuns(
  deps: RunDeps,
  sources: ListingSource[],
): Promise<number> {
  const clock = deps.clock ?? Date.now;
  let closed = 0;
  for (const source of sources) {
    let lock: SourceLock | undefined;
    let cutoff = new Date(clock() - STALE_RUN_AFTER_MS);
    if (deps.lock) {
      try {
        lock = await deps.lock(source, "close-stale-runs");
        cutoff = new Date(clock() + 1); // we hold the lock: every running row is dead
      } catch (err) {
        if (!(err instanceof SourceBusyError)) throw err;
      }
    }
    try {
      closed += await deps.repo.failStaleRuns(source, cutoff);
    } finally {
      await lock?.release();
    }
  }
  return closed;
}

export async function execute(cmd: Command, deps: RunDeps): Promise<RunResult> {
  if (cmd.kind !== "once" && cmd.kind !== "ingest" && cmd.kind !== "skip")
    return executeCommand(cmd, deps);
  const sources =
    cmd.kind === "once" ? [...new Set(deps.adapters.map((a) => a.source))] : [cmd.source];
  const staleClosed = await closeStaleRuns(deps, sources);
  const result = await executeCommand(cmd, deps);
  return staleClosed > 0 ? { ...result, staleClosed } : result;
}

async function executeCommand(cmd: Command, deps: RunDeps): Promise<RunResult> {
  if (cmd.kind === "backfill") return backfillLocked(cmd, deps);
  if (cmd.kind === "backfill-facts") {
    // No network and only nulls filled: safe beside a running scrape, so no source lock.
    const clock = deps.clock ?? Date.now;
    const facts = await backfillFacts(deps.repo, {
      ...(cmd.limit === undefined ? {} : { limit: cmd.limit }),
      deadlineAt: clock() + cmd.deadlineMinutes * 60_000,
      clock,
    });
    return { rows: [], exitCode: facts.stopped ? 1 : 0, facts };
  }
  if (cmd.kind === "classify") {
    // Reads only the database (AGE-27): no source lock.
    const classified = await classifyPostings({ repo: deps.repo }, { dryRun: cmd.dryRun });
    return { rows: [], exitCode: 0, classified };
  }
  if (cmd.kind === "fill-cities") {
    // Reads no listing site and only fills null cities: no source lock (AGE-26).
    const cities = await fillCities(
      { repo: deps.repo, reverseGeocodeCity: deps.reverseGeocodeCity },
      {
        dryRun: cmd.dryRun,
        ...(cmd.limit === undefined ? {} : { limit: cmd.limit }),
        deadlineAt: (deps.clock ?? Date.now)() + cmd.deadlineMinutes * 60_000,
        ...(deps.clock ? { clock: deps.clock } : {}),
      },
    );
    return { rows: [], exitCode: cities.stopped ? 1 : 0, cities };
  }
  if (cmd.kind === "gallery") return galleryLocked(cmd, deps);
  if (cmd.kind === "dedupe") return dedupeLocked(cmd, deps);
  if (cmd.kind === "split") return splitLocked(cmd, deps);
  // Which searches this run works on: allowlisted owners, oldest first, at most 5, none
  // wider than 50 mi (AGE-32). A skipped one is a summary row and a recorded skipped run,
  // so its owner sees why; another owner's search outside the allowlist leaves no trace.
  const policy = selectScrapeSearches(await deps.repo.activeSearches(), {
    ownerIds: deps.scrapeOwnerIds,
  });
  const searches = policy.searches;
  const clock = deps.clock ?? Date.now;
  const rows: RunRow[] = [];
  const recordPolicySkips = async (sources: ListingSource[]) => {
    for (const { search, reason } of policy.skipped)
      for (const source of sources) {
        const runId = await deps.repo.startRun(search.id, source);
        await deps.repo.finishRun(runId, "skipped", emptyRunCounts(), reason);
        rows.push({
          search: search.center.label,
          source,
          status: "skipped",
          counts: emptyRunCounts(),
          durationMs: 0,
          note: reason,
        });
      }
  };

  if (cmd.kind === "skip") {
    for (const s of searches) {
      const started = clock();
      const runId = await deps.repo.startRun(s.id, cmd.source);
      await deps.repo.finishRun(runId, "skipped", emptyRunCounts(), cmd.reason);
      rows.push({
        search: s.center.label,
        source: cmd.source,
        status: "skipped",
        counts: emptyRunCounts(),
        durationMs: clock() - started,
        note: cmd.reason,
      });
    }
    return { rows, exitCode: 0 };
  }

  const limit = {
    deadlineAt: Date.now() + cmd.deadlineMinutes * 60_000,
    minutes: cmd.deadlineMinutes,
  };
  const expired = () =>
    rows.some((r) => r.note?.startsWith("deadline exceeded"));
  /** Another job held a source's lock: its runs were skipped, and the exit code says so. */
  let busy = false;

  if (cmd.kind === "once") {
    for (const s of searches)
      for (const adapter of deps.adapters) {
        if (expired()) break;
        if (!cmd.force && (await deps.repo.ranOkToday(s.id, adapter.source))) {
          rows.push({
            search: s.center.label,
            source: adapter.source,
            status: "skipped",
            counts: emptyRunCounts(),
            durationMs: 0,
            note: "already ran ok today",
          });
          continue;
        }
        const row = await runOneLocked(
          deps,
          adapter,
          s,
          cmd.force ? "once --force" : "once",
          limit,
        );
        if (row.busy) busy = true;
        delete row.busy;
        rows.push(row);
      }
    await recordPolicySkips([...new Set(deps.adapters.map((a) => a.source))]);
  } else {
    let json: unknown;
    try {
      json = JSON.parse(await deps.readFile(cmd.file));
    } catch (err) {
      throw new UsageError(
        `Cannot read ${cmd.file} as JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    // Same-day skip does not apply: a file ingest is deliberate and re-ingesting is idempotent.
    if (!Array.isArray(json))
      throw new UsageError(`${cmd.file} must contain a JSON array of listings`);
    const adapter = fileAdapter(cmd.source, json);
    // A file ingest holds its source's lock too (review minors 3, 4): then a lock we can take
    // proves no ingest is live (closeStaleRuns), and dedupe/split never run beside one.
    let lock: SourceLock | undefined;
    try {
      lock = deps.lock ? await deps.lock(cmd.source, "ingest") : undefined;
    } catch (err) {
      if (!(err instanceof SourceBusyError)) throw err;
      for (const s of searches) {
        const runId = await deps.repo.startRun(s.id, cmd.source);
        await deps.repo.finishRun(runId, "skipped", emptyRunCounts(), err.message);
        rows.push({
          search: s.center.label,
          source: cmd.source,
          status: "skipped",
          counts: emptyRunCounts(),
          durationMs: 0,
          note: err.message,
        });
      }
      return { rows, exitCode: 1 };
    }
    try {
      for (const s of searches) {
        if (expired()) break;
        rows.push(
          await runOne(
            deps,
            adapter,
            s,
            { details: false, markStale: cmd.complete },
            limit,
          ),
        );
      }
      await recordPolicySkips([cmd.source]);
    } finally {
      await lock?.release();
    }
  }
  return {
    rows,
    exitCode: busy || rows.some((r) => r.status === "failed") ? 1 : 0,
  };
}

const COLUMNS = [
  "search",
  "source",
  "status",
  "found",
  "new",
  "updated",
  "merged",
  "filtered",
  "gaps",
  "parse_fail",
  "skipped_details",
  "duration",
] as const;

export function formatTable(rows: RunRow[]): string {
  const body = rows.map((r) => [
    r.search,
    r.source,
    r.status,
    String(r.counts.found),
    String(r.counts.new),
    String(r.counts.updated),
    String(r.counts.merged),
    String(sum(r.counts.filtered)),
    String(sum(r.counts.gaps)),
    String(r.counts.parseFailures),
    String(r.counts.skippedDetails),
    `${(r.durationMs / 1000).toFixed(1)}s`,
  ]);
  const all = [[...COLUMNS] as string[], ...body];
  const widths = COLUMNS.map((_, i) =>
    Math.max(...all.map((row) => row[i]!.length)),
  );
  const line = (row: string[]) =>
    row
      .map((c, i) => c.padEnd(widths[i]!))
      .join("  ")
      .trimEnd();
  const notes = rows
    .filter((r) => r.note)
    .map((r) => `  ${r.search} / ${r.source}: ${r.note}`);
  return [
    line(all[0]!),
    ...body.map(line),
    ...(notes.length ? ["", ...notes] : []),
  ].join("\n");
}
