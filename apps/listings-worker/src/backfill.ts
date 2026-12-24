import type { ListingSource, RawListing } from "@house/contracts";
import { normalizeRaw, structuredFacts } from "@house/listings";
import type { IngestContext } from "./ingest";
import type { ListingRepository, PostingWithoutPhotos, StoredPosting } from "./repository";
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
  /** `--recheck-counts` only: units left as they were because their ads' exact counts disagree. */
  conflicts?: number;
  /** `--descriptions` only: postings that got their ad text (AGE-50). */
  described?: number;
  /** `--descriptions` only: pages read that carry no ad text (stored as "", so a rerun skips them). */
  noDescription?: number;
};

export type BackfillResult = {
  counts: BackfillCounts;
  stopped?: string;
  /**
   * `--recheck-counts` only: units whose ads exactly say a whole and a half number of
   * baths (e.g. 2 and 1.5): likely two floor plans merged into one unit. Review them
   * with `split --dry-run`.
   */
  mergeSuspects?: string[];
  /** `--descriptions --dry-run` only: what would be stored, per page read. */
  samples?: { url: string; description: string }[];
};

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
    /** Read the ad text of postings that have none, and store only that (AGE-50). */
    descriptions?: boolean;
    /** `descriptions` only: read the pages, write nothing, return what would be stored. */
    dryRun?: boolean;
    deadlineMinutes?: number;
  },
): Promise<BackfillResult> {
  if (opts.descriptions) return backfillDescriptions(deps, opts);
  const clock = deps.clock ?? Date.now;
  const deadlineAt =
    opts.deadlineMinutes === undefined
      ? Infinity
      : clock() + opts.deadlineMinutes * 60_000;
  const counts: BackfillCounts = {
    ...emptyBackfillCounts(),
    ...(opts.recheckCounts ? { corrected: 0, conflicts: 0 } : {}),
  };
  const conflictUnits = new Set<string>();
  const suspects = new Set<string>();
  const done = (stopped?: string): BackfillResult => {
    if (opts.recheckCounts) counts.conflicts = conflictUnits.size;
    return {
      counts,
      ...(stopped ? { stopped } : {}),
      ...(opts.recheckCounts ? { mergeSuspects: [...suspects] } : {}),
    };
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
      return done(`deadline exceeded after ${opts.deadlineMinutes} min`);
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
        // A gone post was not re-read: in --recheck-counts its counts stay unconfirmed
        // (gone_at alone keeps it out of later passes).
        if (!opts.recheckCounts) await markRead(posting);
        counts.gone++;
        failuresInARow = 0;
        continue;
      }
      counts.failed++;
      if (++failuresInARow >= MAX_FAILURES_IN_A_ROW)
        return done(
          `${MAX_FAILURES_IN_A_ROW} failures in a row (last: ${err instanceof Error ? err.message : String(err)})`,
        );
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
    if (opts.recheckCounts) {
      const c = await correctCounts(deps, posting, detail);
      if (c.corrected) counts.corrected!++;
      if (c.conflict) conflictUnits.add(posting.unitId);
      else conflictUnits.delete(posting.unitId);
      if (c.mergeSuspect) suspects.add(posting.unitId);
    }
    // In --recheck-counts the unit's beds/baths are settled by consensus, not filled here.
    if ((await fillUnit(deps, posting, detail, !opts.recheckCounts)).length > 0)
      counts.unitsFilled++;
    await markRead(posting);
  }
  return done();
}

/**
 * `--descriptions` (AGE-50): read the detail pages of real postings with no stored ad
 * text, oldest first, and store only the text (`""` for a page without any, so a rerun
 * skips it). Photos, facts and units are left alone. Gone posts are marked as in the
 * photo pass; other failures are retried by the next pass. `dryRun` writes nothing.
 */
