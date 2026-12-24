-- Google place matches for apartment units (AGE-47). One row per unit: the Google place id
-- of its building (or a no_match with our reason) and our own match metadata.
-- Google Maps Platform terms: a place id may be stored indefinitely; ratings, reviews,
-- photos and photo URLs may not, so they are never written here (the `places` Edge Function
-- fetches them on demand). display_name is kept only to audit matches. place_kind,
-- matched_by, confidence, distance_m, reason and query are ours, derived by the worker.
-- Written by the listings worker (`pnpm listings places-match`) with the service role.
create table public.listing_place_matches (
  unit_id uuid primary key references public.listing_units on delete cascade,
  status text not null check (status in ('matched', 'no_match')),
  place_id text,
  display_name text,
  -- address: same house number and street; distance: a building within 75 m of our pin
  matched_by text check (matched_by in ('address', 'distance')),
  -- building: an apartment complex (Google has ratings/photos); address: a bare premise
  place_kind text check (place_kind in ('building', 'address')),
  confidence numeric check (confidence between 0 and 1),
  distance_m int,
  -- no_address | no_results | not_residential | address_mismatch
  reason text,
  -- the Text Search query we sent (null when there was nothing to search with)
  query text,
  matched_at timestamptz not null default now(),
  check ((status = 'matched') = (place_id is not null)),
  check (status = 'matched' or reason is not null)
);
-- No secondary index: the worker reads the whole table (one row per apartment unit, ~1.4k)
-- to pick units due for a refresh, and the app joins on the primary key.

alter table public.listing_place_matches enable row level security;
-- Scraped-data rule: authenticated read; writes only via the service role.
create policy listing_place_matches_read on public.listing_place_matches
  for select to authenticated using (true);
revoke insert, update, delete on public.listing_place_matches from anon, authenticated;
revoke all on public.listing_place_matches from anon;
