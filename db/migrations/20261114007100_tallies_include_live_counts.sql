-- The Results page's early estimate ("quick" tallies) now moves with every live count tap, not only once a unit
-- finishes: a unit's finished quick tally when there is one, else its running live count (still being sorted).
create or replace function public.live_tallies(p_election uuid, p_area text default 'NG')
returns table (stage text, party text, votes bigint, units int)
language sql stable security definer set search_path = public as $$
  with mine as (
    select app.my_tenant() as tid
     where app.my_role() in ('analyst','supervisor','admin','legal','operator')
  ),
  quick as (
    select distinct on (q.pu_code) q.pu_code, q.votes from public.quick_tallies q, mine
     where q.tenant_id = mine.tid and q.election_id = p_election and (p_area = 'NG' or q.pu_code like p_area || '-%')
     order by q.pu_code, q.at desc
  ),
  counting as (
    select l.pu_code, l.counts as votes from public.live_counts l, mine
     where l.tenant_id = mine.tid and l.election_id = p_election and (p_area = 'NG' or l.pu_code like p_area || '-%')
       and not exists (select 1 from quick where quick.pu_code = l.pu_code)
  ),
  agents as (select * from quick union all select * from counting)
  select 'quick', v.key, sum(v.value::int)::bigint, count(distinct a.pu_code)::int
    from agents a, jsonb_each_text(a.votes) v
   group by v.key
  union all
  select 'ec8a', party, sum(votes)::bigint, sum(units)::int from public.v_tally_ec8a
   where tenant_id = app.my_tenant() and election_id = p_election and (p_area = 'NG' or lga_code like p_area || '%')
     and app.my_role() in ('analyst','supervisor','admin','legal','operator')
   group by party
  union all
  select 'irev', t.party, sum(t.votes)::bigint, sum(t.units)::int from public.v_tally_irev t
   where t.election_id = p_election and (p_area = 'NG' or t.lga_code like p_area || '%')
     and app.my_role() in ('analyst','supervisor','admin','legal','operator')
     and exists (select 1 from public.tenant_coverage c where c.tenant_id = app.my_tenant()
                  and (c.level = 'national' or t.lga_code like c.area_code || '%'))
   group by t.party
$$;
