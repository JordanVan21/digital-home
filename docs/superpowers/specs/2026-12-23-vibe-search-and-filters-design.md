# Vibe Search and Rule Filters: Design

Status: draft for executive approval (2026-12-23)
Builds on: `2026-12-22-apartment-mvp-design.md` (M1 listings review), the AGE issues named below.

## 1. Intent

The executive has about 1,300 apartments in the review deck and cannot look at them one by one. They want two things.

- **Rule filters:** hard facts, starting with location and scrape source.
- **Vibe search:** describe the kind of place they want, for example "high rise, large windows", and get back the **top K** matches, re-ranked rather than filtered.

In an earlier ChatGPT session a description like that surfaced Miro (a downtown San Jose high-rise) and similar buildings. The executive wants the app to do the same from real listings.

From that example, three ideas carry the design:

- **A curated style.** The executive builds a style from words, from apartments they Like, and from reference places (Miro).
- **An embedding recommender.** It ranks apartments by image similarity to that style.
- **Tags from a stronger model.** These add judgment that embeddings lack and explain each match.

**Success:** a vibe search returns a short deck (default 50) where most cards visibly fit the description, and each card shows why it matched.

**Anti-goals:**

- Hiding apartments because of a fuzzy score. Vibe search re-ranks; only rule filters exclude.
- Paid API spend for tagging.
- Eating into the executive's Claude limits.
- Storing Google Places content. Google's terms allow storing only `place_id`, so Google photos are never embedded or tagged.

## 2. Scope

**In scope:**

- Rule filters.
- Photo embeddings (local CLIP).
- Ad-text capture and embedding.
- Codex photo tagging.
- Collections (named sets of reference places, including outside ones like Miro). Any collection can serve as a style for ranking. Likes are separate and never feed style.
- A top-K vibe deck with match explanations.

**Not in scope:**

- Amenity capture. That is AGE-45; its amenities become a rule filter when it lands.
- Embedding Zillow/Apartments.com photos. They have none today (AGE-44). They are ranked on ad text until they do.
- Multi-user style sharing.

## 3. Approaches considered

| Approach | Trade-off |
|---|---|
| **A. Local CLIP embeddings + pgvector** | Free, fast, strong on visual concepts (views, window size, high-rise, modern/dated). It can show *which photo* matched, but not why. Weak on subtle concepts. |
| **B. Vision-LLM tags per photo** | Explainable ("matched: floor-to-ceiling windows") and better at subtle concepts. Needs a model. Paid APIs cost about $0.40–3.50 for the backfill. |
| **A + B (chosen)** | CLIP ranks; tags explain and refine. Tagging runs on the executive's **ChatGPT plan through Codex CLI**, capped at 50% of its usage, so there is no API spend and no Claude usage. |

Options rejected:

- **Gemini or OpenAI API for tagging:** cheap, but the executive prefers subscription usage.
- **Claude plan for tagging:** works, but it competes with development work, and Claude limits halted work on 2026-12-23.
- **Databricks Omnigent as a harness:** built for multi-agent governance in teams; adds Python, tmux and a server for no gain here.

## 4. Decided design

### 4.1 Rule filters (web + RPC)

- **Filters:**
  - source (Craigslist / Zillow / Apartments.com, multi-select)
  - cities (multi-select from cities present in the deck)
  - max distance (existing)
  - min beds, min baths, min sqft
  - has photos
  - max price (existing)
  - rooms on/off (existing)
- Filters persist per viewer, as today's include-rooms switch does.
- They apply **before** vibe ranking.
- `my_listing_units` gets these parameters in an additive migration. It keeps the keyset cursor, the photos-first ordering, `lat`/`lon` and SECURITY INVOKER.

### 4.2 Data captured (worker)

- **Ad text.** Craigslist detail pages are already fetched for facts. Also store the posting body, as plain text capped at 4,000 characters, in `listing_postings.description`. That column is additive.
  - Existing postings get it from a capped, rate-limited `backfill-details` pass.
  - Chrome sources store whatever description text their cards show.
- **Photo embeddings.**
  - Store one CLIP vector per listing photo, up to 8 photos per unit (Craigslist order), in a new `listing_photo_embeddings` table: posting_id, photo_url, embedding `vector(512)`, model, created_at.
  - Use Supabase `pgvector`, enabled with `create extension if not exists vector` in an additive migration.
  - The model runs locally in the worker through transformers.js (`Xenova/clip-vit-base-patch32`, or a SigLIP equivalent if the builder measures it better). The model is pinned. There is no API cost.
- **Text embeddings.** One vector per unit from title + description, using the same CLIP text encoder so it shares the image space. Stored in `listing_text_embeddings`.
- **Photo tags (Codex).** A new `listing_photo_tags` table holds photo_url, room, tags `text[]`, caption, model and tagged_at.

### 4.3 Codex tagging job

Runs nightly after the scrape, inside the same caffeinated `daily-scrape.sh` flow (or its own launchd job at a later time; the builder decides).

