-- Our final result per polling unit, kept apart from every record that leads to it.
--
--   * live count (live_counts): tapped while ballots are sorted; unofficial, leads the way
--   * agent's input (result_submissions): the official count the agent types in from the EC8A; every version kept
--   * sheet reading (ocr_extractions, agent_photo): what our OCR/AI reads on the agent's EC8A photo; only there to
--     find differences quickly
--   * our final (final_results, new): the agent's input, unless the room (or the agent) decided otherwise when the
--     sheet reading differed; every change kept in final_result_history
--   * IReV (irev_sheet_results): INEC's sheet, compared with our final; a difference means it was altered
--
-- When the sheet reading differs from what the agent typed, that unit is marked "review needed" (verifications.review)
-- and stays so until someone decides which figures are right; that decision becomes our final.

-- ---- Our final ---------------------------------------------------------------------------------------------------
create table if not exists public.final_results (
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  election_id uuid not null references public.elections(id) on delete cascade,
  pu_code text not null references public.polling_units(code),
  registered int, accredited int, rejected int, total_valid int,
  votes jsonb not null default '{}',
  source text not null check (source in ('agent', 'review')),   -- the agent's input, or a decision after a review
  submission_id uuid references public.result_submissions(id) on delete set null,
  decided_by uuid references public.volunteers(id),
  choice text check (choice in ('agent', 'sheet', 'custom')),   -- for a review: which figures were kept
  note text,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, election_id, pu_code)
);
create table if not exists public.final_result_history (
  id bigserial primary key,
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  election_id uuid not null references public.elections(id) on delete cascade,
  pu_code text not null,
  figures jsonb not null,
  source text not null, submission_id uuid, decided_by uuid, choice text, note text,
  at timestamptz not null default now()
);
create index if not exists final_result_history_pu on public.final_result_history (tenant_id, election_id, pu_code, at desc);

alter table public.final_results enable row level security;
alter table public.final_result_history enable row level security;
drop policy if exists final_results_read on public.final_results;
create policy final_results_read on public.final_results for select to rumfa_api using (tenant_id = app.my_tenant());
drop policy if exists final_result_history_read on public.final_result_history;
create policy final_result_history_read on public.final_result_history for select to rumfa_api using (tenant_id = app.my_tenant());
-- written only through the functions below
revoke insert, update, delete on public.final_results, public.final_result_history from rumfa_api;

-- Sets our final for a unit and keeps the change in its history
create or replace function app.set_final(p_tenant uuid, p_election uuid, p_pu text, p_fig jsonb, p_source text,
                                         p_submission uuid, p_by uuid, p_choice text, p_note text) returns void
language plpgsql security definer set search_path = public as $$
begin
  insert into public.final_results as f (tenant_id, election_id, pu_code, registered, accredited, rejected, total_valid, votes,
                                         source, submission_id, decided_by, choice, note, updated_at)
  values (p_tenant, p_election, p_pu, (p_fig->>'registered')::int, (p_fig->>'accredited')::int, (p_fig->>'rejected')::int,
          (p_fig->>'totalValid')::int, coalesce(p_fig->'votes', '{}'), p_source, p_submission, p_by, p_choice, p_note, now())
  on conflict (tenant_id, election_id, pu_code) do update set
    registered = excluded.registered, accredited = excluded.accredited, rejected = excluded.rejected, total_valid = excluded.total_valid,
    votes = excluded.votes, source = excluded.source, submission_id = excluded.submission_id, decided_by = excluded.decided_by,
    choice = excluded.choice, note = excluded.note, updated_at = now();
  insert into public.final_result_history (tenant_id, election_id, pu_code, figures, source, submission_id, decided_by, choice, note)
  values (p_tenant, p_election, p_pu, p_fig, p_source, p_submission, p_by, p_choice, p_note);
end $$;

