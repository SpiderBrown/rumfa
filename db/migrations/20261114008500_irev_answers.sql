-- The agent's answer when comparing IReV with their signed sheet: the same, a figure different, another unit's sheet,
-- or too unclear to tell. Each answer that is not "the same" opens a case for the desk that handles it.
-- ---------------------------------------------------------------------------
-- IReV compared by the agent: the same, different, another unit's sheet, or too unclear to tell
-- ---------------------------------------------------------------------------
insert into public.incident_categories (code, sms, label, severity, queue_kind, related, is_alert) values
  ('irev_unclear', null, 'IReV sheet too unclear for the agent to compare', 'medium', 'legal', '{}', true)
on conflict (code) do nothing;

alter table public.irev_unit_checks drop constraint if exists irev_unit_checks_status_check;
alter table public.irev_unit_checks add constraint irev_unit_checks_status_check check (status in ('asked', 'matches', 'differs', 'unclear'));
alter table public.irev_unit_checks add column if not exists answer_kind text check (answer_kind in ('same', 'different', 'wrong_unit', 'unclear'));

drop function if exists public.answer_irev_check(uuid, boolean, text);
create or replace function public.answer_irev_check(p_id uuid, p_matches boolean, p_note text default null, p_kind text default null) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  k public.irev_unit_checks;
  s public.result_submissions;
  a jsonb;
  v_case uuid;
  v_kind text := coalesce(p_kind, case when p_matches then 'same' else 'different' end);
begin
  select * into k from public.irev_unit_checks where id = p_id and volunteer_id = app.my_id() for update;
  if not found then raise exception 'Not found'; end if;
  if v_kind not in ('same', 'different', 'wrong_unit', 'unclear') then raise exception 'Unknown answer' using errcode = '22023'; end if;
  if v_kind = 'same' then
    update public.irev_unit_checks set status = 'matches', answer_kind = 'same', note = p_note, answered_at = now(), case_id = null where id = p_id;
    -- Their signed sheet stands for IReV's too: the unit is verified for their client
    select * into s from public.result_submissions where tenant_id = k.tenant_id and election_id = k.election_id and pu_code = k.pu_code
     order by version desc limit 1;
    if found then
      a := app.figures_json(s.registered, s.accredited, s.rejected, s.total_valid, s.votes);
      insert into public.verifications (tenant_id, election_id, pu_code, status, agent_figures, irev_figures, sources_agreeing, diff, updated_at)
      values (k.tenant_id, k.election_id, k.pu_code, 'verified', a, a, 2, '{}', now())
      on conflict (tenant_id, election_id, pu_code) do update set status = 'verified', agent_figures = excluded.agent_figures,
        irev_figures = excluded.irev_figures, sources_agreeing = greatest(verifications.sources_agreeing, 2), diff = '{}', updated_at = now();
      update public.result_submissions set status = 'verified' where id = s.id;
    end if;
    return null;
  end if;
  v_case := app.raise_alert(k.tenant_id, k.election_id,
    case v_kind when 'wrong_unit' then 'wrong_unit_sheet' when 'unclear' then 'irev_unclear' else 'irev_mismatch' end, k.pu_code, k.pu_code,
    jsonb_build_object('source', 'agent', 'note', p_note, 'reported_by', app.my_id(), 'answer', v_kind),
    'irev_agent:' || v_kind || ':' || k.pu_code || ':' || k.volunteer_id || ':' || extract(epoch from k.asked_at)::bigint);
  update public.irev_unit_checks set status = case when v_kind = 'unclear' then 'unclear' else 'differs' end, answer_kind = v_kind,
         note = p_note, answered_at = now(), case_id = v_case where id = p_id;
  return v_case;
end $$;
