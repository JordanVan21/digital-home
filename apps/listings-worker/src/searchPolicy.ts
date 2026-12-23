import type { ActiveSearch } from "./repository";

/**
 * Which saved searches a scrape run works on (AGE-32). The project is shared, so any account
 * can save a search; every scrape runs on the executive's Mac, IP and Claude in Chrome usage.
 *   - `LISTINGS_SCRAPE_USER_IDS` (comma-separated owner ids), when set, keeps only those
 *     owners' searches; the rest are left out without a log line (they are not ours).
 *   - Oldest first (created_at, then id), so the same searches win every day and a deadline
 *     cuts the newest, never a random one.
 *   - A radius over 50 mi is skipped with a reason: a search that wide is not one move.
 *   - At most 5 per run; the newer ones are skipped with a reason.
 */
export const MAX_SEARCHES_PER_RUN = 5;
export const MAX_SCRAPE_RADIUS_MILES = 50;

export type SkippedSearch = { search: ActiveSearch; reason: string };

export function selectScrapeSearches(
  all: ActiveSearch[],
  opts: { ownerIds?: string[] | undefined } = {},
): { searches: ActiveSearch[]; skipped: SkippedSearch[]; excludedByOwner: number } {
  const allow = opts.ownerIds && opts.ownerIds.length > 0 ? new Set(opts.ownerIds) : null;
  const owned = allow ? all.filter((s) => s.ownerId !== undefined && allow.has(s.ownerId)) : all;
  const ordered = [...owned].sort(
    (a, b) =>
      (a.createdAt ?? "").localeCompare(b.createdAt ?? "") || a.id.localeCompare(b.id),
  );
  const searches: ActiveSearch[] = [];
  const skipped: SkippedSearch[] = [];
  for (const s of ordered) {
    if (s.radiusMiles > MAX_SCRAPE_RADIUS_MILES)
      skipped.push({
        search: s,
        reason: `radius ${s.radiusMiles} mi is over the ${MAX_SCRAPE_RADIUS_MILES} mi limit`,
      });
    else if (searches.length >= MAX_SEARCHES_PER_RUN)
      skipped.push({ search: s, reason: `over the ${MAX_SEARCHES_PER_RUN}-search limit per run` });
    else searches.push(s);
  }
  return { searches, skipped, excludedByOwner: all.length - owned.length };
}

/** `LISTINGS_SCRAPE_USER_IDS` as a list; unset or blank means no allowlist. */
export function scrapeOwnerIdsFromEnv(env: Record<string, string | undefined>): string[] | undefined {
  const ids = (env.LISTINGS_SCRAPE_USER_IDS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return ids.length > 0 ? ids : undefined;
}
