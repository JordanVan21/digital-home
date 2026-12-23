// AGE-24 fix round 1 repair: clear every real posting's own facts (the eight fact columns
// and facts_source). `backfill-facts` wrote them from titles and unit copies; they are
// rewritten from structured data by the next ingest and `backfill-details`.
//   pnpm --filter @house/listings-worker exec tsx --env-file=../../.env scripts/repair-posting-facts.ts          (counts only)
//   pnpm --filter @house/listings-worker exec tsx --env-file=../../.env scripts/repair-posting-facts.ts --apply  (clear)
// Run when no scrape/backfill is running (the old code would refill them).
import { createClient } from "@supabase/supabase-js";

const db = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
  auth: { persistSession: false },
});
const COLS = ["beds", "baths", "sqft", "street", "unit", "lat", "lon", "photo_hash"] as const;

async function counts(label: string) {
  const out: Record<string, number | null> = {};
  const total = await db.from("listing_postings").select("id", { count: "exact", head: true });
  out.postings = total.count;
  for (const c of COLS) {
    const r = await db.from("listing_postings").select("id", { count: "exact", head: true }).not(c, "is", null);
    if (r.error) throw new Error(r.error.message);
    out[c] = r.count;
  }
  console.log(label, JSON.stringify(out));
}

await counts("before");
if (process.argv.includes("--apply")) {
  // Real postings only: fixture postings are the contract tests' and removed by them.
  const { data: fixtureUnits, error } = await db.from("listing_units").select("id").eq("is_fixture", true);
  if (error) throw new Error(error.message);
  const skip = new Set((fixtureUnits ?? []).map((u) => u.id as string));
  let cleared = 0;
  for (let from = 0; ; from += 1000) {
    const { data, error: e } = await db
      .from("listing_postings")
      .select("id, unit_id")
      .neq("source", "fixture")
      .order("id")
      .range(from, from + 999);
    if (e) throw new Error(e.message);
    const ids = (data ?? []).filter((r) => !skip.has(r.unit_id as string)).map((r) => r.id as string);
    for (let i = 0; i < ids.length; i += 100) {
      const patch = { ...Object.fromEntries(COLS.map((c) => [c, null])), facts_source: {} };
      const u = await db.from("listing_postings").update(patch).in("id", ids.slice(i, i + 100)).select("id");
      if (u.error) throw new Error(u.error.message);
      cleared += u.data.length;
    }
    if ((data ?? []).length < 1000) break;
  }
  console.log("cleared", cleared);
  await counts("after");
}
