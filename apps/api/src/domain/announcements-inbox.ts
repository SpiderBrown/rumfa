import { BadRequestException, Controller, Get, HttpCode, Injectable, NotFoundException, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';
import { Db } from '../database/db.service';
import { publishChange } from '../live/live-bus';
import { ROOM } from './roles';

export interface NewAnnouncement {
  kind: 'text' | 'voice';
  /** the text; for a voice message its title */
  body: string;
  mediaPath?: string | null;
  durationS?: number | null;
  area: string;
  audience?: string;
  voiceAnnouncementId?: string | null;
  /** who it reaches (already checked against the sender's area) */
  to: string[];
  /** of those, who also gets it by SMS (written announcements, when the client allows it) */
  sms?: string[];
}

/**
 * Announcements go to an inbox of their own in the app (the megaphone in the top bar), to everyone they cover at any
 * level, with a notification. Stored once; each person's copy knows when they saw it.
 */
@Injectable()
export class AnnouncementsInbox {
  constructor(private readonly db: Db) {}

  async deliver(u: AuthUser, a: NewAnnouncement): Promise<{ id: string; sent: number; sms: number }> {
    const to = [...new Set(a.to)].filter((id) => id !== u.mid);
    if (!to.length) throw new BadRequestException('Nobody to send it to there');
    const [me] = await this.db.system(`select full_name from public.volunteers where id = $1`, [u.mid]);
    const id = await this.db.systemTx(async (q) => {
      const [row] = await q<{ id: string }>(
        `insert into public.announcements (tenant_id, sender_id, kind, body, media_path, duration_s, area_code, audience, voice_announcement_id)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
        [u.tid, u.mid, a.kind, a.body, a.mediaPath ?? null, a.durationS ?? null, a.area, a.audience ?? 'all', a.voiceAnnouncementId ?? null]);
      await q(`insert into public.announcement_recipients (announcement_id, volunteer_id, tenant_id) select $1, x, $2 from unnest($3::uuid[]) x on conflict do nothing`,
        [row.id, u.tid, to]);
      // A notification to each (the push opens the inbox); by SMS too where asked
      const title = a.kind === 'voice' ? `🎤 ${a.body}` : a.body;
      const data = { announcement_id: row.id, sender: me?.full_name ?? 'Your coordinator', text: title.slice(0, 140) };
      await q(`insert into public.outbox (tenant_id, channel, to_volunteer, template, data) select $1, 'push', x, 'announcement', $3 from unnest($2::uuid[]) x`,
        [u.tid, to, JSON.stringify(data)]);
      const sms = (a.sms ?? []).filter((x) => to.includes(x));
      if (sms.length) await q(
        `insert into public.outbox (tenant_id, channel, to_volunteer, template, data) select $1, 'sms', x, 'announcement_sms', $3 from unnest($2::uuid[]) x`,
        [u.tid, sms, JSON.stringify({ text: `${me?.full_name ?? 'Your coordinator'}: ${a.body}` })]);
      return row.id;
    });
    // Open apps update their megaphone at once (the notification is for closed ones)
    publishChange({ t: 'announcements', op: 'insert', id, tenant_id: u.tid, recipients: to });
    return { id, sent: to.length, sms: (a.sms ?? []).filter((x) => to.includes(x)).length };
  }
}

/** Who may see an announcement's "seen by": its sender, and supervisors and admins of the client */
const SEES_ALL = ['supervisor', 'admin'];

@ApiTags('Announcements')
@ApiBearerAuth()
@Controller('announcements')
export class AnnouncementsInboxController {
  constructor(private readonly db: Db) {}

  @Get('inbox')
  @ApiOperation({ summary: 'My announcements, newest first, with who sent them; unread is how many I have not seen' })
  async inbox(@CurrentUser() u: AuthUser, @Query('before') before?: string) {
    const items = await this.db.system(
      `select a.id, a.kind, a.body, a.duration_s, a.area_code, a.created_at, r.seen_at,
              s.id as sender_id, s.full_name as sender, s.role as sender_role, s.level as sender_level, s.area_code as sender_area,
              coalesce(st.name, l.name, w.name) as sender_place
         from public.announcement_recipients r
         join public.announcements a on a.id = r.announcement_id
         left join public.volunteers s on s.id = a.sender_id
         left join public.states st on s.level = 'state' and st.code = s.area_code
         left join public.lgas l on s.level = 'lga' and l.code = s.area_code
         left join public.wards w on s.level = 'ward' and w.code = s.area_code
        where r.volunteer_id = $1 and r.tenant_id = $2 and ($3::timestamptz is null or a.created_at < $3)
        order by a.created_at desc limit 50`,
      [u.mid, u.tid, before && !Number.isNaN(Date.parse(before)) ? before : null]);
    const [{ n }] = await this.db.system(`select count(*)::int as n from public.announcement_recipients where volunteer_id = $1 and seen_at is null`, [u.mid]);
    return { unread: n, items };
  }

  @Post('inbox/seen') @HttpCode(200)
  @ApiOperation({ summary: 'I have seen these (or all of mine, with no ids)' })
  async seen(@CurrentUser() u: AuthUser, @Query('ids') ids?: string) {
    const list = (ids ?? '').split(',').filter((x) => /^[0-9a-f-]{36}$/.test(x)).slice(0, 200);
    await this.db.system(
      `update public.announcement_recipients set seen_at = now() where volunteer_id = $1 and seen_at is null and ($2::uuid[] = '{}' or announcement_id = any($2))`,
      [u.mid, list]);
    const [{ n }] = await this.db.system(`select count(*)::int as n from public.announcement_recipients where volunteer_id = $1 and seen_at is null`, [u.mid]);
    return { unread: n };
  }

  @Get('sent')
  @ApiOperation({ summary: 'Announcements I sent (supervisors and admins: all of the client), text and voice, with how many have seen each and, for voice messages that rang phones, how the calls went' })
  sent(@CurrentUser() u: AuthUser) {
    return this.db.system(
      `select a.id, a.kind, a.body, a.area_code, a.audience, a.created_at, a.duration_s, a.copied, s.full_name as sender,
              (select count(*)::int from public.announcement_recipients r where r.announcement_id = a.id) as sent,
              (select count(*)::int from public.announcement_recipients r where r.announcement_id = a.id and r.seen_at is not null) as seen,
              -- a voice message's phone calls (when it rang phones): its own id (to stop the calls) and how they went
              a.voice_announcement_id as voice_id, va.status as voice_status,
              (select json_object_agg(status, n) from (select status, count(*)::int n from public.voice_announcement_calls c
                where c.announcement_id = a.voice_announcement_id group by status) x) as calls
         from public.announcements a left join public.volunteers s on s.id = a.sender_id
         left join public.voice_announcements va on va.id = a.voice_announcement_id
        where a.tenant_id = $1 and (a.sender_id = $2 or $3) order by a.created_at desc limit 30`,
      [u.tid, u.mid, SEES_ALL.includes(u.role)]);
  }

  @Get(':id/unseen')
  @ApiOperation({ summary: "Who hasn't seen an announcement yet (to call them)" })
  async unseen(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    const [a] = await this.db.system(`select id from public.announcements where id = $1 and tenant_id = $2 and (sender_id = $3 or $4)`,
      [id, u.tid, u.mid, SEES_ALL.includes(u.role) || ROOM.includes(u.role)]);
    if (!a) throw new NotFoundException('Announcement not found');
    return this.db.system(
      `select v.id, v.full_name, v.phone, v.role, v.area_code from public.announcement_recipients r join public.volunteers v on v.id = r.volunteer_id
        where r.announcement_id = $1 and r.seen_at is null order by v.area_code, v.full_name limit 500`, [id]);
  }
}
