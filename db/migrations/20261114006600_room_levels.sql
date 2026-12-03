-- Situation rooms at more than one level, without extra queues: the desks (queues) stay as they are, and each room
-- sees the cases in its own area. Room staff already have a level and an area (an LGA room person: level 'lga',
-- area '19-28'); a room exists at a level where such a person is signed in (not offline).
--
-- Each case says which level answers for it now (room_level):
--   - when it comes in: the lowest level with a room for its place (no LGA room: straight to the state, no waiting);
--   - escalated by hand, or its time runs out: the next level up that has a room, up to the client's top room;
--   - taken by someone from a higher room: that room's.
-- The rooms above still see it from the start ("being handled locally") and can take it; a lower room keeps seeing
-- what it sent up.
--
-- Also: room staff act only on cases in their own area (an LGA room person can't take another LGA's case).

alter table public.cases add column if not exists room_level text check (room_level in ('lga', 'state', 'national'));

-- The highest room level this client works at (the seat; an LGA or ward seat: the LGA)
create or replace function app.top_room_level(p_tenant uuid) returns text
language sql stable security definer set search_path = public as $$
  select case app.seat_level(p_tenant) when 'national' then 'national' when 'state' then 'state' else 'lga' end
$$;

-- A room person's own level, as a room level (national / state / lga), never above the client's top room
create or replace function app.staff_room_level(p_tenant uuid, p_level text) returns text
language sql stable security definer set search_path = public as $$
  select case when app.level_rank(case when p_level in ('national', 'state', 'lga') then p_level else 'lga' end) >= app.level_rank(app.top_room_level(p_tenant))
              then app.top_room_level(p_tenant)
              else case when p_level in ('national', 'state', 'lga') then p_level else 'lga' end end
$$;

-- Is there a room at this level for this place: room staff at that level, covering it, signed in now
create or replace function app.has_room(p_tenant uuid, p_level text, p_area text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.volunteers v join public.staff_status st on st.volunteer_id = v.id and st.status <> 'offline'
     where v.tenant_id = p_tenant and v.status = 'active' and v.role in ('operator', 'supervisor', 'legal', 'security')
       and v.level = p_level and p_area like v.area_code || '%'
       and (p_level <> 'lga' or length(v.area_code) = 5) and (p_level <> 'state' or length(v.area_code) = 2))
$$;

-- The level that answers for a case at this place: the lowest from p_from up that has a room, else the top room
create or replace function app.room_level_for(p_tenant uuid, p_area text, p_from text default 'lga') returns text
language plpgsql stable security definer set search_path = public as $$
declare
  v_top text := app.top_room_level(p_tenant);
  lvl text;
begin
  foreach lvl in array array['lga', 'state', 'national'] loop
    continue when app.level_rank(lvl) < app.level_rank(p_from);
    exit when app.level_rank(lvl) >= app.level_rank(v_top);
    if app.has_room(p_tenant, lvl, coalesce(p_area, '')) then return lvl; end if;
  end loop;
  return v_top;
end $$;

-- The level above, for escalating (the top room stays where it is)
create or replace function app.next_room_level(p_tenant uuid, p_area text, p_now text) returns text
language sql stable security definer set search_path = public as $$
  select case when app.level_rank(coalesce(p_now, 'lga')) >= app.level_rank(app.top_room_level(p_tenant)) then app.top_room_level(p_tenant)
              else app.room_level_for(p_tenant, p_area, case coalesce(p_now, 'lga') when 'lga' then 'state' else 'national' end) end
$$;

-- For the caller: is this case ours (our level), handled below us (local), or sent up above us.
-- Both levels count no higher than the client's top room (a case from before the seat was set may say 'national').
create or replace function app.case_scope(p_room_level text) returns text
language sql stable security definer set search_path = public as $$
  select case
    when app.my_role() not in ('operator', 'supervisor', 'analyst', 'legal', 'security', 'admin') then null
    when x.c = x.m then 'ours' when x.c < x.m then 'local' else 'up' end
    from (select app.level_rank(app.staff_room_level(app.my_tenant(), coalesce(p_room_level, 'national'))) as c,
                 app.level_rank(app.staff_room_level(app.my_tenant(), (app.me()).level)) as m) x
