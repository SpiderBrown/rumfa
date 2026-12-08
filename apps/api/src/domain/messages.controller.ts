import { BadRequestException, Body, Controller, Delete, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Query, ServiceUnavailableException, Logger } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { CurrentUser } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';
import { Db } from '../database/db.service';
import { callFn, selectFn } from '../common/fn';
import { ProvidersService } from '../common/providers.service';
import { CALL_MODES, type CallMode, requireCallMode } from '../common/tenant-settings';
import { AppCallsService } from './app-calls.service';
import { describeChannels } from './channel-labels';
import { MessageAlerts } from './message-alerts';
import { publishChange } from '../live/live-bus';
import { runtime } from '../common/runtime';
import { chatCards, leadsChannel } from './chat-tools';

class MessageDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(4000) body?: string;
  @ApiPropertyOptional({ enum: ['text', 'voice', 'photo', 'video'] }) @IsOptional() @IsIn(['text', 'voice', 'photo', 'video']) kind?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(300) mediaPath?: string;
  @ApiProperty() @IsUUID() clientId: string;
}
class PageDto {
  @ApiPropertyOptional() @IsOptional() @IsUUID() before?: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() after?: string;
}
/** A chat's page of messages; a chat opens with at least this many, or every unread one (up to UNREAD_MAX) and a few before */
const PAGE = 40;
const UNREAD_MAX = 300;
class DirectDto { @ApiProperty() @IsUUID() otherId: string; }
class ChannelCallDto {
  @ApiProperty() @IsUUID() personId: string;
  @ApiPropertyOptional({ enum: CALL_MODES, default: 'phone' }) @IsOptional() @IsIn(CALL_MODES) mode?: CallMode;
}

@ApiTags('Messages')
@ApiBearerAuth()
@Controller('channels')
export class MessagesController {
  private readonly log = new Logger('chat');
  constructor(private readonly db: Db, private readonly providers: ProvidersService, private readonly appCalls: AppCallsService,
              private readonly alerts: MessageAlerts) {}

  /** Channels the caller belongs to (the database decides: case, area and direct channels). */
  @Get()
  async list(@CurrentUser() u: AuthUser) {
    const rows = await this.db.asUser(u, (q) => q(
      // newest first, a direct chat's calls counting like messages (a call opens the chat)
      `select c.*, greatest((select max(created_at) from public.messages m where m.channel_id = c.id),
                            (select max(k.started_at) from public.calls k where c.kind = 'direct' and k.group_id is null
                               and least(k.caller_id, k.callee_id) = c.member_a and greatest(k.caller_id, k.callee_id) = c.member_b)) as last_at
         from public.channels c where c.tenant_id = $1 order by last_at desc nulls last, c.created_at desc limit 100`, [u.tid]));
    void this.delivered(u, rows.map((r: any) => r.id));
    return this.withLabels(u, rows);
  }

  /**
   * The person's app has loaded these chats: what others wrote there has reached them (the senders' ✓✓). Only chats
   * with something new from others change, and each change tells the chat at once (live), so the ticks turn there.
   */
  private async delivered(u: AuthUser, ids: string[]) {
    if (!ids.length) return;
    const changed = await this.db.system<{ channel_id: string }>(
      `insert into public.channel_reads as r (channel_id, volunteer_id, last_read_at, last_delivered_at)
       select c, $2, null, now() from unnest($1::uuid[]) c
        where exists (select 1 from public.messages m where m.channel_id = c and m.sender_id is distinct from $2
                        and m.created_at > coalesce((select greatest(x.last_delivered_at, x.last_read_at) from public.channel_reads x
                                                      where x.channel_id = c and x.volunteer_id = $2), '-infinity'))
       on conflict (channel_id, volunteer_id) do update set last_delivered_at = now()
       returning r.channel_id`, [ids, u.mid]).catch(() => []);
    for (const c of changed) publishChange({ t: 'receipts', tenant_id: u.tid, channel_id: c.channel_id, volunteer_id: u.mid });
  }

