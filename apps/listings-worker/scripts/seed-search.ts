/**
 * Seed the default search for a user (idempotent):
 *   pnpm --filter @house/listings-worker seed-search [-- --email you@example.com]
 * Uses the service-role key from the repo-root .env.
 */
import { DEFAULT_SEARCH } from "@house/contracts";
import { createClient } from "@supabase/supabase-js";

const LABEL = "Fremont 25 mi under $3,000";
const argv = process.argv.slice(2);
const at = argv.indexOf("--email");
const email =
  (at >= 0 ? argv[at + 1] : undefined) ?? "jeffrey.guo00703@gmail.com";

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error(
    "Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the repo-root .env",
  );
  process.exit(2);
}
const db = createClient(url, key, { auth: { persistSession: false } });

const { data, error } = await db.auth.admin.listUsers({ perPage: 1000 });
if (error) throw error;
const user = data.users.find(
  (u) => u.email?.toLowerCase() === email.toLowerCase(),
);
if (!user) {
  console.error(
    `No auth user with email ${email} (${data.users.length} users exist).`,
  );
  process.exit(1);
}

const existing = await db
  .from("listing_searches")
  .select("id")
  .eq("user_id", user.id)
  .eq("label", LABEL)
  .eq("active", true)
  .limit(1);
if (existing.error) throw existing.error;
if (existing.data.length > 0) {
  console.log(
    `Search "${LABEL}" already exists (${existing.data[0]!.id}); nothing to do.`,
  );
  process.exit(0);
}

const s = DEFAULT_SEARCH;
const ins = await db
  .from("listing_searches")
  .insert({
    user_id: user.id,
    label: LABEL,
    center_label: s.center.label,
    center_lat: s.center.lat,
    center_lon: s.center.lon,
    radius_miles: s.radiusMiles,
    max_rent_cents: s.maxRentCents,
    min_beds: s.minBeds ?? null,
    min_baths: s.minBaths ?? null,
  })
  .select("id")
  .single();
if (ins.error) throw ins.error;
console.log(`Created search "${LABEL}" (${ins.data.id}).`);
