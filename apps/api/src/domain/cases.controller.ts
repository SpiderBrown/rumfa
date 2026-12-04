import { BadRequestException, Body, Controller, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsOptional, IsString, IsUUID, MaxLength, MinLength } from 'class-validator';
import { Addon, CurrentUser, Roles } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';
import { Db } from '../database/db.service';
import { callFn, selectFn } from '../common/fn';
import { withCasePlaces } from './case-places';
import { ROOM, SUPERVISORS } from './roles';
import { TASK_TYPES } from './tasks.controller';

class TextDto { @ApiProperty() @IsString() @MinLength(1) @MaxLength(4000) text: string; }
class SeverityDto {
  @ApiProperty({ enum: ['critical', 'high', 'medium', 'low'] }) @IsIn(['critical', 'high', 'medium', 'low']) severity: string;
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(1000) reason: string;
}
class ToDto { @ApiProperty() @IsUUID() to: string; }
class TaskDto {
  @ApiProperty() @IsUUID() to: string;
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(1000) text: string;
  @ApiPropertyOptional({ enum: TASK_TYPES, description: 'Go there, phone call, check and report, or simple (default: by the case category)' })
  @IsOptional() @IsIn(TASK_TYPES as unknown as string[]) type?: string;
}
class MergeDto { @ApiProperty({ description: 'The case this one is merged into' }) @IsUUID() target: string; }
class NextDto { @ApiPropertyOptional() @IsOptional() @IsUUID() queueId?: string; }
class DecideDto { @ApiProperty() @IsBoolean() accept: boolean; }
class RaiseDto {
  @ApiProperty() @IsString() @MinLength(1) @MaxLength(2000) text: string;
  @ApiPropertyOptional({ description: 'Also make it critical (enough evidence to act on)' }) @IsOptional() @IsBoolean() serious?: boolean;
}
class LiveViewDto { @ApiProperty() @IsUUID() agentId: string; }

@ApiTags('Cases')
@ApiBearerAuth()
@Controller()
export class CasesController {
  constructor(private readonly db: Db) {}

  /** Cases the caller may see (the database decides by role and area). */
  @Get('cases')
  async list(@CurrentUser() user: AuthUser, @Query('status') status?: string, @Query('queue') queue?: string, @Query('mine') mine?: string,
       @Query('sinceHours') sinceHours?: string, @Query('id') id?: string) {
    // id: just this case (the room fetches one changed case instead of reloading its whole list)
    if (id !== undefined && !/^[0-9a-f-]{36}$/i.test(id)) throw new BadRequestException('Unknown case');
    return withCasePlaces(this.db, await this.db.asUser(user, (q) => q(
      // alert_count: reports from automatic checks (no person), so "reports from people" can be told apart
      // reporter: who reported it first; photos: how many photos and videos came with the reports; thumb: the first photo
      // scope, for room staff: ours (our room's level), local (a room below has it) or up (sent to a room above)
      `select c.*, app.case_scope(c.room_level) as scope, (select count(*) from public.alerts a where a.case_id = c.id)::int as alert_count,
              (select json_build_object('name', v.full_name, 'role', v.role) from public.incidents i join public.volunteers v on v.id = i.volunteer_id
                where i.case_id = c.id order by i.reported_at limit 1) as reporter,
              (select coalesce(sum(coalesce(array_length(i.media_paths, 1), 0)), 0)::int from public.incidents i where i.case_id = c.id) as photos,
              (select json_build_object('kind', 'incident', 'id', i.id, 'index', m.n - 1) from public.incidents i,
                      unnest(i.media_paths) with ordinality m(path, n)
                where i.case_id = c.id and m.path ~* '\.(jpe?g|png|webp|heic)$' order by i.reported_at, m.n limit 1) as thumb
         from public.cases c
        where tenant_id = $1
          and ($2::text is null or status = any(string_to_array($2, ',')))
          and ($3::uuid is null or queue_id = $3)
          and ($4::boolean is not true or assigned_to = $5)
          and ($6::int is null or updated_at >= now() - make_interval(hours => $6))
          and ($7::uuid is null or c.id = $7)
        order by created_at desc limit 500`,
      [user.tid, status || null, queue || null, mine === 'true', user.mid, sinceHours ? Number(sinceHours) : null, id ?? null])));
  }

  @Get('queues/counts') @Roles(...ROOM)
  counts(@CurrentUser() user: AuthUser) {
    return this.db.asUser(user, (q) => selectFn(q, 'queue_counts'));
  }

