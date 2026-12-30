/**
 * The Codex photo tag job (vibe search, AGE-51): batches of 15 untagged photos go to
 * `codex exec` on the executive's ChatGPT plan, and each photo's room, tags and caption
 * are stored. Usage is capped so at least half of it stays the executive's: the job
 * stops once the 5-hour window is half used or the weekly one rose 7 points (token budget
 * when no reading exists). Codex reporting a limit, no login, a timeout or any other
 * failure stops the job with a skip note; it never loops. Safe to rerun and interrupt.
 */
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PRIMARY_CAP_PERCENT,
  capDecision,
  parseTagLines,
  tagPrompt,
  type CapDecision,
  type Limits,
  type PhotoTag,
} from "@house/listings";
import type { FailureMemory } from "./embedJob";
import { safeFetchImage } from "./http";
import type { ListingRepository, PhotoTagRow, TagPhoto } from "./repository";

/** One `codex exec` over `images` (absolute paths inside `dir`, numbered 1..n in order). */
export type CodexRunner = (
  dir: string,
  images: string[],
  prompt: string,
) => Promise<{
  exitCode: number;
  lastMessage: string;
  stderr: string;
  tokens: number | null;
  model?: string | null;
  /** The usage reading from this run's own session log (null when it has none). */
  limits?: Limits | null;
}>;

export type TagRepo = Pick<ListingRepository, "untaggedPhotos" | "upsertPhotoTags">;

/** Prefix of each call's fresh temp directory (a stale one is swept by the next run). */
export const TAG_DIR_PREFIX = "dh-codex-tag-";

/** How far back the pre-start reading may come from: one 5-hour window, plus slack. */
const PRE_START_LOOKBACK_MS = 6 * 3_600_000;

/** Photos per Codex call: each call carries about 20k tokens of fixed overhead. */
export const TAG_BATCH_SIZE = 15;
/** Wall-clock budget of one run unless `--deadline-minutes` says otherwise. */
export const TAG_DEADLINE_MINUTES = 120;
/** Photo downloads failing this many times in a row (403, 429, 5xx, network) look like a block: stop. */
const MAX_FAILURES_IN_A_ROW = 5;

export type TagStop =
  | "done"
  | "max_batches"
  | "deadline"
  | Exclude<CapDecision, "continue">
  | "usage_limit"
  | "not_logged_in"
  | "timeout"
  | "codex_error"
  | "blocked_by_host";

export type TagResult = {
  /** Photos whose tags were stored. */
  tagged: number;
  /** Batches sent to Codex (a batch's one retry included in it). */
  batches: number;
  stoppedBecause: TagStop;
  /** Why the run was skipped, for a stop that is Codex's (limit, login, timeout, error). */
  skipped?: string;
  /** Photos that could not be downloaded or decoded. */
  failed: number;
  /** Photos left out because they failed for good recently. */
  skippedPhotos: number;
  /** Batches with malformed or missing lines (each retried once for those images). */
  malformed: number;
  /** Photos still without a valid line after the retry (left for a later run). */
  unparsed: number;
  /** Tokens Codex reported for this run. */
  tokens: number;
  /**
   * `start`: the run's own first reading (the baseline of both caps); `end`: its latest;
   * `before`: the fresh any-session reading that gated the start, if there was one.
   */
  limits: { start: Limits | null; end: Limits | null; before?: Limits | null };
};

