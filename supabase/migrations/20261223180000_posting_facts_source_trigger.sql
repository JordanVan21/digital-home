-- AGE-24 fix round 2: keep facts_source atomic with the fact columns. The worker's ingest
-- upsert writes fact columns (structured values only) and never facts_source; this trigger
-- marks each fact column that a write changed as 'structured' in the same statement, so a
-- concurrent fill_posting_facts cannot lose its source keys to a read-modify-write.
-- It acts only when the writer left facts_source alone (fill_posting_facts and the repair
-- set it themselves) and only on columns whose value changed (on insert: every non-null
-- one), so moving a posting between units never relabels anything. A pin is one key
-- ('pin' covers lat and lon).
create or replace function public.mark_posting_facts_structured()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  src jsonb;
  is_insert boolean := (tg_op = 'INSERT');
begin
  if not is_insert and new.facts_source is distinct from old.facts_source then
    return new;
  end if;
  src := coalesce(new.facts_source, '{}'::jsonb);
  if new.beds is not null and (is_insert or new.beds is distinct from old.beds) then src := src || '{"beds":"structured"}'; end if;
  if new.baths is not null and (is_insert or new.baths is distinct from old.baths) then src := src || '{"baths":"structured"}'; end if;
  if new.sqft is not null and (is_insert or new.sqft is distinct from old.sqft) then src := src || '{"sqft":"structured"}'; end if;
  if new.street is not null and (is_insert or new.street is distinct from old.street) then src := src || '{"street":"structured"}'; end if;
  if new.unit is not null and (is_insert or new.unit is distinct from old.unit) then src := src || '{"unit":"structured"}'; end if;
  if new.photo_hash is not null and (is_insert or new.photo_hash is distinct from old.photo_hash) then src := src || '{"photo_hash":"structured"}'; end if;
  if (new.lat is not null or new.lon is not null)
     and (is_insert or new.lat is distinct from old.lat or new.lon is distinct from old.lon) then
    src := src || '{"pin":"structured"}';
  end if;
  new.facts_source := src;
  return new;
end;
$$;

create trigger listing_postings_mark_facts
  before insert or update on public.listing_postings
  for each row execute function public.mark_posting_facts_structured();
