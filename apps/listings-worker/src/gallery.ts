import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ListingSource } from "@house/contracts";
import { z } from "zod";
import type { IngestContext } from "./ingest";
import { photoUrlAllowed } from "./photoUrls";
import type { GalleryPosting, ListingRepository } from "./repository";

/**
 * Full photo galleries for Zillow and Apartments.com listings (AGE-58). After the search
 * pages, the Chrome run opens the detail page of each listing the plan names, runs one
 * fixed read-only snippet (scripts/chrome-snippets/gallery-photos.js; the URL guard lets
 * the JavaScript tool run nothing else) and writes `<source>-gallery-<date>.json`:
 * `[{ url, photos }]`. `ingest <file> --source <src> --gallery` merges those photos into
 * the postings at each URL. It never removes a photo, writes no scrape run and never marks
 * anything stale.
 */

/** Detail pages per source per run, newest postings first, unless GALLERY_CAP_PER_SOURCE says otherwise. */
export const GALLERY_CAP_PER_SOURCE = 150;
/** Photos a posting may hold after a gallery merge (photos it already had are never dropped). */
export const GALLERY_PHOTO_CAP = 40;
export const GALLERY_SOURCES = ["zillow", "apartments_com"] as const;
export type GallerySource = (typeof GALLERY_SOURCES)[number];

/** The snippet the plan hands the Chrome run, byte for byte what the URL guard allows. */
export const GALLERY_SNIPPET_FILE = fileURLToPath(
  new URL("../scripts/chrome-snippets/gallery-photos.js", import.meta.url),
);

/** The snippet as the plan carries it: the file without its final newline (the guard allows both). */
export function readGallerySnippet(file = GALLERY_SNIPPET_FILE): string {
  return readFileSync(file, "utf8").replace(/\n$/, "");
}

/** GALLERY_CAP_PER_SOURCE: a whole number >= 0 (0 turns galleries off); unset or empty: 150. */
export function galleryCapFromEnv(env: Record<string, string | undefined>): number {
  const raw = env.GALLERY_CAP_PER_SOURCE?.trim();
  if (!raw) return GALLERY_CAP_PER_SOURCE;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n))
    throw new Error(`GALLERY_CAP_PER_SOURCE must be a whole number >= 0, not ${JSON.stringify(raw)}`);
  return n;
}

/** The pages the Chrome URL guard lets the run open: https://(www.)zillow.com and (www.)apartments.com. */
const PAGE_HOSTS = new Set(["zillow.com", "www.zillow.com", "apartments.com", "www.apartments.com"]);
export function galleryPageAllowed(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return u.protocol === "https:" && !u.username && !u.password && !u.port && PAGE_HOSTS.has(u.hostname);
}

/** The plan's `gallery`: the snippet to run and, per source, the detail pages to open in order. */
export type GalleryPlan = {
  capPerSource: number;
  snippet: string;
  sources: Record<GallerySource, string[]>;
};

/**
 * Detail pages whose postings have no photos yet, newest first, each URL once (a building's
 * floorplans share one), at most `cap` per source. A page read once is not listed again:
 * its postings then have photos, or it was marked as having none.
 */
export async function galleryPlan(
  repo: Pick<ListingRepository, "galleryTargets">,
  opts: { cap: number; snippet: string },
): Promise<GalleryPlan> {
  const sources = {} as Record<GallerySource, string[]>;
  for (const source of GALLERY_SOURCES)
    sources[source] =
      opts.cap > 0 ? await repo.galleryTargets({ source, limit: opts.cap, allow: galleryPageAllowed }) : [];
  return { capPerSource: opts.cap, snippet: opts.snippet, sources };
}

const GalleryEntrySchema = z.object({
  url: z.string().min(1).max(2048),
  photos: z.array(z.string().max(2048)).max(200),
});
export type GalleryEntry = z.infer<typeof GalleryEntrySchema>;

/**
 * Read a gallery file: a JSON array of `{ url, photos }`. The skill appends one line per
 * page, so if the array is broken (a bad append, a crash mid-write) each line holding one
 * object is read on its own. Invalid elements are counted, never fatal.
 */
export function parseGalleryFile(text: string): { entries: GalleryEntry[]; parseFailures: number } {
  let items: unknown[] | null = null;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // read line by line below
  }
  if (json !== undefined && !Array.isArray(json))
    throw new Error("not a gallery file: expected a JSON array of { url, photos }");
  if (Array.isArray(json)) items = json;
  let parseFailures = 0;
  if (items === null) {
    items = [];
    for (const line of text.split("\n")) {
      const l = line.trim().replace(/,$/, "");
      if (l === "" || l === "[" || l === "]" || l === ",") continue;
      try {
        items.push(JSON.parse(l));
      } catch {
        parseFailures++;
      }
    }
    if (items.length === 0) throw new Error("not a gallery file: expected a JSON array of { url, photos }");
  }
  const entries: GalleryEntry[] = [];
  for (const item of items) {
    const parsed = GalleryEntrySchema.safeParse(item);
    if (parsed.success) entries.push(parsed.data);
    else parseFailures++;
  }
  return { entries, parseFailures };
}

/** Zillow serves each photo in several sizes, `/fp/<hash>-<size>.<ext>`: one photo, one key. */
function photoKey(url: string): string {
  const z = /^https:\/\/photos\.zillowstatic\.com\/fp\/([^-/]+)-/.exec(url);
  return z ? `zillow:${z[1]}` : url;
}

