-- my_listing_units also returns the unit's Google place (AGE-47 parts 3/4): place_id and
-- place_kind ('building' | 'address') from listing_place_matches, matched rows only, null when
-- the unit has no match. Only our own match metadata is read; no Google content is stored.
-- The photos-first order now also counts a unit with a 'building' match as having photos (the
-- card fills in Google photos for it). A bare 'address' match does not count: Google rarely has
-- photos for a premise. The join is on listing_place_matches' primary key, so no index is added.
-- Every other column, the argument list, the keyset cursor (sort_key, id), lat/lon, SECURITY
-- INVOKER, empty search_path and the grants are unchanged. The return shape changes, so the
-- function is dropped and recreated in this one transaction (same signature); grants re-applied.
begin;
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
  p_include_rooms boolean default false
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
      -- decided_at for Like/Pass lists, first_seen_at otherwise
      -- Units with a photo (the unit's primary_photo or any posting photo) sort before photo-less
      -- ones: the latter's key is pushed 100 years back, so the same (sk, id) keyset cursor
      -- stays correct and sort_key stays one opaque timestamptz the client echoes back.
      -- A 'building' place match counts as having photos (Google photos fill the card).
      (case when p_decision in ('like', 'pass') then r.decided_at else u.first_seen_at end)
        - case when coalesce(u.primary_photo, '') <> '' or pm.place_kind = 'building' or exists (
            select 1 from public.listing_postings pf
            where pf.unit_id = u.id and jsonb_array_length(pf.photos) > 0)
          then interval '0' else interval '100 years' end as sk,
      pm.place_id as pm_place_id, pm.place_kind as pm_place_kind
    from public.search_matches m
    join public.listing_searches s on s.id = m.search_id
    join public.listing_units u on u.id = m.unit_id
    left join public.listing_reviews r on r.unit_id = u.id and r.user_id = auth.uid()
    left join public.listing_place_matches pm on pm.unit_id = u.id and pm.status = 'matched'
    where m.search_id = p_search_id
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
revoke execute on function public.my_listing_units(uuid, text, text, int, numeric, int, timestamptz, uuid, boolean)
  from public, anon;
grant execute on function public.my_listing_units(uuid, text, text, int, numeric, int, timestamptz, uuid, boolean)
  to authenticated;
commit;
