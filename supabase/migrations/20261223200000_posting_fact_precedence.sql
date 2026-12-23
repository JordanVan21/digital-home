-- AGE-26 fix round 3: a posting's facts obey source precedence. Until now any write
-- replaced a fact: a daily search-page sighting (label 'structured', e.g. Craigslist's
-- JSON-LD baths, which rounds 1.5 up to 2) overwrote a value read exactly from the ad's
-- page and relabelled it 'structured'.
--
-- Ranks: exact (the ad page's "2BR / 1.5Ba" line, written by --recheck-counts) 4 >
-- detail (detail-page parse) 3 > structured / raw (search-page JSON-LD, API, stored
-- JSON-LD) 2 > any other label 1 > unsourced (no label) 0. A write replaces a stored fact
-- only when its label's rank is >= the stored label's rank; otherwise the old value and
-- label are kept. A null never replaces a sourced value (an unsourced one may be cleared:
-- the AGE-24 repair script does that). A posting without a value takes any value.
--
-- The writer's label: the facts_source key the write sets when it changes facts_source
-- (fill_posting_facts, correct_posting_counts); else the transaction-local setting
-- listings.fact_source when a function set it; else 'structured' (the worker's ingest
-- upsert, which never writes facts_source). Same trigger name and table as
-- 20261223180000: only the function body changes; inserts behave as before.

create or replace function public.posting_fact_rank(p_source text)
returns int
language sql
immutable
set search_path = ''
as $$
  select case
    when p_source is null then 0
    when p_source = 'exact' then 4
    when p_source = 'detail' then 3
    when p_source in ('structured', 'raw') then 2
    else 1
  end
$$;

create or replace function public.mark_posting_facts_structured()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  src jsonb;
  old_src jsonb;
  new_src jsonb;
  explicit boolean;
  dflt text;
  lbl text;
  keep boolean;
begin
  if tg_op = 'INSERT' then
    src := coalesce(new.facts_source, '{}'::jsonb);
    if new.beds is not null then src := src || '{"beds":"structured"}'; end if;
    if new.baths is not null then src := src || '{"baths":"structured"}'; end if;
    if new.sqft is not null then src := src || '{"sqft":"structured"}'; end if;
    if new.street is not null then src := src || '{"street":"structured"}'; end if;
    if new.unit is not null then src := src || '{"unit":"structured"}'; end if;
    if new.photo_hash is not null then src := src || '{"photo_hash":"structured"}'; end if;
    if new.lat is not null or new.lon is not null then src := src || '{"pin":"structured"}'; end if;
    new.facts_source := src;
    return new;
  end if;

  old_src := coalesce(old.facts_source, '{}'::jsonb);
  new_src := coalesce(new.facts_source, '{}'::jsonb);
  explicit := new_src is distinct from old_src;
  dflt := coalesce(nullif(current_setting('listings.fact_source', true), ''), 'structured');
  src := old_src;

  -- One block per fact; `keep` = the write loses to the stored value.
  -- beds
  if new.beds is distinct from old.beds or (explicit and new_src->'beds' is distinct from old_src->'beds') then
    lbl := case when explicit then new_src->>'beds' else dflt end;
    keep := old.beds is not null and (
      (new.beds is null and old_src ? 'beds')
      or (new.beds is not null and posting_fact_rank(lbl) < posting_fact_rank(old_src->>'beds')));
    if keep then new.beds := old.beds;
    elsif new.beds is null or lbl is null then src := src - 'beds';
    else src := src || jsonb_build_object('beds', lbl); end if;
  end if;
  -- baths
  if new.baths is distinct from old.baths or (explicit and new_src->'baths' is distinct from old_src->'baths') then
    lbl := case when explicit then new_src->>'baths' else dflt end;
    keep := old.baths is not null and (
      (new.baths is null and old_src ? 'baths')
      or (new.baths is not null and posting_fact_rank(lbl) < posting_fact_rank(old_src->>'baths')));
    if keep then new.baths := old.baths;
    elsif new.baths is null or lbl is null then src := src - 'baths';
    else src := src || jsonb_build_object('baths', lbl); end if;
  end if;
  -- sqft
  if new.sqft is distinct from old.sqft or (explicit and new_src->'sqft' is distinct from old_src->'sqft') then
    lbl := case when explicit then new_src->>'sqft' else dflt end;
    keep := old.sqft is not null and (
      (new.sqft is null and old_src ? 'sqft')
      or (new.sqft is not null and posting_fact_rank(lbl) < posting_fact_rank(old_src->>'sqft')));
    if keep then new.sqft := old.sqft;
    elsif new.sqft is null or lbl is null then src := src - 'sqft';
    else src := src || jsonb_build_object('sqft', lbl); end if;
  end if;
  -- street
  if new.street is distinct from old.street or (explicit and new_src->'street' is distinct from old_src->'street') then
    lbl := case when explicit then new_src->>'street' else dflt end;
    keep := old.street is not null and (
      (new.street is null and old_src ? 'street')
      or (new.street is not null and posting_fact_rank(lbl) < posting_fact_rank(old_src->>'street')));
    if keep then new.street := old.street;
    elsif new.street is null or lbl is null then src := src - 'street';
    else src := src || jsonb_build_object('street', lbl); end if;
  end if;
  -- unit
  if new.unit is distinct from old.unit or (explicit and new_src->'unit' is distinct from old_src->'unit') then
    lbl := case when explicit then new_src->>'unit' else dflt end;
    keep := old.unit is not null and (
      (new.unit is null and old_src ? 'unit')
      or (new.unit is not null and posting_fact_rank(lbl) < posting_fact_rank(old_src->>'unit')));
    if keep then new.unit := old.unit;
    elsif new.unit is null or lbl is null then src := src - 'unit';
    else src := src || jsonb_build_object('unit', lbl); end if;
  end if;
  -- photo_hash
  if new.photo_hash is distinct from old.photo_hash or (explicit and new_src->'photo_hash' is distinct from old_src->'photo_hash') then
    lbl := case when explicit then new_src->>'photo_hash' else dflt end;
    keep := old.photo_hash is not null and (
      (new.photo_hash is null and old_src ? 'photo_hash')
      or (new.photo_hash is not null and posting_fact_rank(lbl) < posting_fact_rank(old_src->>'photo_hash')));
    if keep then new.photo_hash := old.photo_hash;
    elsif new.photo_hash is null or lbl is null then src := src - 'photo_hash';
    else src := src || jsonb_build_object('photo_hash', lbl); end if;
  end if;
  -- pin (lat and lon are one fact)
  if new.lat is distinct from old.lat or new.lon is distinct from old.lon
     or (explicit and new_src->'pin' is distinct from old_src->'pin') then
    lbl := case when explicit then new_src->>'pin' else dflt end;
    keep := (old.lat is not null or old.lon is not null) and (
      (new.lat is null and new.lon is null and old_src ? 'pin')
      or ((new.lat is not null or new.lon is not null)
          and posting_fact_rank(lbl) < posting_fact_rank(old_src->>'pin')));
    if keep then new.lat := old.lat; new.lon := old.lon;
    elsif (new.lat is null and new.lon is null) or lbl is null then src := src - 'pin';
    else src := src || jsonb_build_object('pin', lbl); end if;
  end if;

  new.facts_source := src;
  return new;
end;
$$;

-- --recheck-counts (AGE-26): set a posting's beds/baths to what its page says exactly and
-- label every count given `p_source` ('exact'), changed or not (the label says the page
-- confirmed it). Precedence still applies through the trigger, which reads the label from
-- listings.fact_source when facts_source is unchanged (an exact value corrected to another
-- exact value). A null argument leaves that count alone. Returns the columns whose value
-- changed.
create or replace function public.correct_posting_counts(
  p_id uuid, p_beds numeric, p_baths numeric, p_source text
) returns text[]
language plpgsql
security invoker
set search_path = public
as $$
declare
  cur public.listing_postings%rowtype;
  src jsonb;
  cols text[] := '{}';
  after public.listing_postings%rowtype;
begin
  select * into cur from public.listing_postings where id = p_id for update;
  if not found then
    raise exception 'no posting %', p_id;
  end if;
  src := cur.facts_source;
  if p_beds is not null then src := src || jsonb_build_object('beds', p_source); end if;
  if p_baths is not null then src := src || jsonb_build_object('baths', p_source); end if;
  if src is not distinct from cur.facts_source
     and cur.beds is not distinct from coalesce(p_beds, cur.beds)
     and cur.baths is not distinct from coalesce(p_baths, cur.baths) then
    return cols;
  end if;
  perform set_config('listings.fact_source', p_source, true);
  update public.listing_postings
     set beds = coalesce(p_beds, beds), baths = coalesce(p_baths, baths), facts_source = src
   where id = p_id
  returning * into after;
  perform set_config('listings.fact_source', '', true);
  if after.beds is distinct from cur.beds then cols := array_append(cols, 'beds'); end if;
  if after.baths is distinct from cur.baths then cols := array_append(cols, 'baths'); end if;
  return cols;
end;
$$;
revoke execute on function public.correct_posting_counts(uuid, numeric, numeric, text) from public, anon, authenticated;
grant execute on function public.correct_posting_counts(uuid, numeric, numeric, text) to service_role;
