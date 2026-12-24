-- Rule filters for the deck and the shortlist (AGE-52, vibe search spec §4.1).
--
-- 1. listing_unit_has_photos(unit): the one "has photos" test. True when the unit has a
--    primary_photo, any ad has photos, or a 'building' Google place match exists (the card fills
--    in Google photos for it). my_listing_units' photos-first sort uses it, so the "Has photos"
--    filter and the sort boundary can never disagree.
-- 2. listing_unit_passes_filters(unit, sources, cities, min beds, min baths, min sqft, has photos):
--    the viewer's rule filters, kept apart so vibe_rank (Task 6) applies exactly the same rules.
--    Null (or an empty array, or false) means no filter. Every filter ANDs with the others.
--      sources   the unit passes if ANY of its ads is from a chosen site
--      cities    any of, case-insensitive; a unit with no city fails a city filter (as p_city)
--      min beds / baths / sqft   unknown passes, as the search's own min beds/baths do
-- 3. my_listing_units gains p_sources, p_cities, p_min_beds, p_min_baths, p_min_sqft and
--    p_has_photos, appended with defaults, so every existing call (named or positional) keeps
--    working and p_city still filters. Return shape, keyset cursor (sort_key, id), photos-first
--    order, lat/lon, place columns, SECURITY INVOKER and empty search_path are unchanged.
--    The signature changes, so the old function is dropped and recreated in this transaction
--    with the same grants.
-- 4. my_listing_filter_options(search, include rooms): the sites and cities present in the deck
--    (the search's live criteria applied, any decision), for the filter panel, without loading
--    every apartment. Cities with different spellings are merged case-insensitively.
--
-- All four are SECURITY INVOKER with an empty search_path: RLS on search_matches/listing_searches
-- keeps them to the caller's own searches. Indexes: the source test probes
-- listing_postings by unit_id and listing_place_matches by its primary key (unit_id), both
-- already indexed; nothing new is needed.
begin;

create or replace function public.listing_unit_has_photos(p_unit public.listing_units)
returns boolean
language sql stable security invoker set search_path = '' as $$
  select coalesce(p_unit.primary_photo, '') <> ''
    or exists (
      select 1 from public.listing_postings pf
      where pf.unit_id = p_unit.id and jsonb_array_length(pf.photos) > 0)
    or exists (
      select 1 from public.listing_place_matches pm
      where pm.unit_id = p_unit.id and pm.status = 'matched' and pm.place_kind = 'building')
$$;

create or replace function public.listing_unit_passes_filters(
  p_unit public.listing_units,
  p_sources text[] default null,
  p_cities text[] default null,
  p_min_beds numeric default null,
  p_min_baths numeric default null,
  p_min_sqft int default null,
  p_has_photos boolean default false
) returns boolean
language sql stable security invoker set search_path = '' as $$
  select (coalesce(cardinality(p_sources), 0) = 0 or exists (
            select 1 from public.listing_postings po
            where po.unit_id = p_unit.id and po.source = any(p_sources)))
    and (coalesce(cardinality(p_cities), 0) = 0
         or lower(btrim(p_unit.city)) in (select lower(btrim(c)) from unnest(p_cities) c))
    and (p_min_beds is null or p_unit.beds is null or p_unit.beds >= p_min_beds)
    and (p_min_baths is null or p_unit.baths is null or p_unit.baths >= p_min_baths)
    and (p_min_sqft is null or p_unit.sqft is null or p_unit.sqft >= p_min_sqft)
    and (not coalesce(p_has_photos, false) or public.listing_unit_has_photos(p_unit))
$$;

revoke execute on function public.listing_unit_has_photos(public.listing_units) from public, anon;
grant execute on function public.listing_unit_has_photos(public.listing_units) to authenticated;
revoke execute on function public.listing_unit_passes_filters(public.listing_units, text[], text[], numeric, numeric, int, boolean)
  from public, anon;
grant execute on function public.listing_unit_passes_filters(public.listing_units, text[], text[], numeric, numeric, int, boolean)
  to authenticated;

drop function if exists public.my_listing_units(uuid, text, text, int, numeric, int, timestamptz, uuid, boolean);
create or replace function public.my_listing_units(
  p_search_id uuid,
  p_decision text,
  p_city text default null,
  p_max_price_cents int default null,
  p_max_miles numeric default null,
  p_limit int default 50,
  p_after_sort timestamptz default null,
  p_after_id uuid default null,
  p_include_rooms boolean default false,
  p_sources text[] default null,
  p_cities text[] default null,
  p_min_beds numeric default null,
  p_min_baths numeric default null,
  p_min_sqft int default null,
  p_has_photos boolean default false
) returns table (
  id uuid, street text, unit text, city text, beds numeric, baths numeric, sqft int,
  status text, first_seen_at timestamptz, last_seen_at timestamptz, primary_photo text,
  price_cents int, price_min_cents int, price_max_cents int, distance_miles numeric,
  postings jsonb, decision text, sort_key timestamptz, total_count bigint, kind text,
  lat double precision, lon double precision, place_id text, place_kind text
)
language sql stable security invoker set search_path = '' as $$
  with matched as (
    select u.*, r.decision as dec, s.radius_miles, s.min_beds, s.min_baths, s.max_rent_cents,
      case
        when u.lat is null or u.lon is null then m.distance_miles
        else (2 * 3958.8 * asin(least(1, sqrt(
          power(sin(radians(u.lat - s.center_lat) / 2), 2)
          + cos(radians(s.center_lat)) * cos(radians(u.lat))
            * power(sin(radians(u.lon - s.center_lon) / 2), 2)))))::numeric
      end as dist,
      -- the stored distance is kept apart: only a live one is held against the radius
      (u.lat is not null and u.lon is not null) as pinned,
      -- decided_at for Like/Pass lists, first_seen_at otherwise.
      -- Units with photos (listing_unit_has_photos) sort before photo-less ones: the latter's
      -- key is pushed 100 years back, so the same (sk, id) keyset cursor stays correct and
      -- sort_key stays one opaque timestamptz the client echoes back.
      (case when p_decision in ('like', 'pass') then r.decided_at else u.first_seen_at end)
        - case when public.listing_unit_has_photos(u)
          then interval '0' else interval '100 years' end as sk,
      pm.place_id as pm_place_id, pm.place_kind as pm_place_kind
    from public.search_matches m
    join public.listing_searches s on s.id = m.search_id
    join public.listing_units u on u.id = m.unit_id
    left join public.listing_reviews r on r.unit_id = u.id and r.user_id = auth.uid()
    left join public.listing_place_matches pm on pm.unit_id = u.id and pm.status = 'matched'
    where m.search_id = p_search_id
      and public.listing_unit_passes_filters(u, p_sources, p_cities, p_min_beds, p_min_baths,
        p_min_sqft, p_has_photos)
  ), base as (
    select x.* from matched x
    where x.kind <> 'not_housing'
      and (p_include_rooms or x.kind <> 'room')
      and (x.price_cents is null or x.price_cents <= x.max_rent_cents)
      and (not x.pinned or x.dist <= x.radius_miles)
      and (x.min_beds is null or x.beds is null or x.beds >= x.min_beds)
      and (x.min_baths is null or x.baths is null or x.baths >= x.min_baths)
      and (p_city is null or lower(x.city) = lower(p_city))
      and (p_max_price_cents is null or x.price_cents is null or x.price_cents <= p_max_price_cents)
      and (p_max_miles is null or x.dist is null or x.dist <= p_max_miles)
      and case p_decision
            when 'unreviewed' then x.dec is null
            when 'like' then x.dec = 'like'
            when 'pass' then x.dec = 'pass'
            else true
          end
  ), counted as (
    select b.*, count(*) over () as total from base b
  ), paged as (
    select c.* from counted c
    where p_after_sort is null or p_after_id is null or (c.sk, c.id) < (p_after_sort, p_after_id)
    order by c.sk desc, c.id desc
    limit greatest(p_limit, 0)
  )
  select p.id, p.street, p.unit, p.city, p.beds, p.baths, p.sqft, p.status,
    p.first_seen_at, p.last_seen_at, p.primary_photo, p.price_cents,
    pp.pmin, pp.pmax, p.dist,
    coalesce(pp.postings, '[]'::jsonb), p.dec, p.sk, p.total, p.kind,
    p.lat, p.lon, p.pm_place_id, p.pm_place_kind
  from paged p
  left join lateral (
    select min(po.price_cents) as pmin, max(po.price_cents) as pmax,
      jsonb_agg(jsonb_build_object('source', po.source, 'url', po.url, 'title', po.title,
        'price_cents', po.price_cents, 'photos', po.photos, 'flags', to_jsonb(po.flags))
        order by po.first_seen_at) as postings
    from public.listing_postings po where po.unit_id = p.id
  ) pp on true
  order by p.sk desc, p.id desc
$$;
revoke execute on function public.my_listing_units(uuid, text, text, int, numeric, int, timestamptz, uuid, boolean,
  text[], text[], numeric, numeric, int, boolean) from public, anon;
grant execute on function public.my_listing_units(uuid, text, text, int, numeric, int, timestamptz, uuid, boolean,
  text[], text[], numeric, numeric, int, boolean) to authenticated;

-- One row per site and per city present in the deck. units = apartments in the deck with that
-- site (any ad) or city; the city label is the most common spelling.
create or replace function public.my_listing_filter_options(
  p_search_id uuid,
  p_include_rooms boolean default false
) returns table (facet text, value text, units bigint)
language sql stable security invoker set search_path = '' as $$
  with deck as (
    select u.id, u.city
    from public.search_matches m
    join public.listing_searches s on s.id = m.search_id
    join public.listing_units u on u.id = m.unit_id
    where m.search_id = p_search_id
      and u.kind <> 'not_housing'
      and (p_include_rooms or u.kind <> 'room')
      and (u.price_cents is null or u.price_cents <= s.max_rent_cents)
      and (s.min_beds is null or u.beds is null or u.beds >= s.min_beds)
      and (s.min_baths is null or u.baths is null or u.baths >= s.min_baths)
      -- same live radius test as my_listing_units: only a pinned unit is held against it
      and (u.lat is null or u.lon is null or (2 * 3958.8 * asin(least(1, sqrt(
            power(sin(radians(u.lat - s.center_lat) / 2), 2)
            + cos(radians(s.center_lat)) * cos(radians(u.lat))
              * power(sin(radians(u.lon - s.center_lon) / 2), 2)))))::numeric <= s.radius_miles)
  )
  select * from (
    select 'source'::text as facet, po.source as value, count(distinct d.id) as units
    from deck d join public.listing_postings po on po.unit_id = d.id
    group by po.source
    union all
    select 'city'::text, mode() within group (order by btrim(d.city)), count(*)
    from deck d
    where coalesce(btrim(d.city), '') <> ''
    group by lower(btrim(d.city))
  ) o
  order by o.facet, o.units desc, o.value
$$;
revoke execute on function public.my_listing_filter_options(uuid, boolean) from public, anon;
grant execute on function public.my_listing_filter_options(uuid, boolean) to authenticated;

commit;
