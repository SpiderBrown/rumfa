import { BadRequestException, Body, Controller, ForbiddenException, Get, HttpCode, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsInt, IsObject, IsOptional, Matches, Max, Min } from 'class-validator';
import { CurrentUser, Roles } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';
import { Db } from '../database/db.service';
import { elections } from '../common/fn';
import { runtime } from '../common/runtime';
import { shared } from '../common/shared-cache';
import { ROOM } from './roles';
import { childLength, inScope, mapScope } from './map.controller';

const MAX_PER_UNIT = 5000; // no polling unit has more registered voters than this

class LiveCountDto {
  @ApiProperty({ example: '19-28-02-003' }) @Matches(/^\d{2}-\d{2}-\d{2}-\d{3}$/) pu: string;
  @ApiProperty({ description: 'Increases with every change on the phone; older messages are ignored' }) @IsInt() @Min(1) seq: number;
  @ApiProperty({ example: { APC: 41, PDP: 37 } }) @IsObject() counts: Record<string, number>;
  @ApiProperty() @IsInt() @Min(0) @Max(MAX_PER_UNIT) invalid: number;
  @ApiPropertyOptional({ description: 'Sorting finished at this unit' }) @IsOptional() @IsBoolean() done?: boolean;
}

/**
 * How often a phone sends its running totals while counting (the phone waits at least this long between sends;
 * Finish always goes at once). Set in Rumfa Console → Load and health, without an app update. While this API copy
 * is slow writing them (a batch took over 0.8 s, or 3,000 are waiting), phones are told to wait longer by themselves
 * (the "when busy" setting), and go back to the normal gap 15 s after the last slow batch.
 */
export function liveCountEveryMs(): number {
  const r = runtime();
  const busy = Date.now() - pressure.slowAt < BUSY_HOLD_MS;
  return Math.max(r.liveCountEverySeconds, busy ? r.liveCountBusySeconds : 0) * 1000;
}
/** How the live count writes on this API copy are going: the last batch, and when one was last slow */
export const pressure = { at: 0, lastBatchMs: 0, rows: 0, waiting: 0, slowAt: 0 };
/** Busy lasts this long after the last slow batch (so phones don't flip between the two gaps every second) */
const BUSY_HOLD_MS = 15_000;
function measured(ms: number, rows: number, waiting: number) {
  const now = Date.now();
  Object.assign(pressure, { at: now, lastBatchMs: ms, rows, waiting });
  if (ms >= 800 || waiting >= 3000) pressure.slowAt = now;
}

/** The parties on an election's ballot, kept in memory for a minute (read on every live count tap) */
const ballots = new Map<string, { at: number; parties: Promise<string[]> }>();
function ballotParties(db: Db, electionId: string): Promise<string[]> {
  const hit = ballots.get(electionId);
  if (hit && Date.now() - hit.at < 60_000) return hit.parties;
  const parties = db.system(`select party from public.election_parties where election_id = $1`, [electionId]).then((r) => r.map((p) => p.party as string));
  parties.catch(() => ballots.delete(electionId));
  ballots.set(electionId, { at: Date.now(), parties });
  return parties;
}

type LiveCountIn = { tenantId: string; electionId: string; pu: string; volunteerId: string;
  counts: Record<string, number>; invalid: number; seq: number; done: boolean; source: 'app' | 'sms' };
type LiveCountOut = { seq: number; status: string; stale?: true };

/**
 * Saves running totals from the agent's phone (the app, or an L1 SMS when there is no data). The newest count
 * number wins: a late or repeated message (the same totals by SMS and then by the app) changes nothing.
 * Checked at once; written with everyone else's taps of the same moment in one statement (see LiveCountWriter).
 */
export async function saveLiveCount(db: Db, d: LiveCountIn): Promise<LiveCountOut> {
  const parties = await ballotParties(db, d.electionId);
  const counts: Record<string, number> = {};
  for (const [p, n] of Object.entries(d.counts)) {
    if (!parties.includes(p)) throw new BadRequestException(`${p} is not on this ballot`);
    if (!Number.isInteger(n) || n < 0 || n > MAX_PER_UNIT) throw new BadRequestException(`Count for ${p} is not valid`);
    if (n > 0) counts[p] = n;
  }
  if (!Number.isInteger(d.invalid) || d.invalid < 0 || d.invalid > MAX_PER_UNIT) throw new BadRequestException('Invalid ballots count is not valid');
  if (!Number.isInteger(d.seq) || d.seq < 0 || d.seq > 2_147_483_647) throw new BadRequestException('Count number is not valid');
  const total = Object.values(counts).reduce((a, b) => a + b, 0) + d.invalid;
  if (total > MAX_PER_UNIT) throw new BadRequestException('More ballots than any unit has voters');
  return writerFor(db).add({ ...d, counts });
}

