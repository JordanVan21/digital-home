/**
 * The embedding job (vibe search, AGE-50): for each unit, embed its photos (at most 8,
 * deduped, newest posting first) and its ad text with the pinned model, skipping what is
 * already stored. Photos are downloaded politely (per-host spacing, honest User-Agent).
 * Safe to rerun and to interrupt: every unit's vectors are written as soon as they exist.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { chunkUnitText, selectUnitPhotos, unitText } from "@house/listings";
import { politeFetchBytes } from "./http";
import type { EmbedUnit, ListingRepository, PhotoEmbeddingRow } from "./repository";

export interface EmbedModel {
  /** Stored as each row's `model`. */
  id: string;
  embedImages(images: Buffer[]): Promise<Float32Array[]>;
  embedTexts(texts: string[]): Promise<Float32Array[]>;
}

export type EmbedRepo = Pick<
  ListingRepository,
  "unitsNeedingEmbeddings" | "upsertPhotoEmbeddings" | "upsertTextEmbedding" | "prunePhotoEmbeddings"
>;

/** Photos that failed for good (gone, or not an image) and are not retried for a while. */
export interface FailureMemory {
  skip(url: string): boolean;
  record(url: string): void;
}

export type EmbedCounts = {
  /** Units that had anything written or removed. */
  units: number;
  /** Photo vectors written. */
  photos: number;
  /** Photos that could not be downloaded or decoded. */
  failed: number;
  /** Text vectors written. */
  texts: number;
  /** Photo vectors removed because the photo is no longer among the unit's 8. */
  pruned: number;
  /** Photos left out because they failed for good recently. */
  skipped: number;
  /** Units that still need work after this run (beyond `limit`, or after a stop). */
  remaining: number;
  stopped?: string;
};

export type EmbedOptions = {
  /** Most units to work on in this run. */
  limit: number;
  fetchPhoto?: (url: string) => Promise<{ status: number; body: Buffer }>;
  failures?: FailureMemory;
  deadlineMinutes?: number;
  clock?: () => number;
};

/**
 * How text vectors are made, stored as the text row's `model` (`<model id>@chunked-v1`):
 * the normalized mean of `chunkUnitText` chunk vectors. A row with any other marker
 * (the plain model id: one 64-token vector, before chunking) is re-embedded.
 */
export const TEXT_EMBED_VERSION = "chunked-v1";
export const textModelId = (modelId: string) => `${modelId}@${TEXT_EMBED_VERSION}`;

/** The normalized mean of unit vectors (null for none). */
function meanVector(vs: Float32Array[]): Float32Array | null {
  if (vs.length === 0) return null;
  const out = new Float32Array(vs[0]!.length);
  for (const v of vs) for (let i = 0; i < out.length; i++) out[i]! += v[i]!;
  const n = Math.hypot(...out) || 1;
  for (let i = 0; i < out.length; i++) out[i]! /= n;
  return out;
}

/** What decides whether a unit's text vector is current (the full text, not the chunks). */
export const textSourceHash = (text: string): string => createHash("sha256").update(text).digest("hex");

/** Downloads failing this many times in a row (not as gone) look like a block: stop. */
const MAX_FAILURES_IN_A_ROW = 5;

/** A gone photo, or a resource that is not one: retrying tomorrow will not help. */
const permanent = (status: number) => status === 404 || status === 410 || status === 403;

type Plan = {
  unit: EmbedUnit;
  missing: { url: string; postingId: string }[];
  keep: string[];
  prune: boolean;
  text: string;
  textHash: string;
  textChanged: boolean;
};

