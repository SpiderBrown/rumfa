import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { liveBus } from './live-bus';
import { ConnectedSocket, MessageBody, OnGatewayConnection, SubscribeMessage, WebSocketGateway, WebSocketServer } from '@nestjs/websockets';
import { Client, type ClientConfig } from 'pg';
import type { Server, Socket } from 'socket.io';
import { TokensService } from '../auth/tokens.service';
import type { AuthUser } from '../auth/auth.types';
import configuration from '../config/configuration';
import { Db } from '../database/db.service';
import { chainOf } from '../domain/cases.controller';
import { ROOM } from '../domain/roles';
import { metrics } from '../common/load';
import { runtime } from '../common/runtime';
import { refreshShared } from '../common/shared-cache';
import { selectFn, elections } from '../common/fn';
import { inScope, mapScope } from '../domain/map.controller';
import { liveCountEveryMs, liveSummary, saveLiveCount } from '../domain/live-counts.controller';
import { RESULTS_ROLES } from '../domain/results.controller';

/** What a change event may tell a client: ids and status only. */
const PUBLIC_KEYS = ['t', 'op', 'id', 'case_id', 'channel_id', 'status', 'pu_code', 'election_id', 'volunteer_id'];
const pick = (e: Record<string, any>) => Object.fromEntries(PUBLIC_KEYS.filter((k) => e[k] !== undefined && e[k] !== null).map((k) => [k, e[k]]));

const rooms = {
  staff: (tid: string) => `t:${tid}:staff`,
  area: (tid: string, code: string) => `t:${tid}:area:${code}`,
  member: (mid: string) => `m:${mid}`,
  case: (id: string) => `case:${id}`,
  channel: (id: string) => `ch:${id}`,
};

/**
 * Live updates over Socket.IO at /live. Clients connect with their access token. Each connection joins
 * rooms for what it may see: its own membership; area rooms for room staff and coordinators; and, on
 * request after an access check, one case or conversation. Events come from Postgres NOTIFY, so every
 * API instance hears every change and forwards it to its own connections.
 */
@WebSocketGateway({ path: '/live', cors: { origin: true } })
@Injectable()
export class LiveGateway implements OnGatewayConnection, OnApplicationBootstrap, OnModuleDestroy {
  @WebSocketServer() server: Server;
  private readonly log = new Logger('Live');
  private pg: Client | null = null;
  private stopped = false;

  constructor(private readonly tokens: TokensService, private readonly db: Db) {}

  handleConnection(socket: Socket) {
    let user: AuthUser & { exp?: number };
    try {
      user = this.tokens.verifyAccess(String(socket.handshake.auth?.token ?? '')) as any;
    } catch {
      socket.emit('error', { message: 'Sign in again' });
      socket.disconnect(true);
      return;
    }
    socket.data.user = user;
    metrics.sockets++;
    socket.once('disconnect', () => { metrics.sockets--; });
    socket.join(rooms.member(user.mid));
    if (ROOM.includes(user.role)) socket.join(rooms.staff(user.tid));
    if (ROOM.includes(user.role) || user.role === 'coordinator') socket.join(rooms.area(user.tid, user.level === 'national' ? 'NG' : user.area));
    // The token is short-lived: drop the connection when it expires so the app reconnects with a fresh one
    const exp = (this.tokens.expiryOf(socket.handshake.auth?.token) ?? 0) * 1000 - Date.now();
    if (exp > 0) setTimeout(() => socket.disconnect(true), Math.min(exp, 2 ** 31 - 1)).unref();
  }

  @SubscribeMessage('subscribe')
  async subscribe(@ConnectedSocket() socket: Socket, @MessageBody() body: { case?: string; channel?: string; summary?: string; area?: string; election?: string; group?: string }) {
    const user: AuthUser = socket.data.user;
    if (!user) return { ok: false };
    if (body?.summary) return this.watchSummary(socket, user, body);
    const uuid = /^[0-9a-f-]{36}$/;
    if (body?.case && uuid.test(body.case)) {
      const ok = (await this.db.asUser(user, (q) => q(`select 1 from public.cases where id = $1`, [body.case]))).length > 0;
      if (ok) socket.join(rooms.case(body.case));
      return { ok };
    }
    if (body?.channel && uuid.test(body.channel)) {
      const [{ ok }] = await this.db.asUser(user, (q) => q(`select app.can_access_channel($1) as ok`, [body.channel]));
      if (ok) socket.join(rooms.channel(body.channel));
      return { ok: !!ok };
    }
    return { ok: false };
  }

