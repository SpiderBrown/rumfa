-- Team chats follow the chain of command: each person has at most two.
--   * the team they lead (coordinators): their own level and area, with the people one level below them in it
--   * the team they are in, led by the coordinator above them
-- An agent is in their ward's team (led by the ward coordinator). A ward coordinator leads that team and is in their
-- LGA's team (led by the LGA coordinator), and so on up to the client's top level (no team above the seat).
-- Coordinators above can still open the teams inside their area to supervise; they are not listed there.
--
-- Also: a call between two people opens their direct chat (if it isn't open yet), so the person called shows in
-- both people's chats with the call in it, even before anyone writes.

-- The team a person is in (not the one they lead): kind and area code, or nothing above the client's seat
create or replace function app.member_team(p_role text, p_level text, p_area text, p_tenant uuid, out kind text, out code text)
language plpgsql stable security definer set search_path = public as $$
begin
  if p_area is null then return; end if;
  if p_role = 'coordinator' then
    kind := case p_level when 'ward' then 'lga' when 'lga' then 'state' end;
  elsif p_role in ('agent', 'volunteer') then
    kind := case when length(p_area) >= 8 then 'ward' when length(p_area) >= 5 then 'lga' when length(p_area) >= 2 then 'state' end;
  end if;
  if kind is null or app.level_rank(kind) > app.level_rank(app.seat_level(p_tenant)) then kind := null; return; end if;
  code := left(p_area, case kind when 'ward' then 8 when 'lga' then 5 else 2 end);
end $$;

-- The team a coordinator leads (deputies too): their own level and area, within the client's seat
create or replace function app.led_team(p_role text, p_level text, p_area text, p_tenant uuid, out kind text, out code text)
language plpgsql stable security definer set search_path = public as $$
begin
  if p_role <> 'coordinator' or p_level not in ('ward', 'lga', 'state') then return; end if;
  if app.level_rank(p_level) > app.level_rank(app.seat_level(p_tenant)) then return; end if;
  kind := p_level; code := p_area;
end $$;

-- Everyone in a team chat: whoever leads it (and their deputies), and the people whose team it is
create or replace function app.team_members(p_channel uuid) returns setof uuid
language sql stable security definer set search_path = public as $$
  select v.id from public.channels c join public.volunteers v on v.tenant_id = c.tenant_id
   cross join lateral app.led_team(v.role, v.level, v.area_code, v.tenant_id) l
   cross join lateral app.member_team(v.role, v.level, v.area_code, v.tenant_id) m
   where c.id = p_channel and c.kind in ('state', 'lga', 'ward') and v.status = 'active'
     and (v.area_code = c.area_code or v.area_code like c.area_code || '-%')
     and ((l.kind = c.kind and l.code = c.area_code) or (m.kind = c.kind and m.code = c.area_code))
$$;

-- My team chats: the one I lead and the one I am in (made the first time they are needed)
create or replace function public.my_area_channels() returns setof public.channels
language plpgsql security definer set search_path = public as $$
declare
  me public.volunteers := app.me();
  led record; mem record;
begin
  if me.id is null or me.level = 'national' then return; end if;
  select * into led from app.led_team(me.role, me.level, me.area_code, me.tenant_id);
  select * into mem from app.member_team(me.role, me.level, me.area_code, me.tenant_id);
  if led.kind is not null then
    insert into public.channels (tenant_id, kind, area_code, name) values (me.tenant_id, led.kind, led.code, initcap(led.kind) || ' ' || led.code)
    on conflict (tenant_id, kind, area_code) do nothing;
  end if;
  if mem.kind is not null then
    insert into public.channels (tenant_id, kind, area_code, name) values (me.tenant_id, mem.kind, mem.code, initcap(mem.kind) || ' ' || mem.code)
    on conflict (tenant_id, kind, area_code) do nothing;
  end if;
  return query select * from public.channels
    where tenant_id = me.tenant_id
      and ((kind = led.kind and area_code = led.code) or (kind = mem.kind and area_code = mem.code))
    order by app.level_rank(kind);
end $$;

-- Who may open a chat. Team chats: their members; coordinators and room staff for the teams inside their area.
create or replace function app.can_access_channel(p_channel uuid) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare
  ch public.channels;
  me public.volunteers := app.me();
  c public.cases;
  mem record;
begin
  if me.id is null then return false; end if;
  select * into ch from public.channels where id = p_channel;
  if not found or ch.tenant_id <> me.tenant_id then return false; end if;
  if ch.kind = 'direct' then return me.id in (ch.member_a, ch.member_b); end if;
  if ch.kind = 'case' then
    select * into c from public.cases where id = ch.case_id;
    if app.is_room_staff() and app.in_my_area(c.area_code) then return true; end if;
    return exists (select 1 from public.incidents i where i.case_id = c.id and i.volunteer_id = me.id)
        or (me.role = 'coordinator' and c.area_code like me.area_code || '%')
        or exists (select 1 from public.case_events e where e.case_id = c.id and e.kind = 'task_sent' and (e.data->>'to')::uuid = me.id);
  end if;
  -- team chat: my own team (the one I'm in), or (coordinators, room staff) any team inside my area
  select * into mem from app.member_team(me.role, me.level, me.area_code, me.tenant_id);
  if mem.kind = ch.kind and mem.code = ch.area_code then return true; end if;
  if me.role in ('agent', 'volunteer') then return false; end if;
  return me.level = 'national' or ch.area_code = me.area_code or ch.area_code like me.area_code || '-%';
end $$;

-- ---- A call opens the direct chat between the two people --------------------------------------------------------
create or replace function app.tg_call_direct_chat() returns trigger
language plpgsql security definer set search_path = public as $$
declare a uuid; b uuid;
begin
  if new.caller_id is null or new.callee_id is null or new.caller_id = new.callee_id or new.group_id is not null then return new; end if;
  a := least(new.caller_id, new.callee_id); b := greatest(new.caller_id, new.callee_id);
  if not exists (select 1 from public.channels where kind = 'direct' and member_a = a and member_b = b) then
    insert into public.channels (tenant_id, kind, member_a, member_b, name) values (new.tenant_id, 'direct', a, b, 'Direct');
  end if;
  return new;
end $$;

drop trigger if exists calls_direct_chat on public.calls;
create trigger calls_direct_chat after insert on public.calls for each row execute function app.tg_call_direct_chat();

-- Calls made before this: their chats too
insert into public.channels (tenant_id, kind, member_a, member_b, name)
select distinct on (least(k.caller_id, k.callee_id), greatest(k.caller_id, k.callee_id))
       k.tenant_id, 'direct', least(k.caller_id, k.callee_id), greatest(k.caller_id, k.callee_id), 'Direct'
  from public.calls k
 where k.caller_id is not null and k.callee_id is not null and k.caller_id <> k.callee_id and k.group_id is null
   and not exists (select 1 from public.channels c where c.kind = 'direct'
                    and c.member_a = least(k.caller_id, k.callee_id) and c.member_b = greatest(k.caller_id, k.callee_id));

create index if not exists calls_pair on public.calls (least(caller_id, callee_id), greatest(caller_id, callee_id), started_at desc);