  @Post('cases/next') @HttpCode(200) @Roles(...ROOM)
  @ApiOperation({ summary: 'Take the next case from a queue (or your own queues)' })
  async next(@CurrentUser() user: AuthUser, @Body() dto: NextDto) {
    return { caseId: await this.db.asUser(user, (q) => callFn(q, 'take_next_case', { p_queue: dto.queueId ?? null })) };
  }

  @Get('cases/:id')
  @ApiOperation({ summary: 'Case with its reports, alerts, timeline, people to call and contacts' })
  detail(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.db.asUser(user, async (q) => {
      const [c] = await q(`select *, app.case_scope(room_level) as scope from public.cases where id = $1 and tenant_id = $2`, [id, user.tid]);
      if (!c) throw new NotFoundException('Case not found');
      // One connection per transaction: queries run one after another
      const incidents = await q(
        `select i.*, json_build_object('id', v.id, 'full_name', v.full_name, 'phone', v.phone, 'role', v.role, 'level', v.level, 'area_code', v.area_code) as volunteer,
                (select json_build_object('lat', g.lat, 'lng', g.lng, 'accuracy_m', g.accuracy_m, 'at', g.captured_at, 'outside_lga', g.outside_lga, 'distance_m', g.distance_m)
                   from public.field_geotags g where g.tenant_id = i.tenant_id and g.client_id = i.client_id and g.kind = 'incident') as geo
           from public.incidents i left join public.volunteers v on v.id = i.volunteer_id where i.case_id = $1 order by i.reported_at`, [id]);
      const alerts = await q(`select * from public.alerts where case_id = $1 order by created_at`, [id]);
      const events = await q(`select e.*, v.full_name as actor_name, v.role as actor_role from public.case_events e left join public.volunteers v on v.id = e.actor_id
         where e.case_id = $1 order by e.at desc`, [id]);
      const suggestions = await q(
        `select s.*, r.title as related_title from public.case_suggestions s left join public.cases r on r.id = s.related_case_id where s.case_id = $1`, [id]);
      const [channel] = await q(`select id from public.channels where case_id = $1`, [id]);
      const [liveView] = await q(`select * from public.live_view_requests where case_id = $1 order by created_at desc limit 1`, [id]);
      const [result] = c.pu_code
        ? await q(`select id, version from public.result_submissions where pu_code = $1 and tenant_id = $2 order by version desc limit 1`, [c.pu_code, user.tid])
        : [];
      const messages = channel ? await q(`select * from public.messages where channel_id = $1 order by created_at`, [channel.id]) : [];
      // Coordinator chain above the unit (ward, LGA, state), people at the unit, and contacts for the area
      const chain = chainOf(c.area_code);
      const people = await q(
        `select id, full_name, phone, role, level, area_code, deputy_of from public.volunteers
          where tenant_id = $1 and status = 'active'
            and ((role = 'coordinator' and area_code = any($2)) or ($3::text is not null and area_code = $3))`,
        [user.tid, chain, c.pu_code ?? null]);
      const contacts = await q(
        `select id, agency, title, person_name, level, area_code, status, source_type, last_call_ok_at from public.authority_contacts
          where tenant_id = $1 and area_code = any($2) and status not in ('rejected', 'deleted')`, [user.tid, [...chain, 'NG']]);
      const mergeTargets = ROOM.includes(user.role) ? await q(
        `select id, title, category, report_count, status, severity, pu_code, area_code, created_at from public.cases
          where tenant_id = $1 and category = $2 and id <> $3 and status in ('queued','assigned','in_progress','escalated')
            and area_code like $4 || '%' order by created_at desc limit 20`,
        [user.tid, c.category, id, c.area_code.slice(0, 8)]) : [];
      const [placed] = await withCasePlaces(this.db, [c]);
      // Where it moves up to when time runs out (never past the client's seat), its queue, and the unit's voters
      const [more] = await q(
        `select (select name from public.queues where id = $1) as queue_name, (select kind from public.queues where id = $1) as queue_kind,
                -- an LGA room's case goes to the next room up first; at the top level, to the client's top desk
                -- (the client's top room by its desk's name: "Kano South room"; a state room under a national client: "the state room")
                case when app.next_room_level($2, $3, $5) is distinct from $5 and app.next_room_level($2, $3, $5) <> app.top_room_level($2)
                     then 'the ' || app.next_room_level($2, $3, $5) || ' room'
                     else (select name from public.queues where id = app.top_queue($2, $3)) end as top_room,
                app.top_queue($2, $3) = $1 and app.next_room_level($2, $3, $5) is not distinct from $5 as at_top,
                (select registered_voters from public.polling_units where code = $4) as registered`,
        [c.queue_id, user.tid, c.pu_code ?? c.area_code, c.pu_code, c.room_level]);
      return { case: { ...placed, ...more }, incidents, alerts, events, suggestions, channelId: channel?.id ?? null, messages, liveView: liveView ?? null,
               latestResult: result ?? null, people, contacts, mergeTargets: await withCasePlaces(this.db, mergeTargets) };
    });
  }

