import type { ListingSource, NormalizedPosting, RawListing } from "@house/contracts";
import {
  bestMatch,
  classifyListing,
  contradicts,
  criteriaHash,
  evaluateCriteria,
  fingerprint,
  normalizeRaw,
  type FilterReason,
} from "@house/listings";
import type {
  geocode as geocodeFn,
  reverseGeocodeCity as reverseGeocodeCityFn,
} from "./geocode";
import {
  emptyRunCounts,
  type ListingRepository,
  type RunCounts,
  type SearchWithId,
} from "./repository";
import type { SourceAdapter, SourceGap } from "./sources/types";

export type IngestContext = {
  repo: ListingRepository;
  search: SearchWithId;
  geocode: typeof geocodeFn;
  /** The city a pin lies in, for postings that name none (AGE-26). */
  reverseGeocodeCity: typeof reverseGeocodeCityFn;
  /** Perceptual hash of a photo URL; null when it cannot be fetched or decoded. */
  hashPhoto: (url: string) => Promise<bigint | null>;
  /** Clock for the staleness cutoff. Defaults to the real time. */
  now?: () => Date;
};

export type IngestOutcome =
  | "new"
  | "updated"
  | "merged"
  | { filtered: FilterReason }
  | "parse_failure";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A unit not shown by any source for this long becomes possibly_gone (after a healthy run). */
const STALE_AFTER_MS = 3 * DAY_MS;
/**
 * Sources scraped only twice a week (Mon + Thu, AGE-42; runs at most 4 days apart): their
 * postings stay current for two such gaps, so neither the gap nor one missed run retires a
 * unit they still show.
 */
const STALE_AFTER_MS_BY_SOURCE: Partial<Record<ListingSource, number>> = {
  zillow: 8 * DAY_MS,
  apartments_com: 8 * DAY_MS,
};
/** A run that finds less than this share of the last ok run's listings is treated as broken. */
const MIN_SHARE_OF_LAST_RUN = 0.5;

type KnownPosting = Awaited<ReturnType<ListingRepository["postingBySourceId"]>>;

/**
 * Bring one scraped listing into the database, cheapest check first: a posting we
 * already know is updated in place; otherwise it is filtered by the search, then
 * merged into an existing unit by fingerprint or by match score, else becomes a new unit.
 * Units are never deleted: merging only attaches a posting, so Like/Pass survive.
 */
export async function ingestListing(
  raw: RawListing,
  ctx: IngestContext,
): Promise<IngestOutcome> {
  const known = await ctx.repo.postingBySourceId(
    raw.source,
    raw.sourceListingId,
  );
  return ingestWithKnown(raw, ctx, known);
}

