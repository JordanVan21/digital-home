# Listings worker

Scrapes apartment listings (Craigslist directly; Zillow and Apartments.com through Claude in Chrome) into Supabase, deduplicates them into
units, and records one `scrape_runs` row per attempt. Runs on the executive's Mac with
the service-role key from the repo-root `.env` (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`);
it exits with a clear message if either is missing.

## Commands (from the repo root)

```sh
pnpm listings:once                 # every scraped search (see "Which searches") x traditional source, once
pnpm listings:once --force         # ... even if that source already ran ok today
pnpm listings ingest results.json --source zillow [--complete]
pnpm listings ingest --skip zillow --reason "blocked by captcha"
pnpm listings ingest zillow-gallery-2026-12-25.json --source zillow --gallery   # photo galleries (AGE-58)
pnpm listings backfill-details [--limit 100] [--source craigslist]
pnpm listings backfill-details --units-since 2026-12-23T09:46:53Z   # only units made since then
pnpm listings backfill-details --missing-facts [--limit N]   # read pages of postings with no sourced beds, photos or not (AGE-24)
pnpm listings backfill-details --recheck-counts [--limit N]   # re-read pages whose beds/baths may be wrong, correct them (AGE-26)
pnpm listings fill-cities [--dry-run] [--limit N]   # city from the map pin for units with none; no listing site (AGE-26)
pnpm listings classify [--dry-run]                  # label stored ads apartment / room / not_housing from title + housing type; no listing site (AGE-27)
pnpm listings dedupe [--dry-run] [--limit 50] [--exclude <unitId,unitId>]
pnpm listings backfill-facts [--limit N]   # fill postings' own facts from stored data, no network
pnpm listings split [--dry-run] [--exclude <unitId,unitId>] [--exclude-file <path>]
pnpm listings places-match [--limit N] [--dry-run] [--refresh-days 30] [--audit]   # Google place id per apartment unit (AGE-47)
pnpm listings tag-photos [--max-batches N] [--deadline-minutes 120]   # Codex photo tags for vibe search (AGE-51)
pnpm --filter @house/listings-worker seed-search [--email you@example.com]
```

`pnpm listings <args>` passes its arguments straight to the CLI (no `--` needed).

- **once** prints one row per search x source: status, found, new, updated, merged,
  filtered (sum), gaps (sum), parse failures, skipped details and duration. Exit code
  is 1 if any run failed (2 for a usage error, 3 if the worker crashed). A search and source whose run for today (America/Los_Angeles)
  already finished `ok` is skipped ("already ran ok today") unless `--force`.
- **ingest `<file>` `--source`** takes a JSON array of listings (the `RawListing`
  shape), for sources scraped outside the worker (e.g. through Chrome). Each element is
  validated; invalid elements and elements whose `source` differs from `--source` are
  counted as parse failures and never abort the run. It runs the normal pipeline
  (dedup, staleness guard, gaps, run record) for every active search. Detail pages are
  not fetched. It is not subject to the same-day skip: re-ingesting is idempotent.
  Relative paths are resolved from where `pnpm` was run (`INIT_CWD`), not the package
  directory. Units are marked possibly gone after the run **only with `--complete`**
  (the file covers every result page); without it a partial file only adds and refreshes.
- **ingest `--skip` `--reason`** records a `skipped` run (with the reason) for every
  active search, so a source that could not be scraped today is visible, not silent.
- **ingest `<file>` `--source zillow|apartments_com` `--gallery`** merges a gallery file
  (`[{ "url", "photos" }]`, see "Full photo galleries" below) into the postings at each
  URL. It holds the source's lock, writes **no** `scrape_runs` row and **never** marks
  anything stale; `--complete` and `--skip` are refused with it. It prints `entries /
  postings_updated / photos_added / units_filled / empty / marked_no_photos / unknown_urls
  / refused_pages / rejected_photos / parse_failures`. Exit 1 only if the source was busy
  or the deadline passed, 2 for an unreadable file.
- **backfill-details** re-reads the detail pages of stored, non-fixture postings that
  have no photos, oldest first, at the polite pace (≥ 2 s per host), up to `--limit`
  (default 100). Photos found go on the posting; sqft, street, postal, location and the
  primary photo (with its photo hash) fill the unit's missing fields and never overwrite.
  It prints `selected / fetched / updated / no_photos / gone / failed / units_filled`.
  Pages without photos are marked in the posting's `details_checked_at` and gone posts
  (HTTP 404/410) in `gone_at`, so a rerun skips them; a gone post is never fetched again
  by any backfill. The markers (`details_checked_at`, `facts_checked_at`,
  `counts_checked_at`, `gone_at`) are columns that ingest never writes (AGE-26: kept in
  `raw` they were wiped by every sighting and by each other); other failures are
  retried next pass. Three failures in a row stop the pass (exit 1) as a likely block. No
  `scrape_runs` row is written. Background (AGE-21): until the fix, a later run's
  search-page sighting of a known posting replaced its stored photos with `[]`.
- **dedupe** folds duplicate units into the units they duplicate (AGE-22: reposts
  missing beds or baths, or a street without its suffix, used to become new units).
  Every non-fixture unit, newest first, is compared with the older units exactly as
  ingest compares a new posting (near-match lookup, then `matchScore`); the best match
  at or above the threshold is kept and the newer unit merged into it by the
  `merge_listing_units` SQL function (one transaction: postings with their price
  history, search matches, reviews with each user's latest decision, missing fields
  filled, then the unit deleted). It prints one line per pair, `score  kept <= merged`,
  and the totals. `--dry-run` only prints; `--limit` caps the pairs. A real pass holds
  every source's lock (it refuses while a scrape runs); a dry run takes none.
- **backfill-facts** (AGE-24) stores the structured facts already in postings' `raw`
  (JSON-LD or API attributes) as the postings' own facts (beds, baths, size, street, unit,
  pin), with their source, without the network. Nothing from titles or from the unit's own
  values. Ingest and `backfill-details` store structured facts the same way (beds/baths
  read from a title never); `facts_source` records where each came from. A structured
  value replaces one of unknown source and is never overwritten by null or a title.
- **Beds/baths and city** (AGE-26). Craigslist's JSON-LD rounds half baths up (an ad
  saying "2BR / 1.5Ba" carries `numberOfBathroomsTotal: 2`) and leaves out a studio's 0
  bedrooms, so the detail page's "2BR / 1.5Ba" line wins over it and over the search page,
  and a search-page JSON-LD bath count of 2 or more is not used (kept in `raw.ldBaths`).
  `backfill-details --recheck-counts` re-reads the pages of postings whose counts may be
  wrong (beds or baths unknown, or 2+ whole baths; not gone) and overwrites the posting's
  beds/baths with the page's. The unit changes only by consensus of its ads: every ad
  with an exact value (re-read, or not an ambiguous 2+ whole bath count) agrees and no ad
  contradicts it; a half-bath consensus also waits until every ad still holding a whole
  count that may be genuine has been read. Units whose ads disagree are left as they were
  (`conflicts`); those with exact whole and half baths among their ads are printed as
  merge suspects. Each posting gets `counts_checked_at`, so a rerun skips it. Any change
  to a unit's beds, baths, street or unit recomputes its fingerprint; when another unit
  already holds the new one, the old one is kept and the unit is printed as a dedupe
  candidate. A posting with a
  pin and no city gets the city the pin lies in (Census, Nominatim fallback, cached by
  rounded pin) at ingest, but the address fingerprint keeps the ad's own locality;
  `fill-cities` does the same for stored units (a dry run looks up but writes nothing).
- **After a `--recheck-counts` pass** (runbook): run `pnpm listings split --dry-run` and
  `pnpm listings dedupe --dry-run`, review the proposals (start with the printed merge
  suspects and dedupe candidates), then run them for real.
- **split** (AGE-23, AGE-24) re-checks every unit holding 2+ postings for unrelated ads.
  The anchor is the oldest posting with the most data; every other posting must match the
  anchor (or the anchor of a group formed so far) under the current `matchScore`; a
  posting that matches none stays on the unit unless something it says contradicts the
  unit's anchor (missing facts never do), and is judged
  on its own facts where it has them (beds, baths, size, street, unit, pin, photo hash),
  else its title's beds/baths, else the unit's. Photos are fetched and hashed only for
  postings without a stored hash, and only when some posting of the unit has no street of
  its own (images.craigslist.org, ≥ 1 s apart). Each other group becomes a new unit built
  from its postings' facts, with search matches from `evaluateCriteria`. Reviews stay on
  the kept unit. `--dry-run` prints the groups. Locks as `dedupe` does. Afterwards the
  kept unit (and a merged unit after `dedupe`) fills unknown facts from its postings
  (`unitFactsFromPostings`: majority beds/baths/size, most common house-numbered street,
  centroid of pins); a known value every posting contradicts is logged and left.
  `--exclude` and `--exclude-file` keep named units whole; `data/split-keep.txt` (units
  a person kept after the AGE-23 dry run) is always read too.
- **Merges need evidence (AGE-23).** `matchScore` caps a pair below the threshold unless
  both streets are known and the same (suffix-tolerant), or the photos match (Hamming
  ≤ 10) and the size agrees (equal known beds, or known sqft within 10%): a landlord's
  building photo is often shared by every plan. Fingerprints are address keys only; a
  map pin never is one. Ads without structured beds/baths take them from the title
  ("2 BR", "1BD/1BA", "2x1", "Studio", "estudio"); detail pages fill them too.
- **One Craigslist job at a time.** `once` (per search, for the Craigslist source) and
  `backfill-details` take a cross-process lock, `~/Library/Caches/digital-home/craigslist.lock`
  (`{pid, command, startedAt}`, created exclusively, removed on exit, error, SIGINT or
  SIGTERM; a lock whose pid is dead is taken over), because the 2 s per-host spacing is
  per process. If another live job holds it, the command exits 1 with
  `Craigslist is busy: <command> pid <pid> since <time>`; `once` also records that
  search's run as `skipped` with this reason. A file `ingest` holds its own source's lock
  (`zillow.lock`, `apartments_com.lock`) the same way: a second ingest of that source
  records `skipped` runs and exits 1, and a lock that can be taken proves no ingest is
  live, so only then are that source's `running` rows closed early (else the 24 h
  cutoff). A real `dedupe` or `split` holds every real source's lock.
- **Which searches are scraped (AGE-32).** The Supabase project is shared, so any
  account can save a search, but every scrape runs on this Mac, its IP and its Claude in
  Chrome usage. `once`, `ingest` and the Chrome scrape plan (`scripts/active-searches.ts`)
  all use the same policy (`src/searchPolicy.ts`):
  - `LISTINGS_SCRAPE_USER_IDS` in the repo-root `.env` (comma-separated `auth.users` ids),
    when set, keeps only those owners' searches. Others are left out with no row or log
    line. Unset or blank: every account's active searches.
  - Oldest first (`created_at`, then id), so the same searches win every day and the 6 h
    deadline cuts the newest.
  - A radius over 50 mi is skipped: a summary row and a `skipped` scrape run with
    `radius N mi is over the 50 mi limit`, so the owner sees why.
  - At most 5 searches per run; the newer ones are skipped the same way
    (`over the 5-search limit per run`). A radius-skipped search does not use up a slot.
  The plan script prints its skips on stderr; `ingest` of that file records them.
  `split` still records matches for every active search (it scrapes nothing).
- **Known values are never erased on update:** a sighting without photos keeps the
  stored photos, and one without a parsed price keeps the stored price (and is not
  flagged `price_unknown`).
- **seed-search** inserts the default search ("Fremont 25 mi under $3,000", from
  `DEFAULT_SEARCH`) for the user with `--email` (default `jeffrey.guo00703@gmail.com`),
  unless that user already has an active search with that label.

## Daily schedule (launchd)

```sh
apps/listings-worker/scripts/install.sh [path-to-main-checkout]   # default: this checkout
apps/listings-worker/scripts/uninstall.sh
```

`install.sh` renders `launchd/com.digitalhome.listings.plist.template` to
`~/Library/LaunchAgents/com.digitalhome.listings.plist` with absolute paths, unloads any
existing copy (`launchctl bootout`), and loads it (`launchctl bootstrap gui/$UID`). It
runs `scripts/daily-scrape.sh` (Craigslist via `pnpm listings:once`, then Zillow and
Apartments.com through Claude in Chrome, see below) at 08:00 every day (the Chrome step only on Mondays and Thursdays) from the given checkout, so point it at the
checkout that stays on the branch you want to run. `install.sh --render-only` renders
without loading (set `PLIST_OUT_DIR` to render elsewhere).

A sleeping Mac does not run launchd jobs on time (a missed job runs on wake). To wake it
first, the executive runs once:

```sh
sudo pmset repeat wakeorpoweron MTWRFSU 07:55:00
```

**Power.** The wake schedule only wakes the Mac; it does not keep it awake. Once
running, `daily-scrape.sh` re-runs itself under `caffeinate -i -s`, which keeps the Mac
awake until the script ends, but `-s` only holds while the Mac is **on AC power**.
(`caffeinate` keeps the script in the job's own PID and holds the assertion from a
helper process, so launchd's TERM still reaches the script.) On
battery a closed lid still sleeps the Mac within a minute, and the Chrome run dies with
"Your computer went to sleep mid-response" (this happened in the AGE-16 validation run,
AGE-41). So keep the Mac plugged in for the 08:00 run. Without `caffeinate` (not macOS)
the script logs "caffeinate not found; the Mac may sleep during this run" and carries on.

Logs: `~/Library/Logs/digital-home/listings.log` (stdout: ISO-timestamped start and end lines with exit code and duration, plus the count table) and `listings.err.log` (stderr). Each is trimmed to its last 5,000 lines whenever the worker starts.

**Deadline.** `once` and `ingest` accept `--deadline-minutes <n>` (default 360). If the run is still going then, the in-flight run is recorded `failed` with `deadline exceeded after <n> min`, no further runs start, and the exit code is 1. This keeps a hung run from blocking every later daily run.

## Vibe search: Codex photo tags (AGE-51)

`pnpm listings tag-photos` tags photos with a room, tags and a one-line caption through
the Codex CLI on the executive's ChatGPT plan (no API key), and stores them in
`listing_photo_tags` keyed by photo URL. `daily-scrape.sh` runs it after `embed`, on AC
power only; a failure is logged and never changes the scrape's exit code.

- **What, in order:** ready collection images first (an upload is fetched through a
  one-hour signed Storage URL and stored under `storage://style-references/<path>`; a
  pasted link under `collection-item://<item id>`; both rows carry `owner_user_id`, so
  only the collection's owner can read them; an upload whose path is not under
  `<owner id>/<collection id>/` is never signed and is marked `failed`, `error` = "path
  not owned"; the items RLS refuses such paths too), then the photos of units in a collection, then of units in
  the scraped searches: unreviewed, liked, passed. Per unit, the same 8 photos the embed
  job picks (`selectUnitPhotos`), and only photos already embedded: ranking uses no other.
  Photos already tagged, or in the embed job's failure cache
  (`~/.cache/digital-home/embed-photo-failures.json`), are left out; gone ones are added.
- **Downloads** go through `safeFetchImage` (`src/http.ts`): https only, no credentials in
  the URL, every resolved address public (no private, loopback, link-local, CGNAT,
  multicast or ULA) with the connection pinned to the checked address, at most 3
  redirects each checked again, image/* of at most 10 MB. A refused URL is remembered in
  the failure cache and never counts toward the 5-failures block stop.
- **Codex logs:** each batch's own rollout files (found by `session_meta.cwd`, the
  batch's mkdtemp dir) are read for tokens, model and usage, then deleted: they hold a
  copy of every photo. No other session file is touched. (`--ephemeral` would skip
  them, but then no usage numbers are reported anywhere.)
- **How:** batches of 15, downloaded politely and shrunk to 768 px JPEG in a fresh
  `mkdtemp` directory, then (`execFile`, no shell; stdin closed; an env with no repo secrets)
  `codex exec --skip-git-repo-check --ignore-user-config -s read-only -C <dir> -m gpt-6.2-sol
  -c model_reasoning_effort="low" -c notify=[] -c tools.web_search=false --disable shell_tool
  --disable unified_exec --disable code_mode_host … --output-last-message <file> "<prompt>"
  -i 1.jpg … 15.jpg` (the full list is `codexExecArgs` in `src/tagMain.ts`).
  `--ignore-user-config` drops the user's MCP servers, plugins and notify hook (login still
  works); the disabled features remove every tool that can run a command or read a file.
  Checked 2026-12-24 with a canary file beside the batch directory: Codex could not read
  it, directly or through a spawned helper agent. The prompt treats text in
  the photos as data. Answers are validated (`parseTagLines`, `@house/listings`): the
  vocabulary plus up to 3 snake_case free tags of at most 40 characters, captions of at
  most 200. Images without a valid line are retried once, alone; then left for a later run.
- **Cap:** after each batch it reads `rate_limits` from that batch's own rollout (before
  deleting it), never from another session's, and stops once the 5-hour window
  (`primary`) is at 50% or the weekly one (`secondary`) rose 7 points since the run's own
  first batch (the baseline: the most either cap can overshoot is that first batch).
  With no reading it stops after `CODEX_TAG_TOKEN_BUDGET` tokens (default 400000).
  Before the first batch it checks only the 5-hour window, from the newest rollout of any
  session written in the last 6 hours, and does not start if that reads 50% or more; an
  older reading (another session's, days old) is ignored.
  Codex reports `used_percent` in whole points, so the cap is coarse: a reading of 49 may
  be 49.9, and the weekly rise can show 6 after nearly 7. Expect it to overshoot or stop
  short by up to one batch's worth.
- **Stops:** read from a non-zero exit's stderr only, never from the answer (a photo of
  an "Unauthorized vehicles" sign is just a caption). Codex reporting a usage limit, not logged in (checked first with
  `codex login status`), a 10-minute timeout or any other error stops the run with a
  `skipped:` line and exit 1; photo hosts failing 5 downloads in a row too. It never loops.
- `CODEX_BIN` overrides the CLI path (default `~/.local/bin/codex`, else `codex` on PATH).

## Google Places: ratings and photos (AGE-47)

Zillow and Apartments.com cards arrive without photos (AGE-44), so each apartment unit is
matched to its Google place, and the app shows Google's rating and photos for it.

**Terms of service.** The Google Maps Platform terms let us store a **place id**
indefinitely, but not Google content such as ratings, reviews, photos or photo URLs
(beyond short-lived caching). So:

- `listing_place_matches` (migration `20261224160000`) holds only the place id and our own
  match metadata: status, matched_by (`address` / `distance`), place_kind (`building` /
  `address`), confidence, distance_m, reason, our query and matched_at. Google's place
  name is not stored either: `display_name` is deprecated, always null and held null by a
  check (migration `20261224170000`, AGE-47 fix round 1), and Text Search is not asked for it.
- Ratings and photos are fetched on demand by the Supabase Edge Function `places`
  (`supabase/functions/places`), which caches only in memory, for at most an hour.
- The key (`GOOGLE_MAPS_API_KEY`) lives in the repo-root `.env` for this worker and as a
  Supabase function secret. It is never in `apps/web` or the web bundle.

**Matching** (`places-match`, pure rules in `packages/listings/src/places.ts`). For each
apartment unit with no match row, or one older than `--refresh-days` (default 30): one
Text Search (New) request, "<building name>, <street>, <city>, CA" (the building name
comes from a Zillow / Apartments.com title such as "Beacon - Studio"), biased to 300 m
around the unit's pin, field mask `id, formattedAddress, location, types`.
A result is accepted when it is housing (apartment complex / building, condominium,
premise, street address) and either has the same house number and street (canonical form,
a missing suffix allowed) within 1 km of our pin, or is an apartment building within 75 m.
A bare premise at another address is never accepted (that is the house next door).
Otherwise a `no_match` row records why: `no_address` (no street with a house number and
no building name: no request is made), `no_results`, `not_residential`,
`address_mismatch` or `too_far`. Requests are spaced 200 ms apart, 429/5xx are retried
with backoff, any other error stops the run without recording the unit. The output ends
with the request count. `--dry-run` still makes the requests but writes nothing;
`--audit` prints, per unit, our query and the place id or no_match reason (never Google's
name or address).

`daily-scrape.sh` runs `places-match --limit 200` at the end of every run, so new units get
matched within a day. `--limit` caps units, not requests: a run searches at most 200 units,
and a retried 429/5xx counts again (up to 4 requests per unit), so one run makes at most
800 requests and usually about 200. A manual `--ingest-only` or `--chrome-now` run adds another.

**The `places` function** (deployed with `supabase functions deploy places`; the gateway
verifies the JWT and the function asks Supabase Auth too, so the anon key alone gets 401):

- `GET /functions/v1/places/details?place_id=<id>` -> `{ placeId, rating, userRatingCount,
  googleMapsUri, photos: [{ name, widthPx, heightPx, authorAttributions }] }` (first 6).
- `GET /functions/v1/places/photo?name=<photo name>&maxWidthPx=800` -> 302 to Google's
  short-lived image URL; add `&format=json` for `{ photoUri }` (an `<img>` cannot send the
  Authorization header, so the web app fetches the URI and uses it as the `src`).
- Only place ids present in `listing_place_matches` are served; 60 details and 300 photo
  requests per user per minute (approximate: limits and caches are per Edge Function
  isolate, and the platform may run several); CORS for `http://localhost:5173` plus any origins in the
  `PLACES_ALLOWED_ORIGINS` secret.
- Checks: `node --env-file=.env scripts/check-places-function.mjs` (live) and
  `scripts/check-listing-place-matches.mjs` (table and RLS).

## Safety notes

- **Staleness guard.** After an `ok` run, units no source has shown recently become
  `possibly_gone`: a Craigslist posting counts as recent for 3 days, a Zillow or
  Apartments.com posting for 8 (they run twice a week, at most 4 days apart, so neither
  that gap nor one missed run retires a unit they still show; AGE-42). This needs the
  `mark_stale_units_by_source` function (migration `20261224130000`); until it is pushed
  the worker logs that and sweeps with the 8-day window for every posting, which can only
  mark fewer units, never more. A run that finds nothing, or fewer than half of the last ok run's
  listings, is recorded as `failed` and changes no unit, so a blocked or broken scrape
  never mass-retires listings.
- **`markStale` is per source across all searches.** It looks at when any search last saw
  a unit, not at one search's matches. With a single search that is exact; with several
  searches for the same source, a unit still shown by a search that has not run lately
  could be marked gone by another search's healthy run. Fine for now (one search).

## Zillow and Apartments.com through Claude in Chrome (AGE-16)

Both sites block traditional scrapers (see the spike below), so Claude Code drives the
executive's own Chrome through the Claude in Chrome extension, on their Claude
subscription.

**The skill** `.claude/skills/scrape-listings/SKILL.md` (`/scrape-listings zillow apartments_com`):
it reads the scrape plan with
`pnpm --filter @house/listings-worker exec tsx scripts/active-searches.ts` (absolute inbox
dir, today's local date, and each active search's center, radius, max rent, min
beds/baths and the results URLs that cover the radius, see "Whole-radius coverage"
below). For each source and search it opens those URLs in a new tab, in order, checks
price/beds/baths in the site's own UI (it never types a location or moves the map), pages
through results 3 to 8 s apart
(within the plan's page caps), and turns each card into a `RawListing` (site
ID from the card URL, price text exactly as shown, beds/baths/sqft as shown, address,
lat/lon only if shown, card photos). An Apartments.com property with several floorplan
rows becomes one listing per priced row, ID `<property id>:<floorplan>`; a single-unit
card inside a building gets `<property id>:<unit label>` (e.g. `lrp75ng:Unit 102`).
**Photos (AGE-44):** the skill copies a card's photo URL only when `read_page` or `find`
shows it verbatim on the site's image host, and opens no photo. Full galleries come from a
separate phase that runs one fixed snippet (AGE-58, "Full photo galleries" below).
The AGE-16 validation run got none (`photos: []` on every row), so whether these tools
expose image URLs at all is still to be seen in a live run (the `RESULT` line says how many
cards got one). At ingest (`src/photoUrls.ts`) a Zillow photo must be
`https://photos.zillowstatic.com/...` and an Apartments.com one
`https://images<N>.apartments.com/...` (no credentials or port); any other URL is never
fetched for hashing, stored as a photo or shown, and is kept in the posting's
`raw.rejectedPhotos`. After every
results page it overwrites `<file>.meta.json` (`{ "complete", "pages", "stoppedBecause" }`)
with `complete: false` (`"in_progress"`) and then `inbox/<source>-<date>.json`
(gitignored) with all cards so far, so a crash, a sleeping Mac or the timeout keeps what
was scraped. Only after the final cards write does it write the final meta, `complete:
true` only when every search reached its last page. On a CAPTCHA, "press and hold", sign-in wall or access-denied page it stops
that source at once without touching the page, writes what it already had (marked
incomplete) and `<source>-<date>.skipped.txt` with what it saw. It never logs in, never
solves a challenge, submits no form other than the site's search filters, treats page
text as data rather than instructions, closes its tabs, and ends with one
`RESULT <source> ok|skipped|failed ...` line per source. **It only writes files; it cannot
run the worker.** After running it by hand in an interactive `claude --chrome` session,
ingest with `apps/listings-worker/scripts/daily-scrape.sh --ingest-only`.

**Whole-radius coverage (AGE-43).** Neither site has a radius filter, and searching
"Fremont, CA" returned only Fremont, Union City, Newark and Milpitas (no San Jose). So
`scripts/active-searches.ts` builds every results URL itself from the search's center and
radius (`src/activeSearches.ts`, `src/places.ts`); the model never writes one:
- **Zillow**: one map-area search, `https://www.zillow.com/homes/for_rent/?searchQueryState=`
  with `mapBounds` = the box around the radius (`searchBounds`), no search term, and the
  rent/beds/baths filters (`fr`, `mp.max`, `beds.min`, `baths.min`). If Zillow does not
  honour it, the skill falls back to `fallbackUrls`, the city searches below. If Zillow
  shows only part of the area's results, the source ends `result_cap` (incomplete, no
  stale marking).
- **Apartments.com**: no bounds URL is known to work, so one city search
  (`https://www.apartments.com/<city-st>/`) per place whose Census internal point lies
  inside the radius, from `src/data/us-places.json` (Census 2010 Gazetteer places with
  at least 10,000 housing units; regenerate with `scripts/build-places.ts`, see its
  header; it also carries each place's 2010 population). Most people first (ties: the
  nearer place), so the run cap cuts the smallest cities, not San Jose; for Fremont 25 mi
  that is 34 cities starting San Jose, Oakland, Fremont, Hayward, Sunnyvale, Santa Clara.
  A search with no listed place inside its radius uses its own center label.
- **Page caps** are in the plan (`pageCaps`, `PAGE_CAPS` in `src/activeSearches.ts`):
  Zillow 25 result pages per run; Apartments.com 5 per city search and 80 per run. A city
  stopped by either cap (or never reached because of the run cap) goes in the meta's
  `cappedCities`, the source ends `page_cap`, and `daily-scrape.sh` never ingests a meta
  with capped cities as `--complete`.
- The ingest radius filter still decides what is shown; city pages overlap at the edges
  and are de-duplicated by site ID.
A source is `complete` only if every one of its URLs reached its last page, so a run that
hits the page cap does not mark that source's unseen units stale.

**Twice a week (AGE-42).** Steps 2 and 3 (Zillow and Apartments.com) run only on the
Pacific weekdays in `CHROME_SCRAPE_DAYS` (default `Mon,Thu`; comma or space separated,
matched by their first three letters, case-insensitive; an unknown name is logged and
ignored). Set it in the plist's `EnvironmentVariables` to change the days. On other days
the script logs `chrome step not scheduled today (<day>; CHROME_SCRAPE_DAYS=...)` and records
nothing for those sources (no skip rows, so the app's run summary shows no daily
"skipped" noise; each source there shows its own last run, and a twice-weekly source is
called out only when it missed a scheduled day). `daily-scrape.sh --chrome-now` forces the
Chrome step on any day; `--ingest-only` ingests today's files on any day. Any other
argument exits 2.

**The daily flow** `scripts/daily-scrape.sh` (what launchd runs at 08:00):
1. `pnpm listings:once` (Craigslist), every day. A failure is logged and the script carries on.
2. Only on a scheduled day (above) or with `--chrome-now`. Today's inbox files left by an earlier run (`<src>-<date>.json`, `.meta.json`,
   `.skipped.txt`, `*.recorded`, e.g. from a manual `/scrape-listings` or a retry) are
   moved, not deleted, to `inbox/previous/<name>.<UTC timestamp>`, so an old
   `complete: true` meta can never be ingested beside this run's partial cards.
   `--ingest-only` moves nothing.
   The script reads the scrape plan itself (the active-searches command), then runs
   `claude -p --chrome` with the skill's text (from `SKILL.md`, frontmatter stripped, the
   sources filled in) plus that plan as the prompt. The nested run is sandboxed because
   listing pages are untrusted and could try to prompt-inject it:
   - **cwd = `apps/listings-worker/inbox/`**, so the file tools Claude Code auto-allows in
     its working directory see only the inbox, not the repo or `.env`;
   - **no shell**: `--allowedTools` is only the Claude-in-Chrome tabs/navigate/computer/
     read_page/find/form_input/get_page_text tools, the JavaScript tool (AGE-58; only the
     fixed snippet gets through the hook below) plus `Read` and `Edit` under the
     inbox (an `Edit(path)` rule covers every file-editing tool, `Write` included; Claude
     Code ignores a `Write(path)` rule and logs "Permission allow rule ... is not
     matched"); `--disallowedTools` adds `Bash`, the Chrome batch, file-upload,
     shortcut and browser-switching tools, `Read(.env*)` and `Read(**/.env*)`;
   - **URL allowlist hook**: `scripts/chrome-url-guard.mjs`, wired as a PreToolUse hook
     through a generated `--settings` file, lets the Chrome navigate and new-tab tools
     open only `https://` `zillow.com`, `www.zillow.com`, `apartments.com` and
     `www.apartments.com`, and denies everything else (`file:`, `chrome:`, `data:`,
     `javascript:`, other hosts, history back/forward, unreadable input). It lets the
     JavaScript tool run only code that is byte-identical to a file in
     `scripts/chrome-snippets/` (or that file without its final newline), with `action:
     "javascript_exec"` and no argument the tool does not define; anything else, and every
     JavaScript call when that folder is missing, is denied. Permission
     rules cannot restrict MCP tool arguments, hence the hook. A hook that errors would
     fail open, so before starting claude the script runs the exact wired hook command on
     a `file:///etc/passwd` navigate (must be denied), on `https://www.zillow.com/` (must
     pass), on the gallery snippet exactly (must pass), on the snippet with one character
     changed (must be denied) and on `document.cookie` (must be denied). If any check fails
     (guard, node or snippet missing, guard broken), claude is not
     started and both sources get `--skip <src> --reason "URL guard self-test failed"`.

   Claude runs in its own process group. After 90 min (`CLAUDE_TIMEOUT_SECS`) the group
   gets TERM; anything still in the group after 30 s (`CLAUDE_KILL_GRACE_SECS`) gets
   KILL, even if the claude process itself already exited. A TERM or INT to the script
   (`launchctl bootout`, Ctrl-C) never reaches that group, so a trap does the same TERM,
   then KILL, and the script exits 143 (TERM) or 130 (INT) without ingesting. The plist
   sets `ExitTimeOut` to 60 s, longer than the 30 s grace, so launchd does not KILL the
   script while it is still stopping the group. With no active searches, Chrome is not
   started.
