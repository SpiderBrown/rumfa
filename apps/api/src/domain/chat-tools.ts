// Polls and group tasks in team chats (ward, LGA, state).
//  - Whoever leads the chat (the room, or a coordinator at that level or above whose area covers it) asks a poll or
//    gives a task to the whole team. Everyone in the chat can answer a poll; a group task goes to the level just
//    below (state chat → LGA coordinators, LGA chat → ward coordinators, ward chat → agents and volunteers).
//  - Each member's part of a group task is their own task (on their Tasks tab), where they say how far they are.
//  - The chat shows a card for each: the poll's answers so far, the team's progress. Who answered what, and who
//    has not started, is shown to the leader only.
import { BadRequestException, Body, Controller, ForbiddenException, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Logger } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, Length, MaxLength, Min } from 'class-validator';
import { CurrentUser } from '../auth/decorators';
import type { AuthUser } from '../auth/auth.types';
import { Db } from '../database/db.service';
import { elections } from '../common/fn';
import { TASK_TYPES } from '../common/rules';
import { MessageAlerts } from './message-alerts';

class PollDto {
  @ApiProperty() @IsString() @Length(2, 300) question: string;
  @ApiProperty({ type: [String] }) @IsArray() @ArrayMinSize(2) @ArrayMaxSize(8) @IsString({ each: true }) @Length(1, 100, { each: true }) options: string[];
  @ApiPropertyOptional({ description: 'More than one answer allowed' }) @IsOptional() @IsBoolean() multi?: boolean;
  @ApiProperty() @IsUUID() clientId: string;
}
class VoteDto {
  @ApiProperty({ type: [Number], description: 'Answer numbers, from 0' }) @IsArray() @ArrayMinSize(1) @ArrayMaxSize(8) @IsInt({ each: true }) @Min(0, { each: true }) choices: number[];
}
class GroupTaskDto {
  @ApiProperty() @IsString() @Length(2, 120) title: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) body?: string;
  @ApiPropertyOptional({ enum: TASK_TYPES, default: 'simple' }) @IsOptional() @IsIn(TASK_TYPES as unknown as string[]) type?: string;
  @ApiPropertyOptional({ enum: ['urgent', 'high', 'normal'] }) @IsOptional() @IsIn(['urgent', 'high', 'normal']) priority?: string;
  @ApiProperty() @IsUUID() clientId: string;
}

export interface PollCard {
  id: string; question: string; options: string[]; multi: boolean; closed: boolean;
  counts: number[]; voters: number; mine: number[];
  /** Leader only: who answered what */
  answers?: { name: string; choices: number[] }[];
}
export interface TaskCard {
  id: string; title: string; body: string | null; type: string;
  total: number; done: number; started: number; percent: number;
  /** My own part, when the task came to me */
  mine: { taskId: string; status: string; progress: number | null } | null;
  /** Leader only: each person's part */
  people?: { name: string; status: string; progress: number | null; note: string | null }[];
}

/** Tell everyone looking at the chat that a card changed (a vote, someone's progress). */
export async function touchChannel(db: Db, tenantId: string, channelId: string, messageId?: string) {
  await db.system(`select pg_notify('rumfa_changes', $1)`,
    [JSON.stringify({ t: 'messages', op: 'update', tenant_id: tenantId, channel_id: channelId, id: messageId ?? null })]);
}

/** Whether this person leads the chat (may ask polls and give tasks to the team). */
export async function leadsChannel(db: Db, channelId: string, me: string): Promise<boolean> {
  const [r] = await db.system(`select app.leads_channel($1, $2) as ok`, [channelId, me]);
  return !!r?.ok;
}

