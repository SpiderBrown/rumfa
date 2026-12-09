-- Where each polling unit really is, for directions. INEC's list has no position for most units, and a map search
-- by the unit's name often finds a different school. So the people who stand there say where it is:
--
--  - the unit's agent pins it (before election day, or once when they check in and have no pin yet), with a
--    landmark people can say on a call ("Agalawa Primary School, beside the central mosque");
--  - a coordinator above the unit confirms the agent's pin, or sets it from where they stand (which confirms it).
--    Once confirmed, the agent cannot move it.
--
-- Per organisation: one client's agents never move another client's units. Used only for directions (task cards,
-- maps); the check-in area check is unchanged (an agent's own pin must never decide whether they are "inside").

create table if not exists public.unit_locations (
  tenant_id uuid not null references public.tenants(id),
  pu_code text not null references public.polling_units(code),
  lat double precision check (lat between -90 and 90),
  lng double precision check (lng between -180 and 180),
  accuracy_m int,
  landmark text check (char_length(landmark) <= 200),
  set_by uuid references public.volunteers(id),
  set_role text check (set_role in ('agent', 'coordinator', 'room')),
  set_at timestamptz,
  confirmed_by uuid references public.volunteers(id),
  confirmed_at timestamptz,
  differs_m int,                       -- a coordinator's own pin, this far from the agent's (they disagreed)
  updated_at timestamptz not null default now(),
  primary key (tenant_id, pu_code),
  check ((lat is null) = (lng is null))
);

alter table public.unit_locations enable row level security;
-- Written through the API only; read within the organisation
drop policy if exists unit_locations_read on public.unit_locations;
create policy unit_locations_read on public.unit_locations for select to rumfa_api using (tenant_id = app.my_tenant());
