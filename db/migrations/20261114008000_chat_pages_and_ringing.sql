-- Chats open at the first unread message and fetch older ones a page at a time (a busy group on election day
-- is never loaded whole). Pages run on (created_at, id), so messages saved in the same instant are never skipped
-- or shown twice.
drop function if exists public.channel_messages(uuid, int);
create function public.channel_messages(p_channel uuid, p_limit int default 50, p_before uuid default null, p_after uuid default null)
returns table (id uuid, channel_id uuid, sender_id uuid, sender_name text, kind text, body text, media_path text,
               client_id uuid, sent_at timestamptz, created_at timestamptz)
language sql stable security definer set search_path = public as $$
  with b as (select created_at, id from public.messages where id = p_before and channel_id = p_channel),
       a as (select created_at, id from public.messages where id = p_after and channel_id = p_channel)
  select m.id, m.channel_id, m.sender_id, v.full_name, m.kind, m.body, m.media_path, m.client_id, m.sent_at, m.created_at
    from public.messages m left join public.volunteers v on v.id = m.sender_id
   where m.channel_id = p_channel and app.can_access_channel(p_channel)
     and (p_before is null or (m.created_at, m.id) < (select b.created_at, b.id from b))
     and (p_after is null or (m.created_at, m.id) > (select a.created_at, a.id from a))
   -- newest first, except "what came after this one", which runs forward from it
   order by case when p_after is null then m.created_at end desc, case when p_after is null then m.id end desc,
            case when p_after is not null then m.created_at end, case when p_after is not null then m.id end
   limit least(p_limit, 500)
$$;

-- App calls: when the other person's phone started ringing (their app rang, or the call's notification reached it).
-- Until then the caller sees "Calling…", then "Ringing…", like a phone.
alter table public.calls add column if not exists rang_at timestamptz;
