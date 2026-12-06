-- Automatic SMS can be switched off per client (Settings → Automatic SMS, tenants.settings.rules.sms; off by default).
-- The worker doesn't send those and marks them "skipped", so it is still clear what would have gone out.
alter table public.outbox drop constraint if exists outbox_status_check;
alter table public.outbox add constraint outbox_status_check check (status in ('queued', 'sent', 'failed', 'skipped'));
