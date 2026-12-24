# Vibe Search, Collections and Rule Filters Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the executive narrow the deck with rule filters and get a top-K deck ranked by a typed vibe or by a style collection, with each match explained.

**Architecture:**
- The worker embeds listing photos and ad text locally with a CLIP-family model (transformers.js) into Supabase pgvector.
- Codex CLI tags photos nightly on the executive's ChatGPT plan, under a 50% usage cap.
- The web app embeds the query text, or uploaded reference photos, in the browser with the same model.
- A SECURITY INVOKER `vibe_rank` RPC applies the rule filters and returns the top K.
- Collections are per-user sets of reference places. Any collection can rank the deck. Likes never affect ranking.

**Tech Stack:** TypeScript strict, Zod, Vitest, Playwright, `@huggingface/transformers` (worker and browser), Supabase Postgres + pgvector + Storage, Codex CLI, React.

**Spec:** `docs/superpowers/specs/2026-12-23-vibe-search-and-filters-design.md` (approved 2026-12-23). Read it before every task.

**Branch / worktree:** `age-vibe-search`, branched from `age-m1-listing-scraper`, in `.worktrees/vibe`. The M1 PR merges first; this branch is then rebased onto `main`.

## Global Constraints

- **Additive migrations only.** `create extension if not exists vector`. New tables and columns are additive. RPCs use create or replace, or drop and recreate in one transaction with the same grants. RPCs are SECURITY INVOKER with an empty `search_path`.
- **Secrets stay server-side.** The service-role key is used only by `apps/listings-worker` and `scripts/`, never by `apps/web`. New user-owned tables (`listing_collections`, `listing_collection_items`, `style_reference_jobs`) have RLS so users see only their own rows. Listing-derived tables (embeddings, tags) can be read by `authenticated` users and written by the service role.
- **Purity:** pure logic goes in `packages/listings`, with no network, model or Supabase imports: photo selection, tag parsing, cap decisions, scoring helpers and the tag vocabulary.
- **One model everywhere.** Worker and browser use the same pinned model id, and the vector dimension is fixed by Task 1's choice. Every embedding row stores `model`.
- **Never embed, tag or store Google Places photos or ratings.**
- **Codex job sandbox:**
  - `codex exec --skip-git-repo-check -s read-only -C <fresh batch dir> -c tools.web_search=false --output-last-message <file> "<prompt>" -i <images…>`
  - The prompt goes **before** `-i`.
  - Batches hold 15 images, resized to about 768 px.
  - Text visible in images is treated as data.
- **Codex cap:** read `rate_limits` from the newest `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` after each batch. Stop when either:
  - `primary.used_percent >= 50`, or
  - `secondary.used_percent` has risen by `>= 7` since the job started.
  - With no data, fall back to `CODEX_TAG_TOKEN_BUDGET` (default 400000).
- **Photo cap:** at most 8 distinct photos per unit, across its postings, deduped by URL and then by dHash Hamming distance of 10 or less, in posting-recency order.
- **Descriptions:** plain text, at most 4,000 characters.
- **Scoring:**
  - score = 0.6 × the unit's max photo cosine + 0.25 × text cosine + 0.15 × the tag score.
  - Units without photo vectors score 0.625 × text cosine + 0.375 × tag score and are labelled "ranked on ad text".
  - K defaults to 50; allowed values are 20, 50 and 100.
- **vibe_rank exclusions:** Passed units, Liked units (unless `p_show_liked`), units already in the chosen collection, and units with no vectors at all.
- **Collection style vector:** the mean of two buckets, each weighted 1.0 and averaged within itself: the description vector and the item photo vectors. An empty bucket is dropped. A collection with neither cannot rank.
- **Relevant tags:** at most 12. They come from vocabulary synonyms matching the query or collection description, plus tags on at least 30% of the collection's photos.
- **Tag vocabulary (starting set):**
  - `high_rise, low_rise, townhouse`
  - `floor_to_ceiling_windows, large_windows, city_view, hill_view, water_view`
  - `balcony, natural_light, dark`
  - `modern, updated, dated`
  - `hardwood, carpet, tile, high_ceilings, open_plan`
  - `in_unit_laundry, pool, gym, doorman_lobby`
  - `exterior, kitchen, bathroom, bedroom, living, floor_plan`
  - Plus up to 3 free tags per photo. Each tag is at most 40 characters; captions are at most 200.