  /** The other person's ✓✓ times in a direct chat: when their app got my messages, and when they read them */
  private async receipts(channel: any, me: string) {
    if (channel.kind !== 'direct') return null;
    const other = channel.member_a === me ? channel.member_b : channel.member_a;
    const [r] = await this.db.system(
      `select greatest(last_delivered_at, last_read_at) as delivered_at, last_read_at as read_at from public.channel_reads where channel_id = $1 and volunteer_id = $2`,
      [channel.id, other]);
    return { delivered_at: r?.delivered_at ?? null, read_at: r?.read_at ?? null };
  }

  @Get(':id/receipts')
  @ApiOperation({ summary: "A direct chat's ticks: when the other person's app got my messages, and when they read them" })
  async receiptsOf(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    const [channel] = await this.db.asUser(u, (q) => q(`select id, kind, member_a, member_b from public.channels where id = $1 and tenant_id = $2`, [id, u.tid]));
    if (!channel) throw new NotFoundException('Conversation not found');
    return this.receipts(channel, u.mid);
  }

  /** Adds names, the last message and the unread count (see channel-labels). */
  private async withLabels(u: AuthUser, rows: any[]) {
    const info = await describeChannels(this.db, u.mid, rows.map((r) => r.id));
    return rows.map((r) => ({ ...r, ...info.get(r.id) }));
  }

  /** My team chats: the one I lead (lead: true) and the one I am in, led by the coordinator above me */
  @Get('area')
  async area(@CurrentUser() u: AuthUser) {
    const rows = await this.withLabels(u, await this.db.asUser(u, (q) => selectFn(q, 'my_area_channels')));
    return rows.map((r: any) => ({ ...r, lead: u.role === 'coordinator' && r.kind === u.level && r.area_code === u.area }));
  }

  @Post('direct')
  async direct(@CurrentUser() u: AuthUser, @Body() d: DirectDto) {
    return { channelId: await this.db.asUser(u, (q) => callFn(q, 'open_direct_channel', { p_other: d.otherId })) };
  }

  // ---- Groups (the room can open almost every team group: they get a tab of their own) ----------------------------
  /**
   * Team groups the caller can open (ward, LGA, state), three ways:
   *  - view=active: groups with a message in the last two days or unread, unread first then newest (the busy ones)
   *  - view=area: one level of the area tree under `parent` (NG → states → LGAs → wards), each area with its own group
   *    (if it has one) and the unread count and latest message of everything inside it, so a room can follow the
   *    numbers down to where people are talking
   *  - view=all: every group, states then LGAs then wards, by name (200 at a time: offset for the next)
   *  - view=pinned: the groups I pinned (they sit on top of Chats)
   * level (state | lga | ward) and q (a name or code) narrow them; a search looks through all groups, busy or not.
   */
  @Get('groups')
  async groups(@CurrentUser() u: AuthUser, @Query('view') view = 'active', @Query('parent') parentQ?: string,
               @Query('level') level?: string, @Query('q') qQ?: string, @Query('offset') offsetQ?: string) {
    const v = ['all', 'pinned'].includes(view) ? view : 'active';
    const offset = Math.min(Math.max(Number.parseInt(offsetQ ?? '0', 10) || 0, 0), 20_000);
    const lvl = ['state', 'lga', 'ward'].includes(level ?? '') ? level! : null;
    const q = (qQ ?? '').trim().slice(0, 60) || null;
    if (view === 'area') return this.groupTree(u, (parentQ ?? 'NG').trim());
    const rows = await this.db.asUser(u, (qq) => qq(
      // (row-level security: only groups the caller may open)
      `with g as (
         select c.*, (select max(m.created_at) from public.messages m where m.channel_id = c.id) as last_at,
                coalesce(st.name, l.name, w.name) as area_name
           from public.channels c
           left join public.states st on c.kind = 'state' and st.code = c.area_code
           left join public.lgas l on c.kind = 'lga' and l.code = c.area_code
           left join public.wards w on c.kind = 'ward' and w.code = c.area_code
          where c.tenant_id = $1 and c.kind in ('state', 'lga', 'ward') and ($2::text is null or c.kind = $2)
            and ($3::text is null or coalesce(st.name, l.name, w.name, '') ilike '%' || $3 || '%' or c.area_code like $3 || '%' or c.name ilike '%' || $3 || '%')
            and ($4 <> 'pinned' or exists (select 1 from public.group_pins p where p.channel_id = c.id and p.volunteer_id = $5)))
       select g.* from g
        where $4 <> 'active' or $3::text is not null or g.last_at > now() - interval '2 days'
           or exists (select 1 from public.messages m left join public.channel_reads r on r.channel_id = g.id and r.volunteer_id = $5
                       where m.channel_id = g.id and m.created_at > coalesce(r.last_read_at, '-infinity') and m.sender_id is distinct from $5)
        order by case when $4 = 'all' then array_position(array['state', 'lga', 'ward'], g.kind) end, case when $4 = 'all' then g.area_name end,
                 g.last_at desc nulls last
        limit 200 offset $6`, [u.tid, lvl, q, v, u.mid, v === 'all' ? offset : 0]));
    const out = (await this.withLabels(u, rows)).map((r: any) => ({ ...r, pinned: false }));
    const pins = new Set((await this.db.system(`select channel_id from public.group_pins where volunteer_id = $1`, [u.mid])).map((p) => p.channel_id));
    out.forEach((r: any) => { r.pinned = pins.has(r.id); });
    if (v === 'all') return out;
    // unread first, then newest
    const time = (x: any) => (x.last_at ? new Date(x.last_at).getTime() : 0);
    return out.sort((a: any, b: any) => (b.unread > 0 ? 1 : 0) - (a.unread > 0 ? 1 : 0) || time(b) - time(a));
  }

