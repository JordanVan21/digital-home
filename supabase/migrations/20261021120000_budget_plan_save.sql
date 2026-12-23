-- Budget plans: save a plan all-or-nothing, with at most one current plan per
-- design. Before this, the plan, its months and "mark the older plan
-- superseded" were three separate writes: a failure in between could leave
-- two current plans, and two changes made at once could silently drop one.
-- Nothing existing is removed; plans keep the same columns.

-- Any design that already has more than one current plan keeps only its newest.
update public.budget_plans p
set status = 'superseded'
where p.status = 'current'
  and exists (
    select 1 from public.budget_plans q
    where q.design_id = p.design_id
      and q.status = 'current'
      and (q.created_at, q.id) > (p.created_at, p.id)
  );
create unique index budget_plans_one_current
  on public.budget_plans (design_id) where status = 'current';
-- Saves one plan with its months (and carried-over edits) in one transaction.
-- `replaces`: the plan this one was built on; it must still be current, or
-- nothing is saved and the error 'PLAN_CHANGED' is raised.
-- Runs as the signed-in user (security invoker), so row rules still apply.
create function public.save_budget_plan(plan jsonb, months jsonb, replaces uuid default null)
returns void
language plpgsql
security invoker
set search_path = public
as $$
declare
  new_id uuid := (plan->>'id')::uuid;
  design uuid := (plan->>'design_id')::uuid;
begin
  if replaces is not null then
    update budget_plans set status = 'superseded'
      where id = replaces and design_id = design and status = 'current';
    if not found then
      raise exception 'PLAN_CHANGED';
    end if;
  end if;
  update budget_plans set status = 'superseded'
    where design_id = design and status = 'current';

  insert into budget_plans (
    id, house_id, room_id, design_id, status, reason, previous_plan_id,
    currency, total_minor, monthly_minor, fixed_through_month, design_stamp,
    baseline_scene, desired_scene, adjusted_scene, ledger
  ) values (
    new_id,
    (plan->>'house_id')::uuid,
    (plan->>'room_id')::uuid,
    design,
    'current',
    plan->>'reason',
    (plan->>'previous_plan_id')::uuid,
    plan->>'currency',
    (plan->>'total_minor')::bigint,
    (plan->>'monthly_minor')::bigint,
    (plan->>'fixed_through_month')::int,
    plan->>'design_stamp',
    plan->'baseline_scene',
    plan->'desired_scene',
    plan->'adjusted_scene',
    plan->'ledger'
  );

  insert into milestones (id, plan_id, month, version_no, scene, applied_in_plan_id, created_at)
  select
    (m->>'id')::uuid,
    new_id,
    (m->>'month')::int,
    (m->>'version_no')::int,
    m->'scene',
    (m->>'applied_in_plan_id')::uuid,
    coalesce((m->>'created_at')::timestamptz, now())
  from jsonb_array_elements(months) as m;

  update budget_plans set superseded_by = new_id
    where design_id = design and status = 'superseded' and superseded_by is null;
end;
$$;
grant execute on function public.save_budget_plan(jsonb, jsonb, uuid) to authenticated;
