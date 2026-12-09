// Election day at a polling unit: the stage it is in, the events the agent reports (with their times), the
// questions to ask (from the template published in Rumfa Console), the unit's day as a timeline, and agents'
// readiness before election day for their coordinators.
import { BadRequestException, Body, Controller, ForbiddenException, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsDateString, IsIn, IsObject, IsOptional, IsString, IsUUID, Matches, MaxLength } from 'class-validator';
import { CurrentUser, Roles } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';
import { Db, type Query as Q } from '../database/db.service';
import { elections } from '../common/fn';
import { DAY_EVENTS, DEFAULT_DAY_TEMPLATE, dayEvent, type DayTemplate, type UnitStage } from '../shared';
import { inScope, mapScope } from './map.controller';
import { ROOM } from './roles';

const PU = /^\d{2}-\d{2}-\d{2}-\d{3}$/;

class DayEventDto {
  @ApiProperty() @Matches(PU) pu: string;
  @ApiProperty({ description: 'A built-in event (DAY_EVENTS) or one of the template\'s own' }) @Matches(/^[a-z][a-z0-9_]{1,39}$/) code: string;
  @ApiPropertyOptional({ description: 'When it happened (phone time); defaults to now. Never in the future, at most 18 hours back' })
  @IsOptional() @IsDateString() at?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) note?: string;
  @ApiPropertyOptional({ description: 'For "disrupted": snatched, violence, thugs or other' }) @IsOptional() @IsString() @MaxLength(40) reason?: string;
  @ApiPropertyOptional() @IsOptional() @IsObject() data?: Record<string, unknown>;
  @ApiProperty() @IsUUID() clientId: string;
}

/** The template an election uses: what Console last published, else the built-in one */
export async function dayTemplateFor(q: Q, election: string | null): Promise<{ template: DayTemplate; version: number; key: string }> {
  const [r] = election ? await q(
    `select t.key, t.published, t.version from public.elections e join public.day_templates t on t.key = e.day_template where e.id = $1`, [election]) : [];
  return { template: (r?.published as DayTemplate) ?? DEFAULT_DAY_TEMPLATE, version: r?.version ?? 0, key: r?.key ?? 'general' };
}

/**
 * After a checklist answer: a readiness question answered "no" becomes a task for the agent's coordinator (urgent
 * ones, such as "not my unit", also go to the help desk); answered "yes" again, the task is cleared.
 */
export async function afterChecklist(db: Db, u: AuthUser, election: string, pu: string, item: string, value: unknown, clientId: string) {
  const { template } = await dayTemplateFor((s, p) => db.system(s, p), election);
  const qn = template.questions.find((x) => x.code === item && x.readiness && !x.off);
  if (!qn || qn.readiness === 'self') return;
  const dedupe = `ready:${election}:${u.mid}:${item}`;
  if (value === 'no') {
    const [me] = await db.system(`select full_name, phone from public.volunteers where id = $1`, [u.mid]);
    const title = `${me?.full_name ?? 'An agent'}: ${qn.problemTitle ?? qn.text}`;
    const body = qn.readiness === 'urgent'
      ? `PU ${pu}. Please call them today and sort this out before election day.`
      : `PU ${pu}. Sort this out before 6 pm the day before the election, or it goes to the situation room.`;
    await db.system(
      `select app.open_field_task($1, $2, app.nearest_coordinator($1, $3, $4), 'readiness', $5, $6, $7, $4, $3, null, $4, $8)`,
      [u.tid, election, pu, u.mid, title, body, qn.readiness === 'urgent' ? 'high' : 'normal', dedupe]);
    if (qn.readiness === 'urgent') {
      await db.system(`select app.ingest_incident($1, $2, 'wrong_unit_assigned', null, $3, '{}', 'app', $4)`,
        [u.mid, pu, `${qn.problemTitle ?? qn.text}. Please call them.`, clientId]).catch(() => undefined);
    }
  } else if (value === 'yes') {
    await db.system(
      `select app.clear_field_tasks(array(select id from public.field_tasks where tenant_id = $1 and dedupe = $2), 'The agent says it is sorted')`,
      [u.tid, dedupe]);
  }
}

@ApiTags('Election day at a unit')
@ApiBearerAuth()
@Controller('day')
export class DayController {
  constructor(private readonly db: Db) {}

