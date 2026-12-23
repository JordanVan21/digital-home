-- Apartment listings: searches (per user), scraped units/postings (shared, read-only
-- to clients), per-user reviews, scrape bookkeeping and a geocode cache.
-- Writers of scraped data are the listings worker (service role bypasses RLS).
-- Signed-in users read scraped data and manage only their own searches/reviews.

create extension if not exists cube with schema extensions;
create extension if not exists earthdistance with schema extensions;

-- A saved search: a centre point, radius and filters. Owner-only.
create table public.listing_searches (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  label text not null,
  center_label text,
  center_lat double precision not null,
  center_lon double precision not null,
  radius_miles numeric not null,
  max_rent_cents int not null,
  min_beds numeric,
  min_baths numeric,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index listing_searches_user_idx on public.listing_searches (user_id);
create trigger listing_searches_updated_at before update on public.listing_searches
  for each row execute function public.set_updated_at();

-- One physical unit, deduplicated across sources.
create table public.listing_units (
  id uuid primary key default gen_random_uuid(),
  fingerprint text,
  street text,
  unit text,
  city text,
  region text,
  postal text,
  lat double precision,
  lon double precision,
  beds numeric,
  baths numeric,
  sqft int,
  price_cents int,
  photo_hash bigint,
  primary_photo text,
  status text not null default 'active' check (status in ('active', 'possibly_gone')),
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  is_fixture boolean not null default false -- test rows; removable with: delete where is_fixture
);
-- Partial unique: units without a fingerprint (not yet identifiable) may repeat.
create unique index listing_units_fingerprint_key on public.listing_units (fingerprint)
  where fingerprint is not null;
-- Near-match lookup (earth_box @> ll_to_earth) used by listing_unit_candidates.
create index listing_units_earth_idx on public.listing_units
  using gist (extensions.ll_to_earth(lat, lon));
-- The app lists/sorts recent units and the worker sweeps for stale ones.
create index listing_units_last_seen_idx on public.listing_units (last_seen_at desc);

-- A source's posting of a unit.
create table public.listing_postings (
  id uuid primary key default gen_random_uuid(),
  unit_id uuid not null references public.listing_units on delete cascade,
  source text not null check (source in ('craigslist', 'zillow', 'apartments_com', 'fixture')),
  source_listing_id text not null,
  url text,
  title text,
  price_cents int,
  photos jsonb not null default '[]'::jsonb,
  flags text[] not null default '{}',
  raw jsonb,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  unique (source, source_listing_id)
);
-- The unit detail view loads all postings of a unit.
create index listing_postings_unit_idx on public.listing_postings (unit_id);

create table public.listing_price_history (
  id uuid primary key default gen_random_uuid(),
  posting_id uuid not null references public.listing_postings on delete cascade,
  price_cents int not null,
  observed_at timestamptz not null default now()
);
create index listing_price_history_posting_idx on public.listing_price_history (posting_id, observed_at);

-- Which units matched which search (written by the worker).
create table public.search_matches (
  search_id uuid not null references public.listing_searches on delete cascade,
  unit_id uuid not null references public.listing_units on delete cascade,
  distance_miles numeric,
  first_matched_at timestamptz not null default now(),
  last_matched_at timestamptz not null default now(),
  primary key (search_id, unit_id)
);
-- The PK serves search_id lookups; this one serves "which searches match this unit".
create index search_matches_unit_idx on public.search_matches (unit_id);

-- Like / Pass decisions. PK (user_id, unit_id) serves the app's per-user lookups.
create table public.listing_reviews (
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  unit_id uuid not null references public.listing_units on delete cascade,
  decision text not null check (decision in ('like', 'pass')),
  decided_at timestamptz not null default now(),
  primary key (user_id, unit_id)
);
-- Changing a decision refreshes decided_at.
create or replace function public.listing_reviews_touch() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.decided_at = now();
  return new;
end $$;
create trigger listing_reviews_decided_at before update on public.listing_reviews
  for each row execute function public.listing_reviews_touch();

-- One row per (search, source, day): idempotent daily scrape bookkeeping.
create table public.scrape_runs (
  id uuid primary key default gen_random_uuid(),
  search_id uuid not null references public.listing_searches on delete cascade,
  source text not null,
  run_date date not null,
  status text not null check (status in ('running', 'ok', 'skipped', 'failed')),
  counts jsonb,
  error text,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  unique (search_id, source, run_date)
);
-- "Latest runs for this search" (the unique index leads with search_id, source).
create index scrape_runs_search_date_idx on public.scrape_runs (search_id, run_date desc);

-- Worker-only cache of geocoder answers. No client access.
create table public.geocode_cache (
  query text primary key,
  lat double precision,
  lon double precision,
  city text,
  provider text,
  created_at timestamptz not null default now()
);

-- RLS
alter table public.listing_searches enable row level security;
alter table public.listing_units enable row level security;
alter table public.listing_postings enable row level security;
alter table public.listing_price_history enable row level security;
alter table public.search_matches enable row level security;
alter table public.listing_reviews enable row level security;
alter table public.scrape_runs enable row level security;
alter table public.geocode_cache enable row level security; -- no policies: service role only
revoke all on public.geocode_cache from anon, authenticated;

create policy listing_searches_owner on public.listing_searches
  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

create policy listing_reviews_owner on public.listing_reviews
  for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- Scraped data: authenticated read; writes only via the service role.
create policy listing_units_read on public.listing_units for select to authenticated using (true);
create policy listing_postings_read on public.listing_postings for select to authenticated using (true);
create policy listing_price_history_read on public.listing_price_history for select to authenticated using (true);

create policy search_matches_read on public.search_matches
  for select to authenticated
  using (exists (select 1 from public.listing_searches s where s.id = search_id and s.user_id = auth.uid()));

create policy scrape_runs_read on public.scrape_runs
  for select to authenticated
  using (exists (select 1 from public.listing_searches s where s.id = search_id and s.user_id = auth.uid()));

-- Defence in depth: clients never write scraped tables, whatever the policies say.
revoke insert, update, delete on public.listing_units, public.listing_postings,
  public.listing_price_history, public.search_matches, public.scrape_runs
  from anon, authenticated;

-- Existing units within 100 m, same beds/baths (null matches null), price within +/-10%
-- (or either price unknown). Used by the worker to dedup. Service role only.
create or replace function public.listing_unit_candidates(
  p_lat float8, p_lon float8, p_beds numeric, p_baths numeric, p_price_cents int
) returns setof public.listing_units
language sql stable security definer set search_path = '' as $$
  select u.*
  from public.listing_units u
  where extensions.earth_box(extensions.ll_to_earth(p_lat, p_lon), 100)
          operator(extensions.@>) extensions.ll_to_earth(u.lat, u.lon) -- empty search_path: qualify the operator
    and extensions.earth_distance(extensions.ll_to_earth(p_lat, p_lon),
                                  extensions.ll_to_earth(u.lat, u.lon)) <= 100
    and u.beds is not distinct from p_beds
    and u.baths is not distinct from p_baths
    and (p_price_cents is null or u.price_cents is null
         or u.price_cents between p_price_cents * 0.9 and p_price_cents * 1.1)
$$;
revoke execute on function public.listing_unit_candidates(float8, float8, numeric, numeric, int)
  from public, anon, authenticated;
grant execute on function public.listing_unit_candidates(float8, float8, numeric, numeric, int)
  to service_role;