export type TagOptions = {
  /** The active searches whose units are tagged (their owners' reviews: unreviewed first). */
  searches: { id: string; ownerId?: string }[];
  maxBatches?: number;
  deadlineMinutes?: number;
  /** Tokens per run when no usage can be read. */
  budget: number;
  /**
   * Codex usage before the first batch: the newest session log written at or after
   * `sinceMs`, whichever session wrote it. Readings after a batch come from the batch's
   * own session (`CodexRunner`'s `limits`), never from here.
   */
  readLimits: (sinceMs: number) => Limits | null;
  /** Default `safeFetchImage`: https, public addresses only, image/* of at most 10 MB. */
  fetchPhoto?: (url: string) => Promise<{ status: number; body: Buffer; contentType?: string | null; refused?: string }>;
  /** Decode, orient and shrink a photo to a JPEG (about 768 px); throws when it is no image. */
  prepareImage: (body: Buffer) => Promise<Buffer>;
  failures?: FailureMemory;
  clock?: () => number;
  log?: (line: string) => void;
};

const gone = (status: number) => status === 404 || status === 410;
const notAnImage = (contentType: string | null | undefined) => !!contentType && !/^image\//i.test(contentType.trim());

/**
 * Why the job must stop after a failed call. Only a non-zero exit is a failure, and it is
 * read from stderr only: the answer describes the photos, whose text ("Unauthorized
 * vehicles", "unit 401") must never stop the job.
 */
export function codexStop(r: { exitCode: number; stderr: string }): { stop: TagStop; why: string } | null {
  if (r.exitCode === 0) return null;
  const text = r.stderr;
  const last = text.trim().split("\n").filter(Boolean).at(-1)?.slice(0, 300) ?? "";
  if (/usage limit|rate limit|quota/i.test(text)) return { stop: "usage_limit", why: `Codex usage limit: ${last}` };
  if (/not logged in|log ?in required|codex login|unauthori[sz]ed|\b401\b/i.test(text))
    return { stop: "not_logged_in", why: `Codex not logged in: ${last}` };
  if (/timed out|timeout/i.test(text)) return { stop: "timeout", why: `Codex timed out: ${last}` };
  return { stop: "codex_error", why: `Codex exited ${r.exitCode}: ${last}` };
}

/** A fresh, empty directory for one call; the images go in `<root>/batch`, the answer beside it. */
async function batchDir(): Promise<{ root: string; dir: string }> {
  // realpath: Codex records its working root resolved (/private/var/... on macOS).
  const root = await realpath(await mkdtemp(join(tmpdir(), TAG_DIR_PREFIX)));
  const dir = join(root, "batch");
  try {
    await mkdir(dir);
  } catch (err) {
    await rm(root, { recursive: true, force: true });
    throw err;
  }
  return { root, dir };
}

