-- AGE-27 review: a room or not_housing unit that kept its old apartment fingerprint could be
-- found again by a new apartment ad through the unique index. Non-apartment units never
-- hold a fingerprint: the kind refresh clears it, and existing ones are cleared now.
create or replace function public.refresh_listing_unit_kind(p_unit uuid) returns void
language sql security invoker set search_path = '' as $$
  update public.listing_units u
     set kind = k.kind,
         fingerprint = case when k.kind = 'apartment' then u.fingerprint else null end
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

update public.listing_units set fingerprint = null
 where kind <> 'apartment' and fingerprint is not null;
