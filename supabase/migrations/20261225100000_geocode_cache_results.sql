-- The `geocode` Edge Function caches whole answers (a short list of matches) per query.
-- Additive: the worker's per-query lat/lon columns are untouched.
alter table public.geocode_cache add column if not exists results jsonb;
