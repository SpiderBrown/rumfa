-- Team chats with codes too short for their level ("LGA 19", "Ward 19", "Ward 19-28").
-- my_area_channels cut the person's area code to each level's length: for a state coordinator (area "19") the LGA and
-- ward cuts were still "19", and for an LGA coordinator ("19-28") the ward cut was "19-28". Those chats were made, and
-- everyone below saw them as extra teams named by their code. Now a chat is only made for a level the person's area
-- reaches, the wrong chats are folded into the right one (messages and read marks kept), and the codes are checked.

create or replace function public.my_area_channels() returns setof public.channels
language plpgsql security definer set search_path = public as $$
declare
  me public.volunteers := app.me();
  lvl text; code text;
begin
  if me.id is null or me.level = 'national' then return; end if;
  for lvl, code in
    select x.l, left(me.area_code, x.n) from (values ('state', 2), ('lga', 5), ('ward', 8)) x(l, n)
     where length(me.area_code) >= x.n
       -- no team chats above the seat (an LGA chairman's campaign has no state chat)
       and app.level_rank(x.l) <= app.level_rank(app.seat_level(me.tenant_id))
  loop
    insert into public.channels (tenant_id, kind, area_code, name)
    values (me.tenant_id, lvl, code, initcap(lvl) || ' ' || code)
    on conflict (tenant_id, kind, area_code) do nothing;
  end loop;
  return query select * from public.channels
    where tenant_id = me.tenant_id and kind in ('state','lga','ward') and me.area_code like area_code || '%'
      and app.level_rank(kind) <= app.level_rank(app.seat_level(me.tenant_id));
end $$;

-- Fold each wrong chat into the chat its code belongs to ("Ward 19-28" into the 19-28 LGA team), then drop it.
-- A code of any other length goes to the deepest level it covers (a 12-character unit code to its ward).
do $$
declare
  bad record; target uuid; real_kind text; real_code text;
begin
  for bad in
    select * from public.channels
     where kind in ('state', 'lga', 'ward') and area_code is not null and length(area_code) >= 2
       and length(area_code) <> case kind when 'state' then 2 when 'lga' then 5 else 8 end
  loop
    real_kind := case when length(bad.area_code) >= 8 then 'ward' when length(bad.area_code) >= 5 then 'lga' else 'state' end;
    real_code := left(bad.area_code, case real_kind when 'ward' then 8 when 'lga' then 5 else 2 end);
    insert into public.channels (tenant_id, kind, area_code, name)
    values (bad.tenant_id, real_kind, real_code, initcap(real_kind) || ' ' || real_code)
    on conflict (tenant_id, kind, area_code) do nothing;
    select id into target from public.channels where tenant_id = bad.tenant_id and kind = real_kind and area_code = real_code;
    update public.messages set channel_id = target where channel_id = bad.id;
    insert into public.channel_reads (channel_id, volunteer_id, last_read_at)
    select target, r.volunteer_id, r.last_read_at from public.channel_reads r where r.channel_id = bad.id
    on conflict (channel_id, volunteer_id) do update set last_read_at = greatest(public.channel_reads.last_read_at, excluded.last_read_at);
    delete from public.channels where id = bad.id;   -- empty now
  end loop;
end $$;

-- (not valid: a chat with a missing or one-character code, if any exists, is left as it is)
alter table public.channels drop constraint if exists channels_area_code_fits;
alter table public.channels add constraint channels_area_code_fits check (
  kind not in ('state', 'lga', 'ward')
  or length(area_code) = case kind when 'state' then 2 when 'lga' then 5 else 8 end) not valid;
