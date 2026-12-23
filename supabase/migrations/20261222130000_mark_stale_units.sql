-- Sweep for units a source no longer shows. A unit goes 'possibly_gone' when it has at
-- least one posting from p_source and no posting from ANY source seen since p_cutoff
-- (another source still listing it keeps it active). Returns how many units changed.
-- Service role only (the listings worker).
create or replace function public.mark_stale_units(p_source text, p_cutoff timestamptz)
returns integer
language plpgsql security definer set search_path = '' as $$
declare
  n integer;
begin
  update public.listing_units u
     set status = 'possibly_gone'
   where u.status = 'active'
     and exists (select 1 from public.listing_postings p
                  where p.unit_id = u.id and p.source = p_source)
     and not exists (select 1 from public.listing_postings p
                      where p.unit_id = u.id and p.last_seen_at >= p_cutoff);
  get diagnostics n = row_count;
  return n;
end $$;
revoke execute on function public.mark_stale_units(text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.mark_stale_units(text, timestamptz) to service_role;