/**
 * Election day: thousands of agents tap at once. One transaction per tap would keep the database busy with small
 * writes (and keep screens waiting for their summaries). Instead each API copy gathers the taps of a fifth of a
 * second and writes them in one statement, the newest count of each unit only; every phone gets its answer when
 * that statement is done. Units go in code order, so two API copies writing the same wards never block each other
 * in a circle.
 */
const BATCH_MS = 200;
const BATCH_MAX = 2000;
class LiveCountWriter {
  private waiting = new Map<string, { d: LiveCountIn & { counts: Record<string, number> }; done: ((r: LiveCountOut) => void)[]; fail: ((e: unknown) => void)[] }>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private writing: Promise<void> = Promise.resolve();
  constructor(private readonly db: Db) {}

  add(d: LiveCountIn): Promise<LiveCountOut> {
    return new Promise((resolve, reject) => {
      const k = `${d.tenantId}|${d.electionId}|${d.pu}`;
      const cur = this.waiting.get(k);
      if (cur) {
        if (d.seq > cur.d.seq) cur.d = d; // the newest of the moment goes; the others get its answer
        cur.done.push(resolve); cur.fail.push(reject);
      } else this.waiting.set(k, { d, done: [resolve], fail: [reject] });
      if (this.waiting.size >= 3000) pressure.slowAt = Date.now();
      if (this.waiting.size >= BATCH_MAX) this.flushSoon(0);
      else this.flushSoon(BATCH_MS);
    });
  }

  private flushSoon(ms: number) {
    if (this.timer && ms > 0) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = null; this.writing = this.writing.then(() => this.flush()); }, ms);
  }

  private async flush() {
    if (!this.waiting.size) return;
    const batch = [...this.waiting.values()].sort((a, b) => a.d.pu.localeCompare(b.d.pu));
    this.waiting = new Map();
    const t0 = Date.now();
    try {
      const rows = batch.map(({ d }) => ({ tenant_id: d.tenantId, election_id: d.electionId, pu_code: d.pu, volunteer_id: d.volunteerId,
        counts: d.counts, invalid: d.invalid, total: Object.values(d.counts).reduce((a, b) => a + b, 0) + d.invalid,
        seq: d.seq, status: d.done ? 'done' : 'counting', source: d.source }));
      const saved = await this.db.system(
        `insert into public.live_counts (tenant_id, election_id, pu_code, volunteer_id, counts, invalid, total, seq, status, finished_at, source)
         select r.tenant_id, r.election_id, r.pu_code, r.volunteer_id, r.counts, r.invalid, r.total, r.seq, r.status,
                case when r.status = 'done' then now() end, r.source
           from jsonb_to_recordset($1::jsonb) as r(tenant_id uuid, election_id uuid, pu_code text, volunteer_id uuid, counts jsonb,
                                                  invalid int, total int, seq int, status text, source text)
         on conflict (tenant_id, election_id, pu_code) do update set
           volunteer_id = excluded.volunteer_id, counts = excluded.counts, invalid = excluded.invalid, total = excluded.total,
           seq = excluded.seq, status = excluded.status, source = excluded.source, updated_at = now(),
           finished_at = case when excluded.status = 'done' then coalesce(live_counts.finished_at, now()) end
         where live_counts.seq < excluded.seq
         returning id, tenant_id, election_id, pu_code, volunteer_id, seq, status, counts`, [JSON.stringify(rows)]);
      const key = (r: { tenant_id: string; election_id: string; pu_code: string }) => `${r.tenant_id}|${r.election_id}|${r.pu_code}`;
      const byKey = new Map(saved.map((r) => [key(r), r]));
      // finished: the agent's quick tally too (as before)
      const done = saved.filter((r) => r.status === 'done');
      if (done.length) {
        await this.db.system(
          `insert into public.quick_tallies (tenant_id, election_id, volunteer_id, pu_code, votes, client_id)
           select r.tenant_id, r.election_id, r.volunteer_id, r.pu_code, r.counts, r.id
             from jsonb_to_recordset($1::jsonb) as r(tenant_id uuid, election_id uuid, volunteer_id uuid, pu_code text, counts jsonb, id uuid)
           on conflict (client_id) do update set votes = excluded.votes, at = now()`, [JSON.stringify(done)]);
      }
      // older than what the server has (a late or repeated message): the newest count number there
      const stale = batch.filter(({ d }) => !byKey.has(`${d.tenantId}|${d.electionId}|${d.pu}`));
      const current = stale.length ? await this.db.system(
        `select l.tenant_id, l.election_id, l.pu_code, l.seq, l.status from public.live_counts l
           join jsonb_to_recordset($1::jsonb) as r(t uuid, e uuid, p text) on l.tenant_id = r.t and l.election_id = r.e and l.pu_code = r.p`,
        [JSON.stringify(stale.map(({ d }) => ({ t: d.tenantId, e: d.electionId, p: d.pu })))]) : [];
      const cur = new Map(current.map((r) => [key(r), r]));
      for (const { d, done: ok } of batch) {
        const k = `${d.tenantId}|${d.electionId}|${d.pu}`;
        const r = byKey.get(k);
        const out: LiveCountOut = r ? { seq: r.seq, status: r.status } : { seq: cur.get(k)?.seq ?? 0, status: cur.get(k)?.status ?? 'counting', stale: true };
        ok.forEach((f) => f(out));
      }
      measured(Date.now() - t0, batch.length, this.waiting.size);
    } catch (e) {
      measured(Date.now() - t0, batch.length, this.waiting.size);
      for (const b of batch) b.fail.forEach((f) => f(e));
    }
  }
}
const writers = new WeakMap<Db, LiveCountWriter>();
function writerFor(db: Db): LiveCountWriter {
  let w = writers.get(db);
  if (!w) { w = new LiveCountWriter(db); writers.set(db, w); }
  return w;
}

