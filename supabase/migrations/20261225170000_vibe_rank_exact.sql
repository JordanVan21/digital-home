-- vibe_rank, exact (AGE-53 fix round 1; supersedes the photo pool of 20261225160000).
--
-- The 2,000-photo HNSW pool is gone, with its set_config(hnsw.*) calls (orchestrator's ruling,
-- review Important 1). The pool silently dropped units whose photos all ranked past it, even ones
-- with the best text and every tag, and it narrowed the min-max set. Every current photo of every
-- unit in the rule-filtered deck is now scored exactly (max cosine per unit), every filtered unit
-- with any current vector is ranked, and the min-max set is that whole filtered set (before the
-- caller's decisions and collection are applied, as before). listing_photo_embeddings_hnsw stays:
-- it costs nothing here and serves future nearest-photo lookups.
-- Per-unit photo scoring reads listing_photo_embeddings_unit_idx.
--
-- Also (review minors): p_tags are trimmed before deduplication, so ' high_rise' matches and is
-- counted once; the live radius test is spelled as in my_listing_units.
-- Model markers are literals: photos 'Xenova/siglip-base-patch16-224' (EMBED_MODEL), text
-- '...@chunked-v2' (textModelId(), packages/contracts/src/embedding.ts). A model or
-- TEXT_EMBED_VERSION bump needs a new migration that replaces them.
--
-- Same signature, return shape, SECURITY INVOKER and empty search_path; create or replace keeps
-- the grants (re-stated below). Everything else is as documented in 20261225160000_vibe_rank.sql.
begin;

create or replace function public.vibe_rank(
  p_search_id uuid,
  p_query extensions.vector(768),
  p_tags text[] default '{}',
  p_k int default 50,
  p_show_liked boolean default false,
  p_collection_id uuid default null,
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
  lat double precision, lon double precision, place_id text, place_kind text,
  score real, best_photo_url text, matched_tags text[], ranked_on text
)
language plpgsql stable security invoker
set search_path = ''
as $fn$
#variable_conflict use_column
declare
  v_tags text[];
begin
  if p_k is null or p_k not in (20, 50, 100) then
    raise exception 'vibe_rank: p_k must be 20, 50 or 100, got %', p_k using errcode = '22023';
  end if;
  if p_query is null then
    raise exception 'vibe_rank: p_query is required' using errcode = '22023';
  end if;
  select coalesce(array_agg(distinct btrim(t)), '{}') into v_tags
  from unnest(coalesce(p_tags, '{}')) t where coalesce(btrim(t), '') <> '';

  return query
  with deck as (
    -- the search's deck with its live criteria, as my_listing_units, any decision
    select u.*, r.decision as dec, pm.place_id as pm_place_id, pm.place_kind as pm_place_kind,
      case
        when u.lat is null or u.lon is null then m.distance_miles
        else (2 * 3958.8 * asin(least(1, sqrt(
          power(sin(radians(u.lat - s.center_lat) / 2), 2)
          + cos(radians(s.center_lat)) * cos(radians(u.lat))
            * power(sin(radians(u.lon - s.center_lon) / 2), 2)))))::numeric
      end as dist,
      s.radius_miles, s.min_beds as s_min_beds, s.min_baths as s_min_baths, s.max_rent_cents
    from public.search_matches m
    join public.listing_searches s on s.id = m.search_id
    join public.listing_units u on u.id = m.unit_id
    left join public.listing_reviews r on r.unit_id = u.id and r.user_id = (select auth.uid())
    left join public.listing_place_matches pm on pm.unit_id = u.id and pm.status = 'matched'
    where m.search_id = p_search_id
      and u.kind <> 'not_housing'
      and (p_include_rooms or u.kind <> 'room')
      and public.listing_unit_passes_filters(u, p_sources, p_cities, p_min_beds, p_min_baths,
        p_min_sqft, p_has_photos)
  ), live as (
    select d.* from deck d
    where (d.price_cents is null or d.price_cents <= d.max_rent_cents)
      -- as my_listing_units: only a pinned unit is held against the live radius
      and (not (d.lat is not null and d.lon is not null) or d.dist <= d.radius_miles)
      and (d.s_min_beds is null or d.beds is null or d.beds >= d.s_min_beds)
      and (d.s_min_baths is null or d.baths is null or d.baths >= d.s_min_baths)
  ), photo as (
    -- exact: each deck unit's best photo over all its current photo vectors
    select distinct on (e.unit_id) e.unit_id, e.photo_url,
      (1 - (e.embedding operator(extensions.<=>) p_query))::float8 as cos
    from public.listing_photo_embeddings e
    where e.model = 'Xenova/siglip-base-patch16-224'
      and e.unit_id in (select l.id from live l)
    order by e.unit_id, e.embedding operator(extensions.<=>) p_query, e.photo_url
  ), txt as (
    select t.unit_id, (1 - (t.embedding operator(extensions.<=>) p_query))::float8 as cos
    from public.listing_text_embeddings t
    where t.model = 'Xenova/siglip-base-patch16-224@chunked-v2'
      and t.unit_id in (select l.id from live l)
  ), cand as (
    select l.id as unit_id, p.photo_url as best_url, p.cos as pcos, x.cos as tcos
    from live l
    left join photo p on p.unit_id = l.id
    left join txt x on x.unit_id = l.id
    where p.unit_id is not null or x.unit_id is not null
  ), utags as (
    select c.unit_id, array_agg(distinct g order by g) as tags
    from cand c
    join public.listing_postings po on po.unit_id = c.unit_id
    cross join lateral jsonb_array_elements_text(
      case when jsonb_typeof(po.photos) = 'array' then po.photos else '[]'::jsonb end) ph(url)
    join public.listing_photo_tags pt on pt.photo_url = ph.url and pt.owner_user_id is null
    cross join lateral unnest(pt.tags) g
    where cardinality(v_tags) > 0 and g = any(v_tags)
    group by c.unit_id
  ), scored as (
    select c.*, coalesce(ut.tags, '{}') as tags,
      case when cardinality(v_tags) = 0 then 0::float8
           else coalesce(cardinality(ut.tags), 0)::float8 / cardinality(v_tags) end as g
    from cand c left join utags ut on ut.unit_id = c.unit_id
  ), stats as (
    select min(pcos) as p_lo, max(pcos) as p_hi, min(tcos) as t_lo, max(tcos) as t_hi,
      min(g) as g_lo, max(g) as g_hi
    from scored
  ), blended as (
    select sc.unit_id, sc.best_url, sc.tags,
      case when sc.pcos is not null
        then 0.6 * (case when st.p_hi > st.p_lo then (sc.pcos - st.p_lo) / (st.p_hi - st.p_lo) else 0 end)
           + 0.25 * coalesce(case when st.t_hi > st.t_lo then (sc.tcos - st.t_lo) / (st.t_hi - st.t_lo) else 0 end, 0)
           + 0.15 * (case when st.g_hi > st.g_lo then (sc.g - st.g_lo) / (st.g_hi - st.g_lo) else 0 end)
        else 0.625 * coalesce(case when st.t_hi > st.t_lo then (sc.tcos - st.t_lo) / (st.t_hi - st.t_lo) else 0 end, 0)
           + 0.375 * (case when st.g_hi > st.g_lo then (sc.g - st.g_lo) / (st.g_hi - st.g_lo) else 0 end)
      end as sc,
      case when sc.pcos is not null then 'photos' else 'text' end as ranked_on
    from scored sc cross join stats st
  ), ranked as (
    select b.*, count(*) over () as total
    from blended b
    join live l on l.id = b.unit_id
    where (l.dec is null or (l.dec = 'like' and coalesce(p_show_liked, false)))
      and not exists (
        select 1 from public.listing_collection_items ci
        join public.listing_collections lc on lc.id = ci.collection_id
        where ci.collection_id = p_collection_id and ci.unit_id = b.unit_id
          and lc.user_id = (select auth.uid()))
    order by b.sc desc, b.unit_id
    limit p_k
  )
  select l.id, l.street, l.unit, l.city, l.beds, l.baths, l.sqft, l.status,
    l.first_seen_at, l.last_seen_at, l.primary_photo, l.price_cents,
    pp.pmin, pp.pmax, l.dist,
    coalesce(pp.postings, '[]'::jsonb), l.dec, l.first_seen_at, rk.total, l.kind,
    l.lat, l.lon, l.pm_place_id, l.pm_place_kind,
    rk.sc::real, rk.best_url, rk.tags, rk.ranked_on
  from ranked rk
  join live l on l.id = rk.unit_id
  left join lateral (
    select min(po.price_cents) as pmin, max(po.price_cents) as pmax,
      jsonb_agg(jsonb_build_object('source', po.source, 'url', po.url, 'title', po.title,
        'price_cents', po.price_cents, 'photos', po.photos, 'flags', to_jsonb(po.flags))
        order by po.first_seen_at) as postings
    from public.listing_postings po where po.unit_id = l.id
  ) pp on true
  order by rk.sc desc, rk.unit_id;
end
$fn$;

revoke execute on function public.vibe_rank(uuid, extensions.vector, text[], int, boolean, uuid, boolean,
  text[], text[], numeric, numeric, int, boolean) from public, anon;
grant execute on function public.vibe_rank(uuid, extensions.vector, text[], int, boolean, uuid, boolean,
  text[], text[], numeric, numeric, int, boolean) to authenticated;

commit;
