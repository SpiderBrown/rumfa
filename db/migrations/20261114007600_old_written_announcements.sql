-- Written announcements sent before the announcements inbox (20261114007500) had no record of their own: each was a
-- notification per person (outbox: push, template 'raw', text "Sender Name: message") and a copy in the area's chat.
-- Rebuild them into the inbox of the people they went to, marked as seen (no sudden pile of unread):
--   * one announcement per send (same client, same moment, same text)
--   * sender and area from the copy in the area chat when it is there, else the sender by the name it was signed with
-- Safe to run again: a send already copied is skipped.

with sends as (
  select o.tenant_id, o.created_at, o.data->>'text' as text,
         array_agg(distinct o.to_volunteer) as people
    from public.outbox o
   where o.channel = 'push' and o.template = 'raw' and o.to_volunteer is not null and o.tenant_id is not null
     and coalesce(o.data->>'text', '') <> ''
   group by 1, 2, 3
),
parsed as (
  select s.*, split_part(s.text, ': ', 1) as signed_by,
         case when position(': ' in s.text) > 0 then substr(s.text, position(': ' in s.text) + 2) else s.text end as body
    from sends s
),
found as (
  select p.*,
         -- the copy posted in the area chat at the same moment (sender and area)
         (select jsonb_build_object('sender', m.sender_id, 'area', c.area_code)
            from public.messages m join public.channels c on c.id = m.channel_id
           where m.tenant_id = p.tenant_id and c.kind in ('ward', 'lga', 'state') and m.body = p.body
             and m.created_at between p.created_at - interval '1 minute' and p.created_at + interval '1 minute'
           order by abs(extract(epoch from m.created_at - p.created_at)) limit 1) as chat,
         -- else whoever signed it, when the name is unique in the client
         (select min(v.id::text)::uuid from public.volunteers v where v.tenant_id = p.tenant_id and v.full_name = p.signed_by
           having count(*) = 1) as by_name
    from parsed p
),
made as (
  insert into public.announcements (tenant_id, sender_id, kind, body, area_code, audience, created_at)
  select f.tenant_id, coalesce((f.chat->>'sender')::uuid, f.by_name), 'text', f.body,
         coalesce(f.chat->>'area', (select v.area_code from public.volunteers v where v.id = coalesce((f.chat->>'sender')::uuid, f.by_name)), 'NG'),
         'all', f.created_at
    from found f
   where not exists (select 1 from public.announcements a where a.tenant_id = f.tenant_id and a.kind = 'text' and a.body = f.body
                       and a.created_at = f.created_at)
  returning id, tenant_id, body, created_at
)
insert into public.announcement_recipients (announcement_id, volunteer_id, tenant_id, seen_at)
select m.id, x, m.tenant_id, now()
  from made m join found f on f.tenant_id = m.tenant_id and f.body = m.body and f.created_at = m.created_at
 cross join unnest(f.people) x
  join public.volunteers v on v.id = x
on conflict do nothing;
