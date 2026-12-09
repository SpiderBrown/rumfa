// Field tasks: from the room, from a coordinator above (state → LGA → ward → their agents and volunteers), or made
// by Rumfa from what the team reports (an agent not checked in once voting starts, a problem at one of their units).
// Each task has a type, with its own steps: go there (on my way, arrived: checked against where it is), phone call
// (calling, with tries counted), check and report (checking), or simple (done). The person doing it can change the
// type. They clear by themselves when the right thing happens. The room, and whoever gave the task, see it all.
import { BadRequestException, Body, Controller, ForbiddenException, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsIn, IsNumber, IsOptional, IsString, IsUUID, Length, Matches, Max, MaxLength, Min } from 'class-validator';
import { CurrentUser, Roles } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';
import { Db } from '../database/db.service';
import { elections } from '../common/fn';
import { metres } from '../shared';
import { UNIT_LOC_COLS, unitLocationSql } from './unit-locations.controller';
import { ROOM } from './roles';
import { TASK_TYPES } from '../common/rules';
import { touchChannel } from './chat-tools';
export { TASK_TYPES };

const TYPE_TEXT: Record<string, string> = { go_there: 'Go there', phone_call: 'Phone call', check_report: 'Check and report', simple: 'Simple task' };
/** Every status any type uses (old apps send on_way / arrived / done whatever the type) */
const STEPS = ['open', 'started', 'on_way', 'arrived', 'done'] as const;
const STEP_TEXT: Record<string, string> = { open: 'Back to open', started: 'Started', on_way: 'On my way', arrived: 'Arrived', done: 'Done' };
const STARTED_TEXT: Record<string, string> = { phone_call: 'Calling', check_report: 'Checking', go_there: 'Started', simple: 'Started' };
const OUTCOMES = ['sorted', 'not_sorted', 'false_alarm'] as const;
const OUTCOME_TEXT: Record<string, string> = { sorted: 'Sorted', not_sorted: 'Not sorted, needs more help', false_alarm: 'False alarm' };
const TRIES = ['answered', 'no_answer', 'busy', 'off'] as const;
const TRY_TEXT: Record<string, string> = { answered: 'Call answered', no_answer: 'Called, no answer', busy: 'Called, line busy', off: 'Called, phone off' };
/** After this many calls not answered, the app suggests going there instead */
export const SUGGEST_VISIT_AFTER = 3;

class StatusDto {
  @ApiProperty({ enum: STEPS }) @IsIn(STEPS as unknown as string[]) status: (typeof STEPS)[number];
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) note?: string;
  @ApiPropertyOptional({ enum: OUTCOMES, description: 'When reporting back' }) @IsOptional() @IsIn(OUTCOMES as unknown as string[]) outcome?: string;
  @ApiPropertyOptional({ description: 'Where I am (when arriving)' }) @IsOptional() @IsNumber() @Min(-90) @Max(90) lat?: number;
  @ApiPropertyOptional() @IsOptional() @IsNumber() @Min(-180) @Max(180) lng?: number;
}
class ProgressDto {
  @ApiProperty({ enum: [0, 25, 50, 75, 100], description: 'How far, in %: 100 is done' }) @IsIn([0, 25, 50, 75, 100]) percent: number;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) note?: string;
}
class NoteDto { @ApiProperty() @IsString() @Length(1, 1000) body: string; }
class TypeDto { @ApiProperty({ enum: TASK_TYPES }) @IsIn(TASK_TYPES as unknown as string[]) type: string; }
class TryDto {
  @ApiProperty({ enum: TRIES }) @IsIn(TRIES as unknown as string[]) result: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(500) note?: string;
}
class NewTaskDto {
  @ApiProperty() @IsUUID() to: string;
  @ApiProperty({ enum: TASK_TYPES }) @IsIn(TASK_TYPES as unknown as string[]) type: string;
  @ApiProperty() @IsString() @Length(2, 120) title: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) body?: string;
  @ApiPropertyOptional({ enum: ['urgent', 'high', 'normal'] }) @IsOptional() @IsIn(['urgent', 'high', 'normal']) priority?: string;
  @ApiPropertyOptional({ description: 'The person it is about (e.g. an agent to call)' }) @IsOptional() @IsUUID() about?: string;
  @ApiPropertyOptional() @IsOptional() @Matches(/^\d{2}-\d{2}-\d{2}-\d{3}$/) pu?: string;
}

