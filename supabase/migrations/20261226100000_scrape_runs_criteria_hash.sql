-- AGE-60: the criteria a run scraped with (center, radius, max rent, min beds/baths),
-- as a hash computed by the worker (criteriaHash in packages/listings). The
-- "suspiciously few results" baseline is the last ok run with the same search, source
-- and hash, so editing a search no longer compares it with the old area's counts.
-- Additive: existing rows keep a null hash and are never a baseline for a hashed run.
-- lastOkRun still leads with (search_id, source): scrape_runs_search_source_started_idx
-- serves it, and the hash filter only narrows that short list.
alter table public.scrape_runs
  add column criteria_hash text null;
