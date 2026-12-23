# M1 Listing Scraper Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A daily job collects every rental within 25 miles of Fremont under $3,000 from Craigslist (then Zillow and Apartments.com), deduplicates them into apartments, and the executive reviews them Like/Pass in the web app.

**Architecture:** Pure listing logic (normalise, filter, fingerprint, match) lives in a new `packages/listings`, shared schemas in `packages/contracts`. A new `apps/listings-worker` process runs source adapters, geocoding and ingest against new Supabase tables (service role). The web app reads those tables with the signed-in user's session and adds a Listings view. Blocked sites are scraped by Claude in Chrome into JSON that the same ingest path consumes.

**Tech Stack:** TypeScript strict, pnpm workspace, Zod, Vitest, Supabase (Postgres + `cube`/`earthdistance`), `@supabase/supabase-js`, `tsx`, `sharp` (photo hash), React + Zustand (web), Playwright, macOS `launchd`, Claude Code `--chrome`.

**Spec:** `docs/superpowers/specs/2026-12-22-apartment-mvp-design.md` (§6.1, §6.2, §6.6, §7). Read it first.

## Global Constraints

- Default search: center **Fremont, CA (37.5485, -121.9886)**, **radius 25 miles** (straight-line haversine), **max rent $3,000/month = 300000 cents**.
- Money is integer cents; distances in miles in the UI, meters in DB matching.
- Never drop a listing for missing data: flag it (`price_unknown`, `location_unknown`, `beds_unknown`).
- Scraping: polite (≥ 2 s between requests to one host, honest browser User-Agent), no CAPTCHA solving, no login-walled content except the executive's own Chrome session.
- Migrations only via files in `supabase/migrations/` + `supabase db push --linked`. Never drop or rewrite the existing objects (houses, rooms, scans, designs, assets, asset_requests, budget_plans, milestones, scan_appearance).
- Listings work never modifies `apps/worker` (Jordan's scan worker).
- Service-role key only in `apps/listings-worker` and scripts; never imported by `apps/web`.
- Every task: `pnpm typecheck`, `pnpm lint`, `pnpm test` pass; browser tasks also their Playwright spec.
- Branch per Linear issue, named `age-<n>-<slug>`; PR into `main`; the executive merges.
- No consumer-facing jargon in the UI (no "fingerprint", "posting", "ingest").

## Review Focus

1. **A failed or blocked run must not mark apartments "possibly gone".** Expected: staleness is only applied after a *complete, successful* run for that source. Test in Task 8.
2. **Reposts with a new ID and a slightly different price** (Craigslist reposts constantly). Expected: same apartment, one card, the earlier Pass still applies. Tests in Tasks 4 and 8.
3. **Price text variants:** `$2,950`, `$2,950/mo`, `$2,400+`, `$2,400 - $3,100`, `Call for pricing`, weekly prices. Expected: lowest monthly figure in cents, ranges flagged `price_from`, non-monthly flagged `not_monthly`, unknown flagged and kept. Test in Task 4.
4. **Studios and missing bed counts:** "Studio" is 0 beds, not unknown; unknown beds with a `minBeds` criterion is kept and flagged. Test in Task 4.
5. **Neighborhood-only locations** (Craigslist often gives jittered lat/lon, no street). Expected: reposts within ~100 m with same beds/baths and similar price still merge. Test in Task 4.

---

## File Structure

```text
.claude/agents/{backend,frontend,design,db,testing}.md   role system prompts (Task 0)
AGENTS.md                                                 rewritten for this workflow (Task 0)
supabase/migrations/2026101912…–2026102212…_*.sql         fetched drift (Task 1)
supabase/migrations/20261222120000_listings.sql           listings schema (Task 2)
packages/contracts/src/listings.ts                        Zod schemas + types (Task 3)
packages/listings/src/{price,normalize,distance,filter,fingerprint,match,index}.ts  (Task 4)
apps/listings-worker/src/
  sources/craigslist.ts            search + detail parsing (Task 5)
  http.ts                          polite fetch (Task 5)
  geocode.ts                       Census → Nominatim, cached (Task 6)
  photoHash.ts                     dHash via sharp (Task 7)
  repository.ts                    Supabase access (Task 7)
  ingest.ts                        dedup/merge/history/staleness (Task 8)
  run.ts, main.ts                  CLI: run / ingest (Task 9)
  launchd/                         daily schedule (Task 9, 14)
apps/web/src/listings/
  data.ts                          queries + review mutations (Task 10)
  ListingsView.tsx, ReviewDeck.tsx, Shortlist.tsx, SearchEditor.tsx, RunSummary.tsx, listings.css (Task 11)
scripts/listings-fixture.mjs        seed/wipe test data (Task 12)
tests/listings-review.spec.ts       browser test (Task 12)
.claude/skills/scrape-listings/SKILL.md  Chrome scrape (Task 14)
```

## Linear

Project **"Apartment MVP"** in team **Agents (AGE)**, milestones M1–M5. One issue per task below (title = task title, description = its acceptance criteria + dependencies + owning role label). Labels: `role:backend`, `role:frontend`, `role:design`, `role:db`, `role:testing`.

Dependency graph: 0 → all. 1 → 2. 3 → 4 → {5, 8}. 2 + 3 → 7 → 8 → 9. 6 → 8. 2 → 10 → 11 → 12. 9 → 13 → 14. 12 + 14 → 15. Parallel lanes after Task 0: {1, 2} (db), {3, 4, 5, 6} (backend), 11's design spec (design) can start after 3.

---

### Task 0: Team setup (orchestrator)

**Files:** Create `.claude/agents/{backend,frontend,design,db,testing}.md`; rewrite `AGENTS.md`.

Each agent file has frontmatter (`name`, `description`, `tools`, `model`) and a system prompt covering: role and owned paths; required reading (spec, this plan, `CONTRACTS.md`); TDD; checks to run; Linear rules (§7.2 verbatim); what it must never do (testing: never edit product code; db: never alter pre-existing objects destructively; all: never push to `main`, never touch `apps/worker`, never print secrets). `AGENTS.md` keeps the still-true project facts (monorepo layout, scene-engine purity, conventions) and drops the merge-era rules.

- [ ] Write the five files and `AGENTS.md`.
- [ ] Create the Linear project, milestones and M1 issues.
- [ ] Commit on `age-<n>-team-setup`, push, PR.

### Task 1: Fetch database drift (db)

- [ ] Run `supabase migration fetch --linked` (CLI ≥ the installed 2.121 supports it; upgrade the CLI if not).
- [ ] Verify `supabase migration list --linked` shows local = remote for all six versions.
- [ ] Commit only the four new files; no edits to their content. Note in the issue which tables/functions they create.

### Task 2: Listings schema (db)

**Files:** Create `supabase/migrations/20261222120000_listings.sql`; Test: `supabase/tests/listings.sql` (pgTAP via `supabase test db --linked` if available, else a `scripts/check-listings-schema.mjs` that asserts via service role).

Enable `cube` and `earthdistance`. Tables (all `id uuid pk default gen_random_uuid()`, timestamps `timestamptz default now()`):

- `listing_searches`: `user_id` (default `auth.uid()`), `label`, `center_label`, `center_lat`, `center_lon`, `radius_miles numeric`, `max_rent_cents int`, `min_beds numeric null`, `min_baths numeric null`, `active bool default true`, `created_at`, `updated_at`. RLS: owner all.
- `listing_units`: `fingerprint text` (unique where not null), `street`, `unit`, `city`, `region`, `postal`, `lat`, `lon`, `beds numeric`, `baths numeric`, `sqft int`, `price_cents int`, `photo_hash bigint`, `primary_photo text`, `status text check in ('active','possibly_gone') default 'active'`, `first_seen_at`, `last_seen_at`, `is_fixture bool default false`. GiST index on `ll_to_earth(lat, lon)`. RLS: authenticated select; no client writes.
- `listing_postings`: `unit_id` fk, `source text check in ('craigslist','zillow','apartments_com','fixture')`, `source_listing_id`, `url`, `title`, `price_cents int null`, `photos jsonb default '[]'`, `flags text[] default '{}'`, `raw jsonb`, `first_seen_at`, `last_seen_at`; `unique (source, source_listing_id)`. RLS: authenticated select.
- `listing_price_history`: `posting_id` fk, `price_cents`, `observed_at`. RLS: authenticated select.
- `search_matches`: `search_id` fk cascade, `unit_id` fk cascade, `distance_miles numeric null`, `first_matched_at`, `last_matched_at`; pk `(search_id, unit_id)`. RLS: select where the search is the user's.
- `listing_reviews`: `user_id` default `auth.uid()`, `unit_id` fk, `decision text check in ('like','pass')`, `decided_at`; pk `(user_id, unit_id)`. RLS: owner all.
- `scrape_runs`: `search_id` fk, `source`, `run_date date`, `status text check in ('running','ok','skipped','failed')`, `counts jsonb`, `error text`, `started_at`, `finished_at`; `unique (search_id, source, run_date)`. RLS: select where the search is the user's.
- `geocode_cache`: `query text pk`, `lat`, `lon`, `city`, `provider`, `created_at`. No client access.
- Function `listing_unit_candidates(p_lat float8, p_lon float8, p_beds numeric, p_baths numeric, p_price_cents int) returns setof listing_units`: units within 100 m (`earth_box` + `earth_distance`), same beds and baths (null matches null), price within ±10% (or either null). `security definer`, service role only.

- [ ] Write the check (tables exist; RLS on; an anon client cannot insert into `listing_units`; candidate function returns a unit 50 m away and not one 200 m away).
- [ ] Run it: fails (no tables).
- [ ] Write the migration, `supabase db push --linked`.
- [ ] Run the check: passes. Commit.

### Task 3: Listing contracts (backend)

**Files:** Create `packages/contracts/src/listings.ts`; export from `index.ts`. Test: `packages/contracts/src/listings.test.ts`.

**Produces:**
```ts
type ListingSource = "craigslist" | "zillow" | "apartments_com" | "fixture";
type ListingFlag = "price_unknown" | "price_from" | "not_monthly" | "location_unknown" | "beds_unknown" | "baths_unknown";
type LatLon = { lat: number; lon: number };
type SearchCriteria = { center: LatLon & { label: string }; radiusMiles: number; maxRentCents: number; minBeds?: number; minBaths?: number };
type RawListing = { source: ListingSource; sourceListingId: string; url: string; title: string;
  priceText?: string | null; beds?: number | string | null; baths?: number | string | null; sqft?: number | string | null;
  address?: { street?: string | null; unit?: string | null; city?: string | null; region?: string | null; postal?: string | null };
  lat?: number | null; lon?: number | null; photos: string[]; postedAt?: string | null; raw?: unknown };
type NormalizedPosting = { source; sourceListingId; url; title; priceCents: number | null; beds: number | null; baths: number | null;
  sqft: number | null; street: string | null; unit: string | null; city: string | null; region: string | null; postal: string | null;
  location: LatLon | null; photos: string[]; postedAt: string | null; flags: ListingFlag[]; raw: unknown };
```
Schemas: `RawListingSchema`, `SearchCriteriaSchema`, `NormalizedPostingSchema`; `DEFAULT_SEARCH: SearchCriteria` = Fremont values above.

- [ ] Test `parses a Chrome-scraped Zillow card`: a JSON object with string beds `"2 bd"` passes `RawListingSchema`; `DEFAULT_SEARCH.maxRentCents === 300000`; `RawListingSchema` rejects missing `url`.
- [ ] Fail → implement → pass → commit.

### Task 4: Listing core logic (backend)

**Files:** Create `packages/listings/` (package `@house/listings`, depends on `@house/contracts`, add to root `vitest.config.ts` include and `tsconfig.json`). Tests alongside each file.

**Consumes:** Task 3 types. **Produces:**
```ts
parsePrice(text: string | null | undefined): { cents: number | null; flags: ListingFlag[] }
parseCount(v: number | string | null | undefined, kind: "beds" | "baths"): number | null   // "Studio" -> 0
normalizeRaw(raw: RawListing): NormalizedPosting
haversineMiles(a: LatLon, b: LatLon): number
type FilterReason = "over_budget" | "outside_radius" | "too_few_beds" | "too_few_baths"
evaluateCriteria(p: NormalizedPosting, c: SearchCriteria): { keep: boolean; reason?: FilterReason; distanceMiles: number | null }
normalizeStreet(street: string): string
fingerprint(p: NormalizedPosting): string | null   // "addr:<street>|<unit>" or "geo:<lat4>,<lon4>|b<beds>|ba<baths>" or null
type UnitCandidate = { id: string; lat: number | null; lon: number | null; beds: number | null; baths: number | null; priceCents: number | null; photoHash: bigint | null }
matchScore(p: NormalizedPosting, photoHash: bigint | null, c: UnitCandidate): number   // 0..1
SAME_UNIT_THRESHOLD = 0.75
```

Tests (exact assertions):
- `parsePrice`: `"$2,950"` → `{cents: 295000, flags: []}`; `"$2,950/mo"` → 295000; `"$2,400+"` → 240000 with `price_from`; `"$2,400 - $3,100"` → 240000 with `price_from`; `"$700/wk"` → `{cents: null, flags: ["not_monthly"]}`; `"Call for pricing"` → `{cents: null, flags: ["price_unknown"]}`.
- `parseCount`: `"Studio"` → 0; `"2 bd"` → 2; `"1.5 ba"` → 1.5; `"—"` → null.
- `normalizeRaw` adds `location_unknown` when lat/lon missing, `beds_unknown` when beds null.
- `haversineMiles(Fremont, San Jose City Hall 37.3382,-121.8863)` ≈ 15.7 ± 0.3.
- `evaluateCriteria`: 300001 cents → `over_budget`; 300000 → keep; 25.4 mi → `outside_radius`; location null → keep, `distanceMiles: null`; beds null with `minBeds: 1` → keep.
- `normalizeStreet("1234 N. First Street, Apt 5")` === `normalizeStreet("1234 north 1st st #5")` (unit stripped into `unit`, ordinals and suffixes canonical).
- `fingerprint`: same street+unit → same key across sources; no street → `geo:` key with 4-dp rounding; no location → null.
- `matchScore`: candidate 40 m away, same beds/baths, price 3% different → ≥ 0.75; same but 2 bedrooms vs 1 → < 0.75; photo hash Hamming ≤ 10 raises the score above threshold even at 150 m; > 24 lowers it below.

- [ ] For each file: failing test → run (fail) → implement → run (pass). Commit once at the end of the task.

### Task 5: Craigslist adapter (backend)

**Files:** Create `apps/listings-worker/` package (`@house/listings-worker`, scripts `run`, `ingest`, `test` mirror `apps/worker/package.json`; add to root vitest include), `src/http.ts`, `src/sources/craigslist.ts`. Fixtures: `src/sources/__fixtures__/craigslist-search.html`, `craigslist-detail.html` (record real pages once; strip nothing but keep < 500 KB).

**Produces:**
```ts
// http.ts
politeFetch(url: string, opts?: { minIntervalMs?: number }): Promise<{ status: number; text: string; url: string }>   // per-host spacing, default 2000 ms, 3 retries with backoff on 429/5xx
// craigslist.ts
interface SourceAdapter { source: ListingSource; search(c: SearchCriteria): AsyncIterable<RawListing>; detail?(r: RawListing): Promise<RawListing> }
craigslistAdapter: SourceAdapter
searchUrl(c: SearchCriteria, page: number): string
parseSearchPage(html: string): { listings: RawListing[]; total: number | null }
parseDetailPage(html: string, base: RawListing): RawListing   // photos, sqft, street if present, postedAt
```
The search page embeds JSON-LD `#ld_searchpage_results` (lat/lon, beds, baths, city) aligned by position with `li.cl-static-search-result` (url, title, price). `sourceListingId` is the post ID from the URL. Spike first: find how Craigslist pages beyond the first ~360 results (query param or its JSON search API) and record the mechanism in the issue.

- [ ] Tests: `parseSearchPage(fixture)` returns ≥ 300 listings, first has non-empty url/title, numeric lat/lon and `priceText` starting `$`; ids unique; `parseDetailPage` returns ≥ 1 photo URL; `searchUrl(DEFAULT_SEARCH, 0)` contains `max_price=3000`, `lat=37.5485`, `lon=-121.9886`, and the 25-mile radius parameter.
- [ ] Integration check (manual, recorded in issue): `search(DEFAULT_SEARCH)` iterates until exhausted; the count matches the site's total within 2%.
- [ ] Fail → implement → pass → commit.

### Task 6: Geocoder (backend)

**Files:** `apps/listings-worker/src/geocode.ts` + test.

**Produces:** `type GeocodeHit = { lat: number; lon: number; city: string | null; provider: "census" | "nominatim" }`; `geocode(address: string, cache: GeocodeCache): Promise<GeocodeHit | null>`; `interface GeocodeCache { get(q: string): Promise<GeocodeHit | null | undefined>; set(q: string, hit: GeocodeHit | null): Promise<void> }`. US Census one-line address endpoint first; Nominatim (1 req/s, identifying User-Agent) fallback; negative results cached too.

- [ ] Tests with mocked `fetch`: cache hit makes no request; Census miss falls back to Nominatim; both miss → `null` cached; query normalised (trim, lowercase, collapse spaces) as cache key.
- [ ] Fail → implement → pass → commit.

### Task 7: Repository and photo hash (backend; db reviews)

**Files:** `apps/listings-worker/src/repository.ts`, `src/photoHash.ts`, tests.

**Produces:**
```ts
dHash(image: Buffer): Promise<bigint>            // 9x8 grayscale difference hash via sharp
hamming(a: bigint, b: bigint): number
interface ListingRepository {
  activeSearches(): Promise<(SearchCriteria & { id: string })[]>;
  postingBySourceId(source: ListingSource, id: string): Promise<{ id: string; unitId: string; priceCents: number | null } | null>;
  unitByFingerprint(fp: string): Promise<UnitCandidate | null>;
  unitCandidates(p: NormalizedPosting): Promise<UnitCandidate[]>;       // calls listing_unit_candidates
  createUnit(p: NormalizedPosting, fp: string | null, photoHash: bigint | null): Promise<string>;
  upsertPosting(unitId: string, p: NormalizedPosting): Promise<{ postingId: string; priceChanged: boolean }>;
  touchUnit(unitId: string, p: NormalizedPosting): Promise<void>;       // last_seen, price, fills missing fields
  recordMatch(searchId: string, unitId: string, distanceMiles: number | null): Promise<void>;
  startRun(searchId: string, source: ListingSource): Promise<string>;
  finishRun(runId: string, status: "ok" | "skipped" | "failed", counts: RunCounts, error?: string): Promise<void>;
  markStale(source: ListingSource, notSeenSince: Date): Promise<number>;
  geocodeCache: GeocodeCache;
}
type RunCounts = { found: number; new: number; updated: number; merged: number; filtered: Partial<Record<FilterReason, number>>; parseFailures: number; skippedDetails: number }
createSupabaseRepository(db: SupabaseClient): ListingRepository
createMemoryRepository(): ListingRepository   // for tests of Task 8
```
- [ ] Tests: `dHash` of the same image resized 50% has Hamming ≤ 4; two different fixture photos > 20. Memory repository passes a shared contract test suite (`repository.contract.ts`) that the Supabase one also runs against the live DB when `LISTINGS_LIVE_TEST=1` using `source='fixture'` rows, cleaned up after.
- [ ] Fail → implement → pass → commit.

### Task 8: Ingest with dedup (backend)

**Files:** `apps/listings-worker/src/ingest.ts` + test.

**Consumes:** Tasks 4, 6, 7. **Produces:** `ingestListing(raw: RawListing, ctx: { repo: ListingRepository; search: SearchCriteria & { id: string }; geocode: typeof geocode; hashPhoto: (url: string) => Promise<bigint | null> }): Promise<"new" | "updated" | "merged" | { filtered: FilterReason } | "parse_failure">` and `runSource(adapter: SourceAdapter, search, ctx): Promise<RunCounts>`.

Order per listing (cheapest first): `postingBySourceId` hit → update (price change → history) → `"updated"`. Else normalise; geocode only if location missing and street present; `evaluateCriteria` → filtered (not stored). Else `fingerprint` → `unitByFingerprint` hit → attach posting → `"merged"`. Else `unitCandidates`; only if any exist, hash the first photo and take the best `matchScore ≥ SAME_UNIT_THRESHOLD` → `"merged"`. Else `createUnit` → `"new"`. Always `recordMatch` for kept listings. Detail pages fetched only for new postings.

`runSource` wraps a run: `startRun`, iterate, `finishRun("ok")`, then `markStale(source, now − 3 days)`. On adapter error: `finishRun("failed", partialCounts, message)` and **no** `markStale`.

- [ ] Tests (memory repo): same source ID twice → second is `"updated"`, one unit; repost with new ID, same street, price +2% → `"merged"`, one unit, two postings, a Pass on the unit still present; jittered geo-only repost 60 m away same beds/baths → `"merged"`; over-budget → `{filtered: "over_budget"}` and nothing stored; adapter throwing after 5 listings → run `failed`, counts.found = 5, `markStale` not called; successful run calls `markStale` once; photo hashing not called when there are no candidates.
- [ ] Fail → implement → pass → commit.

### Task 9: Worker CLI and daily schedule (backend)

**Files:** `apps/listings-worker/src/{run.ts,main.ts}`, `launchd/com.digitalhome.listings.plist.template`, `scripts/install.sh`, `README.md`; root `package.json` scripts `listings`, `listings:once`.

**Produces:** `pnpm listings:once` (run every active search × traditional source once, print a per-source count table, exit non-zero if any run failed); `pnpm listings ingest <file.json> --source <src>` (validates `RawListing[]`, runs `ingestListing` for each active search, records a run). A search whose run for today already finished `ok` is skipped unless `--force`. `install.sh` renders the plist for 08:00 daily with absolute paths and loads it with `launchctl bootstrap gui/$UID`; README documents `sudo pmset repeat wakeorpoweron MTWRFSU 07:55:00` for the executive to run.

- [ ] Seed the executive's default search (via a one-off script or README step using `DEFAULT_SEARCH` and their user id).
- [ ] Run `pnpm listings:once` against the live DB; record the count table in the issue; second immediate run reports 0 new (dedup working) and is skipped without `--force`.
- [ ] Commit.

### Task 10: Web data layer (frontend; db reviews)

**Files:** `apps/web/src/listings/data.ts` + `data.test.ts`.

**Produces:**
```ts
type UnitCard = { id: string; title: string; priceCents: number | null; beds: number | null; baths: number | null; sqft: number | null;
  city: string | null; street: string | null; distanceMiles: number | null; photos: string[]; status: "active" | "possibly_gone";
  postings: { source: ListingSource; url: string; priceCents: number | null }[]; flags: ListingFlag[];
  decision: "like" | "pass" | null; firstSeenAt: string }
listMySearches(): Promise<(SearchCriteria & { id: string; label: string })[]>
saveSearch(s: SearchCriteria & { id?: string; label: string }): Promise<string>
listUnits(searchId: string, f: { decision: "unreviewed" | "like" | "pass" | "all"; city?: string; maxPriceCents?: number; maxMiles?: number }): Promise<UnitCard[]>  // newest first
setDecision(unitId: string, decision: "like" | "pass" | null): Promise<void>
latestRuns(searchId: string): Promise<{ source: ListingSource; status: string; runDate: string; counts: RunCounts | null; error: string | null }[]>
```
Uses the existing `supabase` client from `state/cloud.ts`.

- [ ] Tests with a mocked client: `listUnits(..., {decision: "unreviewed"})` excludes reviewed units; `setDecision(id, null)` deletes the review row; city filter is case-insensitive.
- [ ] Fail → implement → pass → commit.

### Task 11: Review UI (design → frontend)

**Files:** design agent writes `apps/web/src/listings/DESIGN.md` (layout sketch, states, copy, shortcuts) first and reviews the result; frontend implements `ListingsView.tsx`, `ReviewDeck.tsx`, `Shortlist.tsx`, `SearchEditor.tsx`, `RunSummary.tsx`, `listings.css`; Modify `apps/web/src/main.tsx` (route `?listings`), `components/TopBar.tsx` (a "Listings" entry).

Behavior pinned:
- Requires sign-in (reuse `CloudAccount`); signed out shows the sign-in prompt, not an empty list.
- Review deck: one apartment at a time with photo carousel, price, beds/baths, sqft, city, street, "X mi from Fremont", all sources as links, flags as plain words ("Price not listed", "Location approximate"), "Possibly no longer listed" badge.
- Shortcuts: `L` like, `X` pass, `U` undo last decision, `←/→` photos. Not active while typing.
- Shortlist: liked apartments grid; filters city (San Jose first in the list), max price, max miles; "Show passed" toggle; change decision from a card.
- Run summary: per source last run date, status in words ("Ran this morning: 42 new", "Skipped: Mac was asleep"), counts.
- Search editor: center label + lat/lon (Fremont default), radius, max rent, min beds/baths.
- "Build 3D home" button visible on every apartment, disabled with tooltip "Coming soon" until M2.
- Empty states for: no search, no apartments yet, all reviewed.

- [ ] Design spec approved by orchestrator → component tests (Vitest + Testing Library) for shortcut handling and empty states → implement → pass → commit.

### Task 12: Fixture data and browser test (testing)

**Files:** `scripts/listings-fixture.mjs` (`seed` creates the test user `agents-test@example.com` via admin API if missing, a search, 6 fixture units with `is_fixture = true` and `source='fixture'`, one posting each; `wipe` deletes all `is_fixture` units and the test user's searches/reviews); `tests/listings-review.spec.ts`.

- [ ] Spec: sign in as test user → `?listings` shows 6 unreviewed → press `L` → 5 remain, shortlist has 1 → `U` → 6 again → press `X` on one, toggle "Show passed" shows it → reload, decisions persisted.
- [ ] Run `node scripts/listings-fixture.mjs seed && pnpm test:browser tests/listings-review.spec.ts`: passes. Wipe afterwards.
- [ ] Commit.

### Task 13: Zillow and Apartments.com spike (backend)

Timeboxed. For each site try, in order: plain `politeFetch` of the rental search page for the default search; headed Playwright with a persistent profile. Record status codes, whether structured listing data is present, and whether it survives ~20 page loads at polite speed.

- [ ] If a traditional method works reliably: implement an adapter like Task 5 (separate issue).
- [ ] Otherwise: record "Claude in Chrome" as the method on the issue. Commit any spike notes to `apps/listings-worker/README.md`.

### Task 14: Claude-in-Chrome scrape (backend)

**Files:** `.claude/skills/scrape-listings/SKILL.md`, `apps/listings-worker/scripts/daily-scrape.sh`, update the launchd template to call it after `listings:once`.

The skill: for each requested source, open the search URL for every active search in a new Chrome tab, page through results at human pace, extract each card into `RawListing` (source-native ID, url, title, price text, beds, baths, sqft, address, lat/lon if exposed, photos), write `apps/listings-worker/inbox/<source>-<YYYY-MM-DD>.json`, then run `pnpm listings ingest <file> --source <source>`. Stop and record a skipped run on CAPTCHA or sign-in wall, never solve them. `daily-scrape.sh` runs `claude -p --chrome "/scrape-listings zillow apartments_com"` with a narrow `--allowedTools` list; if Chrome/extension is unreachable it calls `pnpm listings ingest --skip <source> --reason "<why>"`.

- [ ] Manual run in an interactive session: inbox JSON validates, ingest reports counts, units merge with existing Craigslist units where the same apartment exists.
- [ ] Commit.

### Task 15: M1 acceptance (testing)

A testing agent, not an implementer, runs the real system: `pnpm listings:once`, the Chrome scrape, then reviews 20 real apartments in the browser as the executive would. Checks: no card violates price/radius; no visible duplicates among 20 sampled; flags shown in words; run summary truthful; decisions persist. Every defect becomes its own Linear issue. M1 goes to In Review when no open defects remain, with evidence (count tables, screenshots) attached.