async function ingestWithKnown(
  raw: RawListing,
  ctx: IngestContext,
  known: KnownPosting,
): Promise<IngestOutcome> {
  const { repo, search } = ctx;
  let p: NormalizedPosting;
  try {
    p = normalizeRaw(raw);
  } catch {
    return "parse_failure";
  }
  // What the ad is (AGE-27). A sighting without a detail page keeps the housing type an
  // earlier one read, so a re-sighting never changes a posting's kind.
  const housingType = p.housingType ?? known?.housingType ?? null;
  const kind = classifyListing({ title: p.title, housingType, beds: p.beds, sqft: p.sqft });
  p = { ...p, kind, ...(housingType ? { housingType } : {}) };
  if (kind === "not_housing") return ingestNotHousing(p, ctx, known);
  p = await locate(p, ctx);
  const verdict = evaluateCriteria(p, search);
  // The identity key uses only the city the ad (or its address) names: a pin's city can
  // differ from the ad's ("755 E. Capitol Ave" is in Milpitas, its ads say San Jose).
  const fp = fingerprint(p);
  // Only listings we keep are worth a lookup: one without a city misses the city filter.
  if (known || verdict.keep) p = await withCity(p, ctx);

  // The first photo's hash, kept on the posting too so a merge can be re-checked later.
  // Only a hash already fetched is stored: a known posting's sighting or a fingerprint
  // merge does not fetch the photo for it (backfill-details fills the rest).
  let hash: bigint | null | undefined;
  const photoHashOf = async () =>
    (hash ??= p.photos[0] ? await ctx.hashPhoto(p.photos[0]) : null);

  const attach = async (unitId: string) => {
    await repo.upsertPosting(unitId, p, hash ?? null);
    await repo.touchUnit(unitId, p);
  };

  if (known) {
    await attach(known.unitId);
    // A known posting that no longer fits (e.g. its price rose) is still kept up to date.
    if (verdict.keep)
      await repo.recordMatch(search.id, known.unitId, verdict.distanceMiles);
    return "updated";
  }

  if (!verdict.keep) return { filtered: verdict.reason! };

  // A room shares an address with its neighbours' rooms and with the whole home: it is its own
  // unit, never merged by fingerprint or match score into an apartment's card.
  if (kind === "room") {
    const unitId = await repo.createUnit(p, null, await photoHashOf());
    await repo.upsertPosting(unitId, p, hash ?? null);
    await repo.recordMatch(search.id, unitId, verdict.distanceMiles);
    return "new";
  }

  // A fingerprint hit is the same address, beds and baths, but a complex without unit
  // numbers has several plans of one size class: a hit the ad plainly contradicts (sizes
  // more than 10% apart, the rule split uses) is no merge (AGE-30). It falls through to the
  // near-match candidates, where a plan split off earlier can claim it.
  const byFingerprint =
    fp === null ? null : await repo.unitByFingerprint(fp, p.source);
  if (byFingerprint && !contradicts(p, byFingerprint)) {
    await attach(byFingerprint.id);
    await repo.recordMatch(search.id, byFingerprint.id, verdict.distanceMiles);
    return "merged";
  }

  // Hashed once: compared against candidates, and stored if this becomes a new unit.
  const photoHash = await photoHashOf();
  const best = bestMatch(p, photoHash, await repo.unitCandidates(p))?.candidate;
  if (best) {
    await attach(best.id);
    await repo.recordMatch(search.id, best.id, verdict.distanceMiles);
    return "merged";
  }

  // The fingerprint stays with the unit that holds it: passing it to createUnit would
  // attach to that unit (its lost-race path), so a contradicted hit's new unit gets none.
  const unitId = await repo.createUnit(p, byFingerprint ? null : fp, photoHash);
  await repo.upsertPosting(unitId, p, photoHash);
  await repo.recordMatch(search.id, unitId, verdict.distanceMiles);
  return "new";
}

/**
 * Office space, land, parking, services and "wanted" ads (AGE-27) are stored, so a repost
 * or a later run does not redo the work, but as `not_housing` units with no fingerprint
 * (never merged into an apartment) and no search match (never shown). They are counted
 * as filtered (`filtered.not_housing`), so nothing disappears unseen.
 */
async function ingestNotHousing(
  p: NormalizedPosting,
  ctx: IngestContext,
  known: KnownPosting,
): Promise<IngestOutcome> {
  const { repo } = ctx;
  if (known) {
    await repo.upsertPosting(known.unitId, p, null);
    await repo.touchUnit(known.unitId, p);
    return "updated";
  }
  const unitId = await repo.createUnit(p, null, null);
  await repo.upsertPosting(unitId, p, null);
  return { filtered: "not_housing" };
}

/**
 * Geocode a posting without a map pin from its street address. A bare street with
 * neither city nor postal code is not geocoded: it would match some namesake street
 * anywhere in the country and wrongly filter the listing as outside the radius.
 */
async function locate(
  p: NormalizedPosting,
  ctx: IngestContext,
): Promise<NormalizedPosting> {
  if (p.location || !p.street || !(p.city || p.postal)) return p;
  const tail = [p.region, p.postal].filter(Boolean).join(" ");
  const query = [p.street, p.city, tail].filter(Boolean).join(", ");
  const hit = await ctx.geocode(query, ctx.repo.geocodeCache);
  if (!hit) return p;
  return {
    ...p,
    location: { lat: hit.lat, lon: hit.lon },
    city: p.city ?? hit.city,
    flags: p.flags.filter((f) => f !== "location_unknown"),
  };
}