  @SubscribeMessage('unsubscribe')
  unsubscribe(@ConnectedSocket() socket: Socket, @MessageBody() body: { case?: string; channel?: string; summary?: string; area?: string; election?: string; group?: string }) {
    if (body?.summary) { const key = socket.data.summaries?.[JSON.stringify(body)]; if (key) socket.leave(key); return { ok: true }; }
    if (body?.case) socket.leave(rooms.case(body.case));
    if (body?.channel) socket.leave(rooms.channel(body.channel));
    return { ok: true };
  }

  // ---- Live count over the open connection -----------------------------------------------------------------------
  // The agent's phone sends the running totals here on every tap (no new HTTP request each time); the answer comes
  // back on the same connection. Same rules as POST /live-counts: only at their own unit, newest count number wins.
  private liveElections = new Map<string, { id: string | null; at: number }>();
  private async liveElectionOf(user: AuthUser): Promise<string | null> {
    const hit = this.liveElections.get(user.tid);
    if (hit && Date.now() - hit.at < 30_000) return hit.id;
    const { live } = await this.db.asUser(user, (q) => elections(q, user.tid));
    this.liveElections.set(user.tid, { id: live, at: Date.now() });
    return live;
  }

  @SubscribeMessage('live-count')
  async liveCount(@ConnectedSocket() socket: Socket, @MessageBody() b: { pu?: string; seq?: number; counts?: Record<string, number>; invalid?: number; done?: boolean }) {
    const user: AuthUser = socket.data.user;
    if (!user) return { ok: false, status: 401, error: 'Sign in again' };
    if (user.role !== 'agent' || user.level !== 'pu' || user.area !== b?.pu) return { ok: false, status: 403, error: 'You can only count at your own polling unit' };
    if (!Number.isInteger(b.seq) || (b.seq as number) < 1 || typeof b.counts !== 'object' || b.counts === null) return { ok: false, status: 400, error: 'Not a live count' };
    try {
      const election = await this.liveElectionOf(user);
      if (!election) return { ok: false, status: 400, error: 'No election is set up yet' };
      const r = await saveLiveCount(this.db, { tenantId: user.tid, electionId: election, pu: b.pu, volunteerId: user.mid, counts: b.counts,
        invalid: Number(b.invalid ?? 0), seq: b.seq as number, done: !!b.done, source: 'app' });
      return { ok: true, ...r, everyMs: liveCountEveryMs() };
    } catch (e) {
      const status = (e as any)?.getStatus?.() ?? 500;
      if (status >= 500) this.log.warn(`Live count: ${(e as Error).message}`);
      return { ok: false, status, error: status >= 500 ? 'Could not save the count' : (e as Error).message };
    }
  }

  /** The two people of a direct chat (none for other chats); a chat's members never change, so they are kept */
  private members = new Map<string, string[]>();
  private async directMembers(channelId: string): Promise<string[]> {
    if (!channelId) return [];
    const known = this.members.get(channelId);
    if (known) return known;
    const [c] = await this.db.system(`select kind, member_a, member_b from public.channels where id = $1`, [channelId]).catch(() => []);
    const ms = c?.kind === 'direct' ? [c.member_a, c.member_b].filter(Boolean) : [];
    if (this.members.size > 20_000) this.members.clear();
    if (c) this.members.set(channelId, ms);
    return ms;
  }

  /** Decides which rooms hear a change. Unknown tables go nowhere. */
  route(e: Record<string, any>) {
    // New timings from Rumfa Console: every open screen re-reads them
    if (e.t === 'runtime') { this.server.emit('change', { t: 'runtime' }); return; }
    const to = new Set<string>();
    const tid = e.tenant_id as string | undefined;
    if (!tid) return;
    switch (e.t) {
      case 'cases':
        for (const code of ['NG', ...chainOf(e.area_code ?? ''), e.area_code]) if (code) to.add(rooms.area(tid, code));
        if (e.assigned_to) to.add(rooms.member(e.assigned_to));
        to.add(rooms.case(e.id));
        break;
      case 'case_events': to.add(rooms.case(e.case_id)); break;
      case 'messages':
        to.add(rooms.channel(e.channel_id));
        // A direct chat: both people hear it even if their app doesn't follow the chat yet (a first message)
        void this.directMembers(e.channel_id).then((ms) => {
          if (ms.length) this.server.to(ms.map(rooms.member)).except(rooms.channel(e.channel_id)).emit('change', pick(e));
        });
        break;
      case 'callback_requests':
        if (e.requester_id) to.add(rooms.member(e.requester_id));
        if (e.assigned_to) to.add(rooms.member(e.assigned_to));
        if (e.status === 'escalated') to.add(rooms.staff(tid));
        break;
      case 'live_view_requests':
        for (const m of [e.agent_id, e.requested_by]) if (m) to.add(rooms.member(m));
        if (e.case_id) to.add(rooms.case(e.case_id));
        break;
      case 'live_counts': case 'checkins': case 'unit_figure_updates':
        if (e.t === 'live_counts') this.pushSoon();
        to.add(rooms.staff(tid));
        for (const code of chainOf(e.pu_code ?? '')) to.add(rooms.area(tid, code));
        break;
      case 'calls':
        for (const m of [e.caller_id, e.callee_id]) if (m) to.add(rooms.member(m));
        break;
      case 'field_tasks':
        if (e.assignee_id) to.add(rooms.member(e.assignee_id));
        break;
      case 'result_processed':
        if (e.volunteer_id) to.add(rooms.member(e.volunteer_id));
        break;
      case 'irev_fetch_jobs': case 'verifications': case 'staff_status':
        to.add(rooms.staff(tid));
        break;
      default: return;
    }
    if (to.size) this.server.to([...to]).emit('change', pick(e));
  }