3. For each source:
   - an inbox file is ingested with `pnpm listings ingest <absolute path> --source <src>`,
     adding `--complete` only if its meta says `"complete": true` (so a capped or
     interrupted scrape never marks apartments possibly gone). Exit 1 means the worker
     recorded a failed run itself (e.g. an empty or suspiciously small file), so nothing
     more is recorded; any other non-zero exit (2 usage, 3 crash, so no run row) records
     `--skip <src> --reason "ingest failed: exit <n>: <last error line>"`;
   - a `.skipped.txt` is recorded as `--skip <src> --reason "<what was seen>"` (after any
     partial ingest, so the day shows the skip), then renamed `.skipped.txt.recorded` so a
     re-run does not record it twice;
   - no file at all records `--skip <src> --reason "Chrome or Claude unavailable: ..."`
     (with `--ingest-only` it is only logged);
   - then `<src>-gallery-<date>.json`, if there is one, is ingested with `--gallery`. A
     failure is logged and fails the script but records no skip, and a
     `<src>-gallery-<date>.skipped.txt` (a block page in the gallery phase) is only logged
     (`gallery phase stopped: ...`) and renamed `.recorded`: the search run already
     recorded the source's day, and a gallery is not a search run. Earlier-run gallery
     files for today are moved to `inbox/previous/` with the others.