  private async live(u: AuthUser): Promise<string> {
    const { live } = await this.db.asUser(u, (q) => elections(q, u.tid));
    if (!live) throw new BadRequestException('No election is set up yet');
    return live;
  }
  private canSee(u: AuthUser, pu: string) {
    if (!PU.test(pu)) throw new BadRequestException('Unknown polling unit');
    if (u.level === 'pu' ? u.area !== pu : !inScope(mapScope(u), pu)) throw new ForbiddenException('That unit is outside your area');
  }

  @Get('template') @Roles('agent', 'volunteer', 'coordinator', ...ROOM)
  @ApiOperation({ summary: 'The questions and events for the live election (the phone keeps a copy)' })
  async template(@CurrentUser() u: AuthUser) {
    const { live } = await this.db.asUser(u, (q) => elections(q, u.tid));
    return dayTemplateFor((s, p) => this.db.system(s, p), live);
  }

  @Get('unit') @Roles('agent', 'volunteer', 'coordinator', ...ROOM)
  @ApiOperation({ summary: 'The stage a unit is in, and its events so far' })
  async unit(@CurrentUser() u: AuthUser, @Query('pu') puQ?: string) {
    const pu = puQ || u.area || '';
    this.canSee(u, pu);
    const { live } = await this.db.asUser(u, (q) => elections(q, u.tid));
    if (!live) return { stage: 'setup', since: null, stoppedBy: null, backTo: null, events: [] };
    const [s] = await this.db.system(`select stage, since, stopped_by, back_to from public.unit_stages where tenant_id = $1 and election_id = $2 and pu_code = $3`, [u.tid, live, pu]);
    const events = await this.db.system(
      `select e.id, e.code, e.happened_at, e.note, e.reason, e.stage_after, e.case_id, e.resolved_case, v.full_name as by
         from public.unit_events e left join public.volunteers v on v.id = e.volunteer_id
        where e.tenant_id = $1 and e.election_id = $2 and e.pu_code = $3 order by e.happened_at`, [u.tid, live, pu]);
    return { stage: s?.stage ?? 'setup', since: s?.since ?? null, stoppedBy: s?.stopped_by ?? null, backTo: s?.back_to ?? null, events };
  }

