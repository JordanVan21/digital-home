// ONE-OFF, ALREADY APPLIED (AGE-24). Kept for the record, not for re-use: a dry run on
// 2026-12-23 (M1 final fix wave) found no unsourced facts left, and the posting_fact_rank
// trigger now labels every fact write, so nothing new should ever need clearing. --apply
// nulls facts with an unconditional per-row UPDATE; do not run it again without a review.
// AGE-24 repair: clear the posting facts that have no recorded source. Those were written
// by the old `backfill-facts` (titles, unit copies) or by code from before `facts_source`;
// facts with a source (ingest, detail pages, raw data) stay. Dry by default.
//   pnpm --filter @house/listings-worker exec tsx --env-file=../../.env scripts/repair-posting-facts.ts          (counts only)
//   pnpm --filter @house/listings-worker exec tsx --env-file=../../.env scripts/repair-posting-facts.ts --apply  (clear)
// Run when no scrape/backfill runs on the old code (it would write unsourced facts again).
import { createClient } from "@supabase/supabase-js";

const db = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
  auth: { persistSession: false },
});
/** Fact column -> the facts_source key that vouches for it. */
const KEY: Record<string, string> = {
  beds: "beds", baths: "baths", sqft: "sqft", street: "street", unit: "unit",
  lat: "pin", lon: "pin", photo_hash: "photo_hash",
};
const COLS = Object.keys(KEY);
type Row = Record<string, unknown> & { id: string; unit_id: string; facts_source: Record<string, string> | null };

const apply = process.argv.includes("--apply");
const { data: fixtureUnits, error: fe } = await db.from("listing_units").select("id").eq("is_fixture", true);
if (fe) throw new Error(fe.message);
const fixtures = new Set((fixtureUnits ?? []).map((u) => u.id as string));

const have: Record<string, number> = {};
const unsourced: Record<string, number> = {};
const cleared: Record<string, number> = {};
let postings = 0;
for (let from = 0; ; from += 1000) {
  const { data, error } = await db
    .from("listing_postings")
    .select(`id, unit_id, ${COLS.join(", ")}, facts_source`)
    .neq("source", "fixture")
    .order("id")
    .range(from, from + 999);
  if (error) throw new Error(error.message);
  for (const r of (data ?? []) as unknown as Row[]) {
    if (fixtures.has(r.unit_id)) continue;
    postings++;
    const src = r.facts_source ?? {};
    const patch: Record<string, null> = {};
    for (const c of COLS) {
      if (r[c] === null) continue;
      have[c] = (have[c] ?? 0) + 1;
      if (src[KEY[c]!] === undefined) {
        unsourced[c] = (unsourced[c] ?? 0) + 1;
        patch[c] = null;
      }
    }
    if (apply && Object.keys(patch).length > 0) {
      const u = await db.from("listing_postings").update(patch).eq("id", r.id);
      if (u.error) throw new Error(u.error.message);
      for (const c of Object.keys(patch)) cleared[c] = (cleared[c] ?? 0) + 1;
    }
  }
  if ((data ?? []).length < 1000) break;
}
console.log(JSON.stringify({ mode: apply ? "apply" : "dry", postings, withValue: have, unsourced, cleared }, null, 1));
