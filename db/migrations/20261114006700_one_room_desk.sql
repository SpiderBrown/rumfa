-- One general desk per client, named after its seat: "National room" for a presidential client, "Kano room" for a
-- governor, "Kano South room" for a senator, the constituency's or LGA's name below that. Rooms at other levels are
-- not desks: they are room staff with a level and an area (see room_levels), seen as filters on the room screen.
--
-- Some clients had two general desks (a national room and a state room, from the dev seed, or a seat change that
-- added a new desk and kept the old one), so a national admin saw "Kano room" next to "National room". The extra
-- desk's cases and shifts move to the one that fits the seat, then it is removed. Security, legal and the helpdesk
-- are not touched.

create or replace function app.fold_room_desks(p_tenant uuid) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  t public.tenants;
  v_area text;
  v_kind text;
  v_state text;
  v_name text;
  v_keep uuid;
begin
  select * into t from public.tenants where id = p_tenant;
  if not found then return null; end if;
  -- The seat's area; without a seat, the widest area the client covers
  v_area := coalesce(t.seat_area,
    (select c.area_code from public.tenant_coverage c where c.tenant_id = p_tenant order by app.level_rank(c.level) desc, c.area_code limit 1), 'NG');
  if v_area = 'NG' or app.seat_level(p_tenant) = 'national' then
    v_kind := 'national'; v_state := null; v_name := 'National room';
  else
    v_kind := 'state'; v_state := left(v_area, 2);
    v_name := coalesce((select name from public.senatorial_districts where code = v_area),
                       (select name from public.constituencies where code = v_area),
                       (select name from public.lgas where length(v_area) >= 5 and code = left(v_area, 5)),
                       (select name from public.states where code = v_state), v_area) || ' room';
  end if;

  select id into v_keep from public.queues where tenant_id = p_tenant and kind = v_kind and state_code is not distinct from v_state;
  if v_keep is null then
    -- Reuse another general desk (it keeps its shifts and cases), else make one
    select id into v_keep from public.queues where tenant_id = p_tenant and kind in ('national', 'state') order by (kind = v_kind) desc, name limit 1;
    if v_keep is null then
      insert into public.queues (tenant_id, kind, state_code, name) values (p_tenant, v_kind, v_state, v_name) returning id into v_keep;
    else
      update public.queues set kind = v_kind, state_code = v_state, name = v_name where id = v_keep;
    end if;
  end if;
  -- The name follows the seat, unless someone renamed the desk themselves (names Rumfa gives end in " room")
  update public.queues set name = v_name where id = v_keep and name like '% room' and name <> v_name;

  update public.cases set queue_id = v_keep
   where queue_id in (select id from public.queues where tenant_id = p_tenant and kind in ('national', 'state') and id <> v_keep);
  update public.shifts set queue_id = v_keep
   where queue_id in (select id from public.queues where tenant_id = p_tenant and kind in ('national', 'state') and id <> v_keep);
  delete from public.queues where tenant_id = p_tenant and kind in ('national', 'state') and id <> v_keep;
  return v_keep;
end $$;

select app.fold_room_desks(id) from public.tenants;
-- (cases from before a seat was set may say a level above the client's top room)
update public.cases c set room_level = app.top_room_level(c.tenant_id)
 where app.level_rank(c.room_level) > app.level_rank(app.top_room_level(c.tenant_id));
