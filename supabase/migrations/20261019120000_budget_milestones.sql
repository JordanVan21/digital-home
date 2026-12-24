-- Budget milestones: month-by-month plans for reaching a saved design within a
-- budget. Two new tables; nothing existing is changed.
--
-- A plan is never rewritten: a change (reorder, new budget, an applied month
-- edit, a fresh plan) adds a new plan and marks the old one superseded.

create table public.budget_plans (
  id uuid primary key,
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  house_id uuid not null,
  room_id uuid not null,               -- the original room
  design_id uuid not null,             -- the saved design (designs row) being reached
  status text not null default 'current'
    check (status in ('current', 'superseded')), -- "out of date" is computed from design_stamp
  reason text not null
    check (reason in ('created', 'reorder', 'budget', 'milestone_edit', 'regenerate')),
  previous_plan_id uuid references public.budget_plans (id) on delete set null,
  superseded_by uuid references public.budget_plans (id) on delete set null,
  currency text not null default 'USD',
  total_minor bigint not null check (total_minor > 0),
  monthly_minor bigint not null check (monthly_minor > 0 and monthly_minor <= total_minor),
  fixed_through_month int not null default 0 check (fixed_through_month between 0 and 12),
  design_stamp text not null,          -- fingerprint of the design's pieces when planned
  baseline_scene jsonb not null,       -- the original room, frozen when planned
  desired_scene jsonb not null,        -- the design, frozen when planned
  adjusted_scene jsonb not null,       -- the budget version (cheaper look-alikes, "add later" left out)
  ledger jsonb not null,               -- purchases, swaps, free changes, months and totals
  created_at timestamptz not null default now(),
  unique (id, user_id),
  foreign key (house_id, user_id) references public.houses (id, user_id) on delete cascade,
  foreign key (room_id, user_id) references public.rooms (id, user_id) on delete cascade,
  foreign key (design_id, user_id) references public.designs (id, user_id) on delete cascade
);
create index budget_plans_design on public.budget_plans (design_id, created_at desc);
-- The whole room at the end of each month, plus the user's edits of a month.
create table public.milestones (
  id uuid primary key,
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  plan_id uuid not null,
  month int not null check (month between 1 and 12),
  version_no int not null check (version_no >= 0), -- 0 = as planned; 1, 2, … = the user's edits
  scene jsonb not null,
  applied_in_plan_id uuid references public.budget_plans (id) on delete set null, -- "Use this in my plan"
  created_at timestamptz not null default now(),
  unique (plan_id, month, version_no),
  foreign key (plan_id, user_id) references public.budget_plans (id, user_id) on delete cascade
);
-- Owners only, as for houses, rooms and designs. No public access.
alter table public.budget_plans enable row level security;
alter table public.milestones enable row level security;
create policy "own budget plans" on public.budget_plans for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "own milestones" on public.milestones for all to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());
grant select, insert, update, delete on public.budget_plans, public.milestones to authenticated;