const COLS = `t.id, t.kind, t.task_type, t.title, t.body, t.priority, t.status, t.pu_code, t.case_id, t.created_at, t.seen_at, t.started_at,
  t.on_way_at, t.arrived_at, t.done_at, t.cleared_at, t.cleared_reason, t.assignee_id, t.created_by, t.tries, t.missed, t.last_try_at,
  t.arrived_distance_m, t.outcome, t.group_task_id, t.progress,
  (select g.channel_id from public.group_tasks g where g.id = t.group_task_id) as group_channel_id,
  pu.name as pu_name, ${UNIT_LOC_COLS},
  -- the unit's agent: who to call for directions when nobody has pinned it
  (select json_build_object('id', v.id, 'full_name', v.full_name, 'phone', v.phone, 'role', v.role, 'area_code', v.area_code)
     from public.volunteers v where t.pu_code is not null and v.tenant_id = t.tenant_id and v.area_code = t.pu_code and v.role = 'agent'
      and v.status = 'active' order by v.full_name limit 1) as pu_agent,
  case when a.id is null then null else json_build_object('id', a.id, 'full_name', a.full_name, 'phone', a.phone, 'role', a.role, 'area_code', a.area_code) end as about,
  (select v.full_name from public.volunteers v where v.id = t.created_by) as created_by_name,
  (select json_build_object('id', v.id, 'full_name', v.full_name, 'phone', v.phone, 'role', v.role, 'area_code', v.area_code)
     from public.volunteers v where v.id = t.assignee_id) as assignee,
  (select c.status from public.cases c where c.id = t.case_id) as case_status,
  (select n.body from public.field_task_notes n where n.task_id = t.id order by n.at desc limit 1) as last_note,
  (select json_build_object('lat', g.lat, 'lng', g.lng, 'accuracy_m', g.accuracy_m, 'at', g.captured_at)
     from public.incidents i join public.field_geotags g on g.tenant_id = i.tenant_id and g.client_id = i.client_id and g.kind = 'incident'
    where t.case_id is not null and i.case_id = t.case_id order by i.reported_at limit 1) as geo`;
const FROM = `from public.field_tasks t left join public.volunteers a on a.id = t.about_id left join public.polling_units pu on pu.code = t.pu_code ${unitLocationSql('t.tenant_id', 't.pu_code')}`;

@ApiTags('Tasks')
@ApiBearerAuth()
@Controller('tasks')
export class TasksController {
  constructor(private readonly db: Db) {}

  @Get('mine') @Roles('coordinator', 'agent', 'volunteer')
  @ApiOperation({ summary: 'My tasks: open ones first (urgent first), then those finished or cleared in the last 7 days' })
  mine(@CurrentUser() u: AuthUser, @Query('all') all?: string) {
    return this.db.system(
      `select ${COLS} ${FROM}
        where t.tenant_id = $1 and t.assignee_id = $2 and (t.status not in ('done', 'cleared') or ($3 and coalesce(t.done_at, t.cleared_at, t.created_at) > now() - interval '7 days'))
        order by (t.status in ('done', 'cleared')), case t.priority when 'urgent' then 0 when 'high' then 1 else 2 end, t.created_at desc limit 100`,
      [u.tid, u.mid, all === '1' || all === 'true']);
  }

  @Get('sent') @Roles('coordinator')
  @ApiOperation({ summary: 'Tasks I gave: open ones first, then those finished in the last 7 days' })
  sent(@CurrentUser() u: AuthUser) {
    return this.db.system(
      `select ${COLS} ${FROM}
        where t.tenant_id = $1 and t.created_by = $2 and t.kind = 'direct'
          and (t.status not in ('done', 'cleared') or coalesce(t.done_at, t.cleared_at, t.created_at) > now() - interval '7 days')
        order by (t.status in ('done', 'cleared')), t.created_at desc limit 100`, [u.tid, u.mid]);
  }

