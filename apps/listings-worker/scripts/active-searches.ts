/**
 * Print the scrape plan as JSON for the scrape-listings skill (absolute inbox dir,
 * today's local date and the active searches):
 *   pnpm --filter @house/listings-worker exec tsx scripts/active-searches.ts
 * Read-only. Loads the repo-root .env itself (the exact command above is what the
 * skill's --allowedTools permits, so it cannot carry --env-file).
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";
import { scrapePlan } from "../src/activeSearches.js";
import { createSupabaseRepository, localRunDate } from "../src/repository.js";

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
const searches = await createSupabaseRepository(db).activeSearches();
const inboxDir = fileURLToPath(new URL("../inbox", import.meta.url));
console.log(
  JSON.stringify(scrapePlan(searches, { inboxDir, today: localRunDate() }), null, 2),
);
