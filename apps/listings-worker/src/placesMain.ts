import { createClient } from "@supabase/supabase-js";
import { createSearchText } from "./placesClient";
import { formatPlacesMatch, parsePlacesMatchArgs, placesMatch, type PlacesMatchResult } from "./placesMatch";
import { createSupabasePlacesStore } from "./placesStore";

/** Wall-clock budget for one places-match run (the daily run caps it at 200 units). */
export const PLACES_DEADLINE_MINUTES = 60;

/**
 * `pnpm listings places-match [--limit N] [--dry-run] [--refresh-days 30]` (AGE-47).
 * Returns the exit code: 0 ok, 1 stopped early (API error or deadline), 2 usage error.
 * `--audit` also prints one line per unit: our query, then the place id or the no_match
 * reason (never Google's name or address: Maps Platform terms, AGE-47 fix round 1).
 */
export async function runPlacesMatch(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ exitCode: number; result?: PlacesMatchResult }> {
  let args;
  try {
    args = parsePlacesMatchArgs(argv);
  } catch (e) {
    console.error((e as Error).message);
    return { exitCode: 2 };
  }
  const apiKey = env.GOOGLE_MAPS_API_KEY;
  if (!apiKey || !env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    console.error("Set GOOGLE_MAPS_API_KEY, SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the repo-root .env");
    return { exitCode: 2 };
  }
  const db = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  const searchText = createSearchText({ apiKey });
  const { audit, ...opts } = args;
  const result = await placesMatch(
    { store: createSupabasePlacesStore(db), searchText },
    { ...opts, deadlineAt: Date.now() + PLACES_DEADLINE_MINUTES * 60_000 },
  );
  if (audit)
    for (const r of result.rows)
      console.log(
        "audit\t" +
          [r.unitId, r.status, r.query ?? "-", r.placeId ?? r.reason ?? "-", r.matchedBy ?? "", r.placeKind ?? "", r.distanceM ?? ""].join("\t"),
      );
  console.log(formatPlacesMatch(result));
  // HTTP requests including retries; the counter above counts units searched.
  console.log(`places api requests (incl. retries): ${searchText.calls()}`);
  return { exitCode: result.stopped ? 1 : 0, result };
}