async function backfillDescriptions(
  deps: BackfillDeps,
  opts: { limit: number; source?: ListingSource; unitsSince?: Date; dryRun?: boolean; deadlineMinutes?: number },
): Promise<BackfillResult> {
  const clock = deps.clock ?? Date.now;
  const deadlineAt = opts.deadlineMinutes === undefined ? Infinity : clock() + opts.deadlineMinutes * 60_000;
  const counts: BackfillCounts = { ...emptyBackfillCounts(), described: 0, noDescription: 0 };
  const samples: { url: string; description: string }[] = [];
  const done = (stopped?: string): BackfillResult => ({
    counts,
    ...(stopped ? { stopped } : {}),
    ...(opts.dryRun ? { samples } : {}),
  });
  // Only sources whose pages can be read: a Chrome card's text comes with the card.
  const readable = [...new Set(deps.adapters.filter((a) => a.detail).map((a) => a.source))];
  const sources = opts.source ? [opts.source] : readable;
  const postings: PostingWithoutPhotos[] = [];
  for (const source of sources) {
    if (postings.length >= opts.limit) break;
    postings.push(
      ...(await deps.repo.postingsWithoutPhotos({
        limit: opts.limit - postings.length,
        source,
        descriptions: true,
        ...(opts.unitsSince ? { unitsSince: opts.unitsSince } : {}),
      })),
    );
  }
  counts.selected = postings.length;

  let failuresInARow = 0;
  for (const posting of postings) {
    if (clock() >= deadlineAt) return done(`deadline exceeded after ${opts.deadlineMinutes} min`);
    const adapter = deps.adapters.find((a) => a.source === posting.source && a.detail);
    if (!adapter) {
      counts.failed++;
      continue;
    }
    let detail: RawListing;
    try {
      detail = await adapter.detail!(baseListing(posting));
    } catch (err) {
      if (err instanceof DetailError && err.gone) {
        if (!opts.dryRun) await deps.repo.markDetailsChecked(posting, "gone");
        counts.gone++;
        failuresInARow = 0;
        continue;
      }
      counts.failed++;
      if (++failuresInARow >= MAX_FAILURES_IN_A_ROW)
        return done(
          `${MAX_FAILURES_IN_A_ROW} failures in a row (last: ${err instanceof Error ? err.message : String(err)})`,
        );
      continue;
    }
    failuresInARow = 0;
    counts.fetched++;
    const text = detail.description ?? "";
    if (text) counts.described!++;
    else counts.noDescription!++;
    if (opts.dryRun) samples.push({ url: posting.url, description: text });
    else await deps.repo.setPostingDescription(posting.id, text);
  }
  return done();
}

/** `facts_source` label of a count `--recheck-counts` read from the ad's own page. */
export const EXACT_SOURCE = "exact";

/**
 * What one posting says about its beds/baths, and whether that is exact (AGE-26). Beds are
 * exact when known (JSON-LD bedrooms are; a studio's 0 was left out, i.e. null). Baths are
 * exact when the recheck read them from the page (`facts_source.baths = 'exact'`), or when
 * known and not 2+ whole: those may be JSON-LD's rounded-up half bath. Merely having been
 * rechecked proves nothing: a gone post or a page without baths leaves a stored 2 unsure.
 */
function countEvidence(p: StoredPosting) {
  const ambiguousBaths = p.baths !== null && p.baths >= 2 && Number.isInteger(p.baths);
  return {
    beds: p.beds,
    baths: p.baths,
    bedsExact: p.beds !== null,
    bathsExact: p.baths !== null && (p.factsSource.baths === EXACT_SOURCE || !ambiguousBaths),
  };
}

export type CountsVerdict = {
  /** New unit values; null leaves that one as it is. */
  beds: number | null;
  baths: number | null;
  /** The ads' exact values disagree (or one contradicts): the unit is left as it is. */
  conflict: boolean;
  /** Exact whole and half baths among the ads: two plans merged into one unit. */
  mergeSuspect: boolean;
};

/**
 * The unit's beds/baths by consensus of its ads (AGE-26 fix round 1). A unit value changes
 * only when every ad with an exact value agrees, and no ad contradicts it. An ad with an
 * ambiguous 2+ whole bath count (perhaps JSON-LD's rounded half) is consistent with v when
 * it equals v or v rounded up. While such an ad is unread, a half-bath consensus waits:
 * the unread ad may truly say the whole number. So the result does not depend on which ad
 * is read first. Beds only fill an unknown unit value, or change once no ad is unread.
 */
