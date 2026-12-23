-- The review screens' one read: units matched to a search, with the caller's
-- Like/Pass decision, price range across ads and a total for paging.
-- SECURITY INVOKER: RLS applies, so the search must be the caller's (search_matches
-- is readable only for own searches) and reviews are the caller's own.
create or replace function public.my_listing_units(
  p_search_id uuid,
  p_decision text,
  p_city text default null,
  p_max_price_cents int default null,
  p_max_miles numeric default null,
  p_limit int default 50,
  p_offset int default 0
) returns table (
  id uuid, street text, unit text, city text, beds numeric, baths numeric, sqft int,
  status text, first_seen_at timestamptz, last_seen_at timestamptz, primary_photo text,
  price_cents int, price_min_cents int, price_max_cents int, distance_miles numeric,
  postings jsonb, decision text, total_count bigint
)
language sql stable security invoker set search_path = '' as $$
  with base as (
    select u.*, m.distance_miles as dist, r.decision as dec, r.decided_at
    from public.search_matches m
    join public.listing_searches s on s.id = m.search_id
    join public.listing_units u on u.id = m.unit_id
    left join public.listing_reviews r on r.unit_id = u.id and r.user_id = auth.uid()
    where m.search_id = p_search_id
      and (u.price_cents is null or u.price_cents <= s.max_rent_cents)
      and (p_city is null or lower(u.city) = lower(p_city))
      and (p_max_price_cents is null or u.price_cents is null or u.price_cents <= p_max_price_cents)
      and (p_max_miles is null or m.distance_miles is null or m.distance_miles <= p_max_miles)
      and case p_decision
            when 'unreviewed' then r.decision is null
            when 'like' then r.decision = 'like'
            when 'pass' then r.decision = 'pass'
            else true
          end
  ), paged as (
    select b.*, count(*) over () as total
    from base b
    order by
      case when p_decision in ('like', 'pass') then b.decided_at end desc nulls last,
      b.first_seen_at desc, b.id
    limit greatest(p_limit, 0) offset greatest(p_offset, 0)
  )
  select p.id, p.street, p.unit, p.city, p.beds, p.baths, p.sqft, p.status,
    p.first_seen_at, p.last_seen_at, p.primary_photo, p.price_cents,
    pp.pmin, pp.pmax, p.dist,
    coalesce(pp.postings, '[]'::jsonb), p.dec, p.total
  from paged p
  left join lateral (
    select min(po.price_cents) as pmin, max(po.price_cents) as pmax,
      jsonb_agg(jsonb_build_object('source', po.source, 'url', po.url, 'title', po.title,
        'price_cents', po.price_cents, 'photos', po.photos, 'flags', to_jsonb(po.flags))
        order by po.first_seen_at) as postings
    from public.listing_postings po where po.unit_id = p.id
  ) pp on true
  -- the CTE ordering is not guaranteed through the join; re-sort
  order by
    case when p_decision in ('like', 'pass') then p.decided_at end desc nulls last,
    p.first_seen_at desc, p.id
$$;
revoke execute on function public.my_listing_units(uuid, text, text, int, numeric, int, int)
  from public, anon;
grant execute on function public.my_listing_units(uuid, text, text, int, numeric, int, int)
  to authenticated;
