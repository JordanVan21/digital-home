-- Photo tags of a user's own collection images (uploads, pasted links) are that user's
-- alone (AGE-51 review): the worker sets owner_user_id to the collection's owner; listing
-- photos keep null and stay readable by every signed-in user. Additive: existing rows are
-- all listing photos (null).

alter table public.listing_photo_tags
  add column if not exists owner_user_id uuid null references auth.users on delete cascade;

-- Lets a user's own rows be found (and cascaded) without a scan.
create index if not exists listing_photo_tags_owner_idx on public.listing_photo_tags (owner_user_id)
  where owner_user_id is not null;

drop policy if exists listing_photo_tags_read on public.listing_photo_tags;
create policy listing_photo_tags_read on public.listing_photo_tags for select to authenticated
  using (owner_user_id is null or owner_user_id = (select auth.uid()));