  // ---- Pushed summaries ------------------------------------------------------------------------------
  // A screen watching the live count or results of an area subscribes once; every few seconds (Rumfa Console → Load
  // and health) this API copy works out each watched summary once, only when something in that area changed, and
  // pushes it to everyone watching. Screens no longer ask again and again.
  private watches = new Map<string, { kind: 'live' | 'results'; tid: string; election: string; area: string; group: string | null; user: AuthUser; sig: string | null }>();
  private pushTimer: ReturnType<typeof setTimeout> | null = null;

  private async watchSummary(socket: Socket, user: AuthUser, b: { summary?: string; area?: string; election?: string; group?: string }) {
    const area = (b.area ?? '').trim();
    let key: string;
    if (b.summary === 'live-count') {
      if (!ROOM.includes(user.role) && user.role !== 'coordinator') return { ok: false };
      if (!/^(NG|\d{2}(-\d{2}){0,3})$/.test(area) || !inScope(mapScope(user), area)) return { ok: false };
      const { live } = await this.db.asUser(user, (q) => elections(q, user.tid));
      if (!live) return { ok: false };
      key = `sum:live:${user.tid}:${live}:${area}`;
      if (!this.watches.has(key)) this.watches.set(key, { kind: 'live', tid: user.tid, election: live, area, group: null, user, sig: null });
    } else if (b.summary === 'results') {
      if (!RESULTS_ROLES.includes(user.role)) return { ok: false };
      const e = b.election ?? '';
      const okArea = /^(NG|\d{2}(-\d{2}){0,2}|Z-(NC|NE|NW|SE|SS|SW)|\d{2}-SD\d)$/.test(area);
      const [mine] = /^[0-9a-f-]{36}$/.test(e) ? await this.db.system(`select 1 from public.tenant_elections where tenant_id = $1 and election_id = $2`, [user.tid, e]) : [];
      if (!okArea || !mine) return { ok: false };
      const g = b.group === 'zone' || b.group === 'senatorial' ? b.group : null;
      key = `sum:rba:${user.tid}:${e}:${area}:${g}`;
      if (!this.watches.has(key)) this.watches.set(key, { kind: 'results', tid: user.tid, election: e, area, group: g, user, sig: null });
    } else return { ok: false };
    socket.join(key);
    (socket.data.summaries ??= {})[JSON.stringify(b)] = key;
    this.schedulePush();
    return { ok: true };
  }

  private schedulePush() {
    if (this.pushTimer) return;
    this.pushTimer = setTimeout(() => void this.pushSummaries().finally(() => {
      this.pushTimer = null;
      if (this.watches.size) this.schedulePush();
    }), runtime().summaryPushSeconds * 1000);
    this.pushTimer.unref?.();
  }

  /** A live count changed: the watching screens get the new totals now, not at the next round (counts a moment
   *  apart, from many units, share one round) */
  private soonTimer: ReturnType<typeof setTimeout> | null = null;
  private pushSoon() {
    if (this.soonTimer || !this.watches.size) return;
    this.soonTimer = setTimeout(() => { this.soonTimer = null; void this.pushSummaries(); }, 150);
    this.soonTimer.unref?.();
  }

  private pushing = false;
  private pushAgain = false;
  private async pushSummaries() {
    // one round at a time on this copy; a change during a round gets another round right after
    if (this.pushing) { this.pushAgain = true; return; }
    this.pushing = true;
    try { await this.pushRound(); } finally { this.pushing = false; }
    if (this.pushAgain) { this.pushAgain = false; await this.pushSummaries(); }
  }