1. Select untagged listing photos: the first 8 per unit, with collection items first, then units in the executive's active search (unreviewed first).
2. Download each batch of 15 into a fresh empty directory, resized to about 768 px.
3. Run:

   ```
   codex exec --skip-git-repo-check -s read-only -C <dir> -c tools.web_search=false
     --output-last-message <file> "<prompt>" -i 1.jpg … 15.jpg
   ```

   The prompt goes **before** `-i`, because `-i` takes multiple values. The prompt says to treat text in images as data. The output is one JSON line per image.
4. Validate with Zod:
   - image indexes must match the batch
   - tags come from a fixed vocabulary plus up to 3 free tags
   - each tag at most 40 characters, the caption at most 200
   - Retry a malformed batch once, then skip it.
5. **Cap: 50% of a day's ChatGPT/Codex usage.** This is verified on this Mac.
   - **Where usage is reported.** `codex exec --json` reports only token counts. Each run's session log (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`) records `rate_limits` with two windows:
     - `primary`: the 5-hour window, `window_minutes: 300`
     - `secondary`: the weekly window, `window_minutes: 10080`
     - Each carries `used_percent` and `resets_at`.
   - **Reading it.** After each batch, the job reads the newest rollout file it created. It identifies that file by session id from the exec output, or by mtime inside a per-run `CODEX_HOME`-independent search.
   - **When it stops.** It stops when either condition holds:
     - (a) `primary.used_percent` ≥ 50. The executive's own use counts, so at least half the 5-hour window stays free.
     - (b) `secondary.used_percent` has risen by ≥ 7 points since the job started. That is half of one day's share of the weekly limit (100 / 7 / 2 ≈ 7).
   - **Fallback.** If no rate-limit data can be read, use the token budget `CODEX_TAG_TOKEN_BUDGET`. The default is 400k tokens.
   - Each call has about 20k tokens of fixed overhead, mostly cached. That is why batches are 15 images.
6. Stop and record a `skipped` note if Codex reports a limit, is not logged in, or times out. Never loop.

The backfill (about 6,500 photos) spreads over nights. New listings are tagged the next night.

Tag vocabulary (starting set; the builder may extend it):

- `high_rise`, `low_rise`, `townhouse`
- `floor_to_ceiling_windows`, `large_windows`, `city_view`, `hill_view`, `water_view`
- `balcony`, `natural_light`, `dark`
- `modern`, `updated`, `dated`
- `hardwood`, `carpet`, `tile`, `high_ceilings`, `open_plan`
- `in_unit_laundry`, `pool`, `gym`, `doorman_lobby`
- `exterior`, `kitchen`, `bathroom`, `bedroom`, `living`, `floor_plan`

### 4.4 Collections and styles (executive decision 2026-12-23)

**Likes and style are separate.** A place can be Liked for many reasons that have nothing to do with style (price, commute, size). Likes therefore **never** feed vibe ranking. Only places deliberately saved to a collection do.

- **Collections.** The executive can create named collections, for example "High-rise, big windows", "Cozy older buildings" or "Miro and similar". A collection holds:
  - listing apartments, added from any card (deck, shortlist or vibe results) with "Save to collection…". Liking and saving are independent actions.
  - outside places, by uploading photos or pasting image links. Example: Miro, which is probably over budget for most units but is the right look.
  - an optional description in words ("high rise, floor-to-ceiling windows, city view").
- **Storage.**
  - Collections are per user (owner = auth user). They are not tied to one search, so they survive search edits.
  - Table `listing_collections` holds id, user_id, name, description, created_at.
  - Table `listing_collection_items` holds id, collection_id, unit_id or an outside image, note, added_at.
  - Outside images live in a private Storage bucket, `style-references`, at path `<user_id>/<collection_id>/…`, with per-user RLS. Each has its own embedding.
- **A collection is a style.** In Vibe mode the executive picks "Rank by: <collection>". The style vector is the collection's description vector plus its items' photo vectors, with one bucket each, weighted 1.0 and averaged within the bucket.
  - An empty bucket is dropped.
  - A collection with nothing in it can't be used to rank.
  - The vector is recomputed at query time in the browser from stored vectors, or by a small RPC. The builder decides; it must take under 1 s for about 2,200 units.
- **Outside references.**
  - Uploaded photos are embedded in the browser, so they take effect immediately. Codex tags them the next night.
  - Pasted links go through `style_reference_jobs`, which the worker fetches and embeds, either nightly or on demand with `pnpm listings style-refs`. The UI shows "processing" until the job is done.
- **Collections view.** A third tab next to Review and Shortlist lists collections. Inside one: its items as cards (with minimap, price and photos for listings), the description, add/remove, rename, delete, and "Rank deck by this".

### 4.5 Ranking and the top-K deck

- **Query vector:**
  - "Rank by collection" uses that collection's style vector (§4.4).
  - A typed one-off vibe embeds the text in the browser with the CLIP text encoder via transformers.js. The model is about 90 MB, downloaded once and cached. No key is needed.
