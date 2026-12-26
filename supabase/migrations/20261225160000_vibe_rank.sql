-- vibe_rank: the Vibe tab's top-K deck (AGE-53, vibe search spec §4.5-4.6, plan Task 6).
--
-- 1. listing_unit_passes_filters: the cities clause is wrapped in coalesce(..., false), so a unit
--    with no city fails a cities filter with false instead of NULL (Task 5 review). Same
--    signature, so create or replace keeps its grants; my_listing_units' results are unchanged
--    (its WHERE already dropped NULL), but NOT/OR callers now see a real boolean.
-- 2. vibe_rank(search, query vector, relevant tags, K, show liked, collection, rule filters):
--    one call per deck, no cursor. Returns my_listing_units' columns plus
--    score, best_photo_url, matched_tags and ranked_on ('photos' | 'text'), best score first.
--
-- Candidates are the search's deck (its live criteria, rooms toggle and the Task 5 rule
-- filters) with at least one current vector. Current means model = EMBED_MODEL for photos and
-- EMBED_MODEL@TEXT_EMBED_VERSION ('...@chunked-v2', packages/contracts/src/embedding.ts) for
-- text; rows of any other model are ignored, and a unit with no current vector is not ranked.
--
-- Score components, per unit:
--   photo  max cosine 1 - (photo <=> query) over the unit's photo vectors
--   text   cosine of the unit's text vector (missing = 0 after normalisation)
--   tags   the fraction of p_tags present on any of the unit's listing photos (tags whose
--          owner_user_id is null; a collection image's private tags never count), read through
--          the photo URLs of the unit's ads
-- SigLIP cosines are small (about 0-0.12), so each component is min-max normalised over the
-- candidate set of this query before blending (orchestrator's ruling); a component whose values
-- are all equal is 0. Units with photo vectors: 0.6 photo + 0.25 text + 0.15 tags. Units without:
-- 0.625 text + 0.375 tags, ranked_on 'text'.
-- The normalisation set is taken BEFORE the caller's decisions and collection are applied, so
-- liking or passing a unit never rescales, and so never reorders, the others (spec §7). Passed
-- units, Liked units (unless p_show_liked) and units in p_collection_id are removed afterwards.
-- p_collection_id counts only if the caller owns it (explicit check, plus items RLS); anyone
-- else's or an unknown id excludes nothing and raises nothing, so it leaks no existence.
--
-- Photo pool: the 2,000 deck photos nearest the query, via the HNSW index
-- (listing_photo_embeddings_hnsw; ef_search 1000 with iterative relaxed scans, set locally at
-- run time, so a filtered scan still fills the pool), then exact re-scoring over every photo of each pooled unit.
-- A unit with photo vectors but none in the pool is not ranked: with 8 photos per unit the pool
-- holds 250+ units, far past K = 100. While the deck has fewer than 2,000 photos the pool is
-- every deck photo and the ranking is exact.
--
-- SECURITY INVOKER with an empty search_path: RLS on search_matches/listing_searches keeps it to
-- the caller's own searches, listing_reviews to the caller's decisions, listing_collections and
-- items to the caller's collections, listing_photo_tags to public and own tags.
-- Indexes: photo vectors by HNSW and listing_photo_embeddings_unit_idx (per-unit re-scoring),
-- text vectors by their unit_id PK, tags by their photo_url PK, collection items by
-- listing_collection_items_unit_idx; nothing new is needed.
begin;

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
         or coalesce(lower(btrim(p_unit.city)) in (select lower(btrim(c)) from unnest(p_cities) c), false))
    and (p_min_beds is null or p_unit.beds is null or p_unit.beds >= p_min_beds)
    and (p_min_baths is null or p_unit.baths is null or p_unit.baths >= p_min_baths)
    and (p_min_sqft is null or p_unit.sqft is null or p_unit.sqft >= p_min_sqft)
    and (not coalesce(p_has_photos, false) or public.listing_unit_has_photos(p_unit))
$$;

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
  -- HNSW pool settings, for this transaction only (a function-level SET of an extension GUC is
  -- refused for the migration role). p_query has loaded pgvector, so the GUCs exist.
  perform set_config('hnsw.ef_search', '1000', true);
  begin
    perform set_config('hnsw.iterative_scan', 'relaxed_order', true);
  exception when others then
    null; -- pgvector before 0.8: no iterative scans; the pool is then at most ef_search photos
  end;
  select coalesce(array_agg(distinct t), '{}') into v_tags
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
      and (d.lat is null or d.lon is null or d.dist <= d.radius_miles)
      and (d.s_min_beds is null or d.beds is null or d.beds >= d.s_min_beds)
      and (d.s_min_baths is null or d.baths is null or d.baths >= d.s_min_baths)
  ), pool as (
    -- HNSW: the deck photos nearest the query
    select e.unit_id
    from public.listing_photo_embeddings e
    where e.model = 'Xenova/siglip-base-patch16-224'
      and e.unit_id in (select l.id from live l)
    order by e.embedding operator(extensions.<=>) p_query
    limit 2000
  ), photo as (
    -- exact re-scoring: each pooled unit's best photo over all its photos
    select distinct on (e.unit_id) e.unit_id, e.photo_url,
      (1 - (e.embedding operator(extensions.<=>) p_query))::float8 as cos
    from public.listing_photo_embeddings e
    where e.model = 'Xenova/siglip-base-patch16-224'
      and e.unit_id in (select distinct pl.unit_id from pool pl)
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
    where p.unit_id is not null
       or (x.unit_id is not null and not exists (
             select 1 from public.listing_photo_embeddings e
             where e.unit_id = l.id and e.model = 'Xenova/siglip-base-patch16-224'))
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
