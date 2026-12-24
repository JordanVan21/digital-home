-- An uploaded collection image must live in its own collection's Storage folder
-- (AGE-51 re-review): `image_path` is null or starts with '<auth.uid()>/<collection_id>/'
-- and has no '..'.
-- The worker signs paths with the service role, so a path pointing at another user's
-- upload would read it on their behalf. The worker also skips such rows and marks them
-- failed with `error` = 'path not owned'. Additive: existing rows are not touched (with
-- check applies to new inserts and updates only).

alter table public.listing_collection_items add column if not exists error text;

drop policy if exists listing_collection_items_owner on public.listing_collection_items;
create policy listing_collection_items_owner on public.listing_collection_items
  for all to authenticated
  using (exists (select 1 from public.listing_collections c
                 where c.id = collection_id and c.user_id = (select auth.uid())))
  with check (
    exists (select 1 from public.listing_collections c
            where c.id = collection_id and c.user_id = (select auth.uid()))
    and (image_path is null
         or (starts_with(image_path, (select auth.uid())::text || '/' || collection_id::text || '/')
             and position('..' in image_path) = 0))
  );
