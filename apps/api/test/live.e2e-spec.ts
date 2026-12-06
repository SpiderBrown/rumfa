import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { io, type Socket } from 'socket.io-client';
import { DataSource } from 'typeorm';
import { createTestApp, sessionFor } from './setup';
import { loadRuntime } from '../src/common/runtime';

const P = (n: string) => `b0000000-0000-4000-8000-0000000000${n}`;
const SUP = P('03'), AGENT3 = P('20'), AGENT4 = P('21');
const T_B = 'a2a2a2a2-0000-4000-8000-000000000002';

describe('Live updates (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let url: string;
  const sockets: Socket[] = [];
  const tok: Record<string, string> = {};

  beforeAll(async () => {
    ({ app, ds } = await createTestApp());
    await app.listen(0);
    url = await app.getUrl();
    for (const id of [SUP, AGENT3, AGENT4]) tok[id] = await sessionFor(app, id);
    await ds.query(`insert into public.tenants (id, name) values ($1, 'Client B')`, [T_B]);
    await ds.query(`insert into public.volunteers (id, tenant_id, full_name, phone, role, level, area_code, status)
                    values ('c0000000-0000-4000-8000-000000000003', $1, 'Supervisor B', '+2348000000903', 'supervisor', 'national', 'NG', 'active')`, [T_B]);
    tok.supB = await sessionFor(app, 'c0000000-0000-4000-8000-000000000003');
  });
  afterAll(async () => { sockets.forEach((s) => s.close()); await app?.close(); });

  const connect = (token: string) => new Promise<Socket>((resolve, reject) => {
    const s = io(url, { path: '/live', auth: { token }, transports: ['websocket'], reconnection: false });
    sockets.push(s);
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
  });
  const collect = (s: Socket) => { const got: any[] = []; s.on('change', (e) => got.push(e)); return got; };
  const settle = () => new Promise((r) => setTimeout(r, 600));

  it('refuses connections without a valid token', async () => {
    const s = io(url, { path: '/live', auth: { token: 'nope' }, transports: ['websocket'], reconnection: false });
    sockets.push(s);
    await new Promise<void>((resolve) => s.on('disconnect', () => resolve()));
  });

  it('a new case reaches room staff of that client only; case events only to subscribers', async () => {
    const sup = await connect(tok[SUP]);
    const supB = await connect(tok.supB);
    const agent4 = await connect(tok[AGENT4]);
    const gotSup = collect(sup), gotB = collect(supB), gotAgent4 = collect(agent4);

    const rep = await request(app.getHttpServer()).post('/api/v1/incidents').set('Authorization', `Bearer ${tok[AGENT3]}`)
      .send({ pu: '19-28-02-003', category: 'materials_late', clientId: crypto.randomUUID() }).expect(200);
    const caseId = rep.body.case_id;
    await settle();
    expect(gotSup.some((e) => e.t === 'cases' && e.id === caseId)).toBe(true);
    expect(gotB).toEqual([]);
    expect(gotAgent4.some((e) => e.t === 'cases')).toBe(false);
    // Events carry ids and status only
    const ev = gotSup.find((e) => e.t === 'cases');
    expect(Object.keys(ev).sort()).toEqual(['id', 'op', 'status', 't']);

    // Case timeline events: only after subscribing, and only if allowed
    expect(await sup.emitWithAck('subscribe', { case: caseId })).toEqual({ ok: true });
    expect(await supB.emitWithAck('subscribe', { case: caseId })).toEqual({ ok: false });
    await request(app.getHttpServer()).post(`/api/v1/cases/${caseId}/notes`).set('Authorization', `Bearer ${tok[SUP]}`).send({ text: 'On it' }).expect(204);
    await settle();
    expect(gotSup.some((e) => e.t === 'case_events' && e.case_id === caseId)).toBe(true);
    expect(gotB).toEqual([]);
  });

  it('summaries are pushed: a screen watching an area gets its live count once something changes there, not by asking', async () => {
    await ds.query(`insert into public.platform_settings (key, value) values ('runtime', '{"summaryPushSeconds": 1}') on conflict (key) do update set value = excluded.value`);
    await loadRuntime((sql, p) => ds.query(sql, p));
    try {
      const sup = await connect(tok[SUP]);
      const agent = await connect(tok[AGENT3]);
      const got: any[] = [];
      sup.on('summary', (x) => got.push(x));
      const ack = (s: Socket, body: object) => new Promise<any>((r) => s.emit('subscribe', body, r));
      expect(await ack(sup, { summary: 'live-count', area: '19-28' })).toEqual({ ok: true });
      expect(await ack(agent, { summary: 'live-count', area: '19-28' })).toEqual({ ok: false });   // agents don't watch areas
      expect(await ack(sup, { summary: 'live-count', area: '20' })).toEqual({ ok: false });        // outside the supervisor's area
      await request(app.getHttpServer()).post('/api/v1/live-counts').set('Authorization', `Bearer ${tok[AGENT3]}`)
        .send({ pu: '19-28-02-003', seq: 800001, counts: { APC: 7, PDP: 3 }, invalid: 1 }).expect(200);
      for (let i = 0; i < 30 && !got.some((x) => x.data?.ballots >= 11); i++) await new Promise((r) => setTimeout(r, 200));
      const push = got.find((x) => x.data?.ballots >= 11);
      expect(push).toMatchObject({ summary: 'live-count', area: '19-28', data: { area: '19-28', childLevel: 'ward' } });
      // Nothing changed: no new push
      const n = got.length;
      await new Promise((r) => setTimeout(r, 1500));
      expect(got.length).toBe(n);
    } finally {
      await ds.query(`delete from public.platform_settings where key = 'runtime'`);
      await loadRuntime((sql, p) => ds.query(sql, p));
      await ds.query(`delete from public.live_counts where seq = 800001`);
    }
  });

  it('live count over the open connection: each tap is saved and the watching screen gets it at once', async () => {
    const sup = await connect(tok[SUP]);
    const agent = await connect(tok[AGENT3]);
    const other = await connect(tok[AGENT4]);
    const got: any[] = [];
    sup.on('summary', (x) => got.push(x));
    try {
      expect(await sup.emitWithAck('subscribe', { summary: 'live-count', area: '19-28-02' })).toEqual({ ok: true });
      // only at their own unit; not from the room
      expect(await other.emitWithAck('live-count', { pu: '19-28-02-003', seq: 900001, counts: { APC: 1 }, invalid: 0 })).toMatchObject({ ok: false, status: 403 });
      expect(await sup.emitWithAck('live-count', { pu: '19-28-02-003', seq: 900001, counts: { APC: 1 }, invalid: 0 })).toMatchObject({ ok: false, status: 403 });
      expect(await agent.emitWithAck('live-count', { pu: '19-28-02-003', seq: 900001, counts: { XYZ: 1 }, invalid: 0 })).toMatchObject({ ok: false, status: 400 });
      const t0 = Date.now();
      expect(await agent.emitWithAck('live-count', { pu: '19-28-02-003', seq: 900001, counts: { APC: 1 }, invalid: 0 })).toMatchObject({ ok: true, seq: 900001, status: 'counting', everyMs: 2000 });
      expect(await agent.emitWithAck('live-count', { pu: '19-28-02-003', seq: 900002, counts: { APC: 2 }, invalid: 0 })).toMatchObject({ ok: true, seq: 900002 });
      // an older one arriving late changes nothing
      expect(await agent.emitWithAck('live-count', { pu: '19-28-02-003', seq: 900001, counts: { APC: 1 }, invalid: 0 })).toMatchObject({ ok: true, seq: 900002, stale: true });
      for (let i = 0; i < 40 && !got.some((x) => x.data?.ballots === 2); i++) await new Promise((r) => setTimeout(r, 50));
      expect(got.find((x) => x.data?.ballots === 2)).toMatchObject({ summary: 'live-count', area: '19-28-02' });
      expect(Date.now() - t0).toBeLessThan(1500);   // pushed right away, not at the next round
      const [row] = await ds.query(`select counts, seq from public.live_counts where pu_code = '19-28-02-003' and seq = 900002`);
      expect(row.counts).toEqual({ APC: 2 });
    } finally {
      [sup, agent, other].forEach((s) => s.disconnect());
      await ds.query(`delete from public.live_counts where seq between 900001 and 900002`);
    }
  });


  it('Election day and Results are pushed: a live count tap reaches the screens within a round, no reloads', async () => {
    const sup = await connect(tok[SUP]);
    const agent = await connect(tok[AGENT3]);
    const other = await connect(tok[AGENT4]);
    const [{ election_id: e }] = await ds.query(`select te.election_id from public.tenant_elections te join public.volunteers v on v.tenant_id = te.tenant_id
                                                  where v.id = $1 and te.purpose = 'live'`, [AGENT3]);
    const got: any[] = [];
    sup.on('summary', (x) => got.push(x));
    const apc = (d: any) => Number(d?.totals?.ahead?.APC ?? 0) + Number(d?.totals?.final?.APC ?? 0);
    const quick = (d: any) => Number(d?.tallies?.find((x: any) => x.stage === 'quick' && x.party === 'APC')?.votes ?? 0);
    const wait = async (ok: () => boolean) => { for (let i = 0; i < 50 && !ok(); i++) await new Promise((r) => setTimeout(r, 100)); return ok(); };
    try {
      expect(await sup.emitWithAck('subscribe', { summary: 'election-day', area: '19-28' })).toEqual({ ok: true });
      expect(await sup.emitWithAck('subscribe', { summary: 'results', area: '19', election: e })).toEqual({ ok: true });
      expect(await agent.emitWithAck('subscribe', { summary: 'election-day', area: '19-28' })).toEqual({ ok: false });  // agents don't watch areas
      expect(await sup.emitWithAck('subscribe', { summary: 'election-day', area: '20' })).toEqual({ ok: false });       // outside the supervisor's area
      // the first round pushes what is there now
      expect(await wait(() => got.some((x) => x.summary === 'election-day') && got.some((x) => x.summary === 'results'))).toBe(true);
      const day0 = apc(got.filter((x) => x.summary === 'election-day').at(-1).data);
      const res0 = quick(got.filter((x) => x.summary === 'results').at(-1).data);
      let changes = 0;
      other.on('change', () => changes++);
      // two taps a moment apart, still sorting
      await agent.emitWithAck('live-count', { pu: '19-28-02-003', seq: 930001, counts: { APC: 30 }, invalid: 0 });
      await agent.emitWithAck('live-count', { pu: '19-28-02-003', seq: 930002, counts: { APC: 31 }, invalid: 0 });
      expect(await wait(() => got.some((x) => x.summary === 'election-day' && apc(x.data) >= day0 + 31))).toBe(true);
      // the live count of every unit that tapped, also where the final is in
      const last = got.filter((x) => x.summary === 'election-day').at(-1).data;
      expect(last.totals.live_votes.APC).toBeGreaterThanOrEqual(31);
      expect(last.totals.live_units).toBeGreaterThanOrEqual(1);
      expect(await wait(() => got.some((x) => x.summary === 'results' && quick(x.data) >= res0 + 31))).toBe(true);
      expect(got.find((x) => x.summary === 'results').data).toMatchObject({ rows: expect.any(Array) });
      expect(changes).toBe(0);   // a tap sends no event to anyone
    } finally {
      [sup, agent, other].forEach((x) => x.disconnect());
      await ds.query(`delete from public.live_counts where seq between 930001 and 930002`);
    }
  });

  it('while the server is slow writing live counts, phones are told to wait longer, then back to normal', async () => {
    const { pressure } = await import('../src/domain/live-counts.controller');
    const agent = await connect(tok[AGENT3]);
    try {
      pressure.slowAt = Date.now();   // a batch was slow just now
      expect(await agent.emitWithAck('live-count', { pu: '19-28-02-003', seq: 940001, counts: { APC: 1 }, invalid: 0 })).toMatchObject({ ok: true, everyMs: 5000 });
      pressure.slowAt = Date.now() - 16_000;   // caught up a while ago
      expect(await agent.emitWithAck('live-count', { pu: '19-28-02-003', seq: 940002, counts: { APC: 2 }, invalid: 0 })).toMatchObject({ ok: true, everyMs: 2000 });
    } finally {
      agent.disconnect();
      await ds.query(`delete from public.live_counts where seq between 940001 and 940002`);
    }
  });
});