It prints timestamped start/end lines and Claude's reply into `listings.log`, and exits
non-zero if Craigslist failed, Claude failed or timed out, an ingest failed, or a source
produced nothing. `daily-scrape.sh --ingest-only` runs step 3 alone.

**Requirements for the 08:00 run:**
- The Mac is awake (see the `pmset` wake schedule above), **on AC power** (see Power
  above: on battery a closed lid sleeps it mid-run), and the executive is logged in.
- Google Chrome is open with the Claude in Chrome extension installed and connected,
  signed in to the same claude.ai account and organization as Claude Code.
- Exactly one browser is selected for Claude Code. If more than one Chrome (another Mac
  or Chrome profile) has the extension signed in to the same account, an unattended run
  cannot choose and fails with "Multiple Chrome browsers are connected to this account
  and none has been selected for this session". Pick this Mac's Chrome once with `/chrome`
  in an interactive `claude --chrome` session, or sign the extension out elsewhere.
- Claude Code (`claude`, on the PATH `install.sh` writes into the plist) is logged in with
  `/login` on the Claude subscription. `--chrome` does not work with an API key
  (`ANTHROPIC_API_KEY`) or a `claude setup-token` token.
- **One-time setup: set the extension's site access to "On specific sites"** with
  exactly `https://*.zillow.com/*` and `https://*.apartments.com/*` (in
  `chrome://extensions` > Claude > Details > Site access > "On specific sites" > Add a
  new page; Craigslist is not needed, the worker fetches it directly). This is the
  backstop for anything the URL hook cannot see, such as typing into the address bar.
  Those two sites must also be allowed in the extension's
  permissions (approve them once in an interactive `claude --chrome` session if the daily
  run reports a site permission refusal).