  @Post('events') @HttpCode(200) @Roles('agent', 'volunteer', 'coordinator')
  @ApiOperation({ summary: 'Something happened at the unit (voting started, BVAS stopped, working again…). Moves the stage, may open or close a case' })
  async event(@CurrentUser() u: AuthUser, @Body() d: DayEventDto) {
    this.canSee(u, d.pu);
    const election = await this.live(u);
    const { template } = await dayTemplateFor((s, p) => this.db.system(s, p), election);
    const def = dayEvent(d.code);
    const custom = def ? null : template.custom.find((c) => c.code === d.code && !c.off);
    if (!def && !custom) throw new BadRequestException('Unknown event');
    const reason = def?.reasons ? def.reasons.find((r) => r.code === d.reason) : undefined;
    if (def?.reasons && !reason) throw new BadRequestException('Say what happened');
    if ((def?.note ?? custom?.note) === 'required' && !d.note?.trim()) throw new BadRequestException('Say what happened');
    const now = Date.now();
    const claimed = d.at ? Date.parse(d.at) : NaN;
    const at = new Date(claimed <= now + 120_000 && claimed >= now - 18 * 3600_000 ? Math.min(claimed, now) : now);

    const out = await this.db.systemTx(async (q) => {
      const [dup] = await q(`select id, stage_after, case_id, resolved_case from public.unit_events where client_id = $1`, [d.clientId]);
      if (dup) return { duplicate: true, stage: dup.stage_after, caseId: dup.case_id, resolvedCase: dup.resolved_case };
      await q(`insert into public.unit_stages (tenant_id, election_id, pu_code, stage, since) values ($1, $2, $3, 'setup', $4) on conflict do nothing`,
        [u.tid, election, d.pu, at]);
      const [cur] = await q(`select * from public.unit_stages where tenant_id = $1 and election_id = $2 and pu_code = $3 for update`, [u.tid, election, d.pu]);
      const before = cur.stage as UnitStage;
      const allowed = def ? def.from.includes(before) : custom!.stages.includes(before);
      // A late report that no longer fits (the stage moved on) is kept for the timeline but changes nothing
      let after: UnitStage = before;
      if (allowed && def?.to) after = def.to === 'back' ? ((cur.back_to as UnitStage) ?? 'voting') : def.to;

      // A case: for the event (or the chosen reason); a stop keeps its case so "working again" can close it
      let caseId: string | null = null;
      const category = reason?.category ?? def?.category ?? custom?.category;
      if (allowed && category) {
        const label = reason?.label ?? template.events.labels[d.code] ?? def?.label ?? custom!.label;
        const desc = [label, d.note?.trim()].filter(Boolean).join(': ');
        const [r] = await q(`select app.ingest_incident($1, $2, $3, $4, $5, '{}', 'app', $6) as r`,
          [u.mid, d.pu, category, reason?.severity ?? def?.severity ?? custom?.severity ?? null, desc, d.clientId]);
        caseId = r.r?.case_id ?? null;
      }
      let resolved: string | null = null;
      if (allowed && def?.resolves && cur.stop_case) {
        const [r] = await q(`select app.resolve_case_at_unit($1, $2, $3) as ok`, [cur.stop_case, u.mid, `${def.label}. ${d.note?.trim() ?? ''}`.trim()]);
        if (r.ok) resolved = cur.stop_case;
      }
      if (after !== before) {
        const stopping = after === 'stopped';
        await q(
          `update public.unit_stages set stage = $4, since = $5, updated_by = $6,
                  back_to = case when $7 then $8 else null end, stopped_by = case when $7 then $9 else null end,
                  stop_case = case when $7 then $10::uuid else null end
            where tenant_id = $1 and election_id = $2 and pu_code = $3`,
          [u.tid, election, d.pu, after, at, u.mid, stopping, before, d.code === 'bvas_stopped' ? 'bvas' : 'other', caseId]);
      }
      await q(
        `insert into public.unit_events (tenant_id, election_id, pu_code, volunteer_id, code, stage_before, stage_after, happened_at, note, reason, data, case_id, resolved_case, client_id)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [u.tid, election, d.pu, u.mid, d.code, before, after, at, d.note?.trim() || null, d.reason ?? null,
          JSON.stringify({ ...(d.data ?? {}), ...(allowed ? {} : { late: true }) }), caseId, resolved, d.clientId]);
      return { duplicate: false, stage: after, caseId, resolvedCase: resolved, applied: allowed };
    });
    return out;
  }

  @Get('timeline/:pu') @Roles('agent', 'volunteer', 'coordinator', ...ROOM)
  @ApiOperation({ summary: "A unit's day in order: check-ins, answers, events, figures, results, the sheet reading, IReV and cases" })
  async timeline(@CurrentUser() u: AuthUser, @Param('pu') pu: string) {
    this.canSee(u, pu);
    const live = await this.live(u);
    const { template } = await dayTemplateFor((s, p) => this.db.system(s, p), live);
    const p = [u.tid, live, pu];
    const [stage] = await this.db.system(`select stage, since, stopped_by from public.unit_stages where tenant_id = $1 and election_id = $2 and pu_code = $3`, p);
    const events = await this.db.system(
      `select e.code, e.happened_at as at, e.note, e.reason, e.stage_after, e.case_id, e.resolved_case, v.full_name as by, coalesce(e.data->>'late', 'false') = 'true' as late
         from public.unit_events e left join public.volunteers v on v.id = e.volunteer_id
        where e.tenant_id = $1 and e.election_id = $2 and e.pu_code = $3 order by e.happened_at`, p);
    const checkins = await this.db.system(
      `select c.at, c.inside, v.full_name as by from public.checkins c join public.volunteers v on v.id = c.volunteer_id
        where c.tenant_id = $1 and c.election_id = $2 and c.pu_code = $3 order by c.at`, p);
    const answers = await this.db.system(
      `select r.item_code, r.answer, r.at, v.full_name as by from public.checklist_responses r join public.volunteers v on v.id = r.volunteer_id
        where r.tenant_id = $1 and r.election_id = $2 and r.pu_code = $3 order by r.at`, p);
    const figures = await this.db.system(
      `select f.stage, f.figures, f.reported_at as at from public.unit_figure_updates f where f.tenant_id = $1 and f.election_id = $2 and f.pu_code = $3 order by f.reported_at`, p);
    const results = await this.db.system(
      `select r.id, r.version, r.registered, r.accredited, r.rejected, r.total_valid, r.votes, r.status, r.submitted_at as at,
              r.sheet_status, r.sheet_note, r.sheet_read_at, r.sheet_photo_path is not null as has_photo, v.full_name as by
         from public.result_submissions r join public.volunteers v on v.id = r.volunteer_id
        where r.tenant_id = $1 and r.election_id = $2 and r.pu_code = $3 order by r.version`, p);
    const [read] = await this.db.system(
      `select o.figures, o.sheet_pu_code, o.min_confidence, o.created_at as at from public.ocr_extractions o
        where o.tenant_id = $1 and o.election_id = $2 and o.pu_code = $3 and o.source = 'agent_photo' order by o.created_at desc limit 1`, p);
    const [irev] = await this.db.system(
      `select a.status as sheet, a.first_seen_at, ver.status as compare, ver.diff,
              (select o.figures from public.ocr_extractions o where o.election_id = a.election_id and o.pu_code = a.pu_code and o.source = 'irev' order by o.created_at desc limit 1) as figures
         from public.irev_availability a left join public.verifications ver on ver.tenant_id = $1 and ver.election_id = a.election_id and ver.pu_code = a.pu_code
        where a.election_id = $2 and a.pu_code = $3`, p);
    const cases = await this.db.system(
      `select c.id, c.title, c.category, c.severity, c.status, c.created_at, c.resolved_at, c.closed_at, c.outcome,
              coalesce(cb.full_name, ab.full_name) as closed_by,
              exists (select 1 from public.case_events ce where ce.case_id = c.id and ce.kind = 'resolved_at_unit') as at_unit
         from public.cases c left join public.volunteers cb on cb.id = c.closed_by left join public.volunteers ab on ab.id = c.assigned_to
        where c.tenant_id = $1 and c.election_id = $2 and c.pu_code = $3 and c.status <> 'merged' order by c.created_at`, p);
    return { pu, stage: stage?.stage ?? 'setup', since: stage?.since ?? null, stoppedBy: stage?.stopped_by ?? null,
      questions: template.questions.map((x) => ({ code: x.code, text: x.text, yes: x.yes, no: x.no, problem: x.problem })),
      events, checkins, answers, figures, results, read: read ?? null, irev: irev ?? null, cases };
  }

  @Get('readiness') @Roles('coordinator', ...ROOM)
  @ApiOperation({ summary: 'Agents in my area and their answers to the readiness questions before election day' })
  async readiness(@CurrentUser() u: AuthUser, @Query('area') areaQ?: string) {
    const scope = mapScope(u);
    const area = (areaQ || scope).trim();
    if (!inScope(scope, area)) throw new ForbiddenException('That area is outside yours');
    const live = await this.live(u);
    const { template } = await dayTemplateFor((s, p) => this.db.system(s, p), live);
    const qs = template.questions.filter((x) => x.phase === 'before' && !x.off);
    const rows = await this.db.system(
      `select v.id, v.full_name, v.phone, v.area_code, v.user_id is not null as activated, pu.name as unit_name,
              (select jsonb_object_agg(r.item_code, jsonb_build_object('v', r.answer->'value', 'at', r.at)) from public.checklist_responses r
                where r.election_id = $3 and r.volunteer_id = v.id and r.item_code = any($4)) as answers,
              (select jsonb_agg(jsonb_build_object('id', t.id, 'title', t.title, 'status', t.status, 'priority', t.priority)) from public.field_tasks t
                where t.tenant_id = $1 and t.kind = 'readiness' and t.about_id = v.id and t.election_id = $3 and t.status not in ('done', 'cleared')) as open_tasks
         from public.volunteers v left join public.polling_units pu on pu.code = v.area_code
        where v.tenant_id = $1 and v.role = 'agent' and v.level = 'pu' and v.status in ('active', 'invited')
          and ($2 = 'NG' or v.area_code like $2 || '-%')
        order by v.area_code, v.full_name`, [u.tid, area, live, qs.map((x) => x.code)]);
    const people = rows.map((r) => {
      const a = r.answers ?? {};
      const problems = qs.filter((x) => a[x.code]?.v === 'no').map((x) => ({ code: x.code, title: x.problemTitle ?? x.text, self: x.readiness === 'self', urgent: x.readiness === 'urgent' }));
      const unanswered = qs.filter((x) => a[x.code] === undefined).length;
      return { id: r.id, full_name: r.full_name, phone: r.phone, pu: r.area_code, unit_name: r.unit_name, activated: r.activated,
        status: problems.some((x) => !x.self) ? 'problem' : unanswered ? 'waiting' : 'ready', problems, unanswered, openTasks: r.open_tasks ?? [] };
    });
    const count = (s: string) => people.filter((x) => x.status === s).length;
    return { area, questions: qs.map((x) => ({ code: x.code, title: x.problemTitle ?? x.text })),
      counts: { all: people.length, ready: count('ready'), problem: count('problem'), waiting: count('waiting') }, people };
  }
}

export { DAY_EVENTS };
