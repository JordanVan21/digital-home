import type { NormalizedPosting } from "@house/contracts";
import { bestMatch, reconcileUnitFacts } from "@house/listings";
import type { DedupeUnit, ListingRepository, MergeCounts } from "./repository";

export type DedupePair = { keep: DedupeUnit; drop: DedupeUnit; score: number };

export type DedupeCounts = {
  /** Units looked at (each one against the units older than it). */
  examined: number;
  /** Pairs that scored as the same apartment. */
  proposed: number;
  merged: number;
  /** Merges the database refused or that errored (left as they were). */
  failed: number;
  /** Merged units that had facts (size, street, pin ...) filled from their postings' own. */
  factsFilled: number;
  /** Known unit facts that every posting contradicts: reported, left as they are. */
  conflicts: number;
} & MergeCounts;

export type DedupeResult = {
  dryRun: boolean;
  pairs: DedupePair[];
  counts: DedupeCounts;
  stopped?: string;
};

/** This many failed merges in a row look like a broken connection, not bad pairs: stop. */
const MAX_FAILURES_IN_A_ROW = 3;

/** A unit as the posting ingest would compare. Any real source: only fixture postings see fixture units. */
function asPosting(u: DedupeUnit): NormalizedPosting {
  return {
    source: "craigslist",
    sourceListingId: `unit:${u.id}`,
    url: "",
    title: "",
    priceCents: u.priceCents,
    beds: u.beds,
    baths: u.baths,
    sqft: u.sqft,
    street: u.street,
    unit: u.unit,
    city: u.city,
    region: null,
    postal: u.postal,
    location: u.lat !== null && u.lon !== null ? { lat: u.lat, lon: u.lon } : null,
    photos: [],
    postedAt: null,
    flags: [],
    raw: null,
  };
}

/**
 * Fold duplicate units created before AGE-22 (reposts missing beds/baths, or a street
 * without its suffix) into the units they duplicate. Every real unit, newest first,
 * is compared with the older units exactly as ingest compares a new posting (the
 * near-match lookup, then matchScore); the best match at or above the threshold keeps
 * its place and the newer unit is merged into it. Each unit is re-read before it is
 * compared, so fields an earlier merge filled count. A dry run only reports the pairs.
 */
export async function dedupeUnits(
  repo: ListingRepository,
  opts: { dryRun: boolean; limit?: number; exclude?: string[]; log?: (line: string) => void },
): Promise<DedupeResult> {
  const counts: DedupeCounts = {
    examined: 0,
    proposed: 0,
    merged: 0,
    failed: 0,
    factsFilled: 0,
    conflicts: 0,
    postings: 0,
    matches: 0,
    reviews: 0,
  };
  const pairs: DedupePair[] = [];
  const units = await repo.realUnitsNewestFirst();
  const byId = new Map(units.map((u) => [u.id, u]));
  /** Position newest first: a larger rank is an older unit. Units created since the listing have none. */
  const rank = new Map(units.map((u, i) => [u.id, i]));
  /** Merged away (or, in a dry run, proposed to be). */
  const gone = new Set<string>();
  /** Never merged either way: pairs a person could not call. */
  const excluded = new Set(opts.exclude ?? []);
  let failuresInARow = 0;
  const log = opts.log ?? ((line: string) => console.error(line));

  /**
   * The merged unit's unknown facts, from all its postings now: fill only. A known value
   * every posting contradicts is logged and left (a person decides).
   */
  const refreshFacts = async (unitId: string) => {
    const unit = await repo.unitById(unitId);
    if (!unit) return;
    const { fill, conflicts } = reconcileUnitFacts(unit, await repo.postingsOfUnit(unitId));
    for (const c of conflicts) {
      counts.conflicts++;
      log(`unit ${unitId}: ${c.field} is ${c.unit} but every posting says ${c.postings}; left as it is`);
    }
    if (Object.keys(fill).length === 0) return;
    await repo.fillUnit(unitId, fill);
    counts.factsFilled++;
  };

  for (const listed of units) {
    if (opts.limit !== undefined && pairs.length >= opts.limit) break;
    if (gone.has(listed.id) || excluded.has(listed.id)) continue;
    const u = opts.dryRun ? listed : await repo.unitById(listed.id);
    if (!u) continue;
    // Rooms and not-housing units are never merged (AGE-27).
    if (u.kind !== "apartment") continue;
    counts.examined++;
    const p = asPosting(u);
    if (!p.location) continue;
    const self = rank.get(u.id)!;
    const older = (await repo.unitCandidates(p)).filter(
      (c) => (rank.get(c.id) ?? -1) > self && !gone.has(c.id) && !excluded.has(c.id),
    );
    const best = bestMatch(p, u.photoHash, older);
    if (!best) continue;

    const pair = { keep: byId.get(best.candidate.id)!, drop: u, score: best.score };
    counts.proposed++;
    if (opts.dryRun) {
      pairs.push(pair);
      gone.add(u.id);
      continue;
    }
    try {
      const moved = await repo.mergeUnits(pair.keep.id, u.id);
      counts.merged++;
      counts.postings += moved.postings;
      counts.matches += moved.matches;
      counts.reviews += moved.reviews;
      pairs.push(pair);
      gone.add(u.id);
      failuresInARow = 0;
      // The merge is done: a failure here must not count as a failed merge.
      await refreshFacts(pair.keep.id).catch((err) =>
        log(`unit ${pair.keep.id}: could not refresh facts (${err instanceof Error ? err.message : String(err)})`),
      );
    } catch (err) {
      counts.failed++;
      if (++failuresInARow >= MAX_FAILURES_IN_A_ROW)
        return {
          dryRun: opts.dryRun,
          pairs,
          counts,
          stopped: `${MAX_FAILURES_IN_A_ROW} failures in a row (last: ${err instanceof Error ? err.message : String(err)})`,
        };
    }
  }
  return { dryRun: opts.dryRun, pairs, counts };
}

const show = (n: number | null) => (n === null ? "?" : String(n));

/** "39438 Stratton Common, Fremont  ?bd/1ba  450sqft  $2100" */
function describeUnit(u: DedupeUnit): string {
  const place = [u.street ?? "(no street)", u.unit ? `#${u.unit}` : null]
    .filter(Boolean)
    .join(" ");
  const where = u.city ?? (u.postal ? `zip ${u.postal}` : "?");
  const price = u.priceCents === null ? "$?" : `$${Math.round(u.priceCents / 100)}`;
  return `${place}, ${where}  ${show(u.beds)}bd/${show(u.baths)}ba  ${show(u.sqft)}sqft  ${price}`;
}

/** One line per pair (score, kept <= merged), then the totals. */
export function formatDedupe(r: DedupeResult): string {
  const lines = r.pairs.map(
    (p) =>
      `${p.score.toFixed(2)}  ${describeUnit(p.keep)}  <=  ${describeUnit(p.drop)}  [${p.keep.id} <= ${p.drop.id}]`,
  );
  const c = r.counts;
  const total = r.dryRun
    ? `dry run: ${c.proposed} pair${c.proposed === 1 ? "" : "s"} would merge (${c.examined} units examined); nothing changed`
    : `merged ${c.merged} of ${c.proposed} pairs (${c.examined} units examined, ${c.failed} failed): moved ${c.postings} postings, ${c.matches} search matches, ${c.reviews} reviews; ${c.factsFilled} merged units got facts from their postings (${c.conflicts} conflicts left as they are)`;
  return [
    ...lines,
    ...(lines.length ? [""] : []),
    total,
    ...(r.stopped ? [`stopped early: ${r.stopped}`] : []),
  ].join("\n");
}
