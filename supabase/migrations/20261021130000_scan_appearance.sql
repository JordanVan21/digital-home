-- Colours and materials from the scan (docs/SCAN_APPEARANCE.md).
-- A private bucket for the scan's camera frames and crops, and one row per
-- wall, floor or object with what it looks like. Nothing existing changes.

-- Private, per-user: <userId>/<scanId>/frames/0001.jpg and .../crops/<id>.jpg.
-- The worker deletes frames/ once the room is built (crops stay).
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values
  ('scan-frames', 'scan-frames', false, 2097152, array['image/jpeg']);
create policy "own scan frames read" on storage.objects for select to authenticated
  using (bucket_id = 'scan-frames' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "own scan frames insert" on storage.objects for insert to authenticated
  with check (bucket_id = 'scan-frames' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "own scan frames update" on storage.objects for update to authenticated
  using (bucket_id = 'scan-frames' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "own scan frames delete" on storage.objects for delete to authenticated
  using (bucket_id = 'scan-frames' and (storage.foldername(name))[1] = auth.uid()::text);
-- What each wall, the floor and each object looks like, worked out from the frames.
-- Written by the worker (service role); read by the owner.
create table public.scan_appearance (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users on delete cascade,
  scan_id uuid not null,
  target_kind text not null check (target_kind in ('wall', 'floor', 'object')),
  target_id uuid not null,                       -- wall id, floor (shell id) or object id, after import
  colors jsonb not null default '[]'::jsonb,     -- [{ "hex": "#a8b5a0", "share": 0.7 }]
  material text,                                 -- fabric, leather, wood, metal, glass, stone, plastic, paint, tile…
  style text,
  description text,
  crops text[] not null default '{}',            -- paths in scan-frames: <userId>/<scanId>/crops/…
  frames_used int[] not null default '{}',
  confidence real not null default 0 check (confidence between 0 and 1),
  created_at timestamptz not null default now(),
  unique (scan_id, target_kind, target_id),
  foreign key (scan_id, user_id) references public.scans (id, user_id) on delete cascade
);
create index scan_appearance_scan on public.scan_appearance (scan_id);
alter table public.scan_appearance enable row level security;
create policy "own scan appearance" on public.scan_appearance for select to authenticated
  using (user_id = auth.uid());
grant select on public.scan_appearance to authenticated;