export async function runTagJob(repo: TagRepo, codex: CodexRunner, opts: TagOptions): Promise<TagResult> {
  const clock = opts.clock ?? Date.now;
  const log = opts.log ?? (() => {});
  const started = clock();
  const deadlineAt = opts.deadlineMinutes === undefined ? Infinity : started + opts.deadlineMinutes * 60_000;
  const maxBatches = opts.maxBatches ?? Infinity;
  // Collection links come from users: never let one reach the Mac's own network.
  const fetchPhoto = opts.fetchPhoto ?? ((url: string) => safeFetchImage(url));
  const failures = opts.failures ?? { skip: () => false, record: () => {} };
  // Before the first batch only the 5-hour window is checked, and only from a reading
  // recent enough to lie in the current window: another session's log can be days old.
  const before = opts.readLimits(started - PRE_START_LOOKBACK_MS);
  /** The baseline of both caps: this run's own first reading (set after its first batch). */
  let start: Limits | null = null;
  const r: TagResult = {
    tagged: 0,
    batches: 0,
    stoppedBecause: "done",
    failed: 0,
    skippedPhotos: 0,
    malformed: 0,
    unparsed: 0,
    tokens: 0,
    limits: { start: null, end: null, before },
  };
  if (before && before.primary >= PRIMARY_CAP_PERCENT) {
    r.stoppedBecause = "stop_primary";
    return r;
  }

  // Enough candidates for the batches allowed, with room for photos that fail to download.
  const limit = Number.isFinite(maxBatches) ? maxBatches * TAG_BATCH_SIZE * 2 : 5000;
  const queue = await repo.untaggedPhotos({ limit, searches: opts.searches });
  let next = 0;
  let failuresInARow = 0;
  let lastFailure = "";
  /** This batch's newest usage reading, from its own session logs (set inside `call`). */
  const reading: { latest: Limits | null } = { latest: null };
  const latestReading = (): Limits | null => reading.latest;

  /** Download and shrink photos from the queue until a batch is full; null if blocked. */
  const fillBatch = async (): Promise<{ photo: TagPhoto; jpeg: Buffer }[] | null> => {
    const batch: { photo: TagPhoto; jpeg: Buffer }[] = [];
    while (batch.length < TAG_BATCH_SIZE && next < queue.length) {
      const photo = queue[next++]!;
      if (failures.skip(photo.photoUrl)) {
        r.skippedPhotos++;
        continue;
      }
      try {
        const res = await fetchPhoto(photo.fetchUrl);
        if (res.refused) {
          // A rule broken (private address, not https, not an image, too big): skip it for good.
          log(`refused ${photo.photoUrl}: ${res.refused}`);
          // The block count is left as is: planted refusals must not hide a real block.
          failures.record(photo.photoUrl);
          r.failed++;
          continue;
        }
        if (res.status === 200 && res.body.length > 0 && !notAnImage(res.contentType)) {
          try {
            batch.push({ photo, jpeg: await opts.prepareImage(res.body) });
          } catch {
            failures.record(photo.photoUrl); // downloaded, but no image
            r.failed++;
          }
          failuresInARow = 0;
          continue;
        }
        if (gone(res.status) || res.status === 200) {
          failures.record(photo.photoUrl);
          failuresInARow = 0;
        } else {
          failuresInARow++;
          lastFailure = `HTTP ${res.status}`;
        }
      } catch (err) {
        failuresInARow++;
        lastFailure = err instanceof Error ? err.message : String(err);
      }
      r.failed++;
      if (failuresInARow >= MAX_FAILURES_IN_A_ROW) return null;
    }
    return batch;
  };

  /** One Codex call over `items`; the lines that parsed, or a stop. */
  const call = async (
    items: { photo: TagPhoto; jpeg: Buffer }[],
  ): Promise<
    { tags: PhotoTag[]; bad: number; model: string | null; limits: Limits | null } | { stop: TagStop; why: string }
  > => {
    const { root, dir } = await batchDir();
    try {
      const images: string[] = [];
      for (const [i, it] of items.entries()) {
        const file = join(dir, `${i + 1}.jpg`);
        await writeFile(file, it.jpeg);
        images.push(file);
      }
      const res = await codex(dir, images, tagPrompt(items.length));
      r.tokens += res.tokens ?? 0;
      if (res.limits) reading.latest = res.limits;
      const stop = codexStop(res);
      if (stop) return stop;
      const { ok, bad } = parseTagLines(res.lastMessage, items.length);
      return { tags: ok, bad, model: res.model ?? null, limits: res.limits ?? null };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };

  const store = async (items: { photo: TagPhoto }[], tags: PhotoTag[], model: string | null) => {
    const rows: PhotoTagRow[] = tags.map((t) => ({
      photoUrl: items[t.image - 1]!.photo.photoUrl,
      room: t.room,
      tags: t.tags,
      caption: t.caption,
      model: model ? `codex:${model}` : "codex",
      ownerUserId: items[t.image - 1]!.photo.ownerUserId,
    }));
    await repo.upsertPhotoTags(rows);
    r.tagged += rows.length;
  };

  for (;;) {
    if (r.batches >= maxBatches) {
      r.stoppedBecause = next < queue.length ? "max_batches" : "done";
      break;
    }
    if (clock() >= deadlineAt) {
      r.stoppedBecause = "deadline";
      break;
    }
    const items = await fillBatch();
    if (items === null) {
      r.stoppedBecause = "blocked_by_host";
      r.skipped = `photo downloads blocked: ${MAX_FAILURES_IN_A_ROW} failed in a row (last: ${lastFailure})`;
      break;
    }
    if (items.length === 0) {
      r.stoppedBecause = "done";
      break;
    }
    r.batches++;
    reading.latest = null;
    const first = await call(items);
    if ("stop" in first) {
      r.stoppedBecause = first.stop;
      r.skipped = first.why;
      break;
    }
    await store(items, first.tags, first.model);
    const got = new Set(first.tags.map((t) => t.image));
    const missing = items.filter((_, i) => !got.has(i + 1));
    if (missing.length > 0) {
      // Retry once for the images without a valid line; whatever is still missing waits.
      r.malformed++;
      log(`batch ${r.batches}: ${first.bad} malformed line(s), ${missing.length} image(s) retried`);
      const retry = await call(missing);
      if ("stop" in retry) {
        r.stoppedBecause = retry.stop;
        r.skipped = retry.why;
        r.unparsed += missing.length;
        break;
      }
      await store(missing, retry.tags, retry.model);
      r.unparsed += missing.length - retry.tags.length;
    }
    // The batch's own reading (the retry's when there was one), never another session's.
    const now = latestReading();
    // The first own reading is the baseline: the most the caps can overshoot is that batch.
    start ??= now;
    r.limits = { start, end: now ?? r.limits.end, before };
    log(
      `batch ${r.batches}: tagged ${r.tagged} so far; usage ${
        now ? `primary ${now.primary}% weekly ${now.secondary}%` : `unknown (tokens ${r.tokens})`
      }`,
    );
    const decision = capDecision(start, now, r.tokens, opts.budget);
    if (decision !== "continue") {
      r.stoppedBecause = decision;
      break;
    }
  }
  return r;
}

const pct = (l: Limits | null, k: keyof Limits) => (l ? `${l[k]}%` : "?");

export function formatTag(r: TagResult): string {
  const rows: [string, number | string][] = [
    ["tagged", r.tagged],
    ["batches", r.batches],
    ["failed", r.failed],
    ["skipped", r.skippedPhotos],
    ["malformed", r.malformed],
    ["unparsed", r.unparsed],
    ["tokens", r.tokens],
    ["stopped", r.stoppedBecause],
  ];
  const width = Math.max(...rows.map(([k]) => k.length)) + 2;
  const { start, end } = r.limits;
  return [
    ...rows.map(([k, v]) => `${k.padEnd(width)}${v}`),
    `${"usage".padEnd(width)}primary ${pct(start, "primary")} -> ${pct(end, "primary")}, weekly ${pct(start, "secondary")} -> ${pct(end, "secondary")}`,
    ...(r.skipped ? ["", `skipped: ${r.skipped}`] : []),
  ].join("\n");
}

const TAG_USAGE = "Usage: listings tag-photos [--max-batches <n>] [--deadline-minutes <n>]";

/** `listings tag-photos [--max-batches N] [--deadline-minutes N]`. */
export function parseTagArgs(argv: readonly string[]): { maxBatches: number; deadlineMinutes: number } {
  const args = argv.filter((a) => a !== "--");
  let maxBatches = Infinity;
  let deadlineMinutes = TAG_DEADLINE_MINUTES;
  const fail = (msg: string): never => {
    throw new Error(`${msg}\n${TAG_USAGE}`);
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a !== "--max-batches" && a !== "--deadline-minutes") fail(`Unknown argument ${a}`);
    const v = Number(args[++i] ?? NaN);
    if (a === "--max-batches") {
      if (!Number.isInteger(v) || v <= 0) fail("--max-batches needs a positive whole number");
      maxBatches = v;
    } else {
      if (!Number.isFinite(v) || v <= 0) fail("--deadline-minutes needs a positive number");
      deadlineMinutes = v;
    }
  }
  return { maxBatches, deadlineMinutes };
}
