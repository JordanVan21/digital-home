-- Apartment List -> 3D proof of concept (spec 2026-12-26 §4.8.6, Task 1): "My space".
-- Saved buildings imported from the executive's Apartment List shortlist, their unit
-- types, and the private `listing-media` bucket for floor-plan images (and later photos).
-- Additive only; the shelved listings tables are untouched. Owner-only RLS; the recon
-- worker writes with the service role.

create table public.saved_listings (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  source text not null default 'apartmentlist' check (source in ('apartmentlist')),
  -- Apartment List rental id, e.g. p26221.
  source_id text not null,
  source_url text not null,
  name text not null,
  address text,
  lat double precision,
  lon double precision,
  -- The building's own website (from Apartment List), where floor plans are fetched.
  website text,
  -- "Love" / "Like" on Apartment List.
  interest text,
  -- Photo URLs on Apartment List's image host (res.cloudinary.com/apartmentlist).
  photos text[] not null default '{}',
  status text not null default 'imported' check (status in ('queued', 'imported', 'removed', 'failed')),
  -- Floor-plan sweep outcome: where plans came from and, if none, why.
  plan_source text check (plan_source in ('http', 'chrome', 'manual', 'none')),
  plans_found integer not null default 0,
  plan_failure text,
  plan_sweep jsonb,
  -- Import problems (kept, never dropped silently).
  problems text[] not null default '{}',
  imported_at timestamptz not null default now(),
  removed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, source, source_id),
  unique (id, user_id)
);

create table public.saved_listing_units (
  id uuid primary key default gen_random_uuid(),
  saved_listing_id uuid not null,
  user_id uuid not null default auth.uid(),
  -- Stable key within the listing (label + beds + sqft) so re-imports update in place.
  unit_key text not null,
  label text not null,
  beds numeric(3, 1),
  baths numeric(3, 1),
  sqft_min integer,
  sqft_max integer,
  rent_min_cents integer,
  -- Storage paths in listing-media: <user_id>/<saved_listing_id>/plans/<file>.
  plan_images text[] not null default '{}',
  plan_source text check (plan_source in ('site', 'manual')),
  -- Where the plan image came from, and how it was matched to this unit type.
  plan_url text,
  plan_match text,
  -- The built 3D unit; with inputs_hash, the re-run key (same inputs -> same house).
  house_id uuid references public.houses on delete set null,
  inputs_hash text,
  removed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (saved_listing_id, unit_key),
  foreign key (saved_listing_id, user_id) references public.saved_listings (id, user_id) on delete cascade
);
create index saved_listing_units_user_idx on public.saved_listing_units (user_id);

alter table public.saved_listings enable row level security;
alter table public.saved_listing_units enable row level security;

create policy saved_listings_owner_select on public.saved_listings for select to authenticated
  using (user_id = (select auth.uid()));
create policy saved_listings_owner_update on public.saved_listings for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy saved_listings_owner_delete on public.saved_listings for delete to authenticated
  using (user_id = (select auth.uid()));
create policy saved_listing_units_owner_select on public.saved_listing_units for select to authenticated
  using (user_id = (select auth.uid()));
create policy saved_listing_units_owner_update on public.saved_listing_units for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
revoke all on public.saved_listings, public.saved_listing_units from anon;

-- Private bucket, path `<user_id>/<saved_listing_id>/...`. The worker uploads with the
-- service role; the owner may read and add (a hand-dragged floor plan) under their folder.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
  values ('listing-media', 'listing-media', false, 10485760, array['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
  on conflict (id) do nothing;

create policy listing_media_owner_select on storage.objects for select to authenticated
  using (bucket_id = 'listing-media' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy listing_media_owner_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'listing-media' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy listing_media_owner_delete on storage.objects for delete to authenticated
  using (bucket_id = 'listing-media' and (storage.foldername(name))[1] = (select auth.uid())::text);