-- The agent's input becomes our final: a new version always (it is the newest word from the unit); the same version
-- changing (a photo arriving later, figures corrected in place) only while our final still is that input
create or replace function app.tg_final_from_agent() returns trigger
language plpgsql security definer set search_path = public as $$
declare f public.final_results;
begin
  if exists (select 1 from public.result_submissions x where x.tenant_id = new.tenant_id and x.election_id = new.election_id
               and x.pu_code = new.pu_code and x.version > new.version) then return null; end if;
  select * into f from public.final_results where tenant_id = new.tenant_id and election_id = new.election_id and pu_code = new.pu_code;
  if tg_op = 'UPDATE' and (f.source is distinct from 'agent' or f.submission_id is distinct from new.id) then return null; end if;
  if tg_op = 'UPDATE' and old.registered = new.registered and old.accredited = new.accredited and old.rejected = new.rejected
     and old.total_valid = new.total_valid and old.votes = new.votes then return null; end if;
  perform app.set_final(new.tenant_id, new.election_id, new.pu_code,
    app.figures_json(new.registered, new.accredited, new.rejected, new.total_valid, new.votes), 'agent', new.id, new.volunteer_id, null, null);
  return null;
end $$;
drop trigger if exists result_submissions_final on public.result_submissions;
create trigger result_submissions_final after insert or update on public.result_submissions
  for each row execute function app.tg_final_from_agent();

-- Units already in: their latest agent input is our final
insert into public.final_results (tenant_id, election_id, pu_code, registered, accredited, rejected, total_valid, votes, source, submission_id, decided_by, updated_at)
select distinct on (s.tenant_id, s.election_id, s.pu_code)
       s.tenant_id, s.election_id, s.pu_code, s.registered, s.accredited, s.rejected, s.total_valid, s.votes, 'agent', s.id, s.volunteer_id, s.submitted_at
  from public.result_submissions s
 order by s.tenant_id, s.election_id, s.pu_code, s.version desc
on conflict do nothing;

-- ---- Review: the sheet reading differs from what the agent typed --------------------------------------------------
alter table public.verifications add column if not exists ocr_diff text[] not null default '{}';
alter table public.verifications add column if not exists review text check (review in ('needed', 'resolved'));
alter table public.verifications add column if not exists review_since timestamptz;
create index if not exists verifications_review on public.verifications (tenant_id, election_id) where review = 'needed';

-- The check for one unit, now with our final:
--   sheet reading vs the agent's input it was read from → review needed when they differ (until decided)
--   IReV vs our final → verified / mismatch (altered), as before
create or replace function app.verify_unit(p_tenant uuid, p_election uuid, p_pu text) returns text
language plpgsql security definer set search_path = public as $$
declare
  s public.result_submissions;
  f public.final_results;
  a jsonb; o jsonb; fin jsonb; i jsonb;
  o_at timestamptz;
  ir public.irev_sheet_results;
  av public.irev_availability;
  v_status text;
  v_diff text[] := '{}';
  v_ocr_diff text[] := '{}';
  v_review text;
  v_prev text;
  v_agree int := 0;
  v_since timestamptz;
