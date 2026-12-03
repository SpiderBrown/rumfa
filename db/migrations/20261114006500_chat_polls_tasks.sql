-- Polls and group tasks in team chats.
--   Poll: whoever leads the chat asks a question with 2–8 answers; everyone in the chat answers (and can change it).
--   Group task: the leader gives one task to the whole team in one go. Each member gets their own task (it shows on
--   their Tasks tab too) and says how far they are: 25, 50, 75 % or done. The chat shows the team's progress.
-- Who leads a team chat: the room, or a coordinator at that level or above whose area covers it.
-- Who gets a group task: the level just below the chat's leader, as with single tasks
--   state chat → the LGA coordinators in the state; LGA chat → the ward coordinators; ward chat → agents and volunteers.

alter table public.messages drop constraint if exists messages_kind_check;
alter table public.messages add constraint messages_kind_check check (kind in ('text', 'voice', 'photo', 'video', 'system', 'poll', 'task'));

create table if not exists public.chat_polls (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id),
  channel_id uuid not null references public.channels(id) on delete cascade,
  message_id uuid not null unique references public.messages(id) on delete cascade,
  question text not null check (length(question) between 2 and 300),
  options text[] not null check (array_length(options, 1) between 2 and 8),
  multi boolean not null default false,          -- more than one answer allowed
  closed_at timestamptz,
  created_by uuid references public.volunteers(id),
  created_at timestamptz not null default now()
);
alter table public.chat_polls enable row level security;   -- read and written by the server, after the chat check

create table if not exists public.chat_poll_votes (
  poll_id uuid not null references public.chat_polls(id) on delete cascade,
  volunteer_id uuid not null references public.volunteers(id) on delete cascade,
  choices int[] not null check (array_length(choices, 1) >= 1),
  voted_at timestamptz not null default now(),
  primary key (poll_id, volunteer_id)
);
alter table public.chat_poll_votes enable row level security;

create table if not exists public.group_tasks (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id),
  channel_id uuid not null references public.channels(id) on delete cascade,
  message_id uuid not null unique references public.messages(id) on delete cascade,
  title text not null,
  body text,
  task_type text not null default 'simple',
  created_by uuid references public.volunteers(id),
  created_at timestamptz not null default now()
);
alter table public.group_tasks enable row level security;

alter table public.field_tasks add column if not exists group_task_id uuid references public.group_tasks(id) on delete set null;
alter table public.field_tasks add column if not exists progress int check (progress between 0 and 100);   -- how far, as the person says
create index if not exists field_tasks_group on public.field_tasks (group_task_id) where group_task_id is not null;
alter table public.field_tasks drop constraint if exists field_tasks_kind_check;
alter table public.field_tasks add constraint field_tasks_kind_check check (kind in ('room', 'not_checked_in', 'team_report', 'direct', 'group'));

-- Leads this team chat: the room (when they can open it), or a coordinator at its level or above whose area covers it
create or replace function app.leads_channel(p_channel uuid, p_by uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.channels c join public.volunteers b on b.tenant_id = c.tenant_id
     where c.id = p_channel and b.id = p_by and b.status = 'active' and c.kind in ('state', 'lga', 'ward')
       and (b.role in ('operator', 'supervisor', 'analyst', 'admin', 'legal', 'security')
         or (b.role = 'coordinator' and c.area_code like b.area_code || '%' and app.level_rank(b.level) >= app.level_rank(c.kind))))
$$;

-- Who a group task in this chat goes to: the level just below the chat's own level, inside its area
create or replace function app.group_task_members(p_channel uuid) returns setof uuid
language sql stable security definer set search_path = public as $$
  select v.id from public.channels c join public.volunteers v on v.tenant_id = c.tenant_id
   where c.id = p_channel and v.status = 'active' and v.area_code like c.area_code || '%'
     and ((c.kind = 'state' and v.role = 'coordinator' and v.level = 'lga')
       or (c.kind = 'lga' and v.role = 'coordinator' and v.level = 'ward')
       or (c.kind = 'ward' and (v.role in ('agent', 'volunteer') or (v.role = 'coordinator' and v.level = 'ward' and v.deputy_of is not null))))
$$;
