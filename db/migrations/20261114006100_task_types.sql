-- Tasks of different kinds: not every task means going somewhere.
--   go_there     Sent · Seen · On my way · Arrived · Reported back   (arrival is checked against where it is)
--   phone_call   Sent · Seen · Calling (tries counted) · Reported back
--   check_report Sent · Seen · Checking · Reported back
--   simple       Sent · Seen · Done
-- The person doing it can change the type (a call that gets no answer becomes a visit). Each type has its own
-- default: by the reason the task exists, and for reports by category (Settings → Where reports go can change it).
-- Coordinators can also give tasks down their chain: state → LGA coordinators, LGA → ward coordinators,
-- ward → their agents and volunteers. The room can task anyone.
-- Old apps keep working: they send on_way / arrived / done, which every type accepts.

alter table public.field_tasks add column if not exists task_type text not null default 'go_there';
alter table public.field_tasks drop constraint if exists field_tasks_task_type_check;
alter table public.field_tasks add constraint field_tasks_task_type_check check (task_type in ('go_there', 'phone_call', 'check_report', 'simple'));
alter table public.field_tasks add column if not exists started_at timestamptz;        -- calling / checking began
alter table public.field_tasks add column if not exists tries int not null default 0;    -- calls made
alter table public.field_tasks add column if not exists missed int not null default 0;   -- calls not answered
alter table public.field_tasks add column if not exists last_try_at timestamptz;
alter table public.field_tasks add column if not exists arrived_lat double precision;
alter table public.field_tasks add column if not exists arrived_lng double precision;
alter table public.field_tasks add column if not exists arrived_distance_m int;          -- from where the task is
alter table public.field_tasks add column if not exists outcome text;
alter table public.field_tasks drop constraint if exists field_tasks_outcome_check;
alter table public.field_tasks add constraint field_tasks_outcome_check check (outcome is null or outcome in ('sorted', 'not_sorted', 'false_alarm'));

alter table public.field_tasks drop constraint if exists field_tasks_status_check;
alter table public.field_tasks add constraint field_tasks_status_check check (status in ('open', 'started', 'on_way', 'arrived', 'done', 'cleared'));
alter table public.field_tasks drop constraint if exists field_tasks_kind_check;
alter table public.field_tasks add constraint field_tasks_kind_check check (kind in ('room', 'not_checked_in', 'team_report', 'direct'));
create index if not exists field_tasks_by on public.field_tasks (created_by, created_at desc) where created_by is not null;

-- The creator can read the tasks they gave
drop policy if exists field_tasks_read on public.field_tasks;
create policy field_tasks_read on public.field_tasks for select to rumfa_api using (
  tenant_id = app.my_tenant() and (assignee_id = app.my_id() or created_by = app.my_id() or app.is_room_staff()));
drop policy if exists field_task_notes_read on public.field_task_notes;
create policy field_task_notes_read on public.field_task_notes for select to rumfa_api using (
  tenant_id = app.my_tenant() and exists (select 1 from public.field_tasks t where t.id = task_id
    and (t.assignee_id = app.my_id() or t.created_by = app.my_id() or app.is_room_staff())));