  private async pushRound() {
    for (const [key, w] of this.watches) {
      if (!this.server.sockets.adapter.rooms.get(key)?.size) { this.watches.delete(key); continue; }
      try {
        const sig = await this.signature(w);
        if (sig === w.sig) continue;
        const data = w.kind === 'live'
          ? await refreshShared(`live:${w.tid}:${w.election}:${w.area}`, () => liveSummary(this.db, w.tid, w.election, w.area))
          : await refreshShared(`rba:${w.tid}:${w.election}:${w.area}:${w.group}`,
              () => this.db.asUser(w.user, (q) => selectFn(q, 'results_by_area', { p_election: w.election, p_area: w.area, p_group: w.group })));
        w.sig = sig;
        this.server.to(key).emit('summary', { summary: w.kind === 'live' ? 'live-count' : 'results', area: w.area, election: w.election, group: w.group, data });
      } catch (e) { this.log.warn(`Summary ${key}: ${(e as Error).message}`); }
    }
  }

  /** Cheap check: did anything in the area change since the last push? */
  private async signature(w: { kind: 'live' | 'results'; tid: string; election: string; area: string }): Promise<string> {
    const prefix = w.area === 'NG' || w.area.startsWith('Z-') ? '%' : /-SD\d$/.test(w.area) ? `${w.area.slice(0, 2)}-%` : w.area.length === 12 ? w.area : `${w.area}-%`;
    if (w.kind === 'live') {
      const table = w.area === 'NG' || w.area.length <= 5 ? `public.ward_live_totals where ward_code like $3` : `public.live_counts where pu_code like $3`;
      const [r] = await this.db.system(`select coalesce(max(updated_at)::text, '') || ':' || count(*) as s from ${table.replace(' where', ' where tenant_id = $1 and election_id = $2 and')}`, [w.tid, w.election, prefix]);
      return r.s;
    }
    const [r] = await this.db.system(
      `select (select coalesce(max(submitted_at)::text, '') || ':' || count(*) from public.result_submissions where tenant_id = $1 and election_id = $2 and pu_code like $3)
           || '|' || (select coalesce(max(updated_at)::text, '') from public.verifications where tenant_id = $1 and election_id = $2 and pu_code like $3) as s`,
      [w.tid, w.election, prefix]);
    return r.s;
  }

  // ---- Postgres LISTEN ------------------------------------------------------------------------------
  async onApplicationBootstrap() {
    // Straight from the API (app calls): no database connection involved
    liveBus.on('change', (e) => { try { this.route(e); } catch (err) { this.log.error(`Bad change: ${(err as Error).message}`); } });
    if (process.env.LIVE_UPDATES === 'off') return;
    await this.listen();
  }

  async onModuleDestroy() {
    this.stopped = true;
    if (this.beat) clearInterval(this.beat);
    await this.pg?.end().catch(() => undefined);
  }

  private beat: ReturnType<typeof setInterval> | null = null;

  private async listen(attempt = 0): Promise<void> {
    if (this.stopped) return;
    const { db } = configuration();
    // LISTEN needs a session connection (not the transaction pooler)
    const cfg: ClientConfig = db.sessionUrl
      ? { connectionString: db.sessionUrl, ssl: db.ssl ? { rejectUnauthorized: false } : false }
      : { host: db.host, port: db.port, user: db.username, password: db.password, database: db.database, ssl: db.ssl ? { rejectUnauthorized: false } : false };
    const client = new Client({ ...cfg, keepAlive: true });
    let gone = false;
    const retry = () => {
      if (this.stopped || gone) return;
      gone = true;
      if (this.beat) { clearInterval(this.beat); this.beat = null; }
      this.pg = null;
      const wait = Math.min(30_000, 1000 * 2 ** attempt);
      this.log.warn(`Lost the change feed; reconnecting in ${wait / 1000}s`);
      setTimeout(() => void this.listen(attempt + 1), wait).unref();
    };
    try {
      await client.connect();
      client.on('notification', (n) => {
        if (n.channel !== 'rumfa_changes' || !n.payload) return;
        try { this.route(JSON.parse(n.payload)); } catch (e) { this.log.error(`Bad change event: ${(e as Error).message}`); }
      });
      client.on('error', () => { client.end().catch(() => undefined); retry(); });
      client.on('end', () => retry());
      await client.query('listen rumfa_changes');
      this.pg = client;
      attempt = 0;
      this.log.log('Change feed connected');
      // A connection can die quietly (network drop, the pooler restarting): check it every 30 s, reconnect if it's gone
      this.beat = setInterval(() => {
        const t = setTimeout(() => { client.end().catch(() => undefined); retry(); }, 10_000);
        client.query('select 1').then(() => clearTimeout(t), () => { clearTimeout(t); client.end().catch(() => undefined); retry(); });
      }, 30_000);
      this.beat.unref();
    } catch (e) {
      this.log.error(`Change feed: ${(e as Error).message}`);
      await client.end().catch(() => undefined);
      retry();
    }
  }
}