begin
  select * into s from public.result_submissions
   where tenant_id = p_tenant and election_id = p_election and pu_code = p_pu order by version desc limit 1;
  if found then a := app.figures_json(s.registered, s.accredited, s.rejected, s.total_valid, s.votes); end if;

  -- the newest reading of the agent's EC8A photo (clear enough to compare). The photo may have come with an earlier
  -- version: a corrected input is still checked against the same sheet.
  select x.figures, x.created_at into o, o_at from public.ocr_extractions x
   where x.tenant_id = p_tenant and x.election_id = p_election and x.pu_code = p_pu and x.source = 'agent_photo' and x.min_confidence >= 0.85
   order by x.created_at desc limit 1;

  select * into f from public.final_results where tenant_id = p_tenant and election_id = p_election and pu_code = p_pu;
  if found then fin := app.figures_json(f.registered, f.accredited, f.rejected, f.total_valid, f.votes); else fin := a; end if;

  select * into ir from public.irev_sheet_results
   where election_id = p_election and pu_code = p_pu and ocr_status in ('confirmed','read')
     and (ocr_status = 'confirmed' or min_confidence >= 0.85)
   order by sheet_version desc limit 1;
  if found then i := app.figures_json(ir.registered, ir.accredited, ir.rejected, ir.total_valid, ir.votes); end if;

  -- review: the sheet says something else than the agent typed, and nobody has decided since
  if a is not null and o is not null then
    v_ocr_diff := app.figures_diff(a, o);
    if cardinality(v_ocr_diff) > 0 then
      v_review := case when f.source = 'review' and f.updated_at >= o_at then 'resolved' else 'needed' end;
    end if;
  end if;
  select x.review into v_prev from public.verifications x where x.tenant_id = p_tenant and x.election_id = p_election and x.pu_code = p_pu;
  select case when v_review = 'needed' then coalesce(x.review_since, now()) end into v_since
    from (select 1) one left join public.verifications x on x.tenant_id = p_tenant and x.election_id = p_election and x.pu_code = p_pu and x.review = 'needed';

  if fin is null and i is null then
    v_status := 'pending';
  elsif fin is not null and i is not null then
    v_diff := app.figures_diff(fin, i);
    v_agree := case when cardinality(v_diff) = 0 then 2 else 1 end
             + case when o is not null and cardinality(v_ocr_diff) = 0 then 1 else 0 end;
    v_status := case when cardinality(v_diff) = 0 then 'verified' else 'mismatch' end;
  elsif fin is not null then
    v_status := 'agent_only';
    v_agree := case when o is not null and cardinality(v_ocr_diff) = 0 then 2 else 1 end;
  else
    v_status := 'irev_only'; v_agree := 1;
  end if;

  insert into public.verifications (tenant_id, election_id, pu_code, status, agent_figures, agent_ocr_figures, irev_figures, sources_agreeing, diff,
                                    ocr_diff, review, review_since, updated_at)
  values (p_tenant, p_election, p_pu, v_status, fin, o, i, v_agree, v_diff, v_ocr_diff, v_review, v_since, now())
  on conflict (tenant_id, election_id, pu_code) do update set
    status = excluded.status, agent_figures = excluded.agent_figures, agent_ocr_figures = excluded.agent_ocr_figures,
    irev_figures = excluded.irev_figures, sources_agreeing = excluded.sources_agreeing, diff = excluded.diff,
    ocr_diff = excluded.ocr_diff, review = excluded.review, review_since = excluded.review_since, updated_at = now();
  -- The agent hears about it: a push when it is newly flagged; their open app updates whenever the review changes
  if s.volunteer_id is not null and v_review is distinct from v_prev then
    if v_review = 'needed' then
      insert into public.outbox (tenant_id, channel, to_volunteer, template, data)
      values (p_tenant, 'push', s.volunteer_id, 'result_review', jsonb_build_object('pu', p_pu, 'diff', v_ocr_diff));
    end if;
    perform pg_notify('rumfa_changes', jsonb_build_object('t', 'result_processed', 'op', 'update', 'id', s.id, 'tenant_id', p_tenant,
      'volunteer_id', s.volunteer_id, 'pu_code', p_pu)::text);
  end if;
  if v_status = 'pending' then return v_status; end if;

  if s.id is not null then
    update public.result_submissions set status = case
      when v_review = 'needed' then 'flagged'
      when v_status = 'verified' or v_agree >= 2 then 'verified'
      when v_status = 'mismatch' or jsonb_array_length(s.check_issues) > 0 then 'flagged'
      else 'synced' end
     where id = s.id;
  end if;

  if v_status = 'mismatch' then
    perform app.raise_alert(p_tenant, p_election, 'irev_mismatch', p_pu, p_pu,
      jsonb_build_object('diff', v_diff, 'agent', fin, 'irev', i, 'agent_photo', s.sheet_photo_path, 'irev_image', null),
      'irev_mismatch:' || p_pu || ':' || coalesce(s.version, 0) || ':' || ir.sheet_version || ':' || md5(fin::text));
  end if;
  if s.id is not null and jsonb_array_length(s.check_issues) > 0 then
    perform app.raise_alert(p_tenant, p_election, 'arithmetic_fail', p_pu, p_pu,
      jsonb_build_object('source', 'agent', 'issues', s.check_issues), 'arith_agent:' || s.id);
  end if;
  if ir.pu_code is not null and ir.sheet_pu_code is not null and ir.sheet_pu_code <> p_pu then
    perform app.raise_alert(p_tenant, p_election, 'wrong_unit_sheet', p_pu, p_pu,
      jsonb_build_object('sheet_pu_code', ir.sheet_pu_code), 'wrong_unit:' || p_pu || ':' || ir.sheet_version);
  end if;
  select * into av from public.irev_availability where election_id = p_election and pu_code = p_pu;
  if av.replaced_count > 0 and s.id is not null and av.irev_updated_at > s.submitted_at then
    perform app.raise_alert(p_tenant, p_election, 'sheet_replaced', p_pu, p_pu,
      jsonb_build_object('replaced_count', av.replaced_count, 'irev_updated_at', av.irev_updated_at), 'replaced:' || p_pu || ':' || av.replaced_count);
  end if;
  return v_status;