  /** One level of the area tree, with what is going on in each area (its own group and everything inside it) */
  private async groupTree(u: AuthUser, parent: string) {
    if (!/^(NG|\d{2}(-\d{2}){0,1})$/.test(parent)) throw new BadRequestException('Choose a state or LGA');
    const len = parent === 'NG' ? 2 : parent.length === 2 ? 5 : 8;
    const kind = len === 2 ? 'state' : len === 5 ? 'lga' : 'ward';
    const rows = await this.db.asUser(u, (qq) => qq(
      `with g as (
         select c.id, c.kind, c.area_code,
                (select max(m.created_at) from public.messages m where m.channel_id = c.id) as last_at,
                (select count(*)::int from (select 1 from public.messages m left join public.channel_reads r on r.channel_id = c.id and r.volunteer_id = $4
                   where m.channel_id = c.id and m.created_at > coalesce(r.last_read_at, '-infinity') and m.sender_id is distinct from $4 limit 100) x) as unread
           from public.channels c
          where c.tenant_id = $1 and c.kind in ('state', 'lga', 'ward') and ($2 = 'NG' or c.area_code like $2 || '-%')
            and length(c.area_code) >= $3)
       select left(g.area_code, $3) as code,
              (array_agg(g.id) filter (where g.kind = $5 and g.area_code = left(g.area_code, $3)))[1] as channel_id,
              sum(g.unread)::int as unread, max(g.last_at) as last_at, count(*)::int as groups
         from g group by 1 order by max(g.last_at) desc nulls last`, [u.tid, parent, len, u.mid, kind]));
    if (!rows.length) return [];
    const names = await this.db.system(
      `select code, name from public.states where code = any($1) union all select code, name from public.lgas where code = any($1)
       union all select code, name from public.wards where code = any($1)`, [rows.map((r) => r.code)]);
    const nameOf = new Map(names.map((n) => [n.code, n.name]));
    const pins = new Set((await this.db.system(`select channel_id from public.group_pins where volunteer_id = $1`, [u.mid])).map((p) => p.channel_id));
    // each area's own group, as the conversation list has it (to open it with its name and last message)
    const own = rows.filter((r) => r.channel_id).map((r) => r.channel_id);
    const chans = own.length ? await this.withLabels(u, await this.db.asUser(u, (qq) => qq(`select * from public.channels where id = any($1)`, [own]))) : [];
    const chanOf = new Map(chans.map((c: any) => [c.id, c]));
    return rows.map((r) => ({ code: r.code, name: nameOf.get(r.code) ?? r.code, level: kind, channel_id: r.channel_id, pinned: !!r.channel_id && pins.has(r.channel_id),
      unread: r.unread, last_at: r.last_at, groups: r.groups, can_open_inside: kind !== 'ward', channel: r.channel_id ? chanOf.get(r.channel_id) ?? null : null }));
  }

