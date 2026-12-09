-- Election day at a polling unit, as it really unfolds.
--
--  - A unit is always in one stage (setting up, voting, stopped, voting closed, counting, result announced, after the
--    result; or postponed, not held, cancelled). The stages and the events that move between them are fixed in code
--    (shared/src/index.ts, DAY_EVENTS); the agent reports each event with the time it happened.
--  - An event can open a case (BVAS stopped, disrupted, cancelled) and the agent's later report closes it with their
--    words ("Replaced by the ward officer"), so the room is not left chasing what already sorted itself out.
--  - Every event is kept, so the unit's day can be told as a timeline: "BVAS down 9:05 to 10:10, replaced".
--  - The questions asked at each stage, and extra events, come from a template edited in Rumfa Console
--    (day_templates). Phones keep the published one; a draft changes nothing until it is published.
--  - Before election day, a "no" to a readiness question (no agent tag, not trained, not my unit) becomes a task
--    for the agent's coordinator; anything still open at 6 pm the day before goes to the situation room.

-- ---------------------------------------------------------------------------
-- Categories
-- ---------------------------------------------------------------------------
insert into public.incident_categories (code, sms, label, severity, queue_kind, related, is_alert) values
  ('wrong_unit_assigned', null, 'Agent says this is not their polling unit', 'high', 'helpdesk', '{}', false),
  ('agent_not_ready', null, 'Agent not ready for election day', 'medium', 'helpdesk', '{}', true)
on conflict (code) do nothing;

-- ---------------------------------------------------------------------------
-- The day template (platform-wide, per election type), edited in Console
-- ---------------------------------------------------------------------------
create table if not exists public.day_templates (
  key text primary key check (key ~ '^[a-z][a-z0-9_]{1,39}$'),
  name text not null,
  draft jsonb,                       -- being edited; null: same as published
  published jsonb,                   -- what phones get; null: the built-in default
  version int not null default 0,
  published_at timestamptz,
  published_by uuid references public.platform_staff(id),
  updated_at timestamptz not null default now()
);
insert into public.day_templates (key, name) values
  ('general', 'General election'),
  ('off_cycle', 'Off-cycle governorship'),
  ('rerun', 'Rerun or supplementary')
on conflict (key) do nothing;

alter table public.elections add column if not exists day_template text not null default 'general' references public.day_templates(key);

-- ---------------------------------------------------------------------------
-- Where each unit stands, and what happened
-- ---------------------------------------------------------------------------
create table if not exists public.unit_stages (
  tenant_id uuid not null references public.tenants(id),
  election_id uuid not null references public.elections(id),
  pu_code text not null references public.polling_units(code),
  stage text not null check (stage in ('setup','voting','stopped','closed','counting','announced','done','postponed','not_held','cancelled')),
  back_to text,                      -- while stopped: the stage to return to
  stopped_by text check (stopped_by in ('bvas', 'other')),
  stop_case uuid references public.cases(id),
  since timestamptz not null default now(),
  updated_by uuid references public.volunteers(id),
  primary key (tenant_id, election_id, pu_code)
);

create table if not exists public.unit_events (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id),
  election_id uuid not null references public.elections(id),
  pu_code text not null references public.polling_units(code),
  volunteer_id uuid references public.volunteers(id),
  code text not null check (code ~ '^[a-z][a-z0-9_]{1,39}$'),
  stage_before text,
  stage_after text,
  happened_at timestamptz not null,  -- when it happened (the agent may report it later)
  reported_at timestamptz not null default now(),
  note text check (char_length(note) <= 1000),
  reason text,
  data jsonb not null default '{}',
  case_id uuid references public.cases(id),        -- the case it opened
  resolved_case uuid references public.cases(id),  -- the case it closed
  client_id uuid unique
);
create index if not exists unit_events_unit on public.unit_events (tenant_id, election_id, pu_code, happened_at);

alter table public.unit_stages enable row level security;
alter table public.unit_events enable row level security;
drop policy if exists unit_stages_read on public.unit_stages;
create policy unit_stages_read on public.unit_stages for select to rumfa_api using (tenant_id = app.my_tenant());
drop policy if exists unit_events_read on public.unit_events;
create policy unit_events_read on public.unit_events for select to rumfa_api using (tenant_id = app.my_tenant());

drop trigger if exists unit_stages_live on public.unit_stages;
create trigger unit_stages_live after insert or update on public.unit_stages
  for each row execute function app.notify_change('tenant_id', 'election_id', 'pu_code', 'stage');
drop trigger if exists unit_events_live on public.unit_events;
create trigger unit_events_live after insert on public.unit_events
  for each row execute function app.notify_change('id', 'tenant_id', 'pu_code', 'code');

-- ---------------------------------------------------------------------------
-- A case closed from the unit: the agent says what happened
-- ---------------------------------------------------------------------------
create or replace function app.resolve_case_at_unit(p_case uuid, p_by uuid, p_note text) returns boolean
language plpgsql security definer set search_path = public as $$
declare c public.cases;
begin
  select * into c from public.cases where id = p_case for update;
  if not found or c.status not in ('queued','assigned','in_progress','escalated') then return false; end if;
  update public.cases set status = 'resolved', resolved_at = now(), outcome = 'Sorted at the unit: ' || p_note where id = p_case;
  perform app.case_event(p_case, 'resolved_at_unit', p_note, '{}', p_by);
  -- Critical cases still wait for a supervisor to confirm; the rest close
  if c.severity <> 'critical' then
    update public.cases set status = 'closed', closed_at = now(), closed_by = p_by where id = p_case;
    perform app.case_event(p_case, 'closed', 'Closed by the agent''s report', '{}', p_by);
  end if;
  return true;
end $$;
revoke all on function app.resolve_case_at_unit(uuid, uuid, text) from public;

-- ---------------------------------------------------------------------------
-- Readiness: tasks for coordinators, then the room
-- ---------------------------------------------------------------------------
alter table public.field_tasks drop constraint if exists field_tasks_kind_check;
alter table public.field_tasks add constraint field_tasks_kind_check
  check (kind in ('room', 'not_checked_in', 'team_report', 'direct', 'group', 'readiness'));

-- From 6 pm the day before (Lagos), readiness tasks still open go to the situation room, once each
create or replace function public.svc_escalate_readiness(p_at time default '18:00') returns int
language plpgsql security definer set search_path = public as $$
declare r record; n int := 0;
begin
  for r in
    select t.id, t.tenant_id, t.election_id, t.pu_code, t.title, t.about_id
      from public.field_tasks t
      join public.elections e on e.id = t.election_id
     where t.kind = 'readiness' and t.status not in ('done', 'cleared')
       and ((now() at time zone 'Africa/Lagos')::date > e.election_date - 1
            or ((now() at time zone 'Africa/Lagos')::date = e.election_date - 1 and (now() at time zone 'Africa/Lagos')::time >= p_at))
       and (now() at time zone 'Africa/Lagos')::date <= e.election_date
  loop
    if app.raise_alert(r.tenant_id, r.election_id, 'agent_not_ready', r.pu_code, r.pu_code,
         jsonb_build_object('task_id', r.id, 'title', r.title, 'agent', r.about_id), 'ready:' || r.id) is not null then n := n + 1; end if;
  end loop;
  return n;
end $$;
revoke all on function public.svc_escalate_readiness(time) from public;
