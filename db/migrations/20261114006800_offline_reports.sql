-- Reports that went by SMS when there was no data, then again by the app when data came back.
--
-- Results: the agent's phone numbers each result it saves (version 1, 2 … after corrections), and that number
-- travels in the SMS (V2) and now in the app's copy too. So the server can tell:
--   - the same sheet by SMS and by app: one result (the app's copy adds the photo), as before;
--   - a newer correction: a new version, flagged with what changed since the last one;
--   - an older copy arriving late (the SMS of version 1 after the app's version 2): not used (it stays in the SMS
--     log), and the agent is told.
-- Live counts: the SMS (L1) carries the phone's count number; the newest count wins whichever way it came, and
-- the room can see a count came by SMS.

-- A result that changed after it was first sent: the room checks it (a case on the legal desk, like the arithmetic check)
insert into public.incident_categories (code, sms, label, severity, queue_kind, related, is_alert)
values ('result_changed', null, 'Result changed after it was sent', 'medium', 'legal', '{}', true)
on conflict (code) do nothing;

alter table public.live_counts add column if not exists source text not null default 'app' check (source in ('app', 'sms'));

alter table public.result_submissions add column if not exists device_version int;   -- the phone's own number for this sheet
create index if not exists result_submissions_unit on public.result_submissions (tenant_id, election_id, pu_code, version desc);

-- (the latest ingest_result, from field_chain: agents and the coordinators above them, plus the version handling)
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

  perform app.verify_unit(v.tenant_id, v_election, p_pu);
  if coalesce(cardinality(v_changed), 0) > 0 then
    perform app.raise_alert(v.tenant_id, v_election, 'result_changed', p_pu, p_pu,
      jsonb_build_object('from_version', v_prev.version, 'to_version', v_version, 'fields', to_jsonb(v_changed),
        'message', (select x->>'message' from jsonb_array_elements(v_issues) x where x->>'code' = 'changed' limit 1)),
      'result_changed:' || p_pu || ':' || v_version);
  end if;
  return jsonb_build_object('submission_id', v_id, 'version', v_version, 'issues', v_issues, 'duplicate', false,
    'changed', coalesce(cardinality(v_changed), 0) > 0);
end $$;

-- "APC 83 → 85", "Total valid 265 → 267"
create or replace function app.figure_change(p_field text, a jsonb, b jsonb) returns text
language sql immutable as $$
  select case
    when p_field like 'votes.%' then format('%s %s → %s', substr(p_field, 7),
      coalesce(a->'votes'->>substr(p_field, 7), '0'), coalesce(b->'votes'->>substr(p_field, 7), '0'))
    else format('%s %s → %s', case p_field when 'totalValid' then 'Total valid' when 'rejected' then 'Rejected'
                                            when 'accredited' then 'Accredited' when 'registered' then 'Registered' else p_field end,
      coalesce(a->>p_field, '?'), coalesce(b->>p_field, '?')) end
$$;

-- The app now says which of the phone's versions it is sending
drop function if exists public.submit_result(text, int, int, int, int, jsonb, text, uuid);
create or replace function public.submit_result(
  p_pu text, p_registered int, p_accredited int, p_rejected int, p_total_valid int,
  p_votes jsonb, p_photo text default null, p_client_id uuid default null, p_version int default null)
returns jsonb language sql security definer set search_path = public as $$
  select app.ingest_result(app.my_id(), p_pu, p_registered, p_accredited, p_rejected, p_total_valid, p_votes, p_photo, 'app', p_client_id, p_version)
$$;
grant execute on function public.submit_result(text, int, int, int, int, jsonb, text, uuid, int) to rumfa_api;

drop function if exists public.svc_ingest_result(uuid, text, int, int, int, int, jsonb, text, uuid);
create or replace function public.svc_ingest_result(p_volunteer uuid, p_pu text, p_registered int, p_accredited int,
  p_rejected int, p_total_valid int, p_votes jsonb, p_source text, p_client_id uuid default null, p_version int default null)
returns jsonb language sql security definer set search_path = public as $$
  select app.ingest_result(p_volunteer, p_pu, p_registered, p_accredited, p_rejected, p_total_valid, p_votes, null, p_source, p_client_id, p_version)
$$;
-- (server-only, like the other svc_ functions)
revoke all on function public.svc_ingest_result(uuid, text, int, int, int, int, jsonb, text, uuid, int) from public, rumfa_api;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on function public.svc_ingest_result(uuid, text, int, int, int, int, jsonb, text, uuid, int) from anon, authenticated;
  end if;
end $$;