function plan(unit: EmbedUnit, failures: FailureMemory, counts: EmbedCounts): Plan {
  const embedded = new Set(unit.embeddedPhotos);
  // A photo that failed for good is left out, so the next one takes its place.
  const postings = unit.postings.map((p) => ({
    ...p,
    photos: p.photos.filter((u) => {
      if (embedded.has(u) || !failures.skip(u)) return true;
      counts.skipped++;
      return false;
    }),
  }));
  const keep = selectUnitPhotos(postings);
  // The newest posting that shows a photo owns its row.
  const owner = new Map<string, string>();
  for (const p of [...postings].sort((a, b) => Date.parse(a.lastSeenAt) - Date.parse(b.lastSeenAt)))
    for (const u of p.photos) owner.set(u, p.id);
  const text = unitText(unit.postings);
  const textHash = textSourceHash(text);
  return {
    unit,
    missing: keep.filter((u) => !embedded.has(u)).map((url) => ({ url, postingId: owner.get(url)! })),
    keep,
    prune: unit.ownPhotos.some((u) => !keep.includes(u)),
    text,
    textHash,
    textChanged: text !== "" && textHash !== unit.textHash,
  };
}

const needsWork = (p: Plan) => p.missing.length > 0 || p.prune || p.textChanged;

/** Embed `images`; when the batch fails, each image alone, so one bad photo fails only itself. */
async function embedEach(model: EmbedModel, images: Buffer[]): Promise<(Float32Array | null)[]> {
  if (images.length === 0) return [];
  try {
    const out = await model.embedImages(images);
    if (out.length === images.length) return out;
  } catch {
    // fall through to one at a time
  }
  const out: (Float32Array | null)[] = [];
  for (const img of images) {
    try {
      out.push((await model.embedImages([img]))[0] ?? null);
    } catch {
      out.push(null);
    }
  }
  return out;
}

export async function runEmbedJob(repo: EmbedRepo, model: EmbedModel, opts: EmbedOptions): Promise<EmbedCounts> {
  const clock = opts.clock ?? Date.now;
  const deadlineAt = opts.deadlineMinutes === undefined ? Infinity : clock() + opts.deadlineMinutes * 60_000;
  const fetchPhoto = opts.fetchPhoto ?? ((url: string) => politeFetchBytes(url));
  const failures = opts.failures ?? { skip: () => false, record: () => {} };
  const counts: EmbedCounts = { units: 0, photos: 0, failed: 0, texts: 0, pruned: 0, skipped: 0, remaining: 0 };

  const textModel = textModelId(model.id);
  const plans = (await repo.unitsNeedingEmbeddings({ model: model.id, textModel }))
    .map((u) => plan(u, failures, counts))
    .filter(needsWork);
  // Units never embedded first: one whose photos keep failing must not starve new ones.
  const queue = [...plans.filter((p) => p.unit.textHash === null), ...plans.filter((p) => p.unit.textHash !== null)];
  const work = queue.slice(0, opts.limit);
  counts.remaining = queue.length;

  let failuresInARow = 0;
  let lastFailure = "";
  // A photo another unit of this run already stored (rows are keyed by URL).
  const storedThisRun = new Set<string>();
  for (const p of work) {
    if (clock() >= deadlineAt) {
      counts.stopped = `deadline exceeded after ${opts.deadlineMinutes} min`;
      break;
    }
    const unitId = p.unit.unitId;
    const fetched: { url: string; postingId: string; body: Buffer }[] = [];
    for (const m of p.missing) {
      if (failuresInARow >= MAX_FAILURES_IN_A_ROW) break;
      if (storedThisRun.has(m.url)) continue;
      try {
        const res = await fetchPhoto(m.url);
        if (res.status === 200 && res.body.length > 0) {
          fetched.push({ ...m, body: res.body });
          failuresInARow = 0;
          continue;
        }
        if (permanent(res.status)) {
          failures.record(m.url);
          failuresInARow = 0;
        } else {
          failuresInARow++;
          lastFailure = `HTTP ${res.status}`;
        }
      } catch (err) {
        // a network error: counted, retried by the next run
        failuresInARow++;
        lastFailure = err instanceof Error ? err.message : String(err);
      }
      counts.failed++;
    }
    const vectors = await embedEach(
      model,
      fetched.map((f) => f.body),
    );
    const rows: PhotoEmbeddingRow[] = [];
    fetched.forEach((f, i) => {
      const embedding = vectors[i];
      if (!embedding) {
        failures.record(f.url);
        counts.failed++;
        return;
      }
      rows.push({ photoUrl: f.url, postingId: f.postingId, unitId, embedding, model: model.id });
    });
    await repo.upsertPhotoEmbeddings(rows);
    for (const r of rows) storedThisRun.add(r.photoUrl);
    counts.photos += rows.length;
    if (p.prune) counts.pruned += await repo.prunePhotoEmbeddings(unitId, p.keep);
    if (p.textChanged) {
      // One batch: SigLIP reads 64 tokens, so each chunk is about 40 words.
      const embedding = meanVector(await model.embedTexts(chunkUnitText(p.text)));
      if (embedding) {
        await repo.upsertTextEmbedding({ unitId, embedding, model: textModel, sourceHash: p.textHash });
        counts.texts++;
      }
    }
    counts.units++;
    counts.remaining--;
    if (failuresInARow >= MAX_FAILURES_IN_A_ROW) {
      counts.stopped = `${MAX_FAILURES_IN_A_ROW} photo downloads failed in a row (last: ${lastFailure})`;
      break;
    }
  }
  return counts;
}

