-- Announcements have their own inbox (the megaphone in the app's top bar), not chat groups: an agent only sees their
-- ward's group, so an LGA- or state-wide announcement posted in a group never reached them. Each announcement is
-- stored once, with who it went to; each person's copy knows when they saw it ("sent to 340 · seen by 312").
-- One way: no replies (the app offers a private message to the sender instead).

create table if not exists public.announcements (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  sender_id uuid references public.volunteers(id),
  kind text not null check (kind in ('text', 'voice')),
  body text,                         -- the text; for a voice message its title
  media_path text,                   -- a voice message's recording (voice-notes bucket)
  duration_s int,
  area_code text not null,
  audience text not null default 'all',
  voice_announcement_id uuid references public.voice_announcements(id) on delete set null,   -- its phone calls, if any
  created_at timestamptz not null default now()
);
create index if not exists announcements_tenant on public.announcements (tenant_id, created_at desc);
create index if not exists announcements_sender on public.announcements (sender_id, created_at desc);

create table if not exists public.announcement_recipients (
  announcement_id uuid not null references public.announcements(id) on delete cascade,
  volunteer_id uuid not null references public.volunteers(id) on delete cascade,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  seen_at timestamptz,
  primary key (announcement_id, volunteer_id)
);
create index if not exists announcement_recipients_mine on public.announcement_recipients (volunteer_id, seen_at);

-- Read and written by the API's own checks (only your own copies, or what you sent)
alter table public.announcements enable row level security;
alter table public.announcement_recipients enable row level security;
revoke all on public.announcements, public.announcement_recipients from rumfa_api;

-- Voice messages already sent: into the inbox of everyone they cover now (they were in chat groups until now)
insert into public.announcements (id, tenant_id, sender_id, kind, body, media_path, duration_s, area_code, voice_announcement_id, created_at)
select a.id, a.tenant_id, a.created_by, 'voice', a.title, a.audio_path, a.duration_s, a.area_code, a.id, a.created_at
  from public.voice_announcements a
 where a.status <> 'cancelled'
on conflict (id) do nothing;
insert into public.announcement_recipients (announcement_id, volunteer_id, tenant_id, seen_at)
select a.id, v.id, a.tenant_id, now()            -- old ones count as seen: no sudden pile of unread
  from public.voice_announcements a
  join public.volunteers v on v.tenant_id = a.tenant_id and v.status in ('active', 'invited') and v.id <> a.created_by
   and v.role = any(a.roles) and (a.area_code = 'NG' or v.area_code = a.area_code or v.area_code like a.area_code || '-%')
 where a.status <> 'cancelled'
on conflict do nothing;
