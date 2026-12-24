-- AGE-27: office space, land, parking and rooms were shown as apartments.
-- Every posting now has a kind: 'apartment' (the default, and the answer to any doubt),
-- 'room' (a room in a shared home: kept, hidden unless the user includes rooms) or
-- 'not_housing' (office, land, parking, service and "wanted" ads: never shown as an apartment).
-- A unit's kind follows its postings, by a trigger so every writer (ingest, merge, split,
-- the classify command) gets it. Existing rows start as 'apartment' until `pnpm listings classify`.
alter table public.listing_postings
  add column kind text not null default 'apartment'
    check (kind in ('apartment', 'room', 'not_housing')),
  -- Craigslist's housing-type attribute from the detail page (e.g. apartment, house, land);
  -- a column, not only raw, because every search-page sighting rewrites raw.
  add column housing_type text;

alter table public.listing_units
  add column kind text not null default 'apartment'
    check (kind in ('apartment', 'room', 'not_housing'));
-- No index on kind: the list is filtered by search match first, and two values are not selective.

-- 'not_housing' only if every posting is; 'room' if every posting is a room or not housing;
-- otherwise 'apartment' (one real apartment ad makes the unit an apartment).
create or replace function public.refresh_listing_unit_kind(p_unit uuid) returns void
language sql security invoker set search_path = '' as $$
  update public.listing_units u
     set kind = k.kind
    from (
      select case
               when bool_and(po.kind = 'not_housing') then 'not_housing'
               when bool_and(po.kind in ('room', 'not_housing')) then 'room'
               else 'apartment'
             end as kind
        from public.listing_postings po
       where po.unit_id = p_unit
    ) k
   where u.id = p_unit and k.kind is not null and u.kind is distinct from k.kind
$$;

create or replace function public.listing_postings_unit_kind() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  if tg_op in ('UPDATE', 'DELETE') and (tg_op = 'DELETE' or old.unit_id is distinct from new.unit_id) then
    perform public.refresh_listing_unit_kind(old.unit_id);
  end if;
  if tg_op in ('INSERT', 'UPDATE') then
    perform public.refresh_listing_unit_kind(new.unit_id);
  end if;
  return null;
end;
$$;

create trigger listing_postings_unit_kind
  after insert or delete or update of kind, unit_id on public.listing_postings
  for each row execute function public.listing_postings_unit_kind();
revoke execute on function public.refresh_listing_unit_kind(uuid), public.listing_postings_unit_kind()
  from public, anon, authenticated;

-- my_listing_units: never returns 'not_housing'; returns 'room' only with p_include_rooms.
-- The new parameter is last and defaults to false, so existing named-argument callers keep
-- working. Returns the unit's kind too (a table function's result type cannot change in place,
-- so the function is replaced).
drop function public.my_listing_units(uuid, text, text, int, numeric, int, timestamptz, uuid);

create function public.my_listing_units(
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
  with base as (
    select u.*, m.distance_miles as dist, r.decision as dec,
      -- decided_at for Like/Pass lists, first_seen_at otherwise
      case when p_decision in ('like', 'pass') then r.decided_at else u.first_seen_at end as sk
    from public.search_matches m
    join public.listing_searches s on s.id = m.search_id
    join public.listing_units u on u.id = m.unit_id
    left join public.listing_reviews r on r.unit_id = u.id and r.user_id = auth.uid()
    where m.search_id = p_search_id
      and u.kind <> 'not_housing'
      and (p_include_rooms or u.kind <> 'room')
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
