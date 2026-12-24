-- AGE-42: Zillow and Apartments.com are scraped twice a week (Mon + Thu), Craigslist
-- daily. Like mark_stale_units, but a posting counts as recent if it was seen since its
-- own source's cutoff in p_source_cutoffs ({"zillow": "<timestamptz>", ...}), else since
-- p_cutoff. So Craigslist's Monday run cannot retire a unit Zillow showed on Thursday.
-- Additive: mark_stale_units is unchanged. Service role only (the listings worker).
create or replace function public.mark_stale_units_by_source(
  p_source text, p_cutoff timestamptz, p_source_cutoffs jsonb
)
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
     and not exists (
       select 1 from public.listing_postings p
        where p.unit_id = u.id
          and p.last_seen_at >= coalesce((p_source_cutoffs ->> p.source)::timestamptz, p_cutoff));
  get diagnostics n = row_count;
  return n;
end $$;
revoke execute on function public.mark_stale_units_by_source(text, timestamptz, jsonb)
  from public, anon, authenticated;
grant execute on function public.mark_stale_units_by_source(text, timestamptz, jsonb) to service_role;