  @Get('people') @Roles('coordinator', ...ROOM)
  @ApiOperation({ summary: 'Who I can give a task to (a coordinator: the level just below, in my area; the room: anyone in the field)' })
  people(@CurrentUser() u: AuthUser, @Query('q') q?: string) {
    return this.db.system(
      `select v.id, v.full_name, v.role, v.level, v.area_code, v.phone,
              coalesce(pu.name, w.name, l.name) as place
         from public.volunteers v
         left join public.polling_units pu on pu.code = v.area_code
         left join public.wards w on w.code = v.area_code
         left join public.lgas l on l.code = v.area_code
        where v.tenant_id = $1 and app.can_task($1, $2, $3, v.id)
          and ($4 = '' or v.full_name ilike '%' || $4 || '%' or v.phone like '%' || $4 || '%' or v.area_code like $4 || '%')
        order by length(v.area_code), v.area_code, v.full_name limit 200`,
      [u.tid, u.mid, ROOM.includes(u.role as never), (q ?? '').trim().slice(0, 60)]);
  }

  @Post() @HttpCode(201) @Roles('coordinator', ...ROOM)
  @ApiOperation({ summary: 'Give someone a task: down my chain (state → LGA coordinators → ward coordinators → agents and volunteers); the room, anyone' })
  async create(@CurrentUser() u: AuthUser, @Body() d: NewTaskDto) {
    const room = ROOM.includes(u.role as never);
    const [ok] = await this.db.system(`select app.can_task($1, $2, $3, $4) as ok`, [u.tid, u.mid, room, d.to]);
    if (!ok?.ok) throw new ForbiddenException(room ? 'That person is not in the field team' : 'You can only give tasks to the people just below you in your area');
    if (d.about) {
      const [a] = await this.db.system(`select 1 from public.volunteers where id = $1 and tenant_id = $2`, [d.about, u.tid]);
      if (!a) throw new BadRequestException('Unknown person');
    }
    const { live } = await elections((sql, p) => this.db.system(sql, p), u.tid);
    const [r] = await this.db.system(
      `select app.open_field_task($1, $2, $3, 'direct', $4, $5, $6, $7, $8, null, $9, $10, $11) as id`,
      [u.tid, live, d.to, d.title.trim(), d.body?.trim() || null, d.priority ?? 'normal', d.about ?? null, d.pu ?? null, u.mid,
       `direct:${crypto.randomUUID()}`, d.type]);
    return this.one(u, r.id);
  }

  @Get('case/:caseId') @Roles(...ROOM)
  @ApiOperation({ summary: 'Tasks sent from one case, with where each one is (for the room)' })
  forCase(@CurrentUser() u: AuthUser, @Param('caseId', ParseUUIDPipe) id: string) {
    return this.db.system(`select ${COLS} ${FROM} where t.tenant_id = $1 and t.case_id = $2 order by t.created_at desc limit 50`, [u.tid, id]);
  }

  @Get('about/:volunteerId') @Roles('coordinator', ...ROOM)
  @ApiOperation({ summary: 'Tasks about one person, and tasks I gave them (for their profile page)' })
  about(@CurrentUser() u: AuthUser, @Param('volunteerId', ParseUUIDPipe) id: string) {
    return this.db.system(
      `select ${COLS} ${FROM} where t.tenant_id = $1 and (t.about_id = $2 or t.assignee_id = $2) and (t.assignee_id = $3 or t.created_by = $3 or $4) order by t.created_at desc limit 30`,
      [u.tid, id, u.mid, ROOM.includes(u.role as never)]);
  }

  @Get(':id') @Roles('coordinator', 'agent', 'volunteer', ...ROOM)
  @ApiOperation({ summary: 'One task with its notes; opening it as the assignee marks it seen' })
  async one(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    const t = await this.find(u, id);
    if (t.assignee_id === u.mid && !t.seen_at) {
      await this.db.system(`update public.field_tasks set seen_at = now() where id = $1 and seen_at is null`, [id]);
      t.seen_at = new Date().toISOString();
    }
    const notes = await this.db.system(
      `select n.id, n.kind, n.body, n.at, v.full_name as author from public.field_task_notes n left join public.volunteers v on v.id = n.author_id
        where n.task_id = $1 order by n.at`, [id]);
    return { ...t, notes };
  }

