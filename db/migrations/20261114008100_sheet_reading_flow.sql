-- Reading EC8A sheets as they arrive, and telling the agent what was found while they still hold the sheet.
--
--   Agent's photo: queued the moment it is saved (not every 30 s), read by the worker, then the agent is told:
--     matches · differs (side by side) · couldn't be read (take it again) · another unit's sheet.
--     A retaken photo replaces the first one and is read again.
--   IReV sheet: during a live election it is read first; then the unit's agents hear the answer
--     ("IReV matches your result" or "IReV differs: APC 22 → 27"), not a bare "go and check".
--   The room hears when IReV sheets are read (live), and the review page updates live.

-- ---- The queue of sheets waiting to be read ------------------------------------------------------------------------
create table if not exists public.sheet_reads (
  id bigint generated always as identity primary key,
  kind text not null check (kind in ('agent_photo', 'irev')),
  submission_id uuid references public.result_submissions(id) on delete cascade,
  election_id uuid not null references public.elections(id),
  pu_code text not null,
  attempts int not null default 0,
  not_before timestamptz not null default now(),   -- claimed: not again before this (a worker that died lets go)
  last_error text,
  created_at timestamptz not null default now()
);
create unique index if not exists sheet_reads_agent on public.sheet_reads (submission_id) where kind = 'agent_photo';
create unique index if not exists sheet_reads_irev on public.sheet_reads (election_id, pu_code) where kind = 'irev';
create index if not exists sheet_reads_due on public.sheet_reads (not_before);
alter table public.sheet_reads enable row level security;   -- the worker only (it runs as the owner)

-- The next sheets to read (several workers: each takes different ones). A claim lasts 3 minutes.
create or replace function public.svc_claim_sheet_reads(p_limit int default 4) returns setof public.sheet_reads
language sql security definer set search_path = public as $$
  update public.sheet_reads r set attempts = r.attempts + 1, not_before = now() + interval '3 minutes'
   where r.id in (select id from public.sheet_reads where not_before <= now() order by created_at limit p_limit for update skip locked)
  returning r.*;
$$;

-- ---- What the agent is told about their sheet photo -----------------------------------------------------------------
alter table public.result_submissions add column if not exists sheet_status text
  check (sheet_status in ('reading', 'matches', 'differs', 'unreadable', 'wrong_unit', 'not_read'));
alter table public.result_submissions add column if not exists sheet_note text;
alter table public.result_submissions add column if not exists sheet_read_at timestamptz;

insert into public.incident_categories (code, sms, label, severity, queue_kind, related, is_alert) values
  ('wrong_unit_agent_sheet', null, 'Agent''s sheet photo is from another unit', 'high', 'legal', '{}', true)
on conflict (code) do nothing;

/** Sheet reading is on for this client (Rumfa Console can switch it off: the typed figures are then the record) */
create or replace function app.sheet_reading_on(p_tenant uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select t.settings->'addons'->>'sheetReading' from public.tenants t where t.id = p_tenant), 'true') <> 'false';
$$;