/**
 * Live count during ballot sorting: the agent taps a party each time its name is called; the phone sends
 * the running totals. The situation room sees totals for any state, LGA or ward while counting goes on.
 */
@ApiTags('Live count')
@ApiBearerAuth()
@Controller('live-counts')
export class LiveCountsController {
  constructor(private readonly db: Db) {}

  @Post() @HttpCode(200) @Roles('agent')
  @ApiOperation({ summary: 'Running totals from the agent at the unit (send the latest; repeats and old messages are ignored)' })
  async update(@CurrentUser() u: AuthUser, @Body() d: LiveCountDto) {
    if (u.level !== 'pu' || u.area !== d.pu) throw new ForbiddenException('You can only count at your own polling unit');
    const election = await this.liveElection(u);
    return { ...(await saveLiveCount(this.db, { tenantId: u.tid, electionId: election, pu: d.pu, volunteerId: u.mid, counts: d.counts ?? {},
      invalid: d.invalid, seq: d.seq, done: !!d.done, source: 'app' })), everyMs: liveCountEveryMs() };
  }

  @Get('mine') @Roles('agent')
  @ApiOperation({ summary: "This agent's count at their unit (to carry on after reinstalling the app)" })
  async mine(@CurrentUser() u: AuthUser) {
    const election = await this.liveElection(u);
    const [row] = await this.db.system(
      `select counts, invalid, total, seq, status, started_at, updated_at from public.live_counts where tenant_id = $1 and election_id = $2 and pu_code = $3`,
      [u.tid, election, u.area]);
    return row ?? null;
  }

  @Get('summary') @Roles(...ROOM, 'coordinator')
  @ApiOperation({ summary: 'Running totals for an area (default: yours) and each of its sub-areas' })
  async summary(@CurrentUser() u: AuthUser, @Query('area') areaQ?: string) {
    const scope = mapScope(u);
    const area = (areaQ || scope).trim();
    if (!/^(NG|\d{2}(-\d{2}){0,3})$/.test(area)) throw new BadRequestException('Unknown area');
    if (!inScope(scope, area)) throw new ForbiddenException('That area is outside yours');
    const election = await this.liveElection(u);
    // Worked out once for everyone watching this area (see common/shared-cache); the path above it is per person
    const core = await shared(`live:${u.tid}:${election}:${area}`, () => liveSummary(this.db, u.tid, election, area));
    return { ...core, scope, breadcrumb: await this.breadcrumb(scope, area) };
  }

  private async liveElection(u: AuthUser): Promise<string> {
    const { live } = await this.db.asUser(u, (q) => elections(q, u.tid));
    if (!live) throw new BadRequestException('No election is set up yet');
    return live;
  }