  /** Keep a group on top of Chats, or stop */
  @Post(':id/pin') @HttpCode(204)
  async pin(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    await this.db.asUser(u, async (q) => {
      const [c] = await q(`select id from public.channels where id = $1 and tenant_id = $2 and kind in ('state', 'lga', 'ward')`, [id, u.tid]);
      if (!c) throw new NotFoundException('Group not found');
      await q(`insert into public.group_pins (volunteer_id, channel_id, tenant_id) values ($1, $2, $3) on conflict do nothing`, [u.mid, id, u.tid]);
    });
  }
  @Delete(':id/pin') @HttpCode(204)
  async unpin(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    await this.db.asUser(u, (q) => q(`delete from public.group_pins where volunteer_id = $1 and channel_id = $2`, [u.mid, id]));
  }

  @Get(':id')
  async get(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    let readNew = false;
    const out = await this.db.asUser(u, async (q) => {
      const [channel] = await q(`select * from public.channels where id = $1 and tenant_id = $2`, [id, u.tid]);
      if (!channel) throw new NotFoundException('Conversation not found');
      // Opens like a chat app: at the first message I haven't read, with a few before it, and only the latest page;
      // older ones come a page at a time (GET :id/messages?before=). A busy group is never loaded whole.
      const [seen] = await q(`select last_read_at from public.channel_reads where channel_id = $1 and volunteer_id = $2`, [id, u.mid]);
      const since: string | null = seen?.last_read_at ?? null;
      const [n] = await q(
        `select count(*)::int as n from (select 1 from public.messages where channel_id = $1 and sender_id is distinct from $2
            and created_at > coalesce($3::timestamptz, '-infinity') limit ${UNREAD_MAX}) x`, [id, u.mid, since]);
      const limit = Math.min(Math.max(PAGE, n.n + 10), UNREAD_MAX + 10);
      const rows = await selectFn(q, 'channel_messages', { p_channel: id, p_limit: limit + 1 });
      const messages = rows.slice(0, limit);
      const isNew = (m: any) => m.sender_id !== u.mid && (!since || new Date(m.created_at) > new Date(since));
      // newest first here: the last new one in this order is the first I haven't read
      const firstUnread = messages.filter(isNew).at(-1)?.id ?? null;
      // opened: everything here is read (and so delivered); the senders' ticks turn blue when there was something new
      await q(`insert into public.channel_reads (channel_id, volunteer_id, last_read_at, last_delivered_at) values ($1, $2, now(), now())
               on conflict (channel_id, volunteer_id) do update set last_read_at = now(), last_delivered_at = now()`, [id, u.mid]);
      readNew = !!firstUnread;
      // A direct chat is the whole story with that person: their call requests and every call with them
      // (by anyone the caller may see: Room staff see all of the client's calls)
      let person = null, calls: any[] = [], requests: any[] = [];
      if (channel.kind === 'direct') {
        const other = channel.member_a === u.mid ? channel.member_b : channel.member_a;
        // (the caller is already allowed into this chat; device times aren't readable as the user)
        [person] = await this.db.system(
          `select v.id, v.full_name, v.role, v.level, v.area_code, v.phone,
                  (select max(d.last_seen_at) from public.auth_devices d where v.user_id is not null and d.identity_id = v.user_id) as last_seen
             from public.volunteers v where v.id = $1 and v.tenant_id = $2`, [other, u.tid]);
        calls = await q(
          `select c.id, c.caller_id, c.callee_id, c.route, c.status, c.duration_s, c.reason, c.case_id, c.callback_id, c.started_at, c.ended_at,
                  a.full_name as caller_name, b.full_name as callee_name
             from public.calls c left join public.volunteers a on a.id = c.caller_id left join public.volunteers b on b.id = c.callee_id
            where c.tenant_id = $1 and (c.caller_id = $2 or c.callee_id = $2) order by c.started_at desc limit 50`, [u.tid, other]);
        requests = await q(
          `select r.id, r.reason, r.status, r.channel, r.attempts, r.escalation_level, r.due_at, r.outcome, r.case_id, r.created_at, r.updated_at,
                  r.voice_note_path is not null as has_voice_note, h.full_name as assigned_name
             from public.callback_requests r left join public.volunteers h on h.id = r.assigned_to
            where r.tenant_id = $1 and r.requester_id = $2 order by r.created_at desc limit 20`, [u.tid, other]);
      }
      // Team chats: whether the caller leads it (may ask polls, give the team a task), and the cards for those messages
      const lead = ['state', 'lga', 'ward'].includes(channel.kind) && await leadsChannel(this.db, id, u.mid);
      const cards = await chatCards(this.db, u.mid, lead, messages.filter((m: any) => m.kind === 'poll' || m.kind === 'task').map((m: any) => m.id));
      return { channel: { ...channel, ...(await describeChannels(this.db, u.mid, [id])).get(id) }, messages: messages.reverse(), person, calls, requests,
        lead, polls: cards.polls, tasks: cards.tasks, receipts: await this.receipts(channel, u.mid),
        has_more: rows.length > limit, first_unread: firstUnread, unread: n.n };
    });
    // only once it's saved: the sender's screen asks for the ticks at once, and must see this read
    if (readNew) publishChange({ t: 'receipts', tenant_id: u.tid, channel_id: id, volunteer_id: u.mid });
    return out;
  }