/**
 * The posting's photos after a gallery: every photo it had, first and unchanged, then the
 * gallery's new ones (another size of a stored Zillow photo is the same photo) until it
 * holds GALLERY_PHOTO_CAP. Photos off the source's image host are refused (`rejected`).
 */
export function mergeGalleryPhotos(
  source: ListingSource,
  existing: string[],
  found: string[],
): { photos: string[]; added: number; rejected: string[] } {
  const rejected = found.filter((p) => !photoUrlAllowed(source, p) || !/^https:/.test(p));
  const photos = [...existing];
  const seen = new Set(existing.map(photoKey));
  for (const p of found) {
    if (photos.length >= GALLERY_PHOTO_CAP) break;
    if (rejected.includes(p) || seen.has(photoKey(p))) continue;
    seen.add(photoKey(p));
    photos.push(p);
  }
  return { photos, added: photos.length - existing.length, rejected };
}

export type GalleryCounts = {
  /** Valid entries (pages) in the file. */
  entries: number;
  /** Entries whose URL no stored posting of this source has. */
  unknownUrls: number;
  /** Entries whose URL is not a page the run may open (never trusted). */
  refusedPages: number;
  /** Entries whose page showed no allowed photo. */
  empty: number;
  /** Postings of empty pages marked as checked (`details_checked_at`), so no later plan lists them. */
  markedNoPhotos: number;
  postingsUpdated: number;
  photosAdded: number;
  /** Units that got their lead photo from a gallery. */
  unitsFilled: number;
  /** Photo URLs refused for their host. */
  rejectedPhotos: number;
  parseFailures: number;
};
export type GalleryResult = { counts: GalleryCounts; stopped?: string };

export const emptyGalleryCounts = (): GalleryCounts => ({
  entries: 0,
  unknownUrls: 0,
  refusedPages: 0,
  empty: 0,
  markedNoPhotos: 0,
  postingsUpdated: 0,
  photosAdded: 0,
  unitsFilled: 0,
  rejectedPhotos: 0,
  parseFailures: 0,
});

/**
 * Merge a gallery file's photos into the postings at each URL. A posting that had no
 * photos also gets its first photo's hash, and a unit with no lead photo gets that photo
 * (never overwriting). Pages with no photos are marked checked only when some other page
 * in the file had photos: a file where every page came back empty more likely means the
 * snippet stopped working than that no listing has photos, so those are retried.
 */
export async function ingestGallery(
  deps: { repo: ListingRepository; hashPhoto: IngestContext["hashPhoto"]; clock?: () => number },
  source: ListingSource,
  parsed: { entries: GalleryEntry[]; parseFailures: number },
  opts: { deadlineAt?: number } = {},
): Promise<GalleryResult> {
  const clock = deps.clock ?? Date.now;
  const counts = { ...emptyGalleryCounts(), entries: parsed.entries.length, parseFailures: parsed.parseFailures };
  const empties: GalleryPosting[] = [];
  let anyPhotos = false;
  for (const entry of parsed.entries) {
    if (opts.deadlineAt !== undefined && clock() >= opts.deadlineAt)
      return { counts, stopped: "deadline exceeded" };
    if (!galleryPageAllowed(entry.url)) {
      counts.refusedPages++;
      continue;
    }
    const postings = await deps.repo.postingsAtUrl(source, entry.url);
    if (postings.length === 0) {
      counts.unknownUrls++;
      continue;
    }
    const allowed = mergeGalleryPhotos(source, [], entry.photos);
    counts.rejectedPhotos += allowed.rejected.length;
    if (allowed.photos.length === 0) {
      counts.empty++;
      empties.push(...postings.filter((p) => p.photos.length === 0));
      continue;
    }
    anyPhotos = true;
    // One hash per page: its postings share the first photo when they had none.
    let hash: bigint | null | undefined;
    const firstHash = async () => (hash ??= await deps.hashPhoto(allowed.photos[0]!));
    for (const posting of postings) {
      const merged = mergeGalleryPhotos(source, posting.photos, allowed.photos);
      if (merged.added === 0) continue;
      await deps.repo.setPostingPhotos(posting.id, merged.photos);
      counts.postingsUpdated++;
      counts.photosAdded += merged.added;
      if (posting.photos.length > 0) continue;
      const photoHash = await firstHash();
      if (photoHash !== null) await deps.repo.fillPostingFacts(posting.id, { photoHash }, "gallery");
      if (posting.unitNeedsPhoto) {
        const filled = await deps.repo.fillUnit(posting.unitId, { primaryPhoto: merged.photos[0]!, photoHash });
        if (filled.includes("primary_photo")) counts.unitsFilled++;
      }
    }
  }
  if (anyPhotos)
    for (const p of empties) {
      await deps.repo.markDetailsChecked(p, "no_photos");
      counts.markedNoPhotos++;
    }
  return { counts };
}

export function formatGallery(r: GalleryResult): string {
  const c = r.counts;
  const rows: [string, number][] = [
    ["entries", c.entries],
    ["postings_updated", c.postingsUpdated],
    ["photos_added", c.photosAdded],
    ["units_filled", c.unitsFilled],
    ["empty", c.empty],
    ["marked_no_photos", c.markedNoPhotos],
    ["unknown_urls", c.unknownUrls],
    ["refused_pages", c.refusedPages],
    ["rejected_photos", c.rejectedPhotos],
    ["parse_failures", c.parseFailures],
  ];
  const lines = rows.map(([k, v]) => `${k.padEnd(17)} ${v}`);
  return [...lines, ...(r.stopped ? [`stopped: ${r.stopped}`] : [])].join("\n");
}