  private async breadcrumb(scope: string, area: string) {
    const parts = area === 'NG' ? [] : area.split('-');
    const chain = parts.map((_, i) => parts.slice(0, i + 1).join('-')).filter((c) => inScope(scope, c));
    const codes = [...(scope === 'NG' ? ['NG'] : []), ...chain];
    const names = await this.db.system(
      `select code, name from public.states where code = any($1) union all select code, name from public.lgas where code = any($1)
       union all select code, name from public.wards where code = any($1) union all select code, name from public.polling_units where code = any($1)`, [codes]);
    return codes.map((code) => ({ code, name: code === 'NG' ? 'Nigeria' : names.find((n) => n.code === code)?.name ?? code }));
  }
}

/**
 * Running totals for an area and each of its sub-areas. A state or LGA (or the country) adds up the per-ward totals
 * kept by the database as counts arrive (a few hundred rows, not every unit); a ward lists its units.
 */
export async function liveSummary(db: Db, tenantId: string, election: string, area: string) {
  const len = childLength(area); // null for a single polling unit
  const prefix = area === 'NG' ? '%' : area.length === 12 ? area : `${area}-%`;
  const fromWards = area === 'NG' || area.length <= 5;
  const rows = fromWards
    ? await db.system(`select ward_code as code, units, done, invalid, ballots, votes, updated_at from public.ward_live_totals
                        where tenant_id = $1 and election_id = $2 and ward_code like $3 and units > 0`, [tenantId, election, prefix])
    : await db.system(`select pu_code as code, 1 as units, (status = 'done')::int as done, invalid, total as ballots, counts as votes, updated_at
                         from public.live_counts where tenant_id = $1 and election_id = $2 and pu_code like $3`, [tenantId, election, prefix]);
  // How many units the area has, and with an agent (changes rarely: kept for five minutes)
  const units = await shared(`units:${tenantId}:${area}`, async () => (await db.system(
    `select count(*)::int as units, count(*) filter (where exists (select 1 from public.volunteers v where v.tenant_id = $1 and v.role = 'agent'
              and v.status in ('invited','active') and v.area_code = p.code))::int as with_agent
       from public.polling_units p where p.code like $2`, [tenantId, prefix]))[0], runtime().summaryCacheSeconds ? 300 : 0);
  const parties: string[] = (await db.system(`select party from public.election_parties where election_id = $1 order by ballot_order`, [election])).map((p) => p.party);

  const add = (acc: Agg, r: any) => {
    acc.units += r.units; acc.done += r.done; acc.counting += r.units - r.done;
    acc.invalid += r.invalid; acc.ballots += r.ballots;
    for (const [p, n] of Object.entries<number>(r.votes ?? {})) acc.votes[p] = (acc.votes[p] ?? 0) + Number(n);
    const at = new Date(r.updated_at).toISOString();
    if (!acc.updatedAt || at > acc.updatedAt) acc.updatedAt = at;
  };
  const totals = agg();
  const byChild = new Map<string, Agg>();
  for (const r of rows) {
    add(totals, r);
    if (len) { const k = r.code.slice(0, len); if (!byChild.has(k)) byChild.set(k, agg()); add(byChild.get(k)!, r); }
  }
  let children: any[] = [];
  if (len) {
    const kidsSql = { 2: `select code, name from public.states`, 5: `select code, name from public.lgas where state_code = $1`,
      8: `select code, name from public.wards where lga_code = $1`, 12: `select code, name from public.polling_units where ward_code = $1` }[len]!;
    const kids = await db.system(kidsSql, len === 2 ? [] : [area]);
    children = kids.map((k) => ({ code: k.code, name: k.name, ...(byChild.get(k.code) ?? agg()) }))
      .filter((c) => len === 12 || c.units > 0 || area !== 'NG');
  }
  return { area, election, parties, ...totals, unitsInArea: units.units, unitsWithAgent: units.with_agent,
    childLevel: len ? ({ 2: 'state', 5: 'lga', 8: 'ward', 12: 'pu' } as any)[len] : null, children };
}

interface Agg { units: number; counting: number; done: number; ballots: number; invalid: number; votes: Record<string, number>; updatedAt: string | null }
const agg = (): Agg => ({ units: 0, counting: 0, done: 0, ballots: 0, invalid: 0, votes: {}, updatedAt: null });
