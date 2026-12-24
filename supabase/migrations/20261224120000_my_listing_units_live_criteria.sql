-- my_listing_units re-checks the search's current criteria on every call (AGE-31).
-- A search_matches row records that a unit fit the search when it was ingested; editing the
-- search (a smaller radius, a moved center, more beds or baths) must apply at once to what was
-- matched before, without deleting matches or reviews: widening the search again brings the
-- same units back, with their Like/Pass intact.
--   radius:    great-circle (haversine, the same formula and earth radius as the worker's
--              `haversineMiles`) from the search's current center to the unit's pin. A unit
--              without a pin passes and shows the distance stored at match time.
--   beds/baths: at least the search's minimum; unknown counts pass (flagged, not dropped).
--   rent:      as before; an unknown price passes.
-- The returned distance is the live one, so moving the center never shows stale miles, and
-- p_max_miles filters on it. Same signature, return shape and keyset cursor as before
-- (20261223210000), so this is a plain replace; SECURITY INVOKER keeps RLS on every table read.
-- No new index: the rows are already narrowed to one search's matches (search_matches pkey).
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
  postings jsonb, decision text, sort_key timestamptz, total_count bigint, kind text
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
      case when p_decision in ('like', 'pass') then r.decided_at else u.first_seen_at end as sk
    from public.search_matches m
    join public.listing_searches s on s.id = m.search_id
    join public.listing_units u on u.id = m.unit_id
    left join public.listing_reviews r on r.unit_id = u.id and r.user_id = auth.uid()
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
    coalesce(pp.postings, '[]'::jsonb), p.dec, p.sk, p.total, p.kind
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
