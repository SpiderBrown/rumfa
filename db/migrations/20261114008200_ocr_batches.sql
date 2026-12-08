-- Reading IReV sheets in bulk at half price (Anthropic's Batch API), started from Rumfa Console only.
--   accuracy: a test on a ward or LGA. Nothing in the results changes; the run reports how many sheets would be
--             accepted without a person, why the rest wouldn't, and (where people already confirmed a sheet's
--             figures) how many readings match them.
--   baseline: a past election. The figures are saved like any IReV reading (never over figures a person confirmed).
-- Results come back within 24 hours (usually within the hour), so this is never used on election day.

create table if not exists public.ocr_batch_runs (
  id uuid primary key default gen_random_uuid(),
  election_id uuid not null references public.elections(id),
  area_code text not null,
  purpose text not null check (purpose in ('accuracy', 'baseline')),
  model text not null,
  effort text not null default 'medium' check (effort in ('low', 'medium', 'high')),
  max_sheets int,
  status text not null default 'queued' check (status in ('queued', 'preparing', 'submitted', 'done', 'failed', 'cancelled')),
  sheets int not null default 0,
  estimate jsonb not null default '{}',        -- what Console showed when it was started (naira, dollars, rate)
  anthropic_batches text[] not null default '{}',
  counts jsonb not null default '{}',          -- read · needs_review · failed · with_truth · truth_match · accepted_wrong
  usage jsonb not null default '{}',           -- tokens Anthropic reported
  cost_usd numeric(12, 4),
  error text,
  requested_by_staff uuid references public.platform_staff(id),
  created_at timestamptz not null default now(),
  submitted_at timestamptz,
  finished_at timestamptz
);
create index if not exists ocr_batch_runs_election on public.ocr_batch_runs (election_id, created_at desc);
create index if not exists ocr_batch_runs_open on public.ocr_batch_runs (status) where status in ('queued', 'preparing', 'submitted');
alter table public.ocr_batch_runs enable row level security;   -- Rumfa Console and the worker only

create table if not exists public.ocr_batch_items (
  run_id uuid not null references public.ocr_batch_runs(id) on delete cascade,
  pu_code text not null,
  status text not null default 'pending' check (status in ('pending', 'submitted', 'read', 'needs_review', 'failed')),
  reading jsonb,            -- figures, ballots, confidence, missing, sheet PU code
  issues jsonb,             -- the checks that failed
  truth jsonb,              -- figures a person confirmed for this sheet, if any (the accuracy test compares)
  truth_diff text[],
  error text,
  primary key (run_id, pu_code)
);
alter table public.ocr_batch_items enable row level security;

/** IReV sheets of an area that a bulk read would take: ones we have (file or link). A past election skips sheets
    already read or confirmed; an accuracy test takes any. */
create or replace function app.batch_sheets(p_election uuid, p_area text, p_purpose text)
returns table (pu_code text) language sql stable security definer set search_path = public as $$
  select a.pu_code from public.irev_availability a
   where a.election_id = p_election and a.status in ('on_irev', 'downloaded', 'replaced')
     and (a.storage_path is not null or a.sheet_url is not null)
     and (p_area = 'NG' or a.pu_code = p_area or a.pu_code like p_area || '-%')
     -- a past election: skip sheets already read or confirmed (this version of the sheet)
     and (p_purpose = 'accuracy' or (coalesce(a.ocr_status, '') not in ('read', 'confirmed') and not exists (
           select 1 from public.irev_sheet_results r where r.election_id = a.election_id and r.pu_code = a.pu_code
              and r.sheet_version = greatest(1, cardinality(a.seen_doc_ids)) and r.ocr_status in ('read', 'confirmed'))))
   order by a.pu_code;
$$;