  @Post(':id/status') @HttpCode(200) @Roles('coordinator', 'agent', 'volunteer')
  @ApiOperation({ summary: 'Where I am with it: started (calling, checking), on my way, arrived, done (or back to open)' })
  async status(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() d: StatusDto) {
    const t = await this.find(u, id);
    if (t.assignee_id !== u.mid) throw new ForbiddenException('Not your task');
    const col = ({ started: 'started_at', on_way: 'on_way_at', arrived: 'arrived_at', done: 'done_at' } as Record<string, string>)[d.status];
    // Arriving: how far from where the task is (where the issue was reported from, else the unit)
    const target = t.geo ?? (t.pu_lat != null && t.pu_lng != null ? { lat: Number(t.pu_lat), lng: Number(t.pu_lng) } : null);
    const here = d.status === 'arrived' && d.lat != null && d.lng != null ? { lat: d.lat, lng: d.lng } : null;
    const dist = here && target ? metres(here, { lat: Number(target.lat), lng: Number(target.lng) }) : null;
    await this.db.system(
      `update public.field_tasks set status = $2, seen_at = coalesce(seen_at, now())${col ? `, ${col} = coalesce(${col}, now())` : ''},
              started_at = case when $2 in ('on_way', 'arrived', 'done') then coalesce(started_at, now()) else started_at end,
              arrived_lat = coalesce($3, arrived_lat), arrived_lng = coalesce($4, arrived_lng), arrived_distance_m = coalesce($5, arrived_distance_m),
              outcome = case when $2 = 'done' then $6 when $2 = 'open' then null else outcome end,
              progress = case when $2 = 'done' then 100 when $2 = 'open' then null when progress = 100 then null else progress end,
              cleared_at = null, cleared_reason = null where id = $1`,
      [id, d.status, here?.lat ?? null, here?.lng ?? null, dist, d.outcome ?? null]);
    const label = d.status === 'started' ? STARTED_TEXT[t.task_type] ?? 'Started'
      : d.status === 'done' ? (t.task_type === 'simple' ? 'Done' : 'Reported back') : STEP_TEXT[d.status];
    const where = dist == null ? '' : dist <= 300 ? ' (at the place)' : ` (${dist < 1000 ? `${dist} m` : `${(dist / 1000).toFixed(1)} km`} from the place)`;
    const text = `${label}${where}${d.outcome ? `: ${OUTCOME_TEXT[d.outcome]}` : ''}${d.note?.trim() ? `${d.outcome ? '. ' : ': '}${d.note.trim()}` : ''}`;
    await this.note(u, id, text, 'status');
    await this.toCase(u, t, `Task: ${text}`, { task_id: id, status: d.status, outcome: d.outcome ?? null, distance_m: dist });
    if (t.group_channel_id) await touchChannel(this.db, u.tid, t.group_channel_id);
    return this.one(u, id);
  }

  @Post(':id/progress') @HttpCode(200) @Roles('coordinator', 'agent', 'volunteer')
  @ApiOperation({ summary: 'How far I am with it: 0, 25, 50, 75 or 100 % (100 is done). A team task shows everyone\'s progress in the chat' })
  async progress(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() d: ProgressDto) {
    const t = await this.find(u, id);
    if (t.assignee_id !== u.mid) throw new ForbiddenException('Not your task');
    if (t.status === 'cleared') throw new BadRequestException('This task was taken back');
    const done = d.percent === 100;
    await this.db.system(
      `update public.field_tasks set progress = $2, seen_at = coalesce(seen_at, now()),
              status = case when $3 then 'done' when $2 = 0 then 'open' else 'started' end,
              started_at = case when $2 > 0 then coalesce(started_at, now()) else started_at end,
              done_at = case when $3 then coalesce(done_at, now()) else null end
        where id = $1`, [id, d.percent, done]);
    const text = `${done ? 'Done' : `${d.percent}% done`}${d.note?.trim() ? `: ${d.note.trim()}` : ''}`;
    await this.note(u, id, text, 'status');
    if (d.note?.trim()) await this.note(u, id, d.note.trim(), 'note');
    await this.toCase(u, t, `Task: ${text}`, { task_id: id, progress: d.percent });
    if (t.group_channel_id) await touchChannel(this.db, u.tid, t.group_channel_id);
    return this.one(u, id);
  }

