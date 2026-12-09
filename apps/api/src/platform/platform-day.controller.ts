import { BadRequestException, Body, Controller, ForbiddenException, Get, HttpCode, NotFoundException, Param, Post, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiTags } from '@nestjs/swagger';
import { IsObject } from 'class-validator';
import { Db } from '../database/db.service';
import { CurrentStaff, Platform } from '../auth/decorators';
import type { PlatformUser } from '../auth/auth.types';
import { DAY_EVENTS, DEFAULT_DAY_TEMPLATE, UNIT_STAGES, UNIT_STAGE_TITLES, checkDayTemplate, type DayTemplate } from '../shared';
import { audit } from './audit';

class DraftDto { @ApiProperty({ description: 'The whole template (DayTemplate)' }) @IsObject() template: DayTemplate; }

/** Hours before polls open when a template can no longer be published (phones must all have the same questions) */
const FREEZE_HOURS = 24;

/**
 * Rumfa Console: the questions agents are asked at each stage of election day, and the events they can report.
 * Stages and built-in events are fixed in code; their order and wording, the questions and extra events are edited
 * here as a draft and published. A template stops changing 24 hours before polls open in any election that uses it.
 */
@ApiTags('Rumfa Console: election day questions')
@ApiBearerAuth()
@Controller('platform/day-templates')
@Platform()
export class PlatformDayController {
  constructor(private readonly db: Db) {}

  private async frozen(key: string) {
    const rows = await this.db.system(
      `select name, election_date from public.elections
        where day_template = $1 and status <> 'closed'
          and now() >= (election_date + time '08:00') at time zone 'Africa/Lagos' - make_interval(hours => $2)
          and now() < (election_date + 1)::timestamp at time zone 'Africa/Lagos'`, [key, FREEZE_HOURS]);
    return rows.map((r) => r.name as string);
  }

  @Get()
  @ApiOperation({ summary: 'Templates, the elections using each, and the fixed stages and events' })
  async list() {
    const rows = await this.db.system(
      `select t.key, t.name, t.version, t.published_at, t.draft is not null as has_draft, ps.full_name as published_by,
              (select coalesce(jsonb_agg(jsonb_build_object('name', e.name, 'date', e.election_date) order by e.election_date), '[]')
                 from public.elections e where e.day_template = t.key and e.status <> 'closed') as elections
         from public.day_templates t left join public.platform_staff ps on ps.id = t.published_by order by t.name`);
    const out = [];
    for (const r of rows) out.push({ ...r, frozenBy: await this.frozen(r.key) });
    // Case categories a "no" or an event can open (the automatic checks are not for agents to raise)
    const categories = await this.db.system(`select code, label, severity, queue_kind from public.incident_categories where not is_alert order by label`);
    return { templates: out, stages: UNIT_STAGES.map((s) => ({ code: s, title: UNIT_STAGE_TITLES[s] })), events: DAY_EVENTS, categories, freezeHours: FREEZE_HOURS };
  }

  @Get(':key')
  @ApiOperation({ summary: 'One template: the draft (or the published one when there is no draft) and the published one' })
  async one(@Param('key') key: string) {
    const [t] = await this.db.system(`select key, name, draft, published, version, published_at from public.day_templates where key = $1`, [key]);
    if (!t) throw new NotFoundException('Unknown template');
    const published = (t.published as DayTemplate) ?? DEFAULT_DAY_TEMPLATE;
    return { key: t.key, name: t.name, version: t.version, publishedAt: t.published_at, draft: (t.draft as DayTemplate) ?? published,
      hasDraft: !!t.draft, published, frozenBy: await this.frozen(key) };
  }

  @Put(':key/draft') @HttpCode(200)
  @ApiOperation({ summary: 'Save the draft (phones do not see it until it is published)' })
  async save(@CurrentStaff() s: PlatformUser, @Param('key') key: string, @Body() d: DraftDto) {
    if (s.role === 'support') throw new ForbiddenException('Support staff can only look');
    const errors = checkDayTemplate(d.template);
    if (errors.length) throw new BadRequestException(errors.slice(0, 5).join('. '));
    const [r] = await this.db.system(`update public.day_templates set draft = $2, updated_at = now() where key = $1 returning key`, [key, JSON.stringify(d.template)]);
    if (!r) throw new NotFoundException('Unknown template');
    return { saved: true };
  }

  @Post(':key/discard') @HttpCode(204)
  async discard(@CurrentStaff() s: PlatformUser, @Param('key') key: string) {
    if (s.role === 'support') throw new ForbiddenException('Support staff can only look');
    await this.db.system(`update public.day_templates set draft = null, updated_at = now() where key = $1`, [key]);
  }

  @Post(':key/publish') @HttpCode(200)
  @ApiOperation({ summary: 'Publish the draft: phones get it the next time they open the app with signal' })
  async publish(@CurrentStaff() s: PlatformUser, @Param('key') key: string) {
    if (s.role === 'support') throw new ForbiddenException('Support staff can only look');
    const frozenBy = await this.frozen(key);
    if (frozenBy.length) throw new BadRequestException(`Locked: ${frozenBy.join(', ')} opens within ${FREEZE_HOURS} hours`);
    return this.db.systemTx(async (q) => {
      const [t] = await q(`select draft from public.day_templates where key = $1 for update`, [key]);
      if (!t) throw new NotFoundException('Unknown template');
      if (!t.draft) throw new BadRequestException('Nothing to publish');
      const errors = checkDayTemplate(t.draft);
      if (errors.length) throw new BadRequestException(errors.slice(0, 5).join('. '));
      const [r] = await q(
        `update public.day_templates set published = draft, draft = null, version = version + 1, published_at = now(), published_by = $2, updated_at = now()
          where key = $1 returning version`, [key, s.sid]);
      await audit(q, s, 'day_template.publish', 'day_template', null, { key, version: r.version });
      return { version: r.version };
    });
  }
}