/** The cards for the poll and task messages in a chat (ids from a list the caller may already see). */
export async function chatCards(db: Db, me: string, lead: boolean, messageIds: string[]) {
  const polls: Record<string, PollCard> = {};
  const tasks: Record<string, TaskCard> = {};
  if (!messageIds.length) return { polls, tasks };
  const pr = await db.system(
    `select p.id, p.message_id, p.question, p.options, p.multi, p.closed_at is not null as closed,
            coalesce((select json_agg(json_build_object('name', v.full_name, 'choices', x.choices, 'me', x.volunteer_id = $2) order by x.voted_at)
               from public.chat_poll_votes x join public.volunteers v on v.id = x.volunteer_id where x.poll_id = p.id), '[]') as votes
       from public.chat_polls p where p.message_id = any($1)`, [messageIds, me]);
  for (const p of pr) {
    const votes = p.votes as { name: string; choices: number[]; me: boolean }[];
    const counts = (p.options as string[]).map((_, i) => votes.filter((v) => v.choices.includes(i)).length);
    polls[p.message_id] = { id: p.id, question: p.question, options: p.options, multi: p.multi, closed: p.closed, counts, voters: votes.length,
      mine: votes.find((v) => v.me)?.choices ?? [], ...(lead ? { answers: votes.map((v) => ({ name: v.name, choices: v.choices })) } : {}) };
  }
  const tr = await db.system(
    `select g.id, g.message_id, g.title, g.body, g.task_type,
            coalesce((select json_agg(json_build_object('task_id', t.id, 'name', v.full_name, 'status', t.status, 'progress', t.progress, 'me', t.assignee_id = $2,
                        'note', (select n.body from public.field_task_notes n where n.task_id = t.id and n.kind = 'note' order by n.at desc limit 1))
                        order by v.full_name)
               from public.field_tasks t join public.volunteers v on v.id = t.assignee_id
              where t.group_task_id = g.id and t.status <> 'cleared'), '[]') as parts
       from public.group_tasks g where g.message_id = any($1)`, [messageIds, me]);
  for (const g of tr) {
    const parts = g.parts as { task_id: string; name: string; status: string; progress: number | null; me: boolean; note: string | null }[];
    const pct = (x: (typeof parts)[number]) => x.status === 'done' ? 100 : x.progress ?? 0;
    const mine = parts.find((x) => x.me);
    tasks[g.message_id] = {
      id: g.id, title: g.title, body: g.body, type: g.task_type, total: parts.length,
      done: parts.filter((x) => x.status === 'done').length,
      started: parts.filter((x) => x.status !== 'done' && x.status !== 'open').length,
      percent: parts.length ? Math.round(parts.reduce((s, x) => s + pct(x), 0) / parts.length) : 0,
      mine: mine ? { taskId: mine.task_id, status: mine.status, progress: mine.status === 'done' ? 100 : mine.progress } : null,
      ...(lead ? { people: parts.map((x) => ({ name: x.name, status: x.status, progress: x.status === 'done' ? 100 : x.progress, note: x.note })) } : {}),
    };
  }
  return { polls, tasks };
}

@ApiTags('Messages')
@ApiBearerAuth()
@Controller('channels')
export class ChatToolsController {
  private readonly log = new Logger('chat');
  constructor(private readonly db: Db, private readonly alerts: MessageAlerts) {}

  /** The chat as the caller may open it (row-level security decides), and whether they lead it */
  private async channel(u: AuthUser, id: string) {
    const [ch] = await this.db.asUser(u, (q) => q(`select id, kind, area_code, tenant_id from public.channels where id = $1 and tenant_id = $2`, [id, u.tid]));
    if (!ch) throw new NotFoundException('Conversation not found');
    return ch as { id: string; kind: string; area_code: string | null; tenant_id: string };
  }
  private async mustLead(u: AuthUser, id: string) {
    const ch = await this.channel(u, id);
    if (!['state', 'lga', 'ward'].includes(ch.kind)) throw new BadRequestException('Polls and team tasks are for team chats');
    if (!(await leadsChannel(this.db, id, u.mid))) throw new ForbiddenException('Only whoever leads this team can do this');
    return ch;
  }

  @Post(':id/polls') @HttpCode(201)
  @ApiOperation({ summary: 'Ask the team a question with answers to choose from (whoever leads the chat)' })
  async poll(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() d: PollDto) {
    await this.mustLead(u, id);
    const options = d.options.map((o) => o.trim()).filter(Boolean);
    if (options.length < 2 || new Set(options.map((o) => o.toLowerCase())).size !== options.length) throw new BadRequestException('Give at least two different answers');
    const question = d.question.trim();
    const msg = await this.db.systemTx(async (q) => {
      const [m] = await q(
        `insert into public.messages (tenant_id, channel_id, sender_id, kind, body, client_id) values ($1, $2, $3, 'poll', $4, $5)
         on conflict (client_id) do nothing returning *`, [u.tid, id, u.mid, `📊 ${question}`, d.clientId]);
      if (!m) return null;
      await q(`insert into public.chat_polls (tenant_id, channel_id, message_id, question, options, multi, created_by) values ($1, $2, $3, $4, $5, $6, $7)`,
        [u.tid, id, m.id, question, options, !!d.multi, u.mid]);
      return m;
    });
    if (!msg) return this.again(u, d.clientId);
    // the notification is queued after the message is saved: if the database is briefly full, once more a moment later
    await this.alerts.sent(u, id, msg)
      .catch(() => new Promise((r) => setTimeout(r, 2000)).then(() => this.alerts.sent(u, id, msg)))
      .catch((e) => this.log.warn(`Chat notification not queued for ${id}: ${(e as Error).message}`));
    return msg;
  }