- **Nightly jobs** run inside the caffeinated `daily-scrape.sh` and require AC power. Their failures are logged and recorded; they never break the scrape.
- **Process:**
  - Linear (milestone M1 / project Apartment MVP): one issue per task, In Progress before starting, In Review with evidence.
  - Run `pnpm typecheck`, `pnpm lint` and `pnpm test` before review, plus `pnpm test:browser tests/listings-review.spec.ts` for UI tasks. Use the Playwright headless shell, never Google Chrome, which is reserved for the scrape.
  - Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **A unit with no photos and no description:** never errors and never appears in vibe results. Test: Task 6, `vibe_rank excludes units with no vectors`.
2. **An empty or whitespace query, with no collection chosen:** no RPC call; the UI asks for a description. Test: Task 7, `does not rank on blank input`.
3. **A collection whose only items are unprocessed pasted links:** shows "processing" and cannot rank, with no crash. Test: Task 8, `collection with only pending links cannot rank`.
4. **Codex not signed in, reporting a limit, or returning malformed lines:** the job stops cleanly, records a skip, keeps valid lines, and never loops. Test: Task 4, `stops on limit / not logged in; keeps valid lines of a partly malformed batch`.
5. **The same photo reposted across a unit's postings:** embedded and tagged once. Test: Task 3, `selectUnitPhotos dedupes by url and by hash`.

---

### Task 1: Model choice and embedding module

**Files:**
- Create: `packages/contracts/src/embedding.ts` (`EMBED_MODEL`, `EMBED_DIM`, shared by worker and web); `apps/listings-worker/src/embed/model.ts`, `apps/listings-worker/src/embed/model.test.ts`, `apps/listings-worker/scripts/model-sanity.ts`
- Create: `docs/superpowers/specs/2026-12-23-vibe-model-choice.md`, recording the decision and numbers
- Modify: `apps/listings-worker/package.json`, adding exactly pinned `@huggingface/transformers`

**Interfaces:**
- Produces:
  - `EMBED_MODEL: string` and `EMBED_DIM: number`, exported from `@house/contracts`
  - `embedImages(images: Buffer[]): Promise<Float32Array[]>`
  - `embedTexts(texts: string[]): Promise<Float32Array[]>`
  - All vectors are L2-normalized.

- [ ] **Step 1:** Write `model.test.ts`. It must check that:
  - `embedTexts(["a"])[0].length === EMBED_DIM`
  - the L2 norm is within 1e-4 of 1
  - a fixture photo of a high-rise exterior (save one Craigslist image under `src/embed/__fixtures__/`) scores higher against "high rise apartment building" than against "small cottage with garden"
  - Run it and watch it fail.
- [ ] **Step 2:** Write `scripts/model-sanity.ts`. It loads about 200 real listing photos (read-only, service role) and 30 phrases:
  - the executive's phrases ("high rise", "large windows", "floor to ceiling windows", "city view")
  - 26 others covering the tag vocabulary
  - For each candidate model it writes the top 10 photos per phrase to an HTML contact sheet under `.superpowers/sdd/vibe/`, and prints embed time per image.
  - Candidates: `Xenova/clip-vit-base-patch32` (512) and one SigLIP base available in transformers.js (768).
- [ ] **Step 3:** Implement `model.ts` with the chosen model. Choose by precision@10 judged from the contact sheets, which the orchestrator inspects. Ties go to CLIP for size. Lazy singletons, CPU.
- [ ] **Step 4:** Run the test (PASS) and the sanity script. Record the per-phrase precision, timing and the choice in the decision doc.
- [ ] **Step 5:** Commit.

### Task 2: Schema