- **"Allow access to file URLs" stays off** for the extension (same Details page), so no
  page or prompt can make it read local files such as `.env`. The URL hook also blocks
  `file:` URLs, but keep both.

**Cost.** `claude -p` runs draw on the subscription's usage (its Agent SDK / Claude Code
allowance), not an API bill. A full run is a long browser session (up to 25 pages per
site), so expect it to use a noticeable share of a daily allowance; lower the page cap in
the skill if it crowds out other use. The gallery phase adds up to
`GALLERY_CAP_PER_SOURCE` detail pages per source (see below).

### Full photo galleries (AGE-58)

The executive needs every photo of a listing to shortlist it, and the AGE-44 read tools
captured none (0 of 418). So after all search pages the run reads the galleries of
listings that have no photos yet, with one fixed, reviewed JavaScript snippet.

- **Plan.** `scripts/active-searches.ts` adds `gallery` to the plan: `snippet` (the text of
  `scripts/chrome-snippets/gallery-photos.js`, without its final newline), `capPerSource`
  and, per source, `sources.<source>`: the detail-page URLs of real postings with no photos,
  not gone, not already found empty, on active units, newest posting first, each URL once
  (a building's floorplans share one), only `https://(www.)zillow.com` /
  `(www.)apartments.com` pages, at most `GALLERY_CAP_PER_SOURCE` per source (default 150;
  `0` turns galleries off; an invalid value is logged and 150 used; set it in the plist's
  `EnvironmentVariables`). The plan is read before the run, so listings first seen today
  get their gallery on the next run.
- **Skill.** For each URL, in order: navigate, pause 3 to 8 s, check for a block page, run
  the snippet, and append `{"url", "photos"}` as one line to
  `inbox/<source>-gallery-<date>.json` (a JSON array, one entry per line, appended with
  `Edit` so the file is never rewritten whole). A block page stops that source's gallery
  phase and writes `<source>-gallery-<date>.skipped.txt`; the search files are never
  touched in this phase. It ends with a `RESULT <source>-gallery ...` line.
- **Ingest** (`--gallery`). Photos go only to postings whose stored URL is the entry's URL
  exactly. Each photo must pass the Chrome photo-host allowlist (`src/photoUrls.ts`:
  `https://photos.zillowstatic.com/...`, `https://images<N>.apartments.com/...`). The
  posting keeps every photo it had, first; new ones are added (another size of a stored
  Zillow photo counts as the same photo) up to 40 photos per posting. A posting that had
  none gets its first photo's hash, and a unit with no lead photo gets that photo (never
  overwritten). A page whose snippet found nothing is marked checked
  (`details_checked_at`) so it is not listed again, but only when some other page in the
  same file had photos: a file of only empty pages more likely means the snippet broke, so
  those stay listed. A malformed line is skipped and counted; the rest is read. No run row,
  no stale marking. Embedding, tagging, photos-first sorting and the card carousel pick the
  photos up from the postings as they do any others.