end $$;

-- ---- Deciding a review --------------------------------------------------------------------------------------------
-- The room (or the agent at that unit) says which figures are right: the agent's, the sheet reading's, or figures they
-- type. That becomes our final; the agent's input and the sheet reading stay as they were.
create or replace function public.resolve_result(p_election uuid, p_pu text, p_choice text, p_figures jsonb default null, p_note text default null)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  me public.volunteers := app.me();
  s public.result_submissions;
  o jsonb;
  fig jsonb;
begin
  if me.id is null then raise exception 'Not allowed'; end if;
  if not (me.role in ('supervisor', 'analyst', 'admin', 'operator', 'legal') and app.in_my_area(p_pu))
     and not (me.role in ('agent', 'coordinator') and (me.area_code = p_pu or p_pu like me.area_code || '-%')) then
    raise exception 'Not allowed';
  end if;
  if p_choice not in ('agent', 'sheet', 'custom') then raise exception 'Choose agent, sheet or custom'; end if;
  select * into s from public.result_submissions
   where tenant_id = me.tenant_id and election_id = p_election and pu_code = p_pu order by version desc limit 1;
  if not found then raise exception 'No result from this unit yet'; end if;
  select x.figures into o from public.ocr_extractions x
   where x.tenant_id = me.tenant_id and x.election_id = p_election and x.pu_code = p_pu and x.source = 'agent_photo'
   order by x.created_at desc limit 1;
  fig := case p_choice
    when 'agent' then app.figures_json(s.registered, s.accredited, s.rejected, s.total_valid, s.votes)
    when 'sheet' then o
    else p_figures end;
  if fig is null then raise exception 'There is no sheet reading for this unit'; end if;
  if p_choice = 'custom' and (jsonb_typeof(fig->'votes') is distinct from 'object'
      or exists (select 1 from jsonb_each(fig->'votes') e where jsonb_typeof(e.value) <> 'number' or (e.value)::text::numeric < 0)) then
    raise exception 'Give votes per party as numbers';
  end if;
  perform app.set_final(me.tenant_id, p_election, p_pu, fig, 'review', s.id, me.id, p_choice, nullif(trim(p_note), ''));
  perform app.verify_unit(me.tenant_id, p_election, p_pu);
  return fig;
end $$;
grant execute on function public.resolve_result(uuid, text, text, jsonb, text) to rumfa_api;