-- A new or retaken photo: "reading" at once (the agent's app shows it), and in the queue
create or replace function app.sheet_photo_set() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.sheet_photo_path is not null and (tg_op = 'INSERT' or new.sheet_photo_path is distinct from old.sheet_photo_path)
     and app.sheet_reading_on(new.tenant_id) then
    new.sheet_status := 'reading'; new.sheet_note := null; new.sheet_read_at := null;
  end if;
  -- the photo is here: the earlier "send the photo" reminder no longer applies
  if new.sheet_photo_path is not null then new.outcome := replace(new.outcome, ' Send the sheet photo when you have data.', ''); end if;
  return new;
end $$;
drop trigger if exists result_sheet_photo_set on public.result_submissions;
create trigger result_sheet_photo_set before insert or update of sheet_photo_path on public.result_submissions
  for each row execute function app.sheet_photo_set();

create or replace function app.sheet_photo_queue() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.sheet_status = 'reading' and new.sheet_photo_path is not null
     and (tg_op = 'INSERT' or new.sheet_photo_path is distinct from old.sheet_photo_path) then
    insert into public.sheet_reads (kind, submission_id, election_id, pu_code) values ('agent_photo', new.id, new.election_id, new.pu_code)
    on conflict (submission_id) where kind = 'agent_photo' do update set attempts = 0, not_before = now(), last_error = null;
    perform pg_notify('rumfa_changes', jsonb_build_object('t', 'result_processed', 'op', 'update', 'id', new.id, 'tenant_id', new.tenant_id,
      'volunteer_id', new.volunteer_id, 'pu_code', new.pu_code)::text);
  end if;
  return null;
end $$;
drop trigger if exists result_sheet_photo_queue on public.result_submissions;
create trigger result_sheet_photo_queue after insert or update of sheet_photo_path on public.result_submissions
  for each row execute function app.sheet_photo_queue();

-- After the worker has read an agent's photo (its reading is in ocr_extractions): what does it say, and tell the agent.
-- p_complete: every figure was read (false: blurred, dark, cut off, or not an EC8A).
create or replace function public.svc_sheet_read_done(p_submission uuid, p_extraction uuid, p_complete boolean) returns text
language plpgsql security definer set search_path = public as $$
declare
  s public.result_submissions;
  l public.result_submissions;
  x public.ocr_extractions;
  a jsonb;
  v_diff text[];
  v_status text;
  v_note text;
begin
  select * into s from public.result_submissions where id = p_submission;
  select * into x from public.ocr_extractions where id = p_extraction;
  if s.id is null or x.id is null then return null; end if;
  -- compared with the unit's latest figures (the photo may have come with an earlier version)
  select * into l from public.result_submissions where tenant_id = s.tenant_id and election_id = s.election_id and pu_code = s.pu_code
   order by version desc limit 1;
  a := app.figures_json(l.registered, l.accredited, l.rejected, l.total_valid, l.votes);

  if x.sheet_pu_code is not null and x.sheet_pu_code <> s.pu_code then
    v_status := 'wrong_unit';
    v_note := format('This photo shows the sheet of unit %s, not yours (%s). Take a photo of your own unit''s signed sheet.', x.sheet_pu_code, s.pu_code);
    perform app.raise_alert(s.tenant_id, s.election_id, 'wrong_unit_agent_sheet', s.pu_code, s.pu_code,
      jsonb_build_object('source', 'agent_photo', 'sheet_pu_code', x.sheet_pu_code, 'submission_id', s.id), 'wrong_unit_agent:' || s.id || ':' || x.id);
  elsif not p_complete then
    v_status := 'unreadable';
    v_note := 'Your sheet photo could not be read clearly. Please take it again: the whole sheet, flat, in good light, not blurred.';
  else
    v_diff := app.figures_diff(a, x.figures);
    if cardinality(v_diff) = 0 then
      v_status := 'matches';
      v_note := 'Sheet read: it matches the figures you sent.';
    else
      v_status := 'differs';
      v_note := 'The sheet photo seems to show different figures (you sent → sheet shows): '
        || (select string_agg(app.figure_change(f, a, x.figures), ', ') from unnest(v_diff) f)
        || '. Look at the signed sheet and say which is right.';
    end if;
  end if;

  update public.result_submissions set sheet_status = v_status, sheet_note = v_note, sheet_read_at = now() where id = s.id;
  perform app.verify_unit(s.tenant_id, s.election_id, s.pu_code);
  -- One message for this reading: ours (with the figures) replaces verify_unit's general "check your result"
  delete from public.outbox where to_volunteer = s.volunteer_id and template = 'result_review' and status = 'queued' and created_at = now();
  insert into public.outbox (tenant_id, channel, to_volunteer, template, data)
  values (s.tenant_id, 'push', s.volunteer_id, 'sheet_read',
    jsonb_build_object('submission_id', s.id, 'pu', s.pu_code, 'status', v_status, 'note', v_note, 'diff', coalesce(v_diff, '{}')));
  perform pg_notify('rumfa_changes', jsonb_build_object('t', 'result_processed', 'op', 'update', 'id', s.id, 'tenant_id', s.tenant_id,
    'volunteer_id', s.volunteer_id, 'pu_code', s.pu_code)::text);
  return v_status;
end $$;

-- The photo couldn't be read at all after several tries (the service is down, the file is broken): the room looks at it
create or replace function public.svc_sheet_read_gave_up(p_submission uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  update public.result_submissions set sheet_status = 'not_read', sheet_read_at = now(),
         sheet_note = 'Your sheet photo is saved. It could not be read automatically; the situation room will look at it.'
   where id = p_submission and sheet_status = 'reading';
end $$;

-- ---- Retaken photos replace the first one --------------------------------------------------------------------------
-- As in election_day_load, but a photo sent for the same figures now replaces the one before (a retake), instead of
-- being ignored. The newer reading is the one compared (verify_unit takes the newest).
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
      if p_photo is not null then update public.result_submissions set sheet_photo_path = p_photo where id = v_id; end if;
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

  -- Same figures already received by another channel (SMS vs app), or the sheet photo that follows them: merge,
  -- don't add a version. A new photo replaces the one before (the agent retook it).
  select id into v_id from public.result_submissions
   where tenant_id = v.tenant_id and election_id = v_election and pu_code = p_pu
     and registered = p_registered and accredited = p_accredited and rejected = p_rejected
     and total_valid = p_total_valid and votes = v_votes
   order by version desc limit 1;
  if v_id is not null then
    update public.result_submissions set sheet_photo_path = coalesce(p_photo, sheet_photo_path), client_id = coalesce(client_id, p_client_id),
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

-- ---- IReV: read first, then tell the agents what it says ------------------------------------------------------------
alter table public.irev_unit_checks add column if not exists auto boolean not null default false;   -- matched by reading, no answer needed
alter table public.irev_unit_checks add column if not exists diff text[];                           -- what the reading found different

-- Read IReV sheets as they appear: during a live election (or while a live watch runs for it), for clients that read sheets
create or replace function app.irev_read_wanted(p_election uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.elections e where e.id = p_election and e.status in ('live', 'collation')
                    and exists (select 1 from public.tenant_elections te where te.election_id = e.id and app.sheet_reading_on(te.tenant_id)))
      or exists (select 1 from public.irev_fetch_jobs j where j.election_id = p_election and j.job_type = 'live' and j.status in ('queued', 'running')
                    and (j.tenant_id is null or app.sheet_reading_on(j.tenant_id)));
$$;

-- Ask (or tell) every agent of the unit, for every client. With a reading of the current sheet: "matches" is settled at
-- once (no answer needed); "differs" asks with the figures side by side. Without one: the plain ask, as before.
create or replace function app.ask_irev_agents(p_election uuid, p_pu text, p_replaced boolean) returns int
language plpgsql security definer set search_path = public as $$
declare
  r record;
  av public.irev_availability;
  vf public.verifications;
  v_read boolean;
  v_outcome text;
  v_changes text;
  n int := 0;
begin
  select * into av from public.irev_availability where election_id = p_election and pu_code = p_pu;
  v_read := av.ocr_status in ('read', 'confirmed');
  for r in
    select v.id, v.tenant_id from public.volunteers v
      join public.tenant_elections te on te.tenant_id = v.tenant_id and te.election_id = p_election
     where v.role = 'agent' and v.status = 'active' and v.area_code = p_pu
  loop
    vf := null; v_outcome := null; v_changes := null;
    if v_read then
      select * into vf from public.verifications where tenant_id = r.tenant_id and election_id = p_election and pu_code = p_pu and irev_figures is not null;
      v_outcome := case vf.status when 'verified' then 'matches' when 'mismatch' then 'differs' end;
      if v_outcome = 'differs' then
        v_changes := (select string_agg(app.figure_change(f, vf.agent_figures, vf.irev_figures), ', ') from unnest(vf.diff) f);
      end if;
    end if;
    insert into public.irev_unit_checks (tenant_id, election_id, pu_code, volunteer_id, status, auto, diff, note, answered_at)
    values (r.tenant_id, p_election, p_pu, r.id, case when v_outcome = 'matches' then 'matches' else 'asked' end, coalesce(v_outcome = 'matches', false),
            case when v_outcome = 'differs' then vf.diff end,
            case when v_outcome = 'matches' then 'Read by Rumfa: matches your result' end,
            case when v_outcome = 'matches' then now() end)
    on conflict (tenant_id, election_id, pu_code, volunteer_id) do update
      set status = excluded.status, auto = excluded.auto, diff = excluded.diff, note = excluded.note, case_id = null,
          asked_at = now(), answered_at = excluded.answered_at;
    insert into public.outbox (tenant_id, channel, to_volunteer, template, data)
    values (r.tenant_id, 'push', r.id, 'irev_check', jsonb_build_object('pu', p_pu, 'election_id', p_election, 'replaced', p_replaced,
            'outcome', v_outcome, 'changes', v_changes));
    n := n + 1;
  end loop;
  return n;
end $$;

-- When IReV publishes (or replaces) a unit's sheet: read it first when reading is on, otherwise ask the agents now
create or replace function app.ask_irev_checks() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status not in ('on_irev','downloaded','replaced') then return new; end if;
  if tg_op = 'UPDATE' and old.status in ('on_irev','downloaded','replaced')
     and old.irev_updated_at is not distinct from new.irev_updated_at and old.replaced_count is not distinct from new.replaced_count then
    return new;
  end if;
  if app.irev_read_wanted(new.election_id) then
    insert into public.sheet_reads (kind, election_id, pu_code) values ('irev', new.election_id, new.pu_code)
    on conflict (election_id, pu_code) where kind = 'irev' do update set attempts = 0, not_before = now(), last_error = null;
    return new;
  end if;
  perform app.ask_irev_agents(new.election_id, new.pu_code, new.status = 'replaced');
  return new;
end $$;

-- After the worker has read (or given up reading) an IReV sheet: the agents hear what it says, the room sees it live
create or replace function public.svc_irev_read_done(p_election uuid, p_pu text) returns int
language plpgsql security definer set search_path = public as $$
declare av public.irev_availability; t record;
begin
  select * into av from public.irev_availability where election_id = p_election and pu_code = p_pu;
  if not found then return 0; end if;
  for t in select te.tenant_id from public.tenant_elections te where te.election_id = p_election loop
    perform pg_notify('rumfa_changes', jsonb_build_object('t', 'irev_read', 'op', 'update', 'tenant_id', t.tenant_id,
      'election_id', p_election, 'pu_code', p_pu, 'status', av.ocr_status)::text);
  end loop;
  return app.ask_irev_agents(p_election, p_pu, av.status = 'replaced');
end $$;

-- The unit's agent (and coordinators above it) can see IReV's figures for their own unit, to compare with the sheet
-- they signed (before, only room staff could, so the agent's comparison never showed IReV's side)
drop policy if exists irev_res_own_unit on public.irev_sheet_results;
create policy irev_res_own_unit on public.irev_sheet_results for select to rumfa_api using (exists (
  select 1 from public.volunteers v where v.id = app.my_id() and v.status = 'active'
     and (v.area_code = irev_sheet_results.pu_code or (v.role = 'coordinator' and irev_sheet_results.pu_code like v.area_code || '-%'))));