**Why a fixed snippet is safe, and what it still cannot prevent.** Page text is untrusted
and may try to prompt-inject the run, and arbitrary page JavaScript would let an injected
run read the page's cookies or storage, make requests as the executive's signed-in browser,
click, or change the page. The guard closes that: the JavaScript tool runs nothing but the
reviewed file, compared byte for byte (a one-character change is denied, and the daily
self-test proves it before every run). The run cannot change the allowed code: the snippets
live in the repo, outside the inbox, and the run has no shell and can edit files only in
the inbox. The snippet itself only reads `document.documentElement.outerHTML` and the
`src`/`srcset`/`data-src`/`currentSrc` of `img`/`source` elements; it makes no request,
sets no timer, clicks nothing and writes nothing to the page, and returns at most 40 URLs
on the two photo hosts (a jsdom test checks the page is unchanged and the code contains
none of those calls). What it does **not** prevent:
- **The page itself.** The snippet runs in the page's context, so a hostile page could
  have replaced built-ins it calls (`String.prototype.split`, `JSON.stringify`,
  `document.querySelectorAll`) and make it return chosen strings. The output is data,
  never instructions to follow, and only URLs on the two photo hosts survive ingest.
- **What the page shows.** A listing page can include other listings' photos (similar
  homes); the snippet keeps page order and caps at 40, so the listing's own gallery
  should come first, but it cannot know which photo belongs to which home.
