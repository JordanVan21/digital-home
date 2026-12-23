import { deriveFacts, FACT_FIELDS, type PostingFacts } from "@house/listings";
import type { ListingRepository, StoredFacts } from "./repository";

export type FactsCounts = {
  /** Postings still missing one of their facts that this pass looked at. */
  selected: number;
  /** Of those, postings that got at least one fact. */
  filled: number;
  /** Per column, how many postings got it. */
  columns: Record<string, number>;
};

export type FactsResult = { counts: FactsCounts; stopped?: string };

export const emptyFactsCounts = (): FactsCounts => ({ selected: 0, filled: 0, columns: {} });

/**
 * Fill postings' own facts (AGE-24) from what is already stored, without the network:
 * structured data in `raw`, the unit's own values for a unit holding only this one
 * posting, and (for beds/baths only, and only where nothing structured says) the title.
 * The unit's photo hash goes with its photo when this one posting is the unit's only
 * one. Fills only what is null, so a rerun finds nothing more to do.
 */
export async function backfillFacts(
  repo: ListingRepository,
  opts: { limit?: number; deadlineAt?: number; clock?: () => number } = {},
): Promise<FactsResult> {
  const counts = emptyFactsCounts();
  const clock = opts.clock ?? Date.now;
  const rows = await repo.postingsMissingFacts(opts.limit === undefined ? {} : { limit: opts.limit });
  counts.selected = rows.length;
  for (const { posting, unit, unitPostings } of rows) {
    if (opts.deadlineAt !== undefined && clock() >= opts.deadlineAt)
      return { counts, stopped: "deadline exceeded" };
    const sole = unitPostings === 1;
    const have: PostingFacts = posting;
    const derived = deriveFacts({
      have,
      raw: posting.raw,
      title: posting.title,
      soleUnit: sole ? unit : null,
    });
    const patch: Partial<StoredFacts> = {};
    for (const f of FACT_FIELDS) if (have[f] === null && derived[f] !== null) (patch as Record<string, unknown>)[f] = derived[f];
    const first = posting.photos[0];
    if (sole && posting.photoHash === null && unit.photoHash !== null && first && first === unit.primaryPhoto)
      patch.photoHash = unit.photoHash;
    if (Object.keys(patch).length === 0) continue;
    const cols = await repo.fillPostingFacts(posting.id, patch);
    if (cols.length === 0) continue;
    counts.filled++;
    for (const c of cols) counts.columns[c] = (counts.columns[c] ?? 0) + 1;
  }
  return { counts };
}

export function formatFacts(r: FactsResult): string {
  const c = r.counts;
  const cols = Object.entries(c.columns).sort(([a], [b]) => a.localeCompare(b));
  const rows: [string, number][] = [["selected", c.selected], ["filled", c.filled], ...cols];
  const width = Math.max(...rows.map(([k]) => k.length)) + 2;
  return [
    ...rows.map(([k, v]) => `${k.padEnd(width)}${v}`),
    ...(r.stopped ? ["", `stopped early: ${r.stopped}`] : []),
  ].join("\n");
}