  @Post(':id/type') @HttpCode(200) @Roles('coordinator', 'agent', 'volunteer', ...ROOM)
  @ApiOperation({ summary: 'Change the task type: whoever gave it, or the room. The person doing it may only turn a call that keeps going unanswered into a visit' })
  async type(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() d: TypeDto) {
    const t = await this.find(u, id);
    if (t.status === 'done' || t.status === 'cleared') throw new BadRequestException('This task is finished');
    if (t.task_type === d.type) return this.one(u, id);
    const giver = t.created_by === u.mid || ROOM.includes(u.role as never);
    const unanswered = t.assignee_id === u.mid && t.task_type === 'phone_call' && d.type === 'go_there' && t.missed >= SUGGEST_VISIT_AFTER;
    if (!giver && !unanswered) throw new ForbiddenException('Only whoever gave the task can change it');
    // Steps that the new type does not have go back to open (what was done stays in the notes)
    await this.db.system(
      `update public.field_tasks set task_type = $2,
              status = case when $2 = 'go_there' and status = 'started' then 'open'
                            when $2 <> 'go_there' and status in ('on_way', 'arrived') then 'started' else status end
        where id = $1`, [id, d.type]);
    const text = `Changed to ${TYPE_TEXT[d.type]}`;
    await this.note(u, id, text, 'status');
    await this.toCase(u, t, `Task: ${text}`, { task_id: id, type: d.type });
    return this.one(u, id);
  }

  @Post(':id/tries') @HttpCode(200) @Roles('coordinator', 'agent', 'volunteer')
  @ApiOperation({ summary: 'A call made for a phone task, and whether it was answered (after 3 not answered, the app suggests going there)' })
  async tried(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() d: TryDto) {
    const t = await this.find(u, id);
    if (t.assignee_id !== u.mid) throw new ForbiddenException('Not your task');
    if (t.status === 'done' || t.status === 'cleared') throw new BadRequestException('This task is finished');
    await this.db.system(
      `update public.field_tasks set tries = tries + 1, missed = missed + case when $2 then 0 else 1 end, last_try_at = now(),
              seen_at = coalesce(seen_at, now()), started_at = coalesce(started_at, now()),
              status = case when status = 'open' then 'started' else status end where id = $1`, [id, d.result === 'answered']);
    const text = `${TRY_TEXT[d.result]}${d.note?.trim() ? `: ${d.note.trim()}` : ''}`;
    await this.note(u, id, text, 'status');
    await this.toCase(u, t, `Task: ${text}`, { task_id: id, call: d.result });
    return this.one(u, id);
  }

  @Post(':id/cancel') @HttpCode(200) @Roles('coordinator', ...ROOM)
  @ApiOperation({ summary: 'Take back a task I gave (it clears, with my name)' })
  async cancel(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    const t = await this.find(u, id);
    if (t.created_by !== u.mid && !ROOM.includes(u.role as never)) throw new ForbiddenException('Only whoever gave the task can take it back');
    const [me] = await this.db.system(`select full_name from public.volunteers where id = $1`, [u.mid]);
    await this.db.system(`select app.clear_field_tasks(array[$1::uuid], $2)`, [id, `Taken back by ${me?.full_name ?? 'whoever gave it'}`]);
    return this.one(u, id);
  }

  @Post(':id/notes') @HttpCode(200) @Roles('coordinator', 'agent', 'volunteer', ...ROOM)
  @ApiOperation({ summary: 'Add a note, e.g. "agent not reachable", "I am going to the PU"' })
  async addNote(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() d: NoteDto) {
    const t = await this.find(u, id);
    await this.note(u, id, d.body.trim(), 'note');
    await this.toCase(u, t, `Task note: ${d.body.trim()}`, { task_id: id });
    return this.one(u, id);
  }

  private async note(u: AuthUser, id: string, body: string, kind: 'note' | 'status') {
    await this.db.system(`insert into public.field_task_notes (tenant_id, task_id, author_id, kind, body) values ($1, $2, $3, $4, $5)`,
      [u.tid, id, u.mid, kind, body]);
  }

  /** Tell the room on the case, when the task is about one */
  private async toCase(u: AuthUser, t: { case_id: string | null }, body: string, data: Record<string, unknown>) {
    if (!t.case_id) return;
    await this.db.system(`insert into public.case_events (tenant_id, case_id, kind, actor_id, body, data) values ($1, $2, 'note', $3, $4, $5)`,
      [u.tid, t.case_id, u.mid, body, JSON.stringify(data)]);
  }

  /** The assignee, whoever gave it, and the room can see a task */
  private async find(u: AuthUser, id: string) {
    const [t] = await this.db.system(`select ${COLS} ${FROM} where t.id = $1 and t.tenant_id = $2`, [id, u.tid]);
    if (!t) throw new NotFoundException();
    if (t.assignee_id !== u.mid && t.created_by !== u.mid && !ROOM.includes(u.role as never)) throw new NotFoundException();
    return t;
  }
}
