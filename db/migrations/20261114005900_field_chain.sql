-- Who a coordinator may add, and what coordinators may do with issues in their own area.
--
-- Adding people (one level down the chain, plus volunteers):
--   ward coordinator  → agents and volunteers at units in the ward
--   LGA coordinator   → ward coordinators and agents in the LGA, and volunteers
--   state coordinator → LGA coordinators in the state, and volunteers
--   any coordinator   → one deputy for themselves (same level and area, deputy_of = them)
--   supervisors       → volunteers at units in their area
-- Admins add anyone, as before.

create or replace function app.may_add_person(p_role text, p_level text, p_area text, p_deputy_of uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select case
    when app.is_admin() then true
    when (app.me()).id is null then false
    -- a deputy for myself: same level and area as me
    when p_deputy_of is not null then
      app.my_role() = 'coordinator' and p_deputy_of = (app.me()).id and p_role = 'coordinator'
      and p_level = (app.me()).level and p_area = (app.me()).area_code
    when app.my_role() = 'supervisor' then p_role = 'volunteer' and p_level = 'pu' and app.in_my_area(p_area)
    when app.my_role() <> 'coordinator' then false
    when p_area = (app.me()).area_code or not app.in_my_area(p_area) then false
    when p_role = 'volunteer' then p_level = 'pu'
    when p_role = 'agent' then (app.me()).level in ('ward', 'lga') and p_level = 'pu'
    when p_role = 'coordinator' then
      ((app.me()).level = 'state' and p_level = 'lga') or ((app.me()).level = 'lga' and p_level = 'ward')
    else false
  end
$$;

drop policy if exists volunteers_insert on public.volunteers;
create policy volunteers_insert on public.volunteers for insert to rumfa_api with check (
  tenant_id = app.my_tenant() and app.may_add_person(role, level, area_code, deputy_of)
);

-- Coordinators: a note on an issue in their area (also the answer to a question from the room)
create or replace function app.case_for_coordinator(p_case uuid) returns public.cases
language plpgsql security definer set search_path = public as $$
declare c public.cases;
begin
  select * into c from public.cases where id = p_case for update;
  if not found or c.tenant_id <> app.my_tenant() then raise exception 'Not allowed'; end if;
  if not (app.is_room_staff() or (app.my_role() = 'coordinator' and app.in_my_area(c.area_code))) then
    raise exception 'That issue is outside your area';
  end if;
  return c;
end $$;

create or replace function public.field_case_note(p_case uuid, p_body text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform app.case_for_coordinator(p_case);
  perform app.case_event(p_case, 'note', p_body, jsonb_build_object('from_field', true));
end $$;

-- Coordinators: send an issue up to the client's top room. "Serious" also raises it to critical, for a case
-- with enough evidence to act on (legal, security).
create or replace function public.field_escalate_case(p_case uuid, p_reason text, p_serious boolean default false) returns void
language plpgsql security definer set search_path = public as $$
declare
  c public.cases := app.case_for_coordinator(p_case);
  v_top uuid := app.top_queue(c.tenant_id, c.area_code);
begin
  if c.status in ('resolved', 'closed', 'merged') then raise exception 'This issue is already closed'; end if;
  update public.cases set status = 'escalated', escalation_level = escalation_level + 1,
         queue_id = coalesce(v_top, queue_id), assigned_to = null,
         severity = case when p_serious then 'critical' else severity end,
         due_at = case when p_serious and severity <> 'critical'
                       then coalesce(acknowledged_at, created_at) + make_interval(mins => app.sla_minutes(c.tenant_id, 'critical', 'resolve'))
                       else due_at end
   where id = p_case;
  perform app.case_event(p_case, 'escalated', p_reason,
    jsonb_build_object('to_queue', coalesce(v_top, c.queue_id), 'moved', v_top is distinct from c.queue_id, 'from_field', true, 'serious', p_serious));
  if p_serious and c.severity <> 'critical' then
    perform app.case_event(p_case, 'severity_changed', p_reason, jsonb_build_object('from', c.severity, 'to', 'critical', 'from_field', true));
  end if;
  perform app.alert_supervisors(coalesce(v_top, c.queue_id), c.tenant_id, 'case_escalated', jsonb_build_object('case_id', c.id, 'title', c.title));
end $$;

-- Results: a coordinator may enter the result of a unit in their area (no agent there, or the agent can't reach the app),
-- with or without the sheet photo; and confirm an agent's result after looking at the figures and the photo.
alter table public.result_submissions add column if not exists confirmed_by uuid references public.volunteers(id),
  add column if not exists confirmed_at timestamptz;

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
    update public.result_submissions set sheet_photo_path = coalesce(sheet_photo_path, p_photo), client_id = coalesce(client_id, p_client_id)
     where id = v_id;
    return jsonb_build_object('submission_id', v_id, 'duplicate', true);
  end if;

  select coalesce(max(version), 0) + 1 into v_version from public.result_submissions
   where tenant_id = v.tenant_id and election_id = v_election and pu_code = p_pu;
  v_issues := app.result_issues(p_registered, p_accredited, p_rejected, p_total_valid, v_votes);

  insert into public.result_submissions (tenant_id, election_id, volunteer_id, pu_code, version, source,
    registered, accredited, rejected, total_valid, votes, check_issues, sheet_photo_path, client_id)
  values (v.tenant_id, v_election, v.id, p_pu, v_version, p_source,
    p_registered, p_accredited, p_rejected, p_total_valid, v_votes, v_issues, p_photo, p_client_id)
  returning id into v_id;

  perform app.verify_unit(v.tenant_id, v_election, p_pu);
  return jsonb_build_object('submission_id', v_id, 'version', v_version, 'issues', v_issues, 'duplicate', false);
end $$;

create or replace function public.confirm_result(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare r public.result_submissions;
begin
  select * into r from public.result_submissions where id = p_id and tenant_id = app.my_tenant();
  if not found then raise exception 'Result not found'; end if;
  if not ((app.my_role() = 'coordinator' and app.in_my_area(r.pu_code)) or app.is_room_staff()) then raise exception 'That unit is outside your area'; end if;
  update public.result_submissions set confirmed_by = app.my_id(), confirmed_at = now() where id = p_id;
end $$;
