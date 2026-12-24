import { FACT_FIELDS, factsFromRaw } from "@house/listings";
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
 * Store the structured facts already in postings' `raw` data (JSON-LD or API attributes)
 * as the postings' own facts (AGE-24), without the network. Nothing else: not the title
 * (it stays derivable from the title), not the unit's values (a unit's fields may come from
 * a wrong merge, so they are not evidence). A fact is written only where the posting has
 * none or one of unknown source, so a rerun finds nothing more to do.
 */
export async function backfillFacts(
  repo: ListingRepository,
  opts: { limit?: number; deadlineAt?: number; clock?: () => number } = {},
): Promise<FactsResult> {
  const counts = emptyFactsCounts();
  const clock = opts.clock ?? Date.now;
  const rows = await repo.postingsMissingFacts(opts.limit === undefined ? {} : { limit: opts.limit });
  counts.selected = rows.length;
  for (const posting of rows) {
    if (opts.deadlineAt !== undefined && clock() >= opts.deadlineAt)
      return { counts, stopped: "deadline exceeded" };
    const found = factsFromRaw(posting.raw);
    const patch: Partial<StoredFacts> = {};
    for (const f of FACT_FIELDS) if (found[f] !== null) (patch as Record<string, unknown>)[f] = found[f];
    if (Object.keys(patch).length === 0) continue;
    const cols = await repo.fillPostingFacts(posting.id, patch, "raw");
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