- **Photo fetches.** Ingest fetches a gallery's first photo to hash it, and the app shows
  the photos, so the photo hosts see those requests (as with any card photo).
- **The rest of the session.** The allowlist does not make the other allowed tools safer:
  `computer`, `find`, `form_input` and navigation within the two sites are as before, and
  the extension's site access ("On specific sites") stays the backstop.
- **A reviewed snippet that is wrong.** Byte-for-byte matching proves the code is the
  reviewed one, not that the review was right: a change to `chrome-snippets/` needs the
  same review as a change to the guard.

**Usage expectations.** Each gallery page costs a navigate, a wait, one JavaScript call
(the snippet text is sent every time, about 1.3 KB) and one file append carrying up to 40
URLs. The first backfill of about 1,300 listings takes at least 5 runs at 150 per source (2.5
weeks at Mon/Thu; more if one source holds most of them); after that only new listings
need one. 150 pages per source at 3 to 8 s
plus the model's own turns may not fit in the 90 min `CLAUDE_TIMEOUT_SECS` beside the
search pages: a timeout keeps every file written so far (searches first, so search
freshness never waits for galleries) but makes the run exit non-zero. Measure the usage per
50 galleries on the first live run and lower `GALLERY_CAP_PER_SOURCE` (or raise the
timeout) to fit.

