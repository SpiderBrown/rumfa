import { BadRequestException, Body, Controller, Get, HttpCode, Post, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Db } from '../database/db.service';
import { CurrentStaff, Platform } from '../auth/decorators';
import type { PlatformUser } from '../auth/auth.types';
import { RUNTIME_RANGES, checkRuntime, loadRuntime, runtime, runtimeDefaults } from '../common/runtime';
import { audit } from './audit';

/**
 * Rumfa Console → Load and health: the election-day controls (how often phones and screens refresh, when the API
 * turns away requests that can wait, limits per person, switches for features that can wait) and what the system
 * is doing now (every API copy, the database, the worker's queues, what phones still have to send).
 */
@ApiTags('Rumfa Console: load and health')
@ApiBearerAuth()
@Controller('platform')
@Platform()
export class PlatformLoadController {
  constructor(private readonly db: Db) {}
  private q = (sql: string, p?: unknown[]) => this.db.system(sql, p);

  @Get('runtime')
  @ApiOperation({ summary: 'The election-day controls now, their defaults and allowed ranges' })
  async get() {
    await loadRuntime(this.q);
    const [row] = await this.q(`select p.updated_at, s.full_name as updated_by from public.platform_settings p
                                  left join public.platform_staff s on s.id = p.updated_by where p.key = 'runtime'`);
    return { settings: runtime(), defaults: runtimeDefaults(), ranges: RUNTIME_RANGES, updatedAt: row?.updated_at ?? null, updatedBy: row?.updated_by ?? null };
  }

  @Put('runtime') @Platform('owner', 'staff')
  @ApiOperation({ summary: 'Change some controls (the rest stay); every API copy uses them within 10 s, the apps within a minute' })
  async save(@CurrentStaff() s: PlatformUser, @Body() d: Record<string, unknown>) {
    const before = await loadRuntime(this.q);
    let value;
    try { value = checkRuntime(d, before); } catch (e) { throw new BadRequestException((e as Error).message); }
    await this.store(s, value, before);
    return this.get();
  }

  @Post('runtime/reset') @HttpCode(200) @Platform('owner', 'staff')
  @ApiOperation({ summary: 'Back to the default controls' })
  async reset(@CurrentStaff() s: PlatformUser) {
    const before = await loadRuntime(this.q);
    await this.q(`delete from public.platform_settings where key = 'runtime'`);
    await this.announce();
    await audit(this.q, s, 'runtime.reset', 'platform_settings', null, { before });
    return this.get();
  }

  private async store(s: PlatformUser, value: object, before: object) {
    await this.q(
      `insert into public.platform_settings (key, value, updated_at, updated_by) values ('runtime', $1, now(), $2)
       on conflict (key) do update set value = excluded.value, updated_at = now(), updated_by = excluded.updated_by`, [JSON.stringify(value), s.sid]);
    await this.announce();
    await audit(this.q, s, 'runtime.change', 'platform_settings', null, { before, after: value });
  }

  /** Every API copy re-reads now, and open screens fetch the new timings */
  private async announce() {
    await loadRuntime(this.q);
    await this.q(`select pg_notify('rumfa_changes', '{"t":"runtime","op":"update"}')`);
  }

  @Get('health')
  @ApiOperation({ summary: 'What the system is doing now: API copies, database, worker queues, phones waiting to send' })
  async health() {
    const copies = await this.q(`select instance, snapshot, updated_at from public.api_load where updated_at > now() - interval '45 seconds' order by instance`);
    const snaps = copies.map((c) => c.snapshot);
    const sum = (f: (x: any) => number) => snaps.reduce((a, x) => a + (f(x) || 0), 0);
    const [db] = await this.q(
      `select count(*)::int as connections, count(*) filter (where state = 'active')::int as active,
              count(*) filter (where state like 'idle in transaction%')::int as idle_in_tx,
              count(*) filter (where wait_event_type = 'Lock')::int as waiting_on_locks,
              (select setting::int from pg_settings where name = 'max_connections') as max_connections,
              coalesce(max(extract(epoch from now() - query_start)) filter (where state = 'active' and query not ilike '%pg_stat_activity%'), 0)::int as longest_query_s
         from pg_stat_activity where datname = current_database()`);
    const [queues] = await this.q(
      `select (select count(*)::int from public.outbox where status = 'queued') as notifications,
              (select coalesce(extract(epoch from now() - min(created_at)), 0)::int from public.outbox where status = 'queued') as notifications_oldest_s,
              (select count(*)::int from public.result_jobs where attempts < 5) as results,
              (select count(*)::int from public.result_jobs where attempts >= 5) as results_failed,
              (select coalesce(extract(epoch from now() - min(created_at)), 0)::int from public.result_jobs where attempts < 5) as results_oldest_s`).catch(() => [{}]);
    const [flow] = await this.q(
      `select (select count(*)::int from public.live_counts where updated_at > now() - interval '1 minute') as live_counts_last_minute,
              (select count(*)::int from public.result_submissions where submitted_at > now() - interval '10 minutes') as results_last_10_minutes,
              (select count(*)::int from public.incidents where reported_at > now() - interval '10 minutes') as reports_last_10_minutes`);
    const workers = await this.q(`select task, every_s, last_run_at, last_ok_at, last_error, last_error_at from public.worker_heartbeats order by task`);
    const r = runtime();
    return {
      at: new Date().toISOString(),
      api: {
        copies: copies.length, perSecond: Math.round(sum((x) => x.perSecond) * 10) / 10, inFlight: sum((x) => x.inFlight), sockets: sum((x) => x.sockets),
        lastMinute: { requests: sum((x) => x.lastMinute?.requests), slow: sum((x) => x.lastMinute?.slow), busy: sum((x) => x.lastMinute?.busy),
          limited: sum((x) => x.lastMinute?.limited), errors: sum((x) => x.lastMinute?.errors) },
        p95ms: Math.max(0, ...snaps.map((x) => x.ms?.p95 ?? 0)),
        dbWaiting: sum((x) => x.db?.waiting), busyNow: r.urgentOnly || snaps.some((x) => x.inFlight >= r.busyInFlight || (x.db?.waiting ?? 0) >= r.busyDbWaiting),
        instances: snaps,
      },
      phones: { reporting: sum((x) => x.phoneOutboxes?.phones), waitingToSend: sum((x) => x.phoneOutboxes?.waiting) },
      database: db, queues, flow, workers, urgentOnly: r.urgentOnly,
    };
  }
}