export function unitCountsVerdict(
  unit: { beds: number | null; baths: number | null },
  ads: ReturnType<typeof countEvidence>[],
): CountsVerdict {
  const out: CountsVerdict = { beds: null, baths: null, conflict: false, mergeSuspect: false };

  const exactBaths = [...new Set(ads.filter((a) => a.bathsExact).map((a) => a.baths!))];
  if (exactBaths.length > 1) {
    out.conflict = true;
    out.mergeSuspect =
      exactBaths.some((b) => Number.isInteger(b)) && exactBaths.some((b) => !Number.isInteger(b));
  } else if (exactBaths.length === 1) {
    const v = exactBaths[0]!;
    const unsure = ads.filter((a) => a.baths !== null && !a.bathsExact).map((a) => a.baths!);
    if (unsure.some((b) => b !== v && b !== Math.ceil(v))) out.conflict = true;
    else {
      const pending = unsure.some((b) => b !== v); // an unread whole that may be genuine
      if (!pending && unit.baths !== v) out.baths = v;
    }
  }

  const exactBeds = [...new Set(ads.filter((a) => a.bedsExact).map((a) => a.beds!))];
  if (exactBeds.length > 1) out.conflict = true;
  else if (exactBeds.length === 1 && unit.beds !== exactBeds[0]) {
    // A known unit value (e.g. from a title) changes only once no ad's beds are unknown.
    if (unit.beds === null || ads.every((a) => a.beds !== null)) out.beds = exactBeds[0]!;
  }
  return out;
}

/** The counts a detail page states exactly (`raw.exactCounts`, set by the adapter). */
function exactCountsOf(detail: RawListing): { beds: number | null; baths: number | null } {
  const raw = detail.raw as { exactCounts?: { beds?: unknown; baths?: unknown } } | null | undefined;
  const c = raw && typeof raw === "object" ? raw.exactCounts : undefined;
  const ok = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
  return { beds: ok(c?.beds), baths: ok(c?.baths) };
}

/**
 * Correct the posting's beds/baths to its page's, then the unit's by the consensus of all
 * its ads (`unitCountsVerdict`).
 */
async function correctCounts(
  deps: BackfillDeps,
  posting: PostingWithoutPhotos,
  detail: RawListing,
): Promise<{ corrected: boolean; conflict: boolean; mergeSuspect: boolean }> {
  // Only what the page itself states exactly is labelled exact; a count kept from the
  // stored listing, from a title or from a rounded JSON-LD value is not written here.
  const exact = exactCountsOf(detail);
  const cols = await deps.repo.correctPostingCounts(posting.id, exact, EXACT_SOURCE);
  const unit = await deps.repo.unitById(posting.unitId);
  if (!unit) return { corrected: cols.length > 0, conflict: false, mergeSuspect: false };
  const ads = (await deps.repo.postingsOfUnit(posting.unitId)).map(countEvidence);
  const v = unitCountsVerdict(unit, ads);
  if (v.beds !== null || v.baths !== null)
    await deps.repo.setUnitCounts(posting.unitId, { beds: v.beds, baths: v.baths });
  return {
    corrected: cols.length > 0 || v.beds !== null || v.baths !== null,
    conflict: v.conflict,
    mergeSuspect: v.mergeSuspect,
  };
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
  withCounts = true,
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
    beds: withCounts ? n.beds : null,
    baths: withCounts ? n.baths : null,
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
    ...(r.counts.conflicts === undefined
      ? []
      : ([["conflicts", r.counts.conflicts]] as [string, number][])),
    ...(r.counts.described === undefined
      ? []
      : ([
          ["described", r.counts.described],
          ["no_description", r.counts.noDescription ?? 0],
        ] as [string, number][])),
  ];
  const width = Math.max(...rows.map(([k]) => k.length)) + 2;
  const lines = rows.map(([k, v]) => `${k.padEnd(width)}${v}`);
  return [
    ...lines,
    ...(r.mergeSuspects?.length
      ? ["", `merge suspects (review with split --dry-run): ${r.mergeSuspects.join(", ")}`]
      : []),
    ...(r.samples
      ? ["", "dry run: nothing written. Would store:", ...r.samples.map((x) => `${x.url}\n  ${x.description.slice(0, 300) || "(no ad text)"}`)]
      : []),
    ...(r.stopped ? ["", `stopped early: ${r.stopped}`] : []),
  ].join("\n");
}
