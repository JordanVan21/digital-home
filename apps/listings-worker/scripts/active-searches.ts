/**
 * Print the scrape plan as JSON for the scrape-listings skill (absolute inbox dir,
 * today's local date and the active searches the scrape policy keeps: LISTINGS_SCRAPE_USER_IDS
 * owners only, oldest first, at most 5, none wider than 50 mi; AGE-32). Skips go to stderr.
 * Its `gallery` (AGE-58) names the fixed snippet and, per source, the detail pages of
 * postings with no photos yet, newest first, at most GALLERY_CAP_PER_SOURCE (default 150).
 *   pnpm --filter @house/listings-worker exec tsx scripts/active-searches.ts
 * Read-only. Loads the repo-root .env itself (the exact command above is what the
 * skill's --allowedTools permits, so it cannot carry --env-file).
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";
import { scrapePlan } from "../src/activeSearches.js";
import { GALLERY_CAP_PER_SOURCE, galleryCapFromEnv, galleryPlan, readGallerySnippet } from "../src/gallery.js";
import { createSupabaseRepository, localRunDate } from "../src/repository.js";
import { scrapeOwnerIdsFromEnv, selectScrapeSearches } from "../src/searchPolicy.js";

const envFile = fileURLToPath(new URL("../../../.env", import.meta.url));
if (!process.env.SUPABASE_URL && existsSync(envFile))
  process.loadEnvFile(envFile);

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error(
    "Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the repo-root .env",
  );
  process.exit(2);
}
const db = createClient(url, key, { auth: { persistSession: false } });
const repo = createSupabaseRepository(db);
const { searches, skipped } = selectScrapeSearches(
  await repo.activeSearches(),
  { ownerIds: scrapeOwnerIdsFromEnv(process.env) },
);
for (const { search, reason } of skipped)
  console.error(`skipped search ${search.center.label} (${search.id}): ${reason}`);
const inboxDir = fileURLToPath(new URL("../inbox", import.meta.url));
let cap = GALLERY_CAP_PER_SOURCE;
try {
  cap = galleryCapFromEnv(process.env);
} catch (err) {
  // A bad cap must not cost the search scrape: say so and use the default.
  console.error(`${(err as Error).message}; using ${cap}`);
}
const gallery = await galleryPlan(repo, { cap, snippet: readGallerySnippet() });
console.log(
  JSON.stringify(scrapePlan(searches, { inboxDir, today: localRunDate() }, gallery), null, 2),
);
