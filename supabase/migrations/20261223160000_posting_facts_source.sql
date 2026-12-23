-- AGE-24 fix round 1: postings keep only structured facts (JSON-LD, API attributes, the
-- detail page), never ones read from a title, and remember where each came from so a
-- structured value can replace one of unknown source. facts_source maps a fact to its
-- origin, e.g. {"beds":"structured","pin":"detail","sqft":"raw"}; keys: beds, baths, sqft,
-- street, unit, pin (lat+lon together), photo_hash. A fact with no entry is of unknown
-- source (written before this column existed) and any structured value may replace it.
alter table public.listing_postings add column facts_source jsonb not null default '{}'::jsonb;

-- Atomic, per-column fill for the worker's backfills (no read-then-write race with ingest):
-- a column is set when it is null or of unknown source, and its source recorded. A known,
-- sourced value is kept. p_facts keys: beds, baths, sqft, street, unit, lat, lon, photo_hash
-- (photo_hash as text). Returns the columns written ('lat'/'lon' together).
create or replace function public.fill_posting_facts(p_id uuid, p_facts jsonb, p_source text)
returns text[]
language plpgsql
security invoker
set search_path = public
as $$
declare
  cur public.listing_postings%rowtype;
  src jsonb;
  cols text[] := '{}';
  v jsonb;
begin
  select * into cur from public.listing_postings where id = p_id for update;
  if not found then
    raise exception 'no posting %', p_id;
  end if;
  src := cur.facts_source;

  v := p_facts->'beds';
  if v is not null and jsonb_typeof(v) = 'number' and (cur.beds is null or src->>'beds' is null) then
    cur.beds := (v #>> '{}')::numeric; src := src || jsonb_build_object('beds', p_source); cols := cols || 'beds';
  end if;
  v := p_facts->'baths';
  if v is not null and jsonb_typeof(v) = 'number' and (cur.baths is null or src->>'baths' is null) then
    cur.baths := (v #>> '{}')::numeric; src := src || jsonb_build_object('baths', p_source); cols := cols || 'baths';
  end if;
  v := p_facts->'sqft';
  if v is not null and jsonb_typeof(v) = 'number' and (cur.sqft is null or src->>'sqft' is null) then
    cur.sqft := (v #>> '{}')::numeric::int; src := src || jsonb_build_object('sqft', p_source); cols := cols || 'sqft';
  end if;
  v := p_facts->'street';
  if v is not null and jsonb_typeof(v) = 'string' and (cur.street is null or src->>'street' is null) then
    cur.street := v #>> '{}'; src := src || jsonb_build_object('street', p_source); cols := cols || 'street';
  end if;
  v := p_facts->'unit';
  if v is not null and jsonb_typeof(v) = 'string' and (cur.unit is null or src->>'unit' is null) then
    cur.unit := v #>> '{}'; src := src || jsonb_build_object('unit', p_source); cols := cols || 'unit';
  end if;
  if jsonb_typeof(p_facts->'lat') = 'number' and jsonb_typeof(p_facts->'lon') = 'number'
     and ((cur.lat is null and cur.lon is null) or src->>'pin' is null) then
    cur.lat := (p_facts->>'lat')::float8; cur.lon := (p_facts->>'lon')::float8;
    src := src || jsonb_build_object('pin', p_source); cols := cols || 'lat' || 'lon';
  end if;
  v := p_facts->'photo_hash';
  if v is not null and jsonb_typeof(v) = 'string' and (cur.photo_hash is null or src->>'photo_hash' is null) then
    cur.photo_hash := (v #>> '{}')::bigint; src := src || jsonb_build_object('photo_hash', p_source); cols := cols || 'photo_hash';
  end if;

  if cardinality(cols) > 0 then
    update public.listing_postings
       set beds = cur.beds, baths = cur.baths, sqft = cur.sqft, street = cur.street, unit = cur.unit,
           lat = cur.lat, lon = cur.lon, photo_hash = cur.photo_hash, facts_source = src
     where id = p_id;
  end if;
  return cols;
end;
$$;
revoke execute on function public.fill_posting_facts(uuid, jsonb, text) from public, anon, authenticated;
grant execute on function public.fill_posting_facts(uuid, jsonb, text) to service_role;