  private act(user: AuthUser, fn: string, args: Record<string, unknown>) {
    return this.db.asUser(user, (q) => callFn(q, fn, args));
  }

  @Post('cases/:id/acknowledge') @HttpCode(204) @Roles(...ROOM)
  async ack(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) { await this.act(u, 'acknowledge_case', { p_case: id }); }

  @Post('cases/:id/notes') @HttpCode(204)
  async note(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() b: TextDto) { await this.act(u, 'add_case_note', { p_case: id, p_body: b.text }); }

  // ---- Coordinators in the field: issues in their own area ----
  @Post('cases/:id/field-note') @HttpCode(204) @Roles(...ROOM, 'coordinator')
  @ApiOperation({ summary: 'A note or an answer on an issue in your area (coordinators)' })
  async fieldNote(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() b: TextDto) {
    await this.act(u, 'field_case_note', { p_case: id, p_body: b.text });
  }

  @Post('cases/:id/raise') @HttpCode(204) @Roles(...ROOM, 'coordinator')
  @ApiOperation({ summary: 'Send an issue in your area up to the top room; "serious" also makes it critical (coordinators)' })
  async raise(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() b: RaiseDto) {
    await this.act(u, 'field_escalate_case', { p_case: id, p_reason: b.text, p_serious: !!b.serious });
  }

  @Post('cases/:id/resolve') @HttpCode(204) @Roles(...ROOM)
  async resolve(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() b: TextDto) { await this.act(u, 'resolve_case', { p_case: id, p_outcome: b.text }); }

  @Post('cases/:id/close') @HttpCode(204) @Roles(...SUPERVISORS)
  async close(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) { await this.act(u, 'close_case', { p_case: id }); }

  @Post('cases/:id/reopen') @HttpCode(204) @Roles(...ROOM)
  async reopen(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() b: TextDto) { await this.act(u, 'reopen_case', { p_case: id, p_reason: b.text }); }

  @Post('cases/:id/escalate') @HttpCode(204) @Roles(...ROOM)
  async escalate(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() b: TextDto) { await this.act(u, 'escalate_case', { p_case: id, p_reason: b.text }); }

  @Post('cases/:id/severity') @HttpCode(204) @Roles(...ROOM)
  async severity(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() b: SeverityDto) {
    await this.act(u, 'change_case_severity', { p_case: id, p_severity: b.severity, p_reason: b.reason });
  }

  @Post('cases/:id/reassign') @HttpCode(204) @Roles(...SUPERVISORS)
  async reassign(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() b: ToDto) { await this.act(u, 'reassign_case', { p_case: id, p_to: b.to }); }

  @Post('cases/:id/tasks') @HttpCode(204) @Roles(...ROOM)
  @ApiOperation({ summary: 'Send a task to someone in the field (app and SMS)' })
  async task(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() b: TaskDto) { await this.act(u, 'send_case_task', { p_case: id, p_to: b.to, p_body: b.text, p_type: b.type }); }

  @Post('cases/:id/merge') @HttpCode(204) @Roles(...SUPERVISORS)
  async merge(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() b: MergeDto) { await this.act(u, 'merge_cases', { p_source: id, p_target: b.target }); }

  @Post('case-merges/:id/undo') @HttpCode(204) @Roles(...SUPERVISORS)
  async undo(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) { await this.act(u, 'undo_merge', { p_merge: id }); }

  @Post('case-suggestions/:id/decide') @HttpCode(204) @Roles(...SUPERVISORS)
  async decide(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() b: DecideDto) { await this.act(u, 'decide_suggestion', { p_suggestion: id, p_accept: b.accept }); }

  @Post('cases/:id/live-view') @Roles(...ROOM) @Addon('liveVideo')
  @ApiOperation({ summary: 'Ask the agent at the unit to show it on video' })
  async liveView(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() b: LiveViewDto) {
    return { requestId: await this.act(u, 'request_live_view', { p_case: id, p_agent: b.agentId }) };
  }
}

/** '19-28-02-003' → ['19-28-02', '19-28', '19'] (the coordinator levels above a unit, nearest first). */
export function chainOf(area: string): string[] {
  const parts = area.split('-');
  const out: string[] = [];
  for (let n = Math.min(parts.length, 3); n >= 1; n--) out.push(parts.slice(0, n).join('-'));
  return out;
}
