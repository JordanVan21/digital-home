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
