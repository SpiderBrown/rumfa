// For demos on a local or test server: an agent starts their day afresh (no check-in, answers, events, results,
// reports or the cases they opened), without making a new user. On a server with DEMO_RESET=1 that is not production,
// for anyone; on any server (production too), only for the test agents in DEMO_RESET_AGENTS (default VK2P). For
// everyone else these routes do not exist (404).
import { Controller, Get, HttpCode, NotFoundException, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Roles } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';
import { Db } from '../database/db.service';

export const demoResetOn = () => process.env.NODE_ENV !== 'production' && process.env.DEMO_RESET === '1';
/** Agent codes that may reset themselves on any server: test accounts used against the live API */
const demoAgents = () => (process.env.DEMO_RESET_AGENTS ?? 'VK2P').split(',').map((x) => x.trim().toUpperCase()).filter(Boolean);

@ApiTags('Demo')
@ApiBearerAuth()
@Controller('demo')
export class DemoController {
  constructor(private readonly db: Db) {}

  private async guard(u: AuthUser) {
    if (demoResetOn()) return;
    const [v] = await this.db.system(`select agent_code from public.volunteers where id = $1 and tenant_id = $2`, [u.mid, u.tid]);
    if (!v?.agent_code || !demoAgents().includes(String(v.agent_code).toUpperCase())) throw new NotFoundException();
  }

  @Get('reset') @Roles('agent', 'volunteer', 'coordinator')
  @ApiOperation({ summary: 'Whether "start my day afresh" is on for this server (demo servers only)' })
  async available(@CurrentUser() u: AuthUser) { await this.guard(u); return { available: true }; }

  @Post('reset') @HttpCode(200) @Roles('agent', 'volunteer', 'coordinator')
  @ApiOperation({ summary: 'Deletes everything I did (and the cases it opened at my unit) so the day can be shown again' })
  async reset(@CurrentUser() u: AuthUser) {
    await this.guard(u);
    const me = u.mid, tid = u.tid, pu = u.area ?? '';
    return this.db.systemTx(async (q) => {
      const n: Record<string, number> = {};
      const del = async (name: string, sql: string, p: unknown[]) => { n[name] = (await q(`with d as (${sql} returning 1) select count(*)::int as c from d`, p))[0].c; };
      // The cases my reports, events and checks opened at my unit; not one someone else also reported
      const [c] = await q(
        `select coalesce(array_agg(distinct id), '{}') as ids from (
           select case_id as id from public.incidents where tenant_id = $1 and volunteer_id = $2
           union select case_id from public.unit_events where tenant_id = $1 and volunteer_id = $2
           union select resolved_case from public.unit_events where tenant_id = $1 and volunteer_id = $2
           union select case_id from public.irev_unit_checks where tenant_id = $1 and volunteer_id = $2
           union select case_id from public.callback_requests where tenant_id = $1 and requester_id = $2
           union select id from public.cases where tenant_id = $1 and pu_code = $3 and source = 'alert'
         ) x
         where id is not null and not exists (select 1 from public.incidents i where i.case_id = x.id and i.volunteer_id <> $2)`, [tid, me, pu]);
      const ids: string[] = c.ids;

      await del('unit_stages', `delete from public.unit_stages where tenant_id = $1 and pu_code = $2`, [tid, pu]);
      await del('unit_events', `delete from public.unit_events where tenant_id = $1 and volunteer_id = $2`, [tid, me]);
      await q(`delete from public.case_merges where incident_id in (select id from public.incidents where tenant_id = $1 and volunteer_id = $2) or case_id = any($3) or source_case_id = any($3)`, [tid, me, ids]);
      await del('reports', `delete from public.incidents where tenant_id = $1 and volunteer_id = $2`, [tid, me]);
      await del('irev_checks', `delete from public.irev_unit_checks where tenant_id = $1 and volunteer_id = $2`, [tid, me]);
      await q(`delete from public.calls where callback_id in (select id from public.callback_requests where tenant_id = $1 and requester_id = $2)`, [tid, me]);
      await del('callbacks', `delete from public.callback_requests where tenant_id = $1 and requester_id = $2`, [tid, me]);
      await del('tasks', `delete from public.field_tasks where tenant_id = $1 and (about_id = $2 or case_id = any($3))`, [tid, me, ids]);
      await q(`delete from public.alerts where case_id = any($1)`, [ids]);
      await q(`update public.calls set case_id = null where case_id = any($1)`, [ids]);
      await q(`update public.live_view_requests set case_id = null where case_id = any($1)`, [ids]);
      await q(`update public.cases set merged_into = null where merged_into = any($1)`, [ids]);
      await del('cases', `delete from public.cases where id = any($1)`, [ids]);
      await q(`delete from public.final_results where submission_id in (select id from public.result_submissions where tenant_id = $1 and volunteer_id = $2)`, [tid, me]);
      await del('results', `delete from public.result_submissions where tenant_id = $1 and volunteer_id = $2`, [tid, me]);
      await del('checkins', `delete from public.checkins where tenant_id = $1 and volunteer_id = $2`, [tid, me]);
      await del('answers', `delete from public.checklist_responses where volunteer_id = $1`, [me]);
      await del('figures', `delete from public.unit_figure_updates where volunteer_id = $1`, [me]);
      await del('live_counts', `delete from public.live_counts where volunteer_id = $1`, [me]);
      await del('quick_tallies', `delete from public.quick_tallies where volunteer_id = $1`, [me]);
      await del('geotags', `delete from public.field_geotags where tenant_id = $1 and volunteer_id = $2`, [tid, me]);
      await del('unit_location', `delete from public.unit_locations where tenant_id = $1 and pu_code = $2 and set_by = $3`, [tid, pu, me]);
      await q(`delete from public.live_view_requests where agent_id = $1`, [me]);
      await q(`delete from public.follow_ups where volunteer_id = $1`, [me]);
      return { ok: true, deleted: n };
    });
  }
}
