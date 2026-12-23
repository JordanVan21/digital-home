-- AGE-27 review: an apartment ad could merge into a room or not_housing unit (the trigger
-- would then flip that unit's kind). Near-match candidates are now apartment units only (only
-- apartment postings look for candidates; a room stays its own unit), and a merge of units of
-- different kinds is refused. Same signatures as before, so grants carry over; restated.
create or replace function public.listing_unit_candidates(
  p_lat float8, p_lon float8, p_beds numeric, p_baths numeric, p_price_cents int,
  p_include_fixtures boolean default false
) returns setof public.listing_units
language sql stable security definer set search_path = '' as $$
  select u.*
  from public.listing_units u
  where extensions.earth_box(extensions.ll_to_earth(p_lat, p_lon), 100)
          operator(extensions.@>) extensions.ll_to_earth(u.lat, u.lon)
    and extensions.earth_distance(extensions.ll_to_earth(p_lat, p_lon),
                                  extensions.ll_to_earth(u.lat, u.lon)) <= 100
    and u.kind = 'apartment'
    and (u.beds is null or p_beds is null or u.beds = p_beds)
    and (u.baths is null or p_baths is null or u.baths = p_baths)
    and (p_price_cents is null or u.price_cents is null
         or u.price_cents between p_price_cents * 0.9 and p_price_cents * 1.1)
    and (p_include_fixtures or not u.is_fixture)
$$;

-- Restated in full from 20261223130000 with one added check (kinds must match).
create or replace function public.merge_listing_units(p_keep uuid, p_drop uuid)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  k public.listing_units;
  d public.listing_units;
  n_postings int;
  n_matches int;
  n_reviews int;
begin
  if p_keep is null or p_drop is null or p_keep = p_drop then
    raise exception 'merge_listing_units: need two different units (% and %)', p_keep, p_drop;
  end if;
  perform 1 from public.listing_units where id in (p_keep, p_drop) order by id for update;
  select * into k from public.listing_units where id = p_keep;
  select * into d from public.listing_units where id = p_drop;
  if k.id is null or d.id is null then
    raise exception 'merge_listing_units: unknown unit %', coalesce(k.id, d.id, p_keep);
  end if;
  if k.is_fixture <> d.is_fixture then
    raise exception 'merge_listing_units: will not merge a test fixture with a real unit';
  end if;
  if k.kind <> d.kind then
    raise exception 'merge_listing_units: will not merge units of different kinds (% and %)', k.kind, d.kind;
  end if;

  update public.listing_postings set unit_id = p_keep where unit_id = p_drop;
  get diagnostics n_postings = row_count;

  insert into public.search_matches as m (search_id, unit_id, distance_miles, first_matched_at, last_matched_at)
    select search_id, p_keep, distance_miles, first_matched_at, last_matched_at
    from public.search_matches where unit_id = p_drop
  on conflict (search_id, unit_id) do update set
    distance_miles = least(m.distance_miles, excluded.distance_miles),
    first_matched_at = least(m.first_matched_at, excluded.first_matched_at),
    last_matched_at = greatest(m.last_matched_at, excluded.last_matched_at);
  get diagnostics n_matches = row_count;
  delete from public.search_matches where unit_id = p_drop;

  delete from public.listing_reviews kr
    using public.listing_reviews dr
    where kr.unit_id = p_keep and dr.unit_id = p_drop
      and dr.user_id = kr.user_id and dr.decided_at > kr.decided_at;
  insert into public.listing_reviews (user_id, unit_id, decision, decided_at)
    select user_id, p_keep, decision, decided_at
    from public.listing_reviews where unit_id = p_drop
  on conflict (user_id, unit_id) do nothing;
  get diagnostics n_reviews = row_count;
  delete from public.listing_reviews where unit_id = p_drop;

  if exists (select 1 from public.listing_postings where unit_id = p_drop)
     or exists (select 1 from public.search_matches where unit_id = p_drop)
     or exists (select 1 from public.listing_reviews where unit_id = p_drop) then
    raise exception 'merge_listing_units: % still has rows after the move', p_drop;
  end if;
  delete from public.listing_units where id = p_drop;

  update public.listing_units set
    fingerprint = coalesce(k.fingerprint, d.fingerprint),
    street = coalesce(k.street, d.street),
    unit = case when k.unit is null
                 and (k.street is null or d.street is null or k.street = d.street)
                then d.unit else k.unit end,
    city = coalesce(k.city, d.city),
    region = coalesce(k.region, d.region),
    postal = coalesce(k.postal, d.postal),
    lat = case when k.lat is null and k.lon is null then d.lat else k.lat end,
    lon = case when k.lat is null and k.lon is null then d.lon else k.lon end,
    beds = coalesce(k.beds, d.beds),
    baths = coalesce(k.baths, d.baths),
    sqft = coalesce(k.sqft, d.sqft),
    price_cents = coalesce(k.price_cents, d.price_cents),
    primary_photo = case when k.primary_photo is null and d.primary_photo is not null
                         then d.primary_photo else k.primary_photo end,
    photo_hash = case when k.primary_photo is null and d.primary_photo is not null
                      then d.photo_hash else k.photo_hash end,
    status = case when d.status = 'active' then 'active' else k.status end,
    first_seen_at = least(k.first_seen_at, d.first_seen_at),
    last_seen_at = greatest(k.last_seen_at, d.last_seen_at)
  where id = p_keep;

  return jsonb_build_object('postings', n_postings, 'matches', n_matches, 'reviews', n_reviews);
end $$;
