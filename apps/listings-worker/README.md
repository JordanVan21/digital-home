# Listings worker

Scrapes apartment listings (Craigslist today) into Supabase, deduplicates them into
units, and records one `scrape_runs` row per attempt. Runs on the executive's Mac with
the service-role key from the repo-root `.env` (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`);
it exits with a clear message if either is missing.

## Commands (from the repo root)

```sh
pnpm listings:once                 # every active search x traditional source, once
pnpm listings:once --force         # ... even if that source already ran ok today
pnpm listings ingest results.json --source zillow
pnpm listings ingest --skip zillow --reason "blocked by captcha"
pnpm --filter @house/listings-worker seed-search [--email you@example.com]
```

`pnpm listings <args>` passes its arguments straight to the CLI (no `--` needed).

- **once** prints one row per search x source: status, found, new, updated, merged,
  filtered (sum), gaps (sum), parse failures, skipped details and duration. Exit code
  is 1 if any run failed. A search and source whose run for today (America/Los_Angeles)
  already finished `ok` is skipped ("already ran ok today") unless `--force`.
- **ingest `<file>` `--source`** takes a JSON array of listings (the `RawListing`
  shape), for sources scraped outside the worker (e.g. through Chrome). Each element is
  validated; invalid elements and elements whose `source` differs from `--source` are
  counted as parse failures and never abort the run. It runs the normal pipeline
  (dedup, staleness guard, gaps, run record) for every active search. Detail pages are
  not fetched. It is not subject to the same-day skip: re-ingesting is idempotent.
- **ingest `--skip` `--reason`** records a `skipped` run (with the reason) for every
  active search, so a source that could not be scraped today is visible, not silent.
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
runs `pnpm listings:once` at 08:00 every day from the given checkout, so point it at the
checkout that stays on the branch you want to run. `install.sh --render-only` renders
without loading (set `PLIST_OUT_DIR` to render elsewhere).

A sleeping Mac does not run launchd jobs on time (a missed job runs on wake). To wake it
first, the executive runs once:

```sh
sudo pmset repeat wakeorpoweron MTWRFSU 07:55:00
```

Logs: `~/Library/Logs/digital-home/listings.log` (stdout: ISO-timestamped start and end lines with exit code and duration, plus the count table) and `listings.err.log` (stderr). Each is trimmed to its last 5,000 lines whenever the worker starts.

**Deadline.** `once` and `ingest` accept `--deadline-minutes <n>` (default 360). If the run is still going then, the in-flight run is recorded `failed` with `deadline exceeded after <n> min`, no further runs start, and the exit code is 1. This keeps a hung run from blocking every later daily run.

## Safety notes

- **Staleness guard.** After an `ok` run, units no source has shown for 3 days become
  `possibly_gone`. A run that finds nothing, or fewer than half of the last ok run's
  listings, is recorded as `failed` and changes no unit, so a blocked or broken scrape
  never mass-retires listings.
- **`markStale` is per source across all searches.** It looks at when any search last saw
  a unit, not at one search's matches. With a single search that is exact; with several
  searches for the same source, a unit still shown by a search that has not run lately
  could be marked gone by another search's healthy run. Fine for now (one search).

## Zillow and Apartments.com (AGE-15 spike, 2026-12-22)

Question: can the executive's search (rentals within 25 miles of Fremont, CA, max
$3,000/month) be scraped with traditional code, or does it need the Claude-in-Chrome path?
Spike scripts: `spikes/spike-plain-fetch.ts` (plain `politeFetch`) and
`spikes/spike-playwright.ts` (headless Playwright, persistent profile, default headless
Chromium, no stealth plugins). Not part of the worker or typecheck. No HTML is committed.

Search URLs used: Zillow `https://www.zillow.com/fremont-ca/rentals/` (price/map-bounds
filters go in a `searchQueryState` query param); Apartments.com
`https://www.apartments.com/fremont-ca/max-3000/`.

| Site | Method | Outcome | Evidence |
| --- | --- | --- | --- |
| Zillow | plain `politeFetch` | Blocked (one fluke 200, not reproducible) | The very first request returned 200 with ~660 KB and `__NEXT_DATA__`/`searchResults`. Every later request (3 more via `politeFetch`, 1 via curl) returned **403**, 586 B, a PerimeterX (`px-captcha`, appId `PXHYx10rg3`) "Access to this page has been denied" page. |
| Zillow | headless Playwright, persistent profile | Blocked | 403, title "Access to this page has been denied" (PerimeterX captcha page, 9.5 KB), no `__NEXT_DATA__`. Stopped. |
| Apartments.com | plain `politeFetch` | Blocked | 403, 406 B, "Access Denied" (Akamai edge block), first request. Stopped. |
| Apartments.com | headless Playwright, persistent profile | Blocked | 403, title "Access Denied" (Akamai), 314 B. Stopped. |

Per the scraping rules we stopped at the first block per site and method: no CAPTCHA
solving, no stealth plugins, no header or fingerprint spoofing, no headed mode (it would
open a window on the executive's Mac), and so no 20-page durability run and no data-quality
numbers (listings per page, lat/lon, price, beds, baths, photos); nothing worked to measure.

The one Zillow 200 is not a basis for an adapter. It shows the data would be in
`__NEXT_DATA__` if a request got through, but PerimeterX scores each request and the
default-fingerprint clients we are allowed to use are denied.

**Recommendation: Claude in Chrome for both Zillow and Apartments.com.** A real, signed-in
Chrome session at human pace is the only path that does not require evasion. Do not file
traditional-adapter issues for either site. Revisit only if a site publishes an API or
feed we may use.

Spike hygiene note: the three back-to-back plain Zillow retries were separate processes, so
`politeFetch`'s per-host spacing did not apply across them (roughly 0.4 s apart). Total
requests per site were under ten.