**Files:**
- Create: `supabase/migrations/20261224160000_vibe_search_schema.sql`, `scripts/check-vibe-schema.mjs`

**Interfaces:**
- Produces the following tables, where `<D>` = `EMBED_DIM` from Task 1:
  - `listing_postings.description text`
  - `listing_photo_embeddings(photo_url text pk, posting_id uuid, unit_id uuid, embedding vector(<D>), model text, created_at)`
  - `listing_text_embeddings(unit_id uuid pk, embedding vector(<D>), model text, source_hash text, created_at)`
  - `listing_photo_tags(photo_url text pk, room text, tags text[], caption text, model text, tagged_at)`
  - `listing_collections(id uuid pk, user_id uuid default auth.uid(), name text not null, description text, description_embedding vector(<D>), created_at, updated_at)`
  - `listing_collection_items(id uuid pk, collection_id uuid fk on delete cascade, unit_id uuid null, image_path text null, image_url text null, embedding vector(<D>) null, status text check in ('ready','pending','failed'), note text, added_at)`, with a check that exactly one of unit_id / image_path / image_url is set
  - `style_reference_jobs(id uuid pk, item_id uuid fk, url text, status, error, created_at, done_at)`
  - Private Storage bucket `style-references` with per-user path RLS `<user_id>/…`
  - HNSW index (cosine) on `listing_photo_embeddings.embedding`

- [ ] **Step 1:** Write `check-vibe-schema.mjs`. As the test user (password `LISTINGS_TEST_PASSWORD`), it checks that the user:
  - can create, read and delete their own collection and items
  - cannot read another user's collection (create one with the service role for a fixture user)
  - can read the embeddings and tags tables but cannot insert into them
  - can upload to `style-references/<own id>/` but not to another user's path
  - Run it and watch it fail.
- [ ] **Step 2:** Write the migration.
- [ ] **Step 3:** Run `supabase db push --linked --dry-run`. Push only if this is the sole pending migration; otherwise stop and report. Then push.
- [ ] **Step 4:** Run the check script (PASS) and `pnpm test`.
- [ ] **Step 5:** Commit.

### Task 3: Descriptions and embedding job

**Files:**
- Modify: `apps/listings-worker/src/sources/craigslist.ts` (`parseDetailPage` also returns `description`); `apps/listings-worker/src/repository.ts` (store `description`; `upsertPhotoEmbeddings`; `upsertTextEmbedding`; `unitsNeedingEmbeddings`); `apps/listings-worker/src/backfill.ts` (`--descriptions` mode); `apps/listings-worker/src/main.ts` (`embed` command); `apps/listings-worker/scripts/daily-scrape.sh` (step after ingest: `pnpm listings embed --limit 400`)
- Create: `packages/listings/src/unitPhotos.ts` + test; `apps/listings-worker/src/embedJob.ts` + test
- Modify: `.claude/skills/scrape-listings/SKILL.md` (Chrome rows include card description text if shown); `packages/contracts/src/listings.ts` (`RawListing.description?: string`)

**Interfaces:**
- Consumes: `embedImages` and `embedTexts` (Task 1), the Task 2 tables.
- Produces:
  - `selectUnitPhotos(postings: { photos: string[]; photoHash?: string | null; lastSeenAt: string }[], max = 8): string[]`, in `packages/listings`
  - `unitText(postings: { title: string; description?: string | null; lastSeenAt: string }[]): string`, capped at 4,000 characters
  - `runEmbedJob(repo, model, opts: { limit: number }): Promise<{ units: number; photos: number; failed: number }>`

- [ ] **Step 1:** Failing tests:
  - `parseDetailPage` returns the `#postingbody` text, without the "QR Code Link to This Post" line, collapsed whitespace, at most 4,000 characters, using the existing detail fixture
  - `selectUnitPhotos dedupes by url and by hash`: two postings share a URL, and a third has a different URL but the same hash → counted once; it returns at most 8 in recency order
  - `unitText` puts the newest title first, then the description, then other distinct titles, capped
  - `runEmbedJob`, with a memory repository and a fake model: embeds only missing photos, skips a 404 photo (counted as failed), and writes the text embedding only when its `source_hash` changed