/** A posting with a pin but no city gets the city the pin lies in (AGE-26); a named city stays. */
async function withCity(
  p: NormalizedPosting,
  ctx: IngestContext,
): Promise<NormalizedPosting> {
  if (p.city || !p.location) return p;
  const city = await ctx.reverseGeocodeCity(
    p.location.lat,
    p.location.lon,
    ctx.repo.geocodeCache,
  );
  return city ? { ...p, city } : p;
}

/** Whether a detail page is worth fetching: only for listings the search-page data does not already rule out. */
function mightMatch(raw: RawListing, search: SearchWithId): boolean {
  try {
    const p = normalizeRaw(raw);
    // A detail page is not worth fetching for an ad whose title says it is no home (AGE-27).
    if (classifyListing({ title: p.title, housingType: p.housingType, beds: p.beds, sqft: p.sqft }) === "not_housing") return false;
    return evaluateCriteria(p, search).keep;
  } catch {
    return false;
  }
}

function tally(counts: RunCounts, outcome: IngestOutcome): void {
  if (outcome === "parse_failure") counts.parseFailures++;
  else if (typeof outcome === "object")
    counts.filtered[outcome.filtered] =
      (counts.filtered[outcome.filtered] ?? 0) + 1;
  else counts[outcome]++;
}

/** A run that ended badly, carrying its partial counts. The run row is finished as failed (best effort) when this is thrown. */
export class RunFailedError extends Error {
  constructor(
    message: string,
    readonly counts: RunCounts,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "RunFailedError";
  }
}

/**
 * One source for one search, as a recorded run. Only a complete, plausible run marks
 * unseen units possibly_gone: an adapter error or a suspiciously small result set
 * finishes the run as failed and rejects, leaving every unit as it was.
 */
export async function runSource(
  adapter: SourceAdapter,
  search: SearchWithId,
  ctx: Omit<IngestContext, "search">,
  opts: { details?: boolean; markStale?: boolean } = {},
): Promise<RunCounts> {
  const { repo } = ctx;
  const ictx: IngestContext = { ...ctx, search };
  const now = ctx.now ?? (() => new Date());
  const details = opts.details ?? true;
  const counts = emptyRunCounts();

  // The baseline is the last *ok* attempt under the same criteria; failed retries never
  // replace it, and an edited search starts a new one (AGE-60).
  const hash = criteriaHash(search);
  const last = await repo.lastOkRun(search.id, adapter.source, hash);
  const runId = await repo.startRun(search.id, adapter.source, hash);

  const onGap = (g: SourceGap) => {
    counts.gaps[g.kind] = (counts.gaps[g.kind] ?? 0) + g.count;
    if (g.kind === "parse_failure") counts.parseFailures += g.count;
  };

  try {
    for await (const listing of adapter.search(search, onGap)) {
      counts.found++;
      const known = await repo.postingBySourceId(
        listing.source,
        listing.sourceListingId,
      );
      let raw = listing;
      if (!known && details && adapter.detail && mightMatch(listing, search)) {
        try {
          raw = await adapter.detail(listing);
        } catch {
          counts.skippedDetails++;
        }
      }
      tally(counts, await ingestWithKnown(raw, ictx, known));
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // Best effort: the run's real error matters more than a failure to record it.
    await repo.finishRun(runId, "failed", counts, message).catch(() => {});
    // Carry the partial counts so the CLI can show them.
    throw new RunFailedError(message, counts, { cause: err });
  }

  if (
    counts.found === 0 ||
    (last && counts.found < MIN_SHARE_OF_LAST_RUN * last.found)
  ) {
    const message = last
      ? `suspiciously few results (${counts.found} vs ${last.found} last time)`
      : `suspiciously few results (${counts.found} vs no earlier ok run with these criteria)`;
    await repo.finishRun(runId, "failed", counts, message);
    throw new RunFailedError(message, counts);
  }

  await repo.finishRun(runId, "ok", counts);
  // A partial scrape (page cap, challenge mid-way) must never retire what it did not see.
  if (opts.markStale ?? true) {
    const ago = (ms: number) => new Date(now().getTime() - ms);
    await repo.markStale(
      adapter.source,
      ago(STALE_AFTER_MS),
      Object.fromEntries(
        Object.entries(STALE_AFTER_MS_BY_SOURCE).map(([s, ms]) => [s, ago(ms)]),
      ),
    );
  }
  return counts;
}
