-- Election-day load.
--
-- 1. Running live-count totals per ward, kept up to date as each phone's totals arrive, so an LGA or state summary
--    adds up a few hundred ward rows instead of every polling unit. (Per ward, not per state: thousands of phones
--    updating one state row would queue behind each other.)
-- 2. Results: the agent gets "saved" at once; the follow-up (comparing with IReV, opening cases, flagging changes)
--    runs in the worker a moment later, which then tells the agent what happened.
-- 3. Each API copy writes what it is doing every 10 s, for Rumfa Console → Load and health.

-- 1. -------------------------------------------------------------------------------------------------------------
create table if not exists public.ward_live_totals (
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  election_id uuid not null references public.elections(id) on delete cascade,
  ward_code text not null,
  units int not null default 0,        -- units in the ward that have started counting
  done int not null default 0,         -- of which finished
  invalid int not null default 0,
  ballots int not null default 0,
  votes jsonb not null default '{}',
  updated_at timestamptz not null default now(),
  primary key (tenant_id, election_id, ward_code)
);
alter table public.ward_live_totals enable row level security;   -- read by the server only

-- a + sign * b, party by party (zeros dropped)
create or replace function app.votes_add(a jsonb, b jsonb, sign int) returns jsonb
language sql immutable as $$
  select coalesce(jsonb_object_agg(k, n) filter (where n <> 0), '{}'::jsonb) from (
    select k, sum(v)::int as n from (
      select key as k, value::int as v from jsonb_each_text(coalesce(a, '{}'))
      union all select key, value::int * sign from jsonb_each_text(coalesce(b, '{}'))
    ) x group by k
  ) y
$$;

create or replace function app.tg_ward_live_totals() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  o public.live_counts := case when tg_op in ('UPDATE', 'DELETE') then old end;
  n public.live_counts := case when tg_op in ('INSERT', 'UPDATE') then new end;
  r public.live_counts := coalesce(n, o);
begin
  -- the change this row makes to its ward: the new figures minus the old
  insert into public.ward_live_totals as w (tenant_id, election_id, ward_code, units, done, invalid, ballots, votes, updated_at)
  values (r.tenant_id, r.election_id, left(r.pu_code, 8),
    (n.pu_code is not null)::int - (o.pu_code is not null)::int,
    coalesce((n.status = 'done')::int, 0) - coalesce((o.status = 'done')::int, 0),
    coalesce(n.invalid, 0) - coalesce(o.invalid, 0),
    coalesce(n.total, 0) - coalesce(o.total, 0),
    app.votes_add(n.counts, o.counts, -1), now())
  on conflict (tenant_id, election_id, ward_code) do update set
    units = w.units + excluded.units, done = w.done + excluded.done, invalid = w.invalid + excluded.invalid,
    ballots = w.ballots + excluded.ballots, votes = app.votes_add(w.votes, excluded.votes, 1), updated_at = now();
  return null;
end $$;

drop trigger if exists live_counts_ward_totals on public.live_counts;
create trigger live_counts_ward_totals after insert or update or delete on public.live_counts
  for each row execute function app.tg_ward_live_totals();

-- From what is already there
delete from public.ward_live_totals;
with w as (
  select tenant_id, election_id, left(pu_code, 8) as ward, count(*)::int as units, (count(*) filter (where status = 'done'))::int as done,
         sum(invalid)::int as invalid, sum(total)::int as ballots, max(updated_at) as updated_at
    from public.live_counts group by 1, 2, 3
), v as (
  select x.tenant_id, x.election_id, left(x.pu_code, 8) as ward, e.key as party, sum(e.value::int)::int as n
    from public.live_counts x, jsonb_each_text(x.counts) e group by 1, 2, 3, 4
)
insert into public.ward_live_totals (tenant_id, election_id, ward_code, units, done, invalid, ballots, votes, updated_at)
select w.tenant_id, w.election_id, w.ward, w.units, w.done, w.invalid, w.ballots,
       coalesce((select jsonb_object_agg(v.party, v.n) from v where v.tenant_id = w.tenant_id and v.election_id = w.election_id and v.ward = w.ward), '{}'),
       w.updated_at
  from w;

-- 2. -------------------------------------------------------------------------------------------------------------
create table if not exists public.result_jobs (
  submission_id uuid primary key references public.result_submissions(id) on delete cascade,
  created_at timestamptz not null default now(),
  attempts int not null default 0,
  last_error text
);
alter table public.result_jobs enable row level security;
alter table public.result_submissions add column if not exists processed_at timestamptz;
alter table public.result_submissions add column if not exists review_needed boolean;
alter table public.result_submissions add column if not exists outcome text;          -- what the agent was told