**How skips show up in the app.** Every skip is a `scrape_runs` row with status `skipped`
and the reason, for every active search. The listings page's run summary shows it as
"Skipped <day>: <reason>" for that source, so a day with no Zillow listings because of a
CAPTCHA or a closed Chrome is visible, not silent. A skip never marks any apartment
possibly gone.

## Zillow and Apartments.com (AGE-15 spike, 2026-12-22)

Question: can the executive's search (rentals within 25 miles of Fremont, CA, max
$3,000/month) be scraped with traditional code, or does it need Claude in Chrome?
Spike scripts: `spikes/spike-plain-fetch.ts` (plain `politeFetch`) and
`spikes/spike-playwright.ts` (headless Playwright, persistent profile, default headless
Chromium, no stealth). They are unmaintained one-offs, outside the worker and typecheck.
No HTML is committed.

URLs tried: Zillow `https://www.zillow.com/fremont-ca/rentals/` (no price filter and no
radius or map bounds were applied) and Apartments.com
`https://www.apartments.com/fremont-ca/max-3000/` (never seen on a loaded page, so the
URL form is unvalidated).

### What was tried, in order

Zillow (7 requests in total):
1. Plain `politeFetch`, one request: **200**, ~660 KB, `__NEXT_DATA__` and `searchResults`
   present. Listing data was not inspected further.
