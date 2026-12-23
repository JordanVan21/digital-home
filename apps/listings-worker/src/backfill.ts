import type { ListingSource, RawListing } from "@house/contracts";
import { normalizeRaw, structuredFacts } from "@house/listings";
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
  /** `--recheck-counts` only: postings whose (or whose unit's) beds/baths were corrected (AGE-26). */
  corrected?: number;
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
    /** Read the pages of postings with no sourced beds (photos or not), not only those without photos (AGE-24). */
    missingFacts?: boolean;
    /** Re-read the pages of postings whose beds/baths may be wrong and correct them (AGE-26). */
    recheckCounts?: boolean;
    deadlineMinutes?: number;
  },
): Promise<BackfillResult> {
  const clock = deps.clock ?? Date.now;
  const deadlineAt =
    opts.deadlineMinutes === undefined
      ? Infinity
      : clock() + opts.deadlineMinutes * 60_000;
  const counts: BackfillCounts = {
    ...emptyBackfillCounts(),
    ...(opts.recheckCounts ? { corrected: 0 } : {}),
  };
  // Both modes read a page for its facts, photos or not, and mark it read either way.
  const factsMode = opts.missingFacts || opts.recheckCounts;
  const markRead = (p: PostingWithoutPhotos) =>
    opts.recheckCounts
      ? deps.repo.markCountsChecked(p)
      : opts.missingFacts
        ? deps.repo.markFactsChecked(p)
        : Promise.resolve();
  const postings = await deps.repo.postingsWithoutPhotos({
    limit: opts.limit,
    ...(opts.source ? { source: opts.source } : {}),
    ...(opts.unitsSince ? { unitsSince: opts.unitsSince } : {}),
    ...(opts.recheckCounts
      ? { recheckCounts: true }
      : opts.missingFacts
        ? { missingFacts: true }
        : {}),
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
        await markRead(posting);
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
    } else if (!factsMode) {
      await deps.repo.markDetailsChecked(posting, "no_photos");
      counts.noPhotos++;
    }
    if (opts.recheckCounts && (await correctCounts(deps, posting, detail)))
      counts.corrected!++;
    if ((await fillUnit(deps, posting, detail)).length > 0)
      counts.unitsFilled++;
    await markRead(posting);
  }
  return { counts };
}

/**
 * The unit's beds/baths given what one of its ads says exactly (AGE-26), or null where it
 * stays: unknown beds/baths take the ad's; a whole number of baths that is the ad's half
 * bath rounded up (JSON-LD's 2 for "1.5Ba") becomes the half. Any other difference is left:
 * another ad of the unit may say it.
 */
export function correctedUnitCounts(
  unit: { beds: number | null; baths: number | null },
  exact: { beds: number | null; baths: number | null },
): { beds: number | null; baths: number | null } {
  const beds = exact.beds !== null && unit.beds === null ? exact.beds : null;
  const roundedUp =
    exact.baths !== null &&
    unit.baths !== null &&
    !Number.isInteger(exact.baths) &&
    unit.baths === Math.ceil(exact.baths);
  const baths =
    exact.baths !== null && (unit.baths === null || roundedUp) ? exact.baths : null;
  return { beds, baths };
}

/** Correct the posting's beds/baths to its page's, and its unit's where `correctedUnitCounts` says. */
async function correctCounts(
  deps: BackfillDeps,
  posting: PostingWithoutPhotos,
  detail: RawListing,
): Promise<boolean> {
  let n;
  try {
    n = normalizeRaw(detail);
  } catch {
    return false;
  }
  const own = structuredFacts(n); // title-derived counts are not the ad's own facts
  const exact = { beds: own.beds, baths: own.baths };
  const cols = await deps.repo.correctPostingCounts(posting.id, exact, "detail");
  const unit = await deps.repo.unitById(posting.unitId);
  const fix = unit ? correctedUnitCounts(unit, exact) : { beds: null, baths: null };
  if (fix.beds !== null || fix.baths !== null)
    await deps.repo.setUnitCounts(posting.unitId, fix);
  return cols.length > 0 || fix.beds !== null || fix.baths !== null;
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
  // Only structured facts: beds/baths read from the title stay out (AGE-24).
  await deps.repo.fillPostingFacts(
    posting.id,
    { ...structuredFacts(n), photoHash: postingHash },
    "detail",
  );
  return deps.repo.fillUnit(posting.unitId, {
    city: n.city,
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
    ...(r.counts.corrected === undefined
      ? []
      : ([["corrected", r.counts.corrected]] as [string, number][])),
  ];
  const width = Math.max(...rows.map(([k]) => k.length)) + 2;
  const lines = rows.map(([k, v]) => `${k.padEnd(width)}${v}`);
  return [
    ...lines,
    ...(r.stopped ? ["", `stopped early: ${r.stopped}`] : []),
  ].join("\n");
}