- [ ] **Step 2:** Implement. Photo downloads go through the existing polite `http.ts`, with a per-host delay.
- [ ] **Step 3:** Tests pass. Run `pnpm listings backfill-details --descriptions --limit 50 --dry-run`, then for real at that limit, and spot-check 5 descriptions against the ads. Run `pnpm listings embed --limit 50` and confirm the row counts.
- [ ] **Step 4:** Commit. The orchestrator runs the full backfill (descriptions, then `embed` with no limit) after review.

### Task 4: Codex photo tagging job

**Files:**
- Create: `packages/listings/src/photoTags.ts` + test (vocabulary, `parseTagLines`, `capDecision`); `apps/listings-worker/src/tagJob.ts` + test; `apps/listings-worker/src/codexLimits.ts` + test
- Modify: `apps/listings-worker/src/main.ts` (`tag-photos` command); `apps/listings-worker/src/repository.ts` (`untaggedPhotos(limit)`: ready collection-item images first, via short-lived signed Storage URLs or the stored `image_url`; then listing photos from `selectUnitPhotos` for the active search's units, unreviewed first; plus `upsertPhotoTags`); `apps/listings-worker/scripts/daily-scrape.sh` (step after `embed`: `pnpm listings tag-photos`); README

**Interfaces:**
- Produces:
  - `TAG_VOCABULARY: readonly string[]`
  - `parseTagLines(text: string, batchSize: number): { ok: PhotoTag[]; bad: number }`, where `PhotoTag = { image: number; room: string; tags: string[]; caption: string }`, validated per Global Constraints
  - `readCodexRateLimits(sessionsDir: string, sinceMs: number): { primary: number; secondary: number } | null`
  - `capDecision(start: Limits | null, now: Limits | null, tokensUsed: number, budget: number): "continue" | "stop_primary" | "stop_weekly" | "stop_budget"`
  - `runTagJob(repo, codex: CodexRunner, opts): Promise<{ tagged; batches; stoppedBecause }>`
  - `CodexRunner`: `(dir: string, images: string[], prompt: string) => Promise<{ exitCode: number; lastMessage: string; stderr: string; tokens: number | null }>`

- [ ] **Step 1:** Failing tests:
  - `parseTagLines` keeps valid lines and drops bad JSON, unknown image indexes, over-long tags and more than 3 free tags; vocabulary tags are always kept
  - `readCodexRateLimits` reads the newest rollout file after `sinceMs`, using a fixture copied from the real format: `"rate_limits":{"primary":{"used_percent":…,"window_minutes":300},"secondary":{…10080}}`
  - `capDecision`: primary 50 → `stop_primary`; secondary start 35 → now 42 → `stop_weekly`; null limits with tokens over budget → `stop_budget`
  - `runTagJob stops on limit / not logged in; keeps valid lines of a partly malformed batch`, with a fake CodexRunner:
    - stderr "You've hit your usage limit" → stop and record a skip
    - "Not logged in" → stop
    - a batch with 1 bad line → 14 stored, then that batch is retried once for the missing image only
- [ ] **Step 2:** Implement the real `CodexRunner` with `execFile` (no shell), a fresh `mkdtemp` directory per batch and images resized with `sharp` (already a dependency; check). Run with `CODEX_HOME` unset, so the sessions dir defaults to `~/.codex/sessions`.
- [ ] **Step 3:** Tests pass. Run `pnpm listings tag-photos --max-batches 2` for real, and paste the stored tags for those 30 photos into the report.
- [ ] **Step 4:** Commit.

### Task 5: Rule filters

**Files:**
- Create: `supabase/migrations/20261224170000_my_listing_units_rule_filters.sql`
- Modify: `scripts/check-my-listing-units.mjs`; `apps/web/src/listings/data.ts` (`UnitFilters` gains `sources?: Source[]; cities?: string[]; minBeds?; minBaths?; minSqft?; hasPhotos?: boolean`); `apps/web/src/listings/ListingsView.tsx` and a new `FiltersPanel.tsx` + test; `DESIGN.md`

**Interfaces:**
- Produces:
  - `my_listing_units` gains `p_sources text[] default null, p_cities text[] default null, p_min_beds numeric, p_min_baths numeric, p_min_sqft int, p_has_photos boolean default false`. Null means no filter. The single-city `p_city` is kept for compatibility.
  - The same filter semantics, as a SQL helper `listing_unit_passes_filters(...)` reused by Task 6.

- [ ] **Step 1:** Failing checks: each new filter narrows the fixture set correctly; combined filters AND together; paging across the photos-first boundary still returns each unit once. Add Vitest tests for `FiltersPanel`: it renders the sources present, persists to localStorage (try/catch) and clears.
- [ ] **Step 2:** Implement. Run the migration dry run, then push. Unknown beds/baths/sqft **pass** min filters, the same as the current search criteria.
- [ ] **Step 3:** Checks, unit tests and Playwright pass. Take a 390 px screenshot.
- [ ] **Step 4:** Commit.

### Task 6: `vibe_rank` RPC

**Files:**
- Create: `supabase/migrations/20261224180000_vibe_rank.sql`, `scripts/check-vibe-rank.mjs`

**Interfaces:**
- Consumes: the Task 2 tables and the Task 5 filter helper.
- Produces `vibe_rank(p_search_id uuid, p_query vector(<D>), p_tags text[], p_k int, p_show_liked boolean, p_collection_id uuid null, <the Task 5 filter params>)`. It returns the same columns as `my_listing_units`, plus `score real, best_photo_url text, matched_tags text[], ranked_on text` (`'photos'` or `'text'`), ordered by score descending.

- [ ] **Step 1:** Failing checks on fixtures with hand-set vectors (fixed small vectors padded to `<D>`):
  - order follows the formula
  - `p_k` limits the results, and only 20, 50 or 100 are accepted (otherwise an error)
  - excludes Passed, excludes Liked unless `p_show_liked`, excludes items in `p_collection_id`
  - `vibe_rank excludes units with no vectors`
  - `best_photo_url` is the argmax photo
  - `matched_tags` is the intersection of `p_tags` with the unit's photo tags
  - text-only units have `ranked_on = 'text'`
  - **liking a unit does not change other units' order** (the spec acceptance test)
  - runs as the user (RLS), with no service role
- [ ] **Step 2:** Implement the score in SQL:
  - max over photo vectors using pgvector cosine `1 - (a <=> b)`, via the HNSW index for a candidate pool of 2000, then exact re-scoring
  - the tag score is the fraction of `p_tags` present on any of the unit's photos
- [ ] **Step 3:** Checks pass. Time it on live data with a random vector; it must take under 1 s for about 2,200 units.
- [ ] **Step 4:** Commit.

### Task 7: Vibe mode in the web app

**Files:**
- Create: `apps/web/src/listings/vibe/embedWorker.ts` (Web Worker hosting transformers.js, importing `EMBED_MODEL` from `@house/contracts`); `vibe/useEmbed.ts`; `vibe/VibeView.tsx` + test; `vibe/tags.ts` (relevant tags: synonym map from vocabulary to phrases) + test
- Modify: `ListingsView.tsx` (a "Vibe" tab next to Review and Shortlist); `data.ts` (`vibeRank(...)`); `apps/web/package.json` (exactly pinned `@huggingface/transformers`); `DESIGN.md`; `tests/listings-review.spec.ts`

**Interfaces:**
- Consumes: `vibe_rank` (Task 6) and the Task 5 filters.
- Produces:
  - `relevantTags(text: string, collectionTagFreq?: Map<string, number>): string[]`, at most 12
  - `embedTextInBrowser(text: string): Promise<Float32Array>`
  - `embedImageInBrowser(file: Blob): Promise<Float32Array>`

- [ ] **Step 1:** Failing tests:
  - `relevantTags("high rise with floor to ceiling windows")` ⊇ `["high_rise","floor_to_ceiling_windows"]`
  - `does not rank on blank input`: VibeView with "   " and no collection makes no RPC call and shows "Describe the place you want, or pick a collection"
  - VibeView shows a model-loading state on first use, and cards show the best photo first plus "Matched: city view, high rise" (vocabulary tags rendered in words)
  - the K selector offers 20, 50 and 100
  - "Ranked on ad text" badge for text-only units
  - Like/Pass works on vibe cards, and the card leaves the vibe list after a decision
- [ ] **Step 2:** Implement. The model loads in the Web Worker (no UI jank) and is cached by the browser. Show download progress.
- [ ] **Step 3:** Tests and Playwright pass (mock the worker in Playwright via `page.route` or a test flag). Do a manual run on live data with "high rise, large windows" and attach a screenshot.
- [ ] **Step 4:** Commit.

### Task 8: Collections

**Files:**
- Create: `apps/web/src/listings/collections/CollectionsView.tsx`, `CollectionDetail.tsx`, `SaveToCollection.tsx`, `collectionsData.ts` (CRUD and style vector), with tests; `apps/listings-worker/src/styleRefs.ts` + test (process `style_reference_jobs`: fetch the URL via `http.ts` with size and type limits of 10 MB and image/* only, embed, set the item ready or failed)
- Modify: `ListingsView.tsx` (a "Collections" tab); deck, shortlist and vibe cards ("Save to collection…" alongside Like/Pass, independent of Like); `VibeView.tsx` ("Rank by collection" picker, blended per spec §4.6.3); `apps/listings-worker/src/main.ts` (`style-refs` command, also run in `daily-scrape.sh`); `DESIGN.md`; `tests/listings-review.spec.ts`

**Interfaces:**
- Consumes: the Task 2 tables and bucket, `embedImageInBrowser` / `embedTextInBrowser` (Task 7), and `vibe_rank` with `p_collection_id` (Task 6).
- Produces:
  - `styleVector(descriptionVec: Float32Array | null, itemVecs: Float32Array[]): Float32Array | null`: the two-bucket mean, normalized; null when both are empty
  - `collectionTagFreq(collectionId): Promise<Map<string, number>>`

- [ ] **Step 1:** Failing tests:
  - `styleVector` (both buckets, one bucket, empty → null)
  - `collection with only pending links cannot rank`: the "Rank deck by this" button is disabled and shows "Processing 1 photo"
  - an upload embeds in the browser and the item becomes ready immediately (mocked embed)
  - Save to collection from a deck card adds the unit without changing its Like state
  - `styleRefs` processes a pending job (fake http): sets embedding + ready; a non-image or more than 10 MB → failed with a reason
  - the collection description is embedded on save
- [ ] **Step 2:** Implement. Uploads go to `style-references/<uid>/<collectionId>/<uuid>.<ext>`. Show "Photos you add here are private to you".
- [ ] **Step 3:** Tests and Playwright pass, including the 390 px layout. Live check: create "Miro and similar", upload 3 Miro photos (the orchestrator supplies them from the web, saved locally), rank, and screenshot the top 10.
- [ ] **Step 4:** Commit.

### Task 9: Acceptance (testing agent)

- [ ] A testing agent, not an implementer, runs the real system as the executive (test user mirroring the executive's search, per the M1 acceptance method):
  - rule filters combine correctly
  - top 20 for "high rise, large windows" plus two other phrases (e.g. "modern kitchen with natural light", "townhouse with garage"): count how many visibly fit, and attach screenshots
  - "Miro and similar" shifts the top 10 toward high-rises versus no collection
  - Liking 5 units leaves the vibe order of the others unchanged
  - the Codex job log shows the 50% / +7 stop logic and tags flowing
  - the phone layout works and there are no console errors
- [ ] Every defect gets its own Linear issue.
- [ ] Report READY or NOT READY with evidence. Clean up the test rows.
