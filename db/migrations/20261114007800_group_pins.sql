-- Groups a person pins: they stay at the top of Chats (the room can open almost every group; most work in a few).
create table if not exists public.group_pins (
  volunteer_id uuid not null references public.volunteers(id) on delete cascade,
  channel_id uuid not null references public.channels(id) on delete cascade,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (volunteer_id, channel_id)
);
alter table public.group_pins enable row level security;
drop policy if exists group_pins_mine on public.group_pins;
create policy group_pins_mine on public.group_pins for all to rumfa_api
  using (volunteer_id = app.my_id()) with check (volunteer_id = app.my_id() and tenant_id = app.my_tenant());
