import { BadRequestException, Body, Controller, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { ArrayMinSize, IsArray, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { CurrentUser, Roles } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';
import { Db } from '../database/db.service';
import { ProvidersService } from '../common/providers.service';
import { AppCallsService, GROUP_CALLERS } from './app-calls.service';
import { MessageAlerts } from './message-alerts';

/** How many people one voice message can go to */
export const ANNOUNCE_MAX = 3000;

class AudienceDto {
  @ApiProperty() @IsString() @MaxLength(20) area: string;
  @ApiProperty({ enum: ['coordinator', 'agent', 'volunteer'], isArray: true }) @IsArray() @ArrayMinSize(1) @IsIn(['coordinator', 'agent', 'volunteer'], { each: true }) roles: string[];
}
class AnnounceDto extends AudienceDto {
  @ApiProperty({ description: 'From POST /media/upload-url (kind announcement): a WAV or MP3' }) @IsString() @MaxLength(300) audioPath: string;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1) @Max(120) durationS?: number;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(120) title?: string;
  @ApiPropertyOptional({ description: 'Hours to keep trying people out of network' }) @IsOptional() @IsInt() @Min(1) @Max(12) hours?: number;
}

/**
 * Voice messages (My field team): record a short message once. It arrives at once in the app, as a voice note in
 * the area's group chat (with a notification); and, when Africa's Talking voice is set up, everyone of the chosen
 * roles also gets a phone call that plays it, tried again later when out of network. The worker places the calls.
 */
@ApiTags('Voice messages')
@ApiBearerAuth()
@Controller('announcements/voice')
@Roles(...GROUP_CALLERS)
export class AnnouncementsController {
  constructor(private readonly db: Db, private readonly appCalls: AppCallsService, private readonly providers: ProvidersService,
              private readonly alerts: MessageAlerts) {}

  @Post('preview') @HttpCode(200)
  @ApiOperation({ summary: 'Who a voice message to these roles in this area would call' })
  async preview(@CurrentUser() u: AuthUser, @Body() d: AudienceDto) {
    const a = await this.appCalls.groupAudience(u, d.area, d.roles, ANNOUNCE_MAX);
    return { count: a.people.length, more: a.more, names: a.people.slice(0, 5).map((p) => p.full_name), canCall: this.providers.atVoiceReady() };
  }

  @Post() @HttpCode(200)
  @ApiOperation({ summary: 'Send a recorded voice message: in the app at once (area chat), and as phone calls when voice is set up' })
  async send(@CurrentUser() u: AuthUser, @Body() d: AnnounceDto) {
    if (!d.audioPath.startsWith(`${u.tid}/announcement/`)) throw new BadRequestException('Record the message first');
    const a = await this.appCalls.groupAudience(u, d.area, d.roles, ANNOUNCE_MAX);
    if (!a.people.length) throw new BadRequestException('Nobody to send it to there');
    if (a.more) throw new BadRequestException(`Up to ${ANNOUNCE_MAX} people in one message. Choose a smaller area or fewer roles.`);
    const canCall = this.providers.atVoiceReady();
    const r = await this.db.systemTx(async (q) => {
      // Without phone calls the message is done once it is in the app (nothing left waiting as "sending")
      const [m] = await q(
        `insert into public.voice_announcements (tenant_id, created_by, title, area_code, roles, audio_path, duration_s, ends_at, status)
         values ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(hours => $8), $9) returning id`,
        [u.tid, u.mid, d.title?.trim() || 'Voice message', d.area, a.roles, d.audioPath, d.durationS ?? null, d.hours ?? 3, canCall ? 'sending' : 'done']);
      if (canCall) await q(
        `insert into public.voice_announcement_calls (announcement_id, tenant_id, volunteer_id, phone)
         select $1, $2, v.id, v.phone from public.volunteers v where v.id = any($3) and v.phone is not null`,
        [m.id, u.tid, a.people.map((p) => p.id)]);
      return { id: m.id as string, people: a.people.length, canCall };
    });
    // In the app: a voice note in each listener's own team chat (an agent's ward team, a coordinator's team above
    // them), so it arrives where they look, with a notification. One message per team, whoever is in it.
    const title = `${d.title?.trim() || 'Voice message'}${d.durationS ? ` (${d.durationS}s)` : ''}`;
    const posted = await this.db.systemTx(async (q) => {
      const teams = await q<{ kind: string; code: string }>(
        `select distinct t.kind, t.code from public.volunteers v cross join lateral app.member_team(v.role, v.level, v.area_code, v.tenant_id) t
          where v.id = any($1) and t.kind is not null`, [a.people.map((p) => p.id)]);
      if (!teams.length) return [];
      await q(`insert into public.channels (tenant_id, kind, area_code, name)
               select $1, k, c, initcap(k) || ' ' || c from unnest($2::text[], $3::text[]) x(k, c)
               on conflict (tenant_id, kind, area_code) do nothing`, [u.tid, teams.map((t) => t.kind), teams.map((t) => t.code)]);
      return q<{ id: string; channel_id: string }>(
        `insert into public.messages (tenant_id, channel_id, sender_id, kind, body, media_path)
         select $1, c.id, $2, 'voice', $3, $4 from public.channels c join unnest($5::text[], $6::text[]) x(k, code) on c.kind = x.k and c.area_code = x.code
          where c.tenant_id = $1 returning id, channel_id`,
        [u.tid, u.mid, title, d.audioPath, teams.map((t) => t.kind), teams.map((t) => t.code)]);
    });
    // A notification to each listener (not to everyone else in those teams)
    if (posted.length) {
      const [me] = await this.db.system(`select full_name from public.volunteers where id = $1`, [u.mid]);
      await this.db.system(
        `insert into public.outbox (tenant_id, channel, to_volunteer, template, data)
         select $1, 'push', v.id, 'new_message', jsonb_build_object('channel_id', c.id, 'message_id', m.id, 'sender', $3::text, 'text', $4::text, 'kind', c.kind)
           from public.volunteers v cross join lateral app.member_team(v.role, v.level, v.area_code, v.tenant_id) t
           join public.channels c on c.tenant_id = v.tenant_id and c.kind = t.kind and c.area_code = t.code
           join unnest($5::uuid[], $6::uuid[]) m(id, ch) on m.ch = c.id
          where v.id = any($2)`,
        [u.tid, a.people.map((p) => p.id), me?.full_name ?? 'Your coordinator', `🎤 ${title}`.slice(0, 140),
          posted.map((m) => m.id), posted.map((m) => m.channel_id)]).catch(() => undefined);
    }
    const inApp = posted.length > 0;
    return { ...r, inApp };
  }

  /** Recent voice messages (mine; supervisors and admins see all) with how many have heard it */
  @Get()
  list(@CurrentUser() u: AuthUser) {
    return this.db.system(
      `select a.id, a.title, a.area_code, a.roles, a.duration_s, a.status, a.created_at, a.ends_at, v.full_name as sender,
              (select json_object_agg(status, n) from (select status, count(*)::int n from public.voice_announcement_calls c where c.announcement_id = a.id group by status) s) as counts
         from public.voice_announcements a join public.volunteers v on v.id = a.created_by
        where a.tenant_id = $1 and (a.created_by = $2 or $3) order by a.created_at desc limit 20`,
      [u.tid, u.mid, ['supervisor', 'admin'].includes(u.role)]);
  }

  @Get(':id')
  async one(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    const [a] = await this.db.system(`select * from public.voice_announcements where id = $1 and tenant_id = $2 and (created_by = $3 or $4)`,
      [id, u.tid, u.mid, ['supervisor', 'admin'].includes(u.role)]);
    if (!a) throw new NotFoundException('Voice message not found');
    const people = await this.db.system(
      `select c.volunteer_id as id, v.full_name, v.role, v.area_code, c.status, c.attempts, c.next_try_at, c.heard_s
         from public.voice_announcement_calls c join public.volunteers v on v.id = c.volunteer_id where c.announcement_id = $1 order by v.full_name`, [id]);
    return { ...a, people };
  }

  @Post(':id/cancel') @HttpCode(200)
  async cancel(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    const [a] = await this.db.system(
      `update public.voice_announcements set status = 'cancelled' where id = $1 and tenant_id = $2 and (created_by = $3 or $4) and status = 'sending' returning id`,
      [id, u.tid, u.mid, ['supervisor', 'admin'].includes(u.role)]);
    if (a) await this.db.system(`update public.voice_announcement_calls set status = 'cancelled', updated_at = now() where announcement_id = $1 and status in ('waiting','no_answer','busy','failed')`, [id]);
    return { status: 'cancelled' };
  }
}