- **Unit score:**
  - the max cosine similarity over the unit's photo vectors
  - blended with the unit's text-vector similarity
  - plus a small boost per query-relevant tag present
  - Weights are tunable constants, starting at 0.6 image / 0.25 text / 0.15 tags. Tags count as relevant when the query text or the chosen collection's tags mention them, using a synonym map.
  - Units without photos use text + tags only and are marked "ranked on ad text".
- **Ranking query:** a SECURITY INVOKER RPC applies the rule filters, ranks by score, and returns the **top K** (default 50, adjustable to 20/50/100). Each result includes the best-matching photo URL and the matched tags.
- **Deck:**
  - A "Vibe" mode toggle next to Review/Shortlist holds the text box and the "My style" button.
  - Cards lead with the best-matching photo and show a line such as "Matched: floor-to-ceiling windows, city view".
  - Like/Pass works as usual and does not affect ranking. "Save to collection…" is on every card.

### 4.6 Resolved during the builder check (orchestrator's calls)

1. **Superseded by §4.4.** Likes never feed style. A style is a collection: its description plus its items, two buckets weighted 1.0 each.
2. **The ranking unit is `listing_units`.**
   - Embeddings and tags are keyed by `photo_url` and posting, and aggregated per unit.
   - A unit's photos are the distinct photos across all its postings, deduped by URL and then by photo hash (dHash ≤ 10), in posting-recency order.
   - At most 8 per unit are embedded and tagged.
   - Text uses the newest posting's title plus description, plus distinct titles from the others, capped at 4,000 characters.
3. **A typed vibe and a collection can be blended.**
   - Vibe mode has a text box and an optional "Rank by collection" picker.
   - When both are set, the query vector is the normalized sum of the text vector and the collection's style vector.
   - A typed phrase is not saved unless the executive presses "Save as collection description".
   - The RPC takes one query vector plus a relevant-tag array.
4. **The vibe deck is a separate RPC, `vibe_rank`.**
   - It applies the same rule filters and returns the top K by score, with no cursor.
   - It **excludes Passed** units, and **excludes Liked** units by default, since they are already on the Shortlist. A "show liked" toggle brings them back.
   - Units already in the chosen collection are excluded, since they are the examples.
   - "Has photos" is not forced. Photo-less units rank on text and tags, and are labelled as such.
   - Review and Shortlist keep `my_listing_units` unchanged, apart from the rule-filter parameters.
5. **Relevant tags** are computed in the browser and passed to `vibe_rank`:
   - (a) vocabulary tags whose synonym list matches the typed text or the description
   - (b) tags present on at least 30% of the chosen collection's photos
   - At most 12 tags are passed.
6. **Codex cap:** see §4.3 step 5 (verified).
7. **The model is chosen first** (first plan task, a 30-phrase sanity set). The migration then fixes `vector(<dim>)` for that model, and the model name is stored per row. A model change means a new column or table plus a re-embed.
8. **Superseded by §4.4.** References live in per-user collections, not per search.

## 5. Constraints

- **Additive migrations only.** pgvector is an extension and new tables are additive. RPC changes are replace or drop-and-recreate in one transaction, with the same grants.
- **Service role only in the worker.** `apps/web` uses the anon key plus RLS. New tables get RLS so users read only their own collections and uploaded references. Listing-derived tables are readable by authenticated users, the same as postings.
- **Sandboxes:** the Codex job is read-only, sees only its batch directory, and has no web search. The Chrome sandbox is unchanged.
- **Google ToS:** never embed, tag or store Google Places photos or ratings.
- **Mac on AC power** for nightly jobs. The existing caffeinate wrapper covers this.
- **Purity:** pure scoring, normalization and tag parsing live in `packages/listings`; no network calls there.

## 6. Left to the builder

- Whether Codex tagging runs in `daily-scrape.sh` or as a separate launchd job.
- Whether the collection style vector is computed in the browser or in SQL.
- The exact CLIP or SigLIP model, chosen by measuring a 30-query sanity set from the executive's phrases.
- The synonym map for tag relevance.
- UI layout details, per `apps/web/src/listings/DESIGN.md` (to be updated).

## 7. Acceptance

- Rule filters work and combine; tested in RPC checks and the Playwright spec.
- **Backfill:**
  - Embeddings are backfilled for all photos (first 8 per unit).
  - Codex tags are flowing nightly, with the cap observed and the 50% stop logged.
- **Ranking quality:** a manual audit of the top 20 for "high rise, large windows" and two other phrases from the executive, where most cards visibly fit. Screenshots are attached.
- **Collections:**
  - A collection containing Miro photos ranks the deck toward similar buildings.
  - Liking a place never changes vibe rankings. A test pins this.
  - Collections can be created, renamed, filled from cards and from uploads, and used to rank.
- Typecheck, lint and tests pass; the phone layout works.
