-- AGE-27 fix: a unit left with no postings (its last one deleted or moved away) became
-- 'apartment', because an aggregate over zero rows still yields one row. It keeps its kind.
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
      having count(*) > 0
    ) k
   where u.id = p_unit and u.kind is distinct from k.kind
$$;