/**
 * Failure memory kept in a small JSON file (url -> when it failed). A photo that failed
 * for good is skipped for `days`, then tried once more. Unreadable file: start empty.
 */
export async function createFileFailureMemory(
  path: string,
  opts: { days?: number; now?: () => number } = {},
): Promise<FailureMemory & { save(): Promise<void>; size(): number }> {
  const now = opts.now ?? Date.now;
  const ttl = (opts.days ?? 30) * 86_400_000;
  let entries: Record<string, string> = {};
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      entries = Object.fromEntries(
        Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === "string"),
      );
  } catch {
    entries = {};
  }
  const fresh = (url: string) => {
    const at = Date.parse(entries[url] ?? "");
    return Number.isFinite(at) && now() - at < ttl;
  };
  return {
    skip: fresh,
    record(url) {
      entries[url] = new Date(now()).toISOString();
    },
    size: () => Object.keys(entries).filter(fresh).length,
    async save() {
      const kept = Object.fromEntries(Object.entries(entries).filter(([u]) => fresh(u)));
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, JSON.stringify(kept, null, 1));
    },
  };
}

export function formatEmbed(c: EmbedCounts): string {
  const rows: [string, number][] = [
    ["units", c.units],
    ["photos", c.photos],
    ["texts", c.texts],
    ["failed", c.failed],
    ["skipped", c.skipped],
    ["pruned", c.pruned],
    ["remaining", c.remaining],
  ];
  const width = Math.max(...rows.map(([k]) => k.length)) + 2;
  return [...rows.map(([k, v]) => `${k.padEnd(width)}${v}`), ...(c.stopped ? ["", `stopped early: ${c.stopped}`] : [])].join(
    "\n",
  );
}

/** Wall-clock budget of one run unless `--deadline-minutes` says otherwise. */
export const EMBED_DEADLINE_MINUTES = 300;
const EMBED_USAGE = "Usage: listings embed [--limit <units>] [--deadline-minutes <n>]";

/** `listings embed [--limit N] [--deadline-minutes N]`; without --limit, every unit that needs it. */
export function parseEmbedArgs(argv: readonly string[]): { limit: number; deadlineMinutes: number } {
  const args = argv.filter((a) => a !== "--");
  let limit = Infinity;
  let deadlineMinutes = EMBED_DEADLINE_MINUTES;
  const fail = (msg: string): never => {
    throw new Error(`${msg}\n${EMBED_USAGE}`);
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a !== "--limit" && a !== "--deadline-minutes") fail(`Unknown argument ${a}`);
    const v = Number(args[++i] ?? NaN);
    if (a === "--limit") {
      if (!Number.isInteger(v) || v <= 0) fail("--limit needs a positive whole number");
      limit = v;
    } else {
      if (!Number.isFinite(v) || v <= 0) fail("--deadline-minutes needs a positive number");
      deadlineMinutes = v;
    }
  }
  return { limit, deadlineMinutes };
}
