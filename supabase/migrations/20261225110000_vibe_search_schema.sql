-- Vibe search schema (AGE-49): ad text, photo/text embeddings, photo tags, per-user
-- style collections, reference-image jobs and the private `style-references` bucket.
-- Additive only. Vectors are 768-d (Xenova/siglip-base-patch16-224, EMBED_DIM in
-- packages/contracts/src/embedding.ts); every row stores its model, so a model change
-- means a new column/table plus a re-embed.
-- Derived listing data (embeddings, tags): authenticated read, service-role write.
-- Collections, items, jobs: owner-only.

create extension if not exists vector with schema extensions;

-- Ad body text, plain, capped at 4,000 characters by the worker.
alter table public.listing_postings add column if not exists description text;

-- One vector per photo (<= 8 per unit). Keyed by photo_url so a photo shared by
-- postings is embedded once.
create table public.listing_photo_embeddings (
  photo_url text primary key,
  posting_id uuid not null references public.listing_postings on delete cascade,
  unit_id uuid not null references public.listing_units on delete cascade,
  embedding extensions.vector(768) not null,
  model text not null,
  created_at timestamptz not null default now()
);
-- vibe_rank aggregates the max cosine per unit: it needs every photo of a unit.
create index listing_photo_embeddings_unit_idx on public.listing_photo_embeddings (unit_id);
create index listing_photo_embeddings_posting_idx on public.listing_photo_embeddings (posting_id);
-- Cosine nearest-neighbour search over photos (SigLIP vectors are compared by cosine).
create index listing_photo_embeddings_hnsw on public.listing_photo_embeddings
  using hnsw (embedding extensions.vector_cosine_ops);

-- One text vector per unit (title + description). source_hash lets the worker skip
-- unchanged text.
create table public.listing_text_embeddings (
  unit_id uuid primary key references public.listing_units on delete cascade,
  embedding extensions.vector(768) not null,
  model text not null,
  source_hash text not null,
  created_at timestamptz not null default now()
);

-- Codex photo tags. Keyed by photo_url, like the embeddings.
create table public.listing_photo_tags (
  photo_url text primary key,
  room text,
  tags text[] not null default '{}',
  caption text,
  model text not null,
  tagged_at timestamptz not null default now()
);

-- A style: named, per user (not per search). description_embedding is the text bucket.
create table public.listing_collections (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  name text not null,
  description text,
  description_embedding extensions.vector(768),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
-- The Collections tab lists a user's collections.
create index listing_collections_user_idx on public.listing_collections (user_id, created_at desc);
create trigger listing_collections_updated_at before update on public.listing_collections
  for each row execute function public.set_updated_at();

-- An item is a listing unit, an uploaded image (Storage path) or a pasted image link.
create table public.listing_collection_items (
  id uuid primary key default gen_random_uuid(),
  collection_id uuid not null references public.listing_collections on delete cascade,
  unit_id uuid references public.listing_units on delete cascade,
  image_path text,
  image_url text,
  embedding extensions.vector(768),
  status text not null default 'ready' check (status in ('ready', 'pending', 'failed')),
  note text,
  added_at timestamptz not null default now(),
  constraint listing_collection_items_one_source
    check (num_nonnulls(unit_id, image_path, image_url) = 1)
);
-- Style vectors and "units already in this collection" read items by collection.
create index listing_collection_items_collection_idx on public.listing_collection_items (collection_id);
create index listing_collection_items_unit_idx on public.listing_collection_items (unit_id) where unit_id is not null;

-- Pasted-link jobs, worked by the listings worker (service role).
create table public.style_reference_jobs (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null references public.listing_collection_items on delete cascade,
  url text not null,
  status text not null default 'pending' check (status in ('pending', 'running', 'done', 'failed')),
  error text,
  created_at timestamptz not null default now(),
  done_at timestamptz
);
create index style_reference_jobs_item_idx on public.style_reference_jobs (item_id);
-- The worker polls for pending jobs only.
create index style_reference_jobs_pending_idx on public.style_reference_jobs (created_at) where status = 'pending';

-- RLS
alter table public.listing_photo_embeddings enable row level security;
alter table public.listing_text_embeddings enable row level security;
alter table public.listing_photo_tags enable row level security;
alter table public.listing_collections enable row level security;
alter table public.listing_collection_items enable row level security;
alter table public.style_reference_jobs enable row level security;

create policy listing_photo_embeddings_read on public.listing_photo_embeddings for select to authenticated using (true);
create policy listing_text_embeddings_read on public.listing_text_embeddings for select to authenticated using (true);
create policy listing_photo_tags_read on public.listing_photo_tags for select to authenticated using (true);
-- Defence in depth: clients never write derived listing data.
revoke insert, update, delete on public.listing_photo_embeddings, public.listing_text_embeddings,
  public.listing_photo_tags from anon, authenticated;

create policy listing_collections_owner on public.listing_collections
  for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

create policy listing_collection_items_owner on public.listing_collection_items
  for all to authenticated
  using (exists (select 1 from public.listing_collections c
                 where c.id = collection_id and c.user_id = (select auth.uid())))
  with check (exists (select 1 from public.listing_collections c
                      where c.id = collection_id and c.user_id = (select auth.uid())));

-- Owners create, see and delete their jobs; only the worker updates status.
create policy style_reference_jobs_owner_read on public.style_reference_jobs
  for select to authenticated
  using (exists (select 1 from public.listing_collection_items i
                 join public.listing_collections c on c.id = i.collection_id
                 where i.id = item_id and c.user_id = (select auth.uid())));
create policy style_reference_jobs_owner_insert on public.style_reference_jobs
  for insert to authenticated
  with check (exists (select 1 from public.listing_collection_items i
                      join public.listing_collections c on c.id = i.collection_id
                      where i.id = item_id and c.user_id = (select auth.uid())));
create policy style_reference_jobs_owner_delete on public.style_reference_jobs
  for delete to authenticated
  using (exists (select 1 from public.listing_collection_items i
                 join public.listing_collections c on c.id = i.collection_id
                 where i.id = item_id and c.user_id = (select auth.uid())));
revoke update on public.style_reference_jobs from anon, authenticated;
revoke all on public.listing_collections, public.listing_collection_items, public.style_reference_jobs,
  public.listing_photo_embeddings, public.listing_text_embeddings, public.listing_photo_tags from anon;

-- Private bucket for uploaded style references, path `<user_id>/<collection_id>/<file>`.
insert into storage.buckets (id, name, public) values ('style-references', 'style-references', false)
  on conflict (id) do nothing;

create policy style_references_owner_select on storage.objects for select to authenticated
  using (bucket_id = 'style-references' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy style_references_owner_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'style-references' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy style_references_owner_update on storage.objects for update to authenticated
  using (bucket_id = 'style-references' and (storage.foldername(name))[1] = (select auth.uid())::text)
  with check (bucket_id = 'style-references' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy style_references_owner_delete on storage.objects for delete to authenticated
  using (bucket_id = 'style-references' and (storage.foldername(name))[1] = (select auth.uid())::text);