$$;
grant execute on function app.case_scope(text), app.top_room_level(uuid), app.staff_room_level(uuid, text), app.next_room_level(uuid, text, text) to rumfa_api;

-- New cases: the lowest level with a room. Taken by someone from a higher room: that room answers for it now.
create or replace function app.tg_case_room_level() returns trigger language plpgsql security definer set search_path = public as $$
declare v_level text;
begin
  if tg_op = 'INSERT' then
    new.room_level := coalesce(new.room_level, app.room_level_for(new.tenant_id, new.area_code));
  elsif new.assigned_to is distinct from old.assigned_to and new.assigned_to is not null then
    select app.staff_room_level(v.tenant_id, v.level) into v_level from public.volunteers v
     where v.id = new.assigned_to and v.role in ('operator', 'supervisor', 'legal', 'security', 'analyst', 'admin');
    if v_level is not null and app.level_rank(v_level) > app.level_rank(coalesce(new.room_level, 'lga')) then new.room_level := v_level; end if;
  end if;
  return new;
end $$;
drop trigger if exists cases_room_level on public.cases;
create trigger cases_room_level before insert or update of assigned_to on public.cases for each row execute function app.tg_case_room_level();

-- Cases already there: the client's top room (there were no lower rooms before)
update public.cases set room_level = app.top_room_level(tenant_id) where room_level is null;

-- Acting on a case: room staff, and only in their own area
create or replace function app.case_for_staff(p_case uuid) returns public.cases
language plpgsql security definer set search_path = public as $$
declare c public.cases;
begin
  select * into c from public.cases where id = p_case for update;
  if not found or c.tenant_id <> app.my_tenant() or not app.is_room_staff() or not app.in_my_area(c.area_code) then
    raise exception 'Not allowed';
  end if;
  return c;
end $$;

-- Someone free for a case: in its area, from the room that answers for it first; when nobody there is free, someone
-- from a room above (they take it over). Callers without a place keep the old behaviour.
drop function if exists app.pick_operator(uuid, text[]);
create or replace function app.pick_operator(p_queue uuid, p_langs text[] default '{}', p_area text default null, p_level text default null)
returns uuid language plpgsql stable security definer set search_path = public as $$
declare
  q public.queues;
  v_id uuid;
begin
  select * into q from public.queues where id = p_queue;
  if not found or not app.rule_bool(q.tenant_id, true, 'staffing', 'autoAssign') then return null; end if;
  if app.rule_bool(q.tenant_id, true, 'staffing', 'useShifts') then
    select v.id into v_id
      from public.shifts s
      join public.volunteers v on v.id = s.volunteer_id and v.status = 'active'
      join public.staff_status st on st.volunteer_id = v.id and st.status = 'available'
     where s.queue_id = p_queue and now() between s.starts_at and s.ends_at
       and s.role in ('operator','supervisor')
       and (p_area is null or v.level = 'national' or p_area like v.area_code || '%')
       and (p_level is null or app.level_rank(app.staff_room_level(v.tenant_id, v.level)) >= app.level_rank(p_level))
     order by (p_level is not null and app.staff_room_level(v.tenant_id, v.level) = p_level) desc,
              (v.languages && coalesce(p_langs, '{}')) desc,
              (s.role = 'operator') desc,          -- supervisors only when no operator is free
              (select count(*) from public.cases c where c.assigned_to = v.id and c.status in ('assigned','in_progress')) asc,
              random()
     limit 1;
  else
    select v.id into v_id
      from public.volunteers v
      join public.staff_status st on st.volunteer_id = v.id and st.status = 'available'
     where v.tenant_id = q.tenant_id and v.status = 'active' and app.fits_queue(v.role, v.area_code, q)
       and (p_area is null or v.level = 'national' or p_area like v.area_code || '%')
       and (p_level is null or app.level_rank(app.staff_room_level(v.tenant_id, v.level)) >= app.level_rank(p_level))
     order by (p_level is not null and app.staff_room_level(v.tenant_id, v.level) = p_level) desc,
              (v.languages && coalesce(p_langs, '{}')) desc,
              (v.role in ('supervisor','admin')) asc,  -- supervisors and admins only when nobody else is free
              (select count(*) from public.cases c where c.assigned_to = v.id and c.status in ('assigned','in_progress')) asc,
              random()
     limit 1;
  end if;
  return v_id;
