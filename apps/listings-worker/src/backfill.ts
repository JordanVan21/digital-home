import type { ListingSource, RawListing } from "@house/contracts";
import { normalizeRaw } from "@house/listings";
import type { IngestContext } from "./ingest";
import type { ListingRepository, PostingWithoutPhotos } from "./repository";
import { DetailError, type SourceAdapter } from "./sources/types";

export type BackfillCounts = {
  /** Postings without photos that this pass picked up. */
  selected: number;
  /** Detail pages read. */
  fetched: number;
  /** Postings that got photos. */
  updated: number;
  /** Pages read that show no photos (marked, so later passes skip them). */
  noPhotos: number;
  /** Posts the source says are gone (404/410): left as they are, marked. */
  gone: number;
  /** Fetches that failed for another reason (left unmarked, retried next pass). */
  failed: number;
  /** Units that had at least one missing field filled. */
  unitsFilled: number;
};

export type BackfillResult = { counts: BackfillCounts; stopped?: string };

export type BackfillDeps = {
  repo: ListingRepository;
  adapters: SourceAdapter[];
  hashPhoto: IngestContext["hashPhoto"];
  clock?: () => number;
};

/** This many failures in a row look like a block: stop rather than keep knocking. */
const MAX_FAILURES_IN_A_ROW = 3;

export const emptyBackfillCounts = (): BackfillCounts => ({
  selected: 0,
  fetched: 0,
  updated: 0,
  noPhotos: 0,
  gone: 0,
  failed: 0,
  unitsFilled: 0,
});

/**
 * Re-read the detail pages of stored postings that have no photos (AGE-21: later
 * search-page sightings used to wipe them), oldest first, at the adapter's polite
 * pace. Photos found are stored on the posting, together with the ad's own facts (beds,
 * baths, size, street, unit, pin, first photo's hash); sqft, street, postal, location and
 * the primary photo (with its hash) fill the unit's missing fields, never overwrite.
 * Pages with no photos and gone posts are marked so a rerun skips them; other
 * failures are left for the next pass. Safe to rerun and to interrupt.
 */
export async function backfillDetails(
  deps: BackfillDeps,
  opts: {
    limit: number;
    source?: ListingSource;
    unitsSince?: Date;
    deadlineMinutes?: number;
  },
): Promise<BackfillResult> {
  const clock = deps.clock ?? Date.now;
  const deadlineAt =
    opts.deadlineMinutes === undefined
      ? Infinity
      : clock() + opts.deadlineMinutes * 60_000;
  const counts = emptyBackfillCounts();
  const postings = await deps.repo.postingsWithoutPhotos({
    limit: opts.limit,
    ...(opts.source ? { source: opts.source } : {}),
    ...(opts.unitsSince ? { unitsSince: opts.unitsSince } : {}),
  });
  counts.selected = postings.length;

  let failuresInARow = 0;
  for (const posting of postings) {
    if (clock() >= deadlineAt)
      return {
        counts,
        stopped: `deadline exceeded after ${opts.deadlineMinutes} min`,
      };
    const adapter = deps.adapters.find(
      (a) => a.source === posting.source && a.detail,
    );
    if (!adapter) {
      counts.failed++;
      continue;
    }

    let detail: RawListing;
    try {
      detail = await adapter.detail!(baseListing(posting));
    } catch (err) {
      if (err instanceof DetailError && err.gone) {
        await deps.repo.markDetailsChecked(posting, "gone");
        counts.gone++;
        failuresInARow = 0;
        continue;
      }
      counts.failed++;
      if (++failuresInARow >= MAX_FAILURES_IN_A_ROW)
        return {
          counts,
          stopped: `${MAX_FAILURES_IN_A_ROW} failures in a row (last: ${err instanceof Error ? err.message : String(err)})`,
        };
      continue;
    }
    failuresInARow = 0;
    counts.fetched++;

    if (detail.photos.length > 0) {
      await deps.repo.setPostingPhotos(posting.id, detail.photos);
      counts.updated++;
    } else {
      await deps.repo.markDetailsChecked(posting, "no_photos");
      counts.noPhotos++;
    }
    if ((await fillUnit(deps, posting, detail)).length > 0)
      counts.unitsFilled++;
  }
  return { counts };
}

/** The stored posting as the listing a detail fetch starts from. */
function baseListing(p: PostingWithoutPhotos): RawListing {
  return {
    source: p.source,
    sourceListingId: p.sourceListingId,
    url: p.url,
    title: p.title,
    photos: [],
    raw: p.raw,
  };
}

/**
 * What a detail page says goes to the posting itself (its own facts, AGE-24) and fills
 * the unit's missing fields. Returns the unit columns filled.
 */
async function fillUnit(
  deps: BackfillDeps,
  posting: PostingWithoutPhotos,
  detail: RawListing,
): Promise<string[]> {
  let n;
  try {
    n = normalizeRaw(detail);
  } catch {
    return [];
  }
  const primaryPhoto = posting.unitNeedsPhoto ? (n.photos[0] ?? null) : null;
  // Hashed only alongside a primary photo this pass sets, so hash and photo agree.
  const photoHash = primaryPhoto ? await deps.hashPhoto(primaryPhoto) : null;
  const first = n.photos[0] ?? null;
  const postingHash = first && first === primaryPhoto ? photoHash : first ? await deps.hashPhoto(first) : null;
  await deps.repo.fillPostingFacts(posting.id, {
    beds: n.beds,
    baths: n.baths,
    sqft: n.sqft,
    street: n.street,
    unit: n.unit,
    lat: n.location?.lat ?? null,
    lon: n.location?.lon ?? null,
    photoHash: postingHash,
  });
  return deps.repo.fillUnit(posting.unitId, {
    beds: n.beds,
    baths: n.baths,
    sqft: n.sqft,
    street: n.street,
    unit: n.unit,
    postal: n.postal,
    lat: n.location?.lat ?? null,
    lon: n.location?.lon ?? null,
    primaryPhoto,
    photoHash,
  });
}

export function formatBackfill(r: BackfillResult): string {
  const rows: [string, number][] = [
    ["selected", r.counts.selected],
    ["fetched", r.counts.fetched],
    ["updated", r.counts.updated],
    ["no_photos", r.counts.noPhotos],
    ["gone", r.counts.gone],
    ["failed", r.counts.failed],
    ["units_filled", r.counts.unitsFilled],
  ];
  const width = Math.max(...rows.map(([k]) => k.length)) + 2;
  const lines = rows.map(([k, v]) => `${k.padEnd(width)}${v}`);
  return [
    ...lines,
    ...(r.stopped ? ["", `stopped early: ${r.stopped}`] : []),
  ].join("\n");
}