-- The type a task starts as: a report's category (the client's choice, else Rumfa's), else by why it exists
create or replace function app.default_task_type(p_tenant uuid, p_kind text, p_category text) returns text
language sql stable security definer set search_path = public as $$
  select coalesce(
    case when p_category is not null then
      (select r #>> '{}' from app.rule(p_tenant, 'routing', p_category, 'task') r
        where r #>> '{}' in ('go_there', 'phone_call', 'check_report', 'simple')) end,
    case
      when p_kind = 'not_checked_in' then 'phone_call'
      when p_category in ('sos', 'violence', 'ballot_snatching', 'thugs', 'agent_denied', 'bvas_failure') then 'go_there'
      when p_category in ('app_problem') then 'phone_call'
      when p_category is not null then 'check_report'
      else 'go_there' end)
$$;

-- Backfill: what each existing task would have been
update public.field_tasks t set task_type = app.default_task_type(t.tenant_id, t.kind,
    (select c.category from public.cases c where c.id = t.case_id))
 where t.task_type = 'go_there' and t.on_way_at is null and t.arrived_at is null;

-- open_field_task now takes the type (null: the default for the reason / the case's category)
drop function if exists app.open_field_task(uuid, uuid, uuid, text, text, text, text, uuid, text, uuid, uuid, text);
create or replace function app.open_field_task(p_tenant uuid, p_election uuid, p_to uuid, p_kind text, p_title text, p_body text,
  p_priority text, p_about uuid, p_pu text, p_case uuid, p_by uuid, p_dedupe text, p_type text default null) returns uuid
language plpgsql security definer set search_path = public as $$
declare v_id uuid; v_type text := p_type;
begin
  if p_to is null then return null; end if;
  if v_type is null then
    v_type := app.default_task_type(p_tenant, p_kind, (select c.category from public.cases c where c.id = p_case));
  end if;
  insert into public.field_tasks (tenant_id, election_id, assignee_id, about_id, pu_code, case_id, kind, title, body, priority, created_by, dedupe, task_type)
  values (p_tenant, p_election, p_to, p_about, p_pu, p_case, p_kind, p_title, p_body, coalesce(p_priority, 'normal'), p_by, p_dedupe, v_type)
  on conflict (tenant_id, dedupe) do nothing
  returning id into v_id;
  if v_id is not null then
    insert into public.outbox (tenant_id, channel, to_volunteer, template, data)
    values (p_tenant, 'push', p_to, 'field_task', jsonb_build_object('task_id', v_id, 'title', p_title, 'body', coalesce(p_body, '')));
  end if;
  return v_id;
end $$;

-- The room sends a task from a case, with its type (null: the default for the case's category)
drop function if exists public.send_case_task(uuid, uuid, text);
create or replace function public.send_case_task(p_case uuid, p_to uuid, p_body text, p_type text default null) returns uuid
language plpgsql security definer set search_path = public as $$
declare c public.cases := app.case_for_staff(p_case); v_id uuid;
begin
  if p_type is not null and p_type not in ('go_there', 'phone_call', 'check_report', 'simple') then
    raise exception 'Unknown task type' using errcode = '22023';
  end if;
  v_id := app.open_field_task(c.tenant_id, c.election_id, p_to, 'room', left(p_body, 120), p_body,
    case c.severity when 'critical' then 'urgent' when 'high' then 'high' else 'normal' end,
    null, c.pu_code, p_case, app.my_id(), 'room:' || gen_random_uuid(), p_type);
  insert into public.outbox (tenant_id, channel, to_volunteer, template, data)
  values (c.tenant_id, 'sms', p_to, 'case_task_sms', jsonb_build_object('case_id', p_case, 'body', p_body));
  perform app.case_event(p_case, 'task_sent', p_body, jsonb_build_object('to', p_to, 'task_id', v_id));
  return v_id;
end $$;

-- Who a person may give a task to: the room, anyone in the field; a coordinator, the level just below them
-- in their own area (a ward coordinator: their agents, volunteers and deputies)
create or replace function app.can_task(p_tenant uuid, p_by uuid, p_room boolean, p_to uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.volunteers t
     where t.id = p_to and t.tenant_id = p_tenant and t.status = 'active' and t.id <> p_by
       and t.role in ('coordinator', 'agent', 'volunteer')
       and (p_room or exists (
         select 1 from public.volunteers b
          where b.id = p_by and b.tenant_id = p_tenant and b.role = 'coordinator' and b.status = 'active'
            and t.area_code like b.area_code || '%'
            and ((b.level = 'state' and t.role = 'coordinator' and t.level = 'lga')
              or (b.level = 'lga' and t.role = 'coordinator' and t.level = 'ward')
              or (b.level = 'ward' and (t.role in ('agent', 'volunteer') or t.deputy_of = b.id))))))
$$;