-- ingest_result as in offline_reports, but the follow-up work is queued for the worker instead of done here
create or replace function app.ingest_result(
  p_volunteer uuid, p_pu text, p_registered int, p_accredited int, p_rejected int, p_total_valid int,
  p_votes jsonb, p_photo text, p_source text, p_client_id uuid, p_version int default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v public.volunteers;
  v_election uuid;
  v_version int;
  v_id uuid;
  v_issues jsonb;
  v_votes jsonb := coalesce(p_votes, '{}');
  v_prev public.result_submissions;
  v_newest int;
  v_changed text[];
begin
  if p_client_id is not null then
    select id into v_id from public.result_submissions where client_id = p_client_id;
    if found then
      if p_photo is not null then update public.result_submissions set sheet_photo_path = coalesce(sheet_photo_path, p_photo) where id = v_id; end if;
      return jsonb_build_object('submission_id', v_id, 'duplicate', true);
    end if;
  end if;
  select * into v from public.volunteers where id = p_volunteer and status = 'active';
  if not found then raise exception 'Unknown or inactive agent'; end if;
  if not ((v.role = 'agent' and v.area_code = p_pu) or (v.role = 'coordinator' and p_pu like v.area_code || '-%')) then
    raise exception 'Only the agent of this unit, or a coordinator above it, can submit its result';
  end if;
  select e.id into v_election from public.tenant_elections te join public.elections e on e.id = te.election_id
   where te.tenant_id = v.tenant_id and te.purpose = 'live' and e.status in ('live','collation','upcoming')
   order by e.election_date limit 1;
  if v_election is null then raise exception 'No live election'; end if;

  -- Every party on the ballot, 0 where not given (SMS leaves zeros out)
  select coalesce(jsonb_object_agg(ep.party, coalesce((v_votes->>ep.party)::int, 0)), '{}'::jsonb) || v_votes into v_votes
    from public.election_parties ep where ep.election_id = v_election;

  -- Same figures already received by another channel (SMS vs app): merge, don't add a version
  select id into v_id from public.result_submissions
   where tenant_id = v.tenant_id and election_id = v_election and pu_code = p_pu
     and registered = p_registered and accredited = p_accredited and rejected = p_rejected
     and total_valid = p_total_valid and votes = v_votes
   order by version desc limit 1;
  if v_id is not null then
    update public.result_submissions set sheet_photo_path = coalesce(sheet_photo_path, p_photo), client_id = coalesce(client_id, p_client_id),
           device_version = greatest(device_version, p_version)
     where id = v_id;
    return jsonb_build_object('submission_id', v_id, 'duplicate', true);
  end if;

  select coalesce(max(version), 0) + 1 into v_version from public.result_submissions
   where tenant_id = v.tenant_id and election_id = v_election and pu_code = p_pu;
  v_issues := app.result_issues(p_registered, p_accredited, p_rejected, p_total_valid, v_votes);

  -- An older copy from this agent's phone than one already in (it was delayed): on record, not the unit's result
  select max(device_version) into v_newest from public.result_submissions
   where tenant_id = v.tenant_id and election_id = v_election and pu_code = p_pu and volunteer_id = v.id;
  if p_version is not null and v_newest is not null and p_version < v_newest then
    -- (the SMS itself stays in the SMS log; nothing here changes the unit's result)
    return jsonb_build_object('stale', true, 'latest_version', v_newest, 'duplicate', false);
  end if;

  -- A correction: say what changed since the unit's last result (the room checks it)
  select * into v_prev from public.result_submissions
   where tenant_id = v.tenant_id and election_id = v_election and pu_code = p_pu
   order by version desc limit 1;
  if found then
    v_changed := app.figures_diff(
      app.figures_json(v_prev.registered, v_prev.accredited, v_prev.rejected, v_prev.total_valid, v_prev.votes),
      app.figures_json(p_registered, p_accredited, p_rejected, p_total_valid, v_votes));
    if cardinality(v_changed) > 0 then
      v_issues := v_issues || jsonb_build_array(jsonb_build_object('code', 'changed', 'fields', to_jsonb(v_changed), 'from_version', v_prev.version,
        'message', format('Changed since version %s (%s): %s', v_prev.version, v_prev.source,
          (select string_agg(app.figure_change(f,
              app.figures_json(v_prev.registered, v_prev.accredited, v_prev.rejected, v_prev.total_valid, v_prev.votes),
              app.figures_json(p_registered, p_accredited, p_rejected, p_total_valid, v_votes)), ', ')
             from unnest(v_changed) f))));
    end if;
  end if;

  insert into public.result_submissions (tenant_id, election_id, volunteer_id, pu_code, version, source,
    registered, accredited, rejected, total_valid, votes, check_issues, sheet_photo_path, client_id, device_version)
  values (v.tenant_id, v_election, v.id, p_pu, v_version, p_source,
    p_registered, p_accredited, p_rejected, p_total_valid, v_votes, v_issues, p_photo, p_client_id, p_version)
  returning id into v_id;

  -- The rest (comparing with IReV, a case when it changed) runs in the worker a moment later: the agent gets "saved" now
  insert into public.result_jobs (submission_id) values (v_id) on conflict do nothing;
  return jsonb_build_object('submission_id', v_id, 'version', v_version, 'issues', v_issues, 'duplicate', false,
    'changed', coalesce(cardinality(v_changed), 0) > 0);
end $$;


-- The follow-up for one saved result (run by the worker): compare with IReV and the sheet photo, open a case when it
-- changed after it was sent, and tell the agent what happened (a push with a short summary)
create or replace function app.process_result_job(p_submission uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  r public.result_submissions;
  v_status text;
  v_changed jsonb;
  v_problems text[];
  v_review boolean;
  v_outcome text;
  v_latest int;
begin
  select * into r from public.result_submissions where id = p_submission;
  if not found then delete from public.result_jobs where submission_id = p_submission; return null; end if;
  select max(version) into v_latest from public.result_submissions where tenant_id = r.tenant_id and election_id = r.election_id and pu_code = r.pu_code;
  v_status := app.verify_unit(r.tenant_id, r.election_id, r.pu_code);
  select x into v_changed from jsonb_array_elements(r.check_issues) x where x->>'code' = 'changed' limit 1;
  if v_changed is not null then
    perform app.raise_alert(r.tenant_id, r.election_id, 'result_changed', r.pu_code, r.pu_code,
      jsonb_build_object('from_version', (v_changed->>'from_version')::int, 'to_version', r.version, 'fields', v_changed->'fields',
        'message', v_changed->>'message'),
      'result_changed:' || r.pu_code || ':' || r.version);
  end if;
  select array_agg(x->>'message') into v_problems from jsonb_array_elements(r.check_issues) x
   where x->>'code' in ('sum_mismatch', 'over_accredited', 'over_registered');
  v_review := coalesce(cardinality(v_problems), 0) > 0 or v_status = 'mismatch' or v_changed is not null;
  v_outcome := case
    when r.version < v_latest then format('Version %s was replaced by a newer one.', r.version)
    when coalesce(cardinality(v_problems), 0) > 0 then 'Needs a check: ' || array_to_string(v_problems, '. ') || '. The room will call you if it is wrong.'
    when v_status = 'mismatch' then 'Received, but it differs from the IReV sheet. The room will check it.'
    when v_changed is not null then 'Received. It differs from what you sent before; the room will check it.'
    when v_status = 'verified' then 'Received and checked: it matches the IReV sheet.'
    else 'Received and checked: the figures add up. Waiting for the IReV sheet to compare.' end
    || case when r.sheet_photo_path is null and r.version >= v_latest then ' Send the sheet photo when you have data.' else '' end;
  update public.result_submissions set processed_at = now(), review_needed = v_review, outcome = v_outcome where id = r.id;
  insert into public.outbox (tenant_id, channel, to_volunteer, template, data)
  values (r.tenant_id, 'push', r.volunteer_id, 'result_processed',
    jsonb_build_object('submission_id', r.id, 'pu', r.pu_code, 'version', r.version, 'outcome', v_outcome, 'review', v_review));
  delete from public.result_jobs where submission_id = p_submission;
  -- the agent's app updates at once if it is open (the push is for when it isn't)
  perform pg_notify('rumfa_changes', jsonb_build_object('t', 'result_processed', 'op', 'update', 'id', r.id, 'tenant_id', r.tenant_id,
    'volunteer_id', r.volunteer_id, 'pu_code', r.pu_code)::text);
  return jsonb_build_object('status', v_status, 'review', v_review, 'outcome', v_outcome);
end $$;

-- The next few waiting jobs (several workers may run: each takes different ones)
create or replace function public.svc_process_result_jobs(p_limit int default 50) returns int
language plpgsql security definer set search_path = public as $$
declare j record; n int := 0;
begin
  for j in select submission_id from public.result_jobs where attempts < 5 order by created_at limit p_limit for update skip locked loop
    begin
      perform app.process_result_job(j.submission_id);
      n := n + 1;
    exception when others then
      update public.result_jobs set attempts = attempts + 1, last_error = left(sqlerrm, 500) where submission_id = j.submission_id;
    end;
  end loop;
  return n;
end $$;
revoke all on function public.svc_process_result_jobs(int) from public, rumfa_api;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on function public.svc_process_result_jobs(int) from anon, authenticated;
  end if;
end $$;

-- Results saved before this change were checked when they came in (no message to their agents now)
update public.result_submissions set processed_at = submitted_at where processed_at is null;

-- 3. -------------------------------------------------------------------------------------------------------------
create table if not exists public.api_load (
  instance text primary key,
  snapshot jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.api_load enable row level security;
