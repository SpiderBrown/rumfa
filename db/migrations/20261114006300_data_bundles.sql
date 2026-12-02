-- Data bundles Rumfa offers, kept in the Rumfa Console: each provider's code, its name and price per network.
-- Client admins pick from this list (a dropdown with prices) when they make a data plan; Rumfa staff add codes,
-- import them from AirtimeNigeria and change prices when the provider does.
-- Also: top-ups Rumfa staff send to typed-in numbers from the Console (to test a provider), kept apart from the
-- clients' top-ups (those only go to registered people and need a second admin).

create table if not exists public.data_bundles (
  id uuid primary key default gen_random_uuid(),
  provider text not null check (provider in ('airtimenigeria', 'vtpass')),
  network text not null check (network in ('mtn', 'airtel', 'glo', '9mobile')),
  code text not null check (code ~ '^[A-Za-z0-9_.-]{1,80}$'),
  name text not null,
  price_ngn numeric(10, 2) not null check (price_ngn > 0),   -- what Rumfa pays; the most an order may cost
  validity text,
  active boolean not null default true,                      -- shown to client admins
  provider_price_ngn numeric(10, 2),                         -- the provider's price at the last import
  listed boolean,                                            -- still in the provider's list at the last import
  checked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.platform_staff(id),
  unique (provider, code)
);
alter table public.data_bundles enable row level security;   -- read and written by the server only
create index if not exists data_bundles_provider_network on public.data_bundles (provider, network) where active;

create table if not exists public.topup_tests (
  id uuid primary key default gen_random_uuid(),
  staff_id uuid references public.platform_staff(id),
  phone text not null,
  network text check (network in ('mtn', 'airtel', 'glo', '9mobile')),
  kind text not null check (kind in ('airtime', 'data')),
  amount_ngn numeric(10, 2) not null,
  bundle_code text,
  bundle_name text,
  status text not null default 'sending' check (status in ('sending', 'pending', 'success', 'failed', 'unknown')),
  provider text,
  provider_ref text,
  request_id text not null,
  cost_ngn numeric(10, 2),
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.topup_tests enable row level security;
create index if not exists topup_tests_created on public.topup_tests (created_at desc);
