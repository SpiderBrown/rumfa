-- Announcements copied into the inbox from before it existed (20261114007500 voice, 20261114007600 written) were
-- marked as seen for everyone, so nobody got a pile of unread. Their "seen by" means nothing: say so.
alter table public.announcements add column if not exists copied boolean not null default false;
update public.announcements a set copied = true
 where not a.copied and (
   (a.kind = 'voice' and a.id = a.voice_announcement_id)                            -- voice: copied under its own id
   or (a.kind = 'text' and exists (select 1 from public.outbox o                     -- written: rebuilt from its notifications
        where o.tenant_id = a.tenant_id and o.channel = 'push' and o.template = 'raw' and o.created_at = a.created_at)));