end $$;

create or replace function app.auto_assign(p_case uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  c public.cases;
  v_langs text[];
  v_op uuid;
begin
  select * into c from public.cases where id = p_case;
  select array_agg(distinct l) into v_langs
    from public.incidents i join public.volunteers v on v.id = i.volunteer_id, unnest(v.languages) l
   where i.case_id = p_case;
  v_op := app.pick_operator(c.queue_id, v_langs, c.area_code, c.room_level);
  if v_op is not null then
    perform app.assign_case(p_case, v_op, null, 'Auto-assigned');
  end if;
  return v_op;
end $$;

-- Take the next case: ours (our level, our area), most urgent first
create or replace function public.take_next_case(p_queue uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_id uuid;
  v_me uuid := app.my_id();
begin
  if not app.is_room_staff() then raise exception 'Not allowed'; end if;
  if p_queue is not null then
    if not exists (select 1 from public.queues where id = p_queue and tenant_id = app.my_tenant()) then raise exception 'Unknown queue'; end if;
    if p_queue not in (select public.my_queues()) then
      raise exception '%', case when app.rule_bool(app.my_tenant(), true, 'staffing', 'useShifts')
                                then 'You are not on shift for this queue' else 'This queue is for another team' end;
    end if;
  end if;

  select id into v_id from public.cases
   where status = 'queued' and tenant_id = app.my_tenant()
     and (queue_id = p_queue or (p_queue is null and queue_id in (select public.my_queues())))
     and app.in_my_area(area_code) and app.case_scope(room_level) = 'ours'
   order by app.severity_rank(severity) desc, created_at
   for update skip locked limit 1;
  if v_id is null then return null; end if;
  perform app.assign_case(v_id, v_me, v_me, 'Taken from queue');
  return v_id;
end $$;

-- Queue counts: what is ours to do (our level, our area)
create or replace function public.queue_counts()
returns table (queue_id uuid, name text, kind text, waiting int, assigned int, overdue int, critical int)
language sql stable security definer set search_path = public as $$
  select q.id, q.name, q.kind,
         count(c.*) filter (where c.status in ('queued','escalated'))::int,
         count(c.*) filter (where c.status in ('assigned','in_progress'))::int,
         count(c.*) filter (where c.status not in ('resolved','closed','merged') and c.due_at < now())::int,
         count(c.*) filter (where c.status not in ('resolved','closed','merged') and c.severity = 'critical')::int
    from public.queues q
    left join public.cases c on c.queue_id = q.id and app.in_my_area(c.area_code) and app.case_scope(c.room_level) = 'ours'
   where q.tenant_id = app.my_tenant() and app.is_room_staff()
   group by q.id, q.name, q.kind order by q.kind, q.name
$$;

-- Escalate by hand: to the next level up that has a room, and the client's top desk as before
create or replace function public.escalate_case(p_case uuid, p_reason text) returns void
language plpgsql security definer set search_path = public as $$
declare
  c public.cases := app.case_for_staff(p_case);
  v_top uuid := app.top_queue(c.tenant_id, c.area_code);
  v_level text := app.next_room_level(c.tenant_id, c.area_code, c.room_level);
begin
  update public.cases set status = 'escalated', escalation_level = escalation_level + 1, room_level = v_level,
         queue_id = coalesce(v_top, queue_id), assigned_to = null where id = p_case;
  perform app.case_event(p_case, 'escalated', p_reason, jsonb_build_object('to_queue', coalesce(v_top, c.queue_id),
    'moved', v_top is distinct from c.queue_id, 'from_level', c.room_level, 'to_level', v_level));
  perform app.alert_supervisors(coalesce(v_top, c.queue_id), c.tenant_id, 'case_escalated', jsonb_build_object('case_id', c.id, 'title', c.title));
end $$;

create or replace function app.tick_cases() returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  r record;
  v_reassigned int := 0;
  v_escalated int := 0;
  v_overdue int := 0;
  v_assigned int := 0;
  v_top uuid;
  v_new uuid;
  v_level text;
begin
  -- Not acknowledged in time: reassign to someone else (in its area) and alert the supervisor
  for r in select * from public.cases
            where status = 'assigned' and ack_due_at < now()
            for update skip locked loop
    perform app.case_event(r.id, 'ack_missed', null, jsonb_build_object('operator', r.assigned_to), null);
    update public.cases set assigned_to = null, status = 'queued' where id = r.id;
    v_new := app.pick_operator(r.queue_id, '{}', r.area_code, r.room_level);
    if v_new is not null and v_new <> r.assigned_to then
      perform app.assign_case(r.id, v_new, null, 'Reassigned: not acknowledged in time');
    end if;
    insert into public.outbox (tenant_id, channel, to_volunteer, template, data)
    select r.tenant_id, 'push', s.volunteer_id, 'ack_missed', jsonb_build_object('case_id', r.id)
      from public.shifts s where s.queue_id = r.queue_id and s.role = 'supervisor' and now() between s.starts_at and s.ends_at;
    v_reassigned := v_reassigned + 1;
  end loop;

  -- Not resolved in time: up to the next room (an LGA room's case goes to the state room), and the client's top desk;
  -- kept where it is (the client's choice, or already at the top) with its supervisors alerted, once per deadline.
  for r in select * from public.cases
            where status in ('queued','assigned','in_progress') and due_at < now()
              and (overdue_at is null or overdue_at < due_at)
            for update skip locked loop
    v_top := app.top_queue(r.tenant_id, r.area_code);
    v_level := app.next_room_level(r.tenant_id, r.area_code, r.room_level);
    if coalesce(app.rule(r.tenant_id, 'cases', r.severity, 'onMiss') #>> '{}', 'up') = 'stay'
       or ((v_top is null or v_top = r.queue_id) and v_level is not distinct from r.room_level) then
      update public.cases set overdue_at = now() where id = r.id;
      perform app.case_event(r.id, 'overdue', 'Resolution deadline missed', '{}', null);
      insert into public.outbox (tenant_id, channel, to_volunteer, template, data)
      select r.tenant_id, 'push', s.volunteer_id, 'case_overdue', jsonb_build_object('case_id', r.id, 'title', r.title)
        from public.shifts s where s.queue_id = r.queue_id and s.role = 'supervisor' and now() between s.starts_at and s.ends_at;
      v_overdue := v_overdue + 1;
      continue;
    end if;
    update public.cases set status = 'escalated', escalation_level = escalation_level + 1, room_level = v_level,
           queue_id = coalesce(v_top, queue_id), assigned_to = null,
           due_at = now() + make_interval(mins => app.sla_minutes(r.tenant_id, severity, 'resolve'))
     where id = r.id;
    perform app.case_event(r.id, 'escalated', 'Resolution deadline missed',
      jsonb_build_object('to_queue', coalesce(v_top, r.queue_id), 'from_level', r.room_level, 'to_level', v_level), null);
    perform app.alert_supervisors(coalesce(v_top, r.queue_id), r.tenant_id, 'case_escalated', jsonb_build_object('case_id', r.id, 'title', r.title));
    v_escalated := v_escalated + 1;
  end loop;

  -- Critical/high cases still unassigned (nobody was free): try again
  for r in select id from public.cases
            where status in ('queued','escalated') and assigned_to is null and severity in ('critical','high')
            for update skip locked loop
    if app.auto_assign(r.id) is not null then v_assigned := v_assigned + 1; end if;
  end loop;

  return jsonb_build_object('reassigned', v_reassigned, 'escalated', v_escalated, 'overdue', v_overdue, 'assigned', v_assigned);
end $$;
