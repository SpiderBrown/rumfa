-- Ward live-count totals, kept once per statement instead of once per row. The API now writes the taps of a
-- fifth of a second in one statement (thousands of units); a per-row trigger cost about 1 ms a row there, mostly
-- updating the same ward rows again and again. Now each statement adds up its changes per ward and updates each
-- ward once. Same numbers as before (units started, finished, invalid, ballots, votes per party).

drop trigger if exists live_counts_ward_totals on public.live_counts;

-- Adds the change of a statement to its wards: rows as they are now (+1) minus as they were (-1)
create or replace function app.ward_live_apply(p_new jsonb, p_old jsonb) returns void
language sql security definer set search_path = public as $$
  with x as (
    select r.tenant_id, r.election_id, left(r.pu_code, 8) as ward, r.status, r.invalid, r.total, r.counts, 1 as sgn
      from jsonb_to_recordset(coalesce(p_new, '[]')) as r(tenant_id uuid, election_id uuid, pu_code text, status text, invalid int, total int, counts jsonb)
    union all
    select r.tenant_id, r.election_id, left(r.pu_code, 8), r.status, r.invalid, r.total, r.counts, -1
      from jsonb_to_recordset(coalesce(p_old, '[]')) as r(tenant_id uuid, election_id uuid, pu_code text, status text, invalid int, total int, counts jsonb)
  ),
  a as (
    select tenant_id, election_id, ward, sum(sgn)::int as units, sum((status = 'done')::int * sgn)::int as done,
           sum(coalesce(invalid, 0) * sgn)::int as invalid, sum(coalesce(total, 0) * sgn)::int as ballots
      from x group by 1, 2, 3
  ),
  v as (
    select tenant_id, election_id, ward, jsonb_object_agg(party, n) as votes from (
      select x.tenant_id, x.election_id, x.ward, e.key as party, sum(e.value::int * x.sgn)::int as n
        from x, jsonb_each_text(coalesce(x.counts, '{}')) e group by 1, 2, 3, 4
    ) y where n <> 0 group by 1, 2, 3
  )
  insert into public.ward_live_totals as w (tenant_id, election_id, ward_code, units, done, invalid, ballots, votes, updated_at)
  select a.tenant_id, a.election_id, a.ward, a.units, a.done, a.invalid, a.ballots, coalesce(v.votes, '{}'), now()
    from a left join v using (tenant_id, election_id, ward)
   order by a.tenant_id, a.election_id, a.ward          -- the same order everywhere: writers never block each other in a circle
  on conflict (tenant_id, election_id, ward_code) do update set
    units = w.units + excluded.units, done = w.done + excluded.done, invalid = w.invalid + excluded.invalid,
    ballots = w.ballots + excluded.ballots, votes = app.votes_add(w.votes, excluded.votes, 1), updated_at = now()
$$;

-- One trigger per event (a statement's changed rows only exist for its own event)
create or replace function app.tg_ward_live_ins() returns trigger language plpgsql security definer set search_path = public as $$
begin perform app.ward_live_apply((select jsonb_agg(n) from new_rows n), null); return null; end $$;
create or replace function app.tg_ward_live_upd() returns trigger language plpgsql security definer set search_path = public as $$
begin perform app.ward_live_apply((select jsonb_agg(n) from new_rows n), (select jsonb_agg(o) from old_rows o)); return null; end $$;
create or replace function app.tg_ward_live_del() returns trigger language plpgsql security definer set search_path = public as $$
begin perform app.ward_live_apply(null, (select jsonb_agg(o) from old_rows o)); return null; end $$;

drop trigger if exists live_counts_ward_totals_ins on public.live_counts;
drop trigger if exists live_counts_ward_totals_upd on public.live_counts;
drop trigger if exists live_counts_ward_totals_del on public.live_counts;
create trigger live_counts_ward_totals_ins after insert on public.live_counts
  referencing new table as new_rows for each statement execute function app.tg_ward_live_ins();
create trigger live_counts_ward_totals_upd after update on public.live_counts
  referencing old table as old_rows new table as new_rows for each statement execute function app.tg_ward_live_upd();
create trigger live_counts_ward_totals_del after delete on public.live_counts
  referencing old table as old_rows for each statement execute function app.tg_ward_live_del();

-- Start again from what is there (the same as when the table was made)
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

-- Counting rewrites these rows every second or so: room in each page lets Postgres update a row in place (no index
-- changes, the counts are not indexed), and cleaning up old row versions starts sooner than its default.
alter table public.live_counts set (fillfactor = 70, autovacuum_vacuum_scale_factor = 0.02, autovacuum_analyze_scale_factor = 0.05);
alter table public.ward_live_totals set (fillfactor = 50, autovacuum_vacuum_scale_factor = 0.02);
