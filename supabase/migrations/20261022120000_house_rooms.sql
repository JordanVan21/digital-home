-- Whole-home scans: one house per scan, split into rooms processed one by one.
-- rooms.status: 'processing' until its first pass is saved, then 'ready';
-- 'failed' with a plain-language rooms.error if that room couldn't be built.
-- houses.layout = HouseLayout (packages/contracts/src/house.ts): the rooms,
-- doors/openings linking them, exits, shared walls and the final house check.
-- rooms.placement (already there) holds each room's position in the house.
alter table public.rooms
  add column status text not null default 'ready'
    check (status in ('processing', 'ready', 'failed')),
  add column error text;
alter table public.houses
  add column status text not null default 'ready'
    check (status in ('processing', 'ready', 'failed')),
  add column layout jsonb;
-- Room and house status show live while a scan processes.
alter publication supabase_realtime add table public.houses;