  /**
   * A page of the chat, oldest first: `before` a message (scrolling up), or what came `after` one (new messages while
   * the chat is open: these are read at once, as the chat is on screen). has_more: there are more beyond this page.
   */
  @Get(':id/messages')
  async page(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Query() p: PageDto) {
    if (p.before && p.after) throw new BadRequestException('Either before or after');
    let readNew = false;
    const out = await this.db.asUser(u, async (q) => {
      const [channel] = await q(`select id, kind from public.channels where id = $1 and tenant_id = $2`, [id, u.tid]);
      if (!channel) throw new NotFoundException('Conversation not found');
      const rows = await selectFn(q, 'channel_messages', { p_channel: id, p_limit: PAGE + 1, p_before: p.before ?? null, p_after: p.after ?? null });
      const page = rows.slice(0, PAGE);
      const messages = p.after ? page : page.reverse();
      if (p.after) {
        await q(`insert into public.channel_reads (channel_id, volunteer_id, last_read_at, last_delivered_at) values ($1, $2, now(), now())
                 on conflict (channel_id, volunteer_id) do update set last_read_at = now(), last_delivered_at = now()`, [id, u.mid]);
        readNew = messages.some((m: any) => m.sender_id !== u.mid);
      }
      const lead = ['state', 'lga', 'ward'].includes(channel.kind) && await leadsChannel(this.db, id, u.mid);
      const cards = await chatCards(this.db, u.mid, lead, messages.filter((m: any) => m.kind === 'poll' || m.kind === 'task').map((m: any) => m.id));
      return { messages, has_more: rows.length > PAGE, polls: cards.polls, tasks: cards.tasks };
    });
    if (readNew) publishChange({ t: 'receipts', tenant_id: u.tid, channel_id: id, volunteer_id: u.mid });
    return out;
  }

  /**
   * People in this conversation the caller can phone: the other person in a direct chat,
   * or everyone who has written in a case or area chat. Only for people who can open the chat.
   */
  @Get(':id/people')
  async people(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    // the access check runs as the user (row-level security decides); the list itself needs other people's rows
    const [ok] = await this.db.asUser(u, (q) => q(`select 1 from public.channels where id = $1 and tenant_id = $2`, [id, u.tid]));
    if (!ok) throw new NotFoundException('Conversation not found');
    return this.db.system(
        `select v.id, v.full_name, v.role from public.channels c
           join public.volunteers v on v.tenant_id = c.tenant_id and v.status <> 'removed' and v.id <> $2
          where c.id = $1 and (
            (c.kind = 'direct' and v.id in (c.member_a, c.member_b))
            or (c.kind <> 'direct' and exists (select 1 from public.messages m where m.channel_id = c.id and m.sender_id = v.id)))
          order by v.full_name`, [id, u.mid]);
  }