  @Post(':id/polls/:pollId/vote') @HttpCode(200)
  @ApiOperation({ summary: 'Answer a poll (answering again changes the answer)' })
  async vote(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Param('pollId', ParseUUIDPipe) pollId: string, @Body() d: VoteDto) {
    await this.channel(u, id);
    const [p] = await this.db.system(`select id, message_id, options, multi, closed_at from public.chat_polls where id = $1 and channel_id = $2`, [pollId, id]);
    if (!p) throw new NotFoundException('Poll not found');
    if (p.closed_at) throw new BadRequestException('This poll is closed');
    const choices = [...new Set(d.choices)].sort((a, b) => a - b);
    if (choices.some((c) => c >= p.options.length)) throw new BadRequestException('Unknown answer');
    if (!p.multi && choices.length > 1) throw new BadRequestException('Choose one answer');
    await this.db.system(
      `insert into public.chat_poll_votes (poll_id, volunteer_id, choices) values ($1, $2, $3)
       on conflict (poll_id, volunteer_id) do update set choices = excluded.choices, voted_at = now()`, [pollId, u.mid, choices]);
    await touchChannel(this.db, u.tid, id, p.message_id);
    return (await chatCards(this.db, u.mid, await leadsChannel(this.db, id, u.mid), [p.message_id])).polls[p.message_id];
  }

  @Post(':id/polls/:pollId/close') @HttpCode(200)
  @ApiOperation({ summary: 'Close a poll: no more answers (whoever leads the chat)' })
  async close(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Param('pollId', ParseUUIDPipe) pollId: string) {
    await this.mustLead(u, id);
    const [p] = await this.db.system(`update public.chat_polls set closed_at = coalesce(closed_at, now()) where id = $1 and channel_id = $2 returning message_id`, [pollId, id]);
    if (!p) throw new NotFoundException('Poll not found');
    await touchChannel(this.db, u.tid, id, p.message_id);
    return (await chatCards(this.db, u.mid, true, [p.message_id])).polls[p.message_id];
  }

  @Post(':id/tasks') @HttpCode(201)
  @ApiOperation({ summary: 'Give the whole team a task (whoever leads the chat): each person below gets their own, and says how far they are' })
  async task(@CurrentUser() u: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() d: GroupTaskDto) {
    await this.mustLead(u, id);
    const members = await this.db.system<{ id: string }>(`select id from app.group_task_members($1) id where id <> $2`, [id, u.mid]);
    if (!members.length) throw new BadRequestException('Nobody in this team to give it to yet');
    const { live } = await elections((sql, p) => this.db.system(sql, p), u.tid);
    const title = d.title.trim(), body = d.body?.trim() || null, type = d.type ?? 'simple';
    const msg = await this.db.systemTx(async (q) => {
      const [m] = await q(
        `insert into public.messages (tenant_id, channel_id, sender_id, kind, body, client_id) values ($1, $2, $3, 'task', $4, $5)
         on conflict (client_id) do nothing returning *`, [u.tid, id, u.mid, `📋 ${title}${body ? `\n${body}` : ''}`, d.clientId]);
      if (!m) return null;
      const [g] = await q(`insert into public.group_tasks (tenant_id, channel_id, message_id, title, body, task_type, created_by) values ($1, $2, $3, $4, $5, $6, $7) returning id`,
        [u.tid, id, m.id, title, body, type, u.mid]);
      for (const p of members) {
        const [t] = await q(`select app.open_field_task($1, $2, $3, 'group', $4, $5, $6, null, null, null, $7, $8, $9) as id`,
          [u.tid, live, p.id, title, body, d.priority ?? 'normal', u.mid, `group:${g.id}:${p.id}`, type]);
        await q(`update public.field_tasks set group_task_id = $2 where id = $1`, [t.id, g.id]);
      }
      return m;
    });
    // (each person was told by their own task alert; no second buzz for the chat message)
    if (!msg) return this.again(u, d.clientId);
    return msg;
  }

  /** Sent before (the app resends when it isn't sure it got through) */
  private async again(u: AuthUser, clientId: string) {
    const [old] = await this.db.system(`select * from public.messages where client_id = $1 and sender_id = $2`, [clientId, u.mid]);
    if (!old) throw new BadRequestException('This message id is already used');
    return old;
  }
}
