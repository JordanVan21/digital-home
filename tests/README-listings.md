# Listings test data and browser test

Run everything from the repo root; `.env` must hold `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`.
Pick a password for the test user `agents-test@example.com` and export it: `export LISTINGS_TEST_PASSWORD=...` (never commit it).

- Seed: `node --env-file=.env scripts/listings-fixture.mjs seed`. Creates the test user if missing, one `__fixture__` search
  (Fremont, 25 mi, $3,000) and 6 `is_fixture` apartments with one `fixture` ad each (one without a price, one with two ads at
  different prices, one without photos). Running it again rebuilds the same 6.
- Wipe: `node --env-file=.env scripts/listings-fixture.mjs wipe` removes all `is_fixture` apartments, the `__fixture__` search
  and the test user's reviews. Add `--user` to delete the test user too.
- Other commands: `reset-reviews` clears the test user's likes and passes; `list-reviews` prints them.
- Isolation: `node --env-file=.env scripts/check-listings-isolation.mjs` (after seed) checks that the test user sees its 6
  apartments and that a temporary second user sees none of its searches, matches or reviews and cannot write a review for it.
- Browser spec: `HOUSE_E2E_PORT=5294 pnpm test:browser tests/listings-review.spec.ts` (use a free port, not 5173). It signs in
  through the UI, resets reviews itself, and can be rerun. Without `LISTINGS_TEST_PASSWORD` it is skipped. If Playwright cannot
  find its browser, set `HOUSE_BROWSER_EXECUTABLE` to an installed Chromium.