  /**
   * Calls someone in this conversation, the way the organisation allows (see common/tenant-settings):
   *  - phone:  returns their number for the phone's dialler
   *  - bridged: Rumfa rings the caller's phone, then connects the other person; no number is returned
   *  - webrtc: registers the number so the internet call from the app is let through; returns it for the call client
   *  - inapp:  free app call over the internet; returns the call room to join while it rings
   */
  @Post(':id/call') @HttpCode(200)
  async call(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() d: ChannelCallDto) {
    const mode = d.mode ?? 'phone';
    await requireCallMode(this.db, u.tid, mode);
    const people = await this.people(u, id) as { id: string }[];
    if (!people.some((p) => p.id === d.personId)) throw new NotFoundException('This person is not in the conversation');
    if (mode === 'inapp') return { mode, ...(await this.appCalls.start(u, d.personId, { reason: 'from chat' })) };
    const [other] = await this.db.system(`select id, phone from public.volunteers where id = $1 and tenant_id = $2`, [d.personId, u.tid]);
    if (!other?.phone) throw new NotFoundException('No phone number for this person');
    const route = ({ phone: 'gsm_direct', bridged: 'bridged', webrtc: 'webrtc_pstn' } as const)[mode as Exclude<CallMode, 'inapp'>];
    const [row] = await this.db.system(
      `insert into public.calls (tenant_id, caller_id, callee_id, to_phone, route, reason)
       values ($1, $2, $3, $4, $5, 'from chat') returning id`, [u.tid, u.mid, other.id, other.phone, route]);
    if (mode === 'bridged') {
      const [me] = await this.db.system(`select phone from public.volunteers where id = $1`, [u.mid]);
      try {
        const sessionId = await this.providers.atMakeCall(me.phone, row.id);
        await this.db.system(`update public.calls set provider_session_id = $2, status = 'ringing' where id = $1`, [row.id, sessionId]);
      } catch (e) {
        await this.db.system(`update public.calls set status = 'failed', ended_at = now() where id = $1`, [row.id]);
        throw e;
      }
      return { callId: row.id, mode };
    }
    return { callId: row.id, mode, phone: other.phone };
  }

  @Post(':id/messages')
  async send(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() d: MessageDto) {
    if (!d.body && !d.mediaPath) throw new BadRequestException('Write a message or attach a file');
    if (d.mediaPath && !d.mediaPath.startsWith(`${u.tid}/`)) throw new BadRequestException('Unknown file');
    if (d.mediaPath && !runtime().chatMedia) throw new ServiceUnavailableException('Photos and voice notes in chats are paused for now. Send a text message.');
    const [fresh] = await this.db.asUser(u, (q) => q(
      `insert into public.messages (tenant_id, channel_id, sender_id, kind, body, media_path, client_id)
       values ($1, $2, $3, $4, $5, $6, $7) on conflict (client_id) do nothing returning *`,
      [u.tid, id, u.mid, d.kind ?? (d.mediaPath ? 'photo' : 'text'), d.body ?? null, d.mediaPath ?? null, d.clientId]));
    // Sent before (the app resends when it isn't sure it got through): return what was stored, no second alert
    if (!fresh) {
      const [old] = await this.db.asUser(u, (q) => q(`select * from public.messages where client_id = $1 and sender_id = $2`, [d.clientId, u.mid]));
      if (!old) throw new BadRequestException('This message id is already used');
      return old;
    }
    // answered as soon as it's saved (the sender's ✓); notifications are queued after, without making them wait.
    // If the database is briefly full, once more a moment later
    void this.alerts.sent(u, id, fresh)
      .catch(() => new Promise((r) => setTimeout(r, 2000)).then(() => this.alerts.sent(u, id, fresh)))
      .catch((e) => this.log.warn(`Chat notification not queued for ${id}: ${(e as Error).message}`));
    return fresh;
  }
}