2. One `curl` straight after (seconds later, outside `politeFetch`): **403**, PerimeterX
   `px-captcha` page.
3. Three more plain requests, each a separate process, about 0.4 s apart (so `politeFetch`
   spacing did not apply): all **403**, 586 B, PerimeterX. These went out after the first
   403, which breaks the stop-on-block rule.
4. One headless Playwright load: **403**, "Access to this page has been denied" (9.5 KB).
   Stopped.

Apartments.com (2 requests in total):
1. One plain `politeFetch`: **403**, 406 B, Akamai "Access Denied".
2. One headless Playwright load: **403**, "Access Denied". Stopped.

### What this does and does not show

- Apartments.com: a single plain request and a single headless load were both denied at
  the first try. That is a clean result for "no traditional method without evasion".
- Zillow: the plain-fetch verdict is **confounded**. The retries in steps 2 and 3 were
  rapid and may themselves have triggered PerimeterX, so this does not show that a
  *polite* plain fetch fails. The first request succeeding is a data point against a
  blanket "always blocked". The headless Playwright 403 came after those requests from the
  same IP, so it is also not a clean test.
- Not tried: Claude in Chrome (a real Chrome session), any headed browser, any filtered
  Zillow search URL, any validated Apartments.com URL. No 20-page durability run and no
  data-quality numbers (listings per page, lat/lon, price, beds, baths, photos) exist.
- Total requests per site were under ten. No evasion, no CAPTCHA solving, no headed mode.

### Recommendation

**Claude in Chrome (to be validated in AGE-16)** for both sites. This is a recommendation
by elimination: no traditional method worked without evasion, which we will not do. It is
unverified that Chrome works; AGE-16 will prove or disprove it. Do not file adapter issues
yet.

Follow-ups:
- AGE-16: validate Claude in Chrome on both sites, including a Zillow URL with the price
  filter and radius or map bounds, and the Apartments.com URL form.
- Open question for Zillow: re-test a slow, cooled-down plain fetch (for example 5
  requests 30 s apart after 24 h without traffic), since the first request returned 200
  with `__NEXT_DATA__`. If it holds, a traditional adapter would parse
  `__NEXT_DATA__` search results.
