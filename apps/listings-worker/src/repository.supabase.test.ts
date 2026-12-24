import { createClient } from "@supabase/supabase-js";
import { DEFAULT_SEARCH } from "@house/contracts";
import { describe, expect, it } from "vitest";
import { runRepositoryContract } from "./repository.contract";
import { createSupabaseRepository } from "./repository";

const LIVE = process.env.LISTINGS_LIVE_TEST === "1";
const LABEL = "__contract_test__";

/** Hits the live Supabase project. Fixture rows only; everything is removed afterwards. */
describe.skipIf(!LIVE)("live Supabase", () => {
  const db = () =>
    createClient(
      process.env.SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
      {
        auth: { persistSession: false },
      },
    );

  runRepositoryContract(
    "supabase repository",
    async () => {
      const client = db();
      const { data: users, error: uErr } = await client.auth.admin.listUsers({
        perPage: 1,
      });
      if (uErr || !users.users[0])
        throw new Error("no auth user to own the test search");
      const search = { ...DEFAULT_SEARCH, minBeds: 1 };
      const { data, error } = await client
        .from("listing_searches")
        .insert({
          user_id: users.users[0].id,
          label: LABEL,
          center_label: search.center.label,
          center_lat: search.center.lat,
          center_lon: search.center.lon,
          radius_miles: search.radiusMiles,
          max_rent_cents: search.maxRentCents,
          min_beds: search.minBeds,
        })
        .select("id")
        .single();
      if (error) throw error;
      const userId = users.users[0].id;
      return {
        repo: createSupabaseRepository(client),
        searchId: data.id as string,
        search,
        inspect: {
          async matches(searchId, unitId) {
            const { data: rows, error: e } = await client
              .from("search_matches")
              .select("distance_miles")
              .eq("search_id", searchId)
              .eq("unit_id", unitId);
            if (e) throw e;
            return rows.map((r) => ({
              distanceMiles: r.distance_miles as number | null,
            }));
          },
          async postingPhotos(source, id) {
            const { data: r, error: e } = await client
              .from("listing_postings")
              .select("photos")
              .eq("source", source)
              .eq("source_listing_id", id)
              .maybeSingle();
            if (e) throw e;
            return r ? (r.photos as string[]) : null;
          },
          async writeUnsourcedFact(postingId, col, value) {
            const { data: cur, error: e1 } = await client
              .from("listing_postings")
              .select("facts_source")
              .eq("id", postingId)
              .single();
            if (e1) throw e1;
            // An explicit facts_source change without the column's key: the trigger stores
            // the value unlabelled (it may, as the posting has no value of its own yet).
            const { error: e2 } = await client
              .from("listing_postings")
              .update({ [col]: value, facts_source: { ...(cur.facts_source ?? {}), __test_unsourced: true } })
              .eq("id", postingId);
            if (e2) throw e2;
          },
          async postingFlags(source, id) {
            const { data: r, error: e } = await client
              .from("listing_postings")
              .select("flags")
              .eq("source", source)
              .eq("source_listing_id", id)
              .maybeSingle();
            if (e) throw e;
            return r ? (r.flags as string[]) : null;
          },
          async addReview(unitId, decision, decidedAt) {
            // Insert, not update: the decided_at trigger only fires on update.
            const { error: e } = await client.from("listing_reviews").insert({
              user_id: userId,
              unit_id: unitId,
              decision,
              decided_at: decidedAt.toISOString(),
            });
            if (e) throw e;
          },
          async reviews(unitId) {
            const { data: rows, error: e } = await client
              .from("listing_reviews")
              .select("decision, decided_at")
              .eq("unit_id", unitId);
            if (e) throw e;
            return rows.map((r) => ({
              decision: r.decision as string,
              decidedAt: new Date(r.decided_at as string),
            }));
          },
          async priceHistory(source, id) {
            const { data: rows, error: e } = await client
              .from("listing_price_history")
              .select("price_cents, observed_at, listing_postings!inner(source, source_listing_id)")
              .eq("listing_postings.source", source)
              .eq("listing_postings.source_listing_id", id)
              .order("observed_at", { ascending: true });
            if (e) throw e;
            return rows.map((r) => r.price_cents as number);
          },
          async run(runId) {
            const { data: r, error: e } = await client
              .from("scrape_runs")
              .select("status, counts, error, finished_at")
              .eq("id", runId)
              .maybeSingle();
            if (e) throw e;
            return r
              ? {
                  status: r.status,
                  counts: r.counts,
                  error: r.error,
                  finished: r.finished_at !== null,
                }
              : null;
          },
        },
      };
    },
    async () => {
      const client = db();
      const errs = [
        (await client.from("listing_units").delete().eq("is_fixture", true))
          .error,
        (await client.from("listing_searches").delete().eq("label", LABEL))
          .error,
        (
          await client
            .from("geocode_cache")
            .delete()
            .like("query", "__contract_test__%")
        ).error,
      ].filter(Boolean);
      if (errs.length)
        throw new Error(`cleanup failed: ${JSON.stringify(errs)}`);
    },
  );

  it("persists run counts as jsonb", async () => {
    // Own search so it does not depend on the contract's lifecycle.
    const client = db();
    const { data: users } = await client.auth.admin.listUsers({ perPage: 1 });
    const { data: s } = await client
      .from("listing_searches")
      .insert({
        user_id: users!.users[0]!.id,
        label: LABEL,
        center_lat: 1,
        center_lon: 1,
        radius_miles: 1,
        max_rent_cents: 1,
      })
      .select("id")
      .single();
    try {
      const repo = createSupabaseRepository(client);
      const runId = await repo.startRun(s!.id, "fixture");
      await repo.finishRun(runId, "ok", {
        found: 2,
        new: 1,
        updated: 1,
        merged: 0,
        filtered: { over_budget: 1 },
        parseFailures: 0,
        skippedDetails: 0,
        gaps: { band_saturated: 1 },
      });
      const { data: row } = await client
        .from("scrape_runs")
        .select("*")
        .eq("id", runId)
        .single();
      expect(row).toMatchObject({
        status: "ok",
        counts: { found: 2, gaps: { band_saturated: 1 } },
        error: null,
      });
      expect(row!.finished_at).not.toBeNull();
    } finally {
      await client.from("listing_searches").delete().eq("label", LABEL);
    }
  });
});
