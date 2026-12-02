-- Which provider sends SMS and top-ups, chosen in the Rumfa Console, in order: the first that can do it is used;
-- the next ones are fallbacks when it refuses (e.g. BulkSMSNigeria first, Africa's Talking if it fails).
-- API keys stay in the server's environment; only the choice and its order are kept here.
-- Also: delivery reports for SMS, a fixed reference per top-up (a retry never pays twice), "check manually"
-- for top-ups whose outcome is not known, and data bundles per network (each network has its own codes).

create table if not exists public.platform_settings (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now(),
  updated_by uuid references public.platform_staff(id)
);
alter table public.platform_settings enable row level security;   -- read and written by the server only

-- SMS: which provider sent it, its reference, the delivery report and the cost
alter table public.outbox add column if not exists provider text;
alter table public.outbox add column if not exists provider_ref text;
alter table public.outbox add column if not exists delivery_status text;
alter table public.outbox add column if not exists delivered_at timestamptz;
alter table public.outbox add column if not exists cost_ngn numeric(10, 2);
create index if not exists outbox_provider_ref on public.outbox (provider, provider_ref) where provider_ref is not null;

-- Top-ups: the reference sent to providers is fixed before the first try; 'unknown' = sent, outcome not known
-- (the provider did not answer or never reported back): someone checks it on the provider's site, it is never resent.
alter table public.topups add column if not exists request_id text;
alter table public.topups add column if not exists cost_ngn numeric(10, 2);
alter table public.topups drop constraint if exists topups_status_check;
alter table public.topups add constraint topups_status_check
  check (status in ('queued', 'sending', 'pending', 'success', 'failed', 'cancelled', 'unknown'));

-- Data plans: the bundle to buy for each provider and network, e.g. {"airtimenigeria": {"mtn": "mtn_sme_1gb", "glo": "..."}}
alter table public.topup_plans add column if not exists data_bundles jsonb not null default '{}';
