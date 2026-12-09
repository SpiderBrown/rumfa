import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { keyedHash } from '../src/auth/crypto';
import { createTestApp, sessionFor } from './setup';
import { forgetProviderOrder } from '../src/common/vendors';

const api = (p: string) => `/api/v1${p}`;
const SECRET = 'e2e-secret-that-is-long-enough-for-tests';
const ADMIN = 'b0000000-0000-4000-8000-000000000001';
const WEBHOOK_KEY = 'platform-e2e-webhook-key-long-enough-12';
const LIVE = '2027a000-0000-4000-8000-000000000001';
const BASE = '2023b000-0000-4000-8000-000000000001';
// A 2 x 2 red PNG
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==';

describe('Rumfa Console (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let http: ReturnType<typeof request>;
  let owner = '';
  let clientAdmin = '';

  /** A Rumfa staff member with a one-time link, as `platform:owner` or an owner's invite makes. */
  async function inviteLink(email: string, role = 'owner') {
    const [s] = await ds.query(
      `insert into public.platform_staff (email, full_name, role) values ($1, 'Test Staff', $2)
       on conflict (email) do update set role = excluded.role returning id`, [email, role]);
    const token = 'tok-' + email;
    await ds.query(`insert into public.platform_invites (staff_id, token_hash, expires_at) values ($1, $2, now() + interval '1 day')`,
      [s.id, keyedHash(SECRET, `pinvite:${token}`)]);
    return token;
  }

  /** Sets the password and signs in: a console token. */
  async function signUp(email: string, role = 'owner') {
    const password = 'a long password for tests';
    await http.post(api('/platform/auth/invite/accept')).send({ token: await inviteLink(email, role), password }).expect(200);
    const s = await http.post(api('/platform/auth/login')).send({ email, password }).expect(200);
    return { access: s.body.session.accessToken as string, refresh: s.body.session.refreshToken as string, password };
  }
  const as = (t: string) => ({ Authorization: `Bearer ${t}` });

  beforeAll(async () => {
    process.env.WEBHOOK_KEY = WEBHOOK_KEY;
    ({ app, ds } = await createTestApp());
    http = request(app.getHttpServer());
    clientAdmin = await sessionFor(app, ADMIN);
  });
  afterAll(async () => { await app.close(); });

  it('sign-in: email and password; links work once; wrong passwords refused; sessions rotate', async () => {
    const o = await signUp('owner@rumfa.test');
    owner = o.access;
    expect((await http.get(api('/platform/auth/me')).set(as(owner)).expect(200)).body).toMatchObject({ email: 'owner@rumfa.test', role: 'owner' });
    // The link is used up
    await http.post(api('/platform/auth/invite/accept')).send({ token: 'tok-owner@rumfa.test', password: 'another long password' }).expect(401);
    await http.post(api('/platform/auth/login')).send({ email: 'owner@rumfa.test', password: 'wrong password!!' }).expect(401);
    const s = await http.post(api('/platform/auth/login')).send({ email: 'owner@rumfa.test', password: o.password }).expect(200);
    // Refresh rotates; using an old refresh token again ends the session family
    const r = await http.post(api('/platform/auth/refresh')).send({ refreshToken: s.body.session.refreshToken }).expect(200);
    await http.post(api('/platform/auth/refresh')).send({ refreshToken: s.body.session.refreshToken }).expect(200); // two tabs at once: fine
    await ds.query(`update public.platform_refresh_tokens set used_at = now() - interval '2 minutes' where used_at is not null`);
    await http.post(api('/platform/auth/refresh')).send({ refreshToken: s.body.session.refreshToken }).expect(401); // later: leaked
    await http.post(api('/platform/auth/refresh')).send({ refreshToken: r.body.refreshToken }).expect(401);
  });

  it('console and client tokens never open each other\'s endpoints', async () => {
    await http.get(api('/platform/clients')).set(as(clientAdmin)).expect(401);
    await http.get(api('/platform/clients')).expect(401);
    await http.get(api('/settings')).set(as(owner)).expect(401);
    await http.get(api('/platform/clients')).set(as(owner)).expect(200);
  });

  it('parties: add, colour, logo (resized, served publicly with a changing address)', async () => {
    await http.post(api('/platform/parties')).set(as(owner)).send({ acronym: 'TST', name: 'Test Party', colour: '#123456' }).expect(201);
    await http.post(api('/platform/parties')).set(as(owner)).send({ acronym: 'TST', name: 'Again' }).expect(409);
    await http.patch(api('/platform/parties/APC')).set(as(owner)).send({ colour: '#1b7a3a' }).expect(200);
    const up = await http.put(api('/platform/parties/APC/logo')).set(as(owner)).send({ dataUrl: PNG }).expect(200);
    expect(up.body.logoUrl).toBe('/api/v1/parties/APC/logo?v=1');
    const img = await http.get(up.body.logoUrl).expect(200);
    expect(img.headers['content-type']).toBe('image/png');
    expect(img.headers['cache-control']).toContain('immutable');
    await http.put(api('/platform/parties/APC/logo')).set(as(owner)).send({ dataUrl: 'data:image/png;base64,bm90IGFuIGltYWdl' }).expect(400);
    const list = (await http.get(api('/platform/parties')).set(as(owner)).expect(200)).body;
    expect(list.find((p: any) => p.acronym === 'APC')).toMatchObject({ colour: '#1b7a3a', logoUrl: '/api/v1/parties/APC/logo?v=1' });
    await http.get(api('/parties/PDP/logo')).expect(404);
  });

  it('elections: add one and set its ballot in order', async () => {
    const e = await http.post(api('/platform/elections')).set(as(owner))
      .send({ name: 'Kano Governorship 2027', electionType: 'governorship', electionDate: '2027-03-06', scopeStateCode: '19' }).expect(201);
    await http.put(api(`/platform/elections/${e.body.id}/parties`)).set(as(owner)).send({ parties: ['NNPP', 'APC', 'XYZ'] }).expect(400);
    await http.put(api(`/platform/elections/${e.body.id}/parties`)).set(as(owner)).send({ parties: ['NNPP', 'APC', 'TST'] }).expect(200);
    const all = (await http.get(api('/platform/elections')).set(as(owner)).expect(200)).body;
    expect(all.find((x: any) => x.id === e.body.id)).toMatchObject({ status: 'upcoming', parties: ['NNPP', 'APC', 'TST'] });
    // The ballot can be given with the new election; an unknown party refuses the whole thing
    await http.post(api('/platform/elections')).set(as(owner))
      .send({ name: 'Bad ballot', electionType: 'governorship', electionDate: '2027-03-06', scopeStateCode: '20', parties: ['APC', 'NOPE'] }).expect(400);
    expect(await ds.query(`select 1 from public.elections where name = 'Bad ballot'`)).toHaveLength(0);
    const k = await http.post(api('/platform/elections')).set(as(owner))
      .send({ name: 'Katsina Governorship 2027', electionType: 'governorship', electionDate: '2027-03-06', scopeStateCode: '20', parties: ['APC', 'PDP'] }).expect(201);
    const kat = (await http.get(api('/platform/elections')).set(as(owner)).expect(200)).body.find((x: any) => x.id === k.body.id);
    expect(kat).toMatchObject({ parties: ['APC', 'PDP'], election_date: '2027-03-06' });
  });

  it('onboarding: a governorship client gets its state, elections, desks, an admin who can sign in, and coordinators', async () => {
    const body = {
      name: 'Test for Kano 2027', brand: 'TESTKANO', candidateName: 'A. Candidate', party: 'NNPP', seat: 'governorship', seatArea: '19',
      liveElectionId: LIVE, baselineElectionId: BASE, domains: ['kano.test.example'],
      admins: [{ fullName: 'Client Admin', email: 'Admin@Client.test', phone: '08031110001' }],
      coordinators: [{ fullName: 'State Coordinator', phone: '0803 111 2233', level: 'state', areaCode: '19' },
                     { fullName: 'LGA Coordinator', phone: '08031112234', level: 'lga', areaCode: '19-28' }],
    };
    // Outside the seat, or at a level the seat does not use: refused, and nothing is saved
    await http.post(api('/platform/clients')).set(as(owner))
      .send({ ...body, coordinators: [{ fullName: 'Elsewhere', phone: '08031112235', level: 'state', areaCode: '20' }] }).expect(400);
    await http.post(api('/platform/clients')).set(as(owner))
      .send({ ...body, coordinators: [{ fullName: 'Too high', phone: '08031112235', level: 'national', areaCode: 'NG' }] }).expect(400);
    await http.post(api('/platform/clients')).set(as(owner)).send({ ...body, seat: 'reps' }).expect(400); // a Reps seat needs a constituency, not a state
    expect(await ds.query(`select 1 from public.tenants where name = $1`, [body.name])).toHaveLength(0);

    const r = await http.post(api('/platform/clients')).set(as(owner)).send(body).expect(201);
    expect(r.body.invites).toHaveLength(1);
    expect(r.body.coordinators.map((c: any) => c.phone)).toEqual(['+2348031112233', '+2348031112234']);
    const d = (await http.get(api(`/platform/clients/${r.body.id}`)).set(as(owner)).expect(200)).body;
    expect(d).toMatchObject({ brand: 'TESTKANO', party: 'NNPP', seat: 'governorship', seatArea: '19', seatAreaName: 'Kano', domains: ['kano.test.example'] });
    expect(d.coverage).toEqual([{ level: 'state', area_code: '19', name: 'Kano' }]);
    expect(d.elections.map((e: any) => e.purpose).sort()).toEqual(['baseline', 'live']);
    expect(d.limits.topup_daily_cap_ngn).toBe(50000000);
    const queues = await ds.query(`select kind, state_code, name from public.queues where tenant_id = $1 order by kind`, [r.body.id]);
    expect(queues.map((q: any) => q.kind)).toEqual(['helpdesk', 'legal', 'security', 'state']);
    expect(queues.find((q: any) => q.kind === 'state')).toMatchObject({ state_code: '19', name: 'Kano room' });

    // The admin's invite link works on the client's dashboard sign-in
    const accepted = await http.post(api('/auth/invite/accept')).send({ token: r.body.invites[0].inviteToken, password: 'client admin password' }).expect(200);
    expect(accepted.body.email).toBe('admin@client.test');
    const login = await http.post(api('/auth/login')).send({ email: 'admin@client.test', password: 'client admin password', tenantId: r.body.id }).expect(200);
    expect(login.body.session.membership.role).toBe('admin');

    // A domain belongs to one client
    const other = await http.post(api('/platform/clients')).set(as(owner))
      .send({ ...body, name: 'Other', admins: [{ fullName: 'Other Admin', email: 'other@client.test', phone: '08031110002' }], coordinators: [] }).expect(409);
    expect(other.body.message).toContain('kano.test.example');

    // Changes and suspension are logged against the client
    await http.patch(api(`/platform/clients/${r.body.id}`)).set(as(owner)).send({ limits: { topup_daily_cap_ngn: 1000000 } }).expect(200);
    await http.patch(api(`/platform/clients/${r.body.id}`)).set(as(owner)).send({ status: 'suspended' }).expect(200);
    const log = (await http.get(api('/platform/audit')).set(as(owner)).query({ client: r.body.id }).expect(200)).body.map((a: any) => a.action);
    expect(log).toEqual(['client.suspended', 'client.update', 'client.onboard']);
    const [t] = await ds.query(`select settings->>'topup_daily_cap_ngn' as cap, settings->>'brand' as brand from public.tenants where id = $1`, [r.body.id]);
    expect(t).toEqual({ cap: '1000000', brand: 'TESTKANO' });
  });

  it('a senate client covers its district\'s LGAs and takes LGA coordinators there only', async () => {
    await ds.query(`insert into public.senatorial_districts (code, state_code, name) values ('19-SD1', '19', 'Kano Central') on conflict do nothing`);
    await ds.query(`update public.lgas set senatorial_code = '19-SD1' where code = '19-28'`);
    const base = {
      name: 'Senate client', brand: 'SEN', candidateName: 'B. Candidate', party: 'APC', seat: 'senate', seatArea: '19-SD1', liveElectionId: LIVE,
      admins: [{ fullName: 'Sen Admin', email: 'sen@client.test', phone: '08031110003' }],
    };
    await http.post(api('/platform/clients')).set(as(owner))
      .send({ ...base, coordinators: [{ fullName: 'Wrong LGA', phone: '08031112240', level: 'lga', areaCode: '19-29' }] }).expect(400);
    const r = await http.post(api('/platform/clients')).set(as(owner))
      .send({ ...base, coordinators: [{ fullName: 'Right LGA', phone: '08031112240', level: 'lga', areaCode: '19-28' }] }).expect(201);
    const d = (await http.get(api(`/platform/clients/${r.body.id}`)).set(as(owner)).expect(200)).body;
    expect(d.coverage.map((c: any) => c.area_code)).toEqual(['19-28']);
    expect(d.people.find((p: any) => p.role === 'admin')).toMatchObject({ level: 'state', area_code: '19' });
  });

  it('support access: on a client\'s dashboard, or from the console\'s one-time link; an admin there, hidden and logged', async () => {
    const o = await signUp('owner2@rumfa.test');
    const ALAWA = 'a1a1a1a1-0000-4000-8000-000000000001';
    // On a client's own dashboard (it sends its client id): straight in as that client's admin
    await http.post(api('/auth/login')).send({ email: 'owner2@rumfa.test', password: 'wrong password', tenantId: ALAWA }).expect(401);
    const l = await http.post(api('/auth/login')).send({ email: 'owner2@rumfa.test', password: o.password, tenantId: ALAWA }).expect(200);
    const tok = l.body.session.accessToken;
    expect(l.body.session.membership).toMatchObject({ tid: ALAWA, role: 'admin', level: 'national', area: 'NG' });
    await http.get(api('/settings')).set(as(tok)).expect(200);
    // Hidden from the client's people; logged in the console
    const people = (await http.get(api('/people')).set(as(tok)).expect(200)).body;
    expect(people.some((p: any) => p.full_name.startsWith('Rumfa support'))).toBe(false);
    const log = (await http.get(api('/platform/audit')).set(as(owner)).query({ client: ALAWA }).expect(200)).body;
    expect(log[0]).toMatchObject({ action: 'support.enter', client: 'ALAWA (dev)', details: { via: 'dashboard sign-in' } });

    // From the console: a one-time ticket for any client, used once on its dashboard
    const op = await http.post(api(`/platform/clients/${ALAWA}/open`)).set(as(o.access)).expect(201);
    expect(op.body.ticket).toBeTruthy();
    const t = await http.post(api('/auth/support/ticket')).send({ ticket: op.body.ticket }).expect(200);
    expect(t.body.session.membership).toMatchObject({ tid: ALAWA, role: 'admin' });
    await http.post(api('/auth/support/ticket')).send({ ticket: op.body.ticket }).expect(401); // works once
    const old = await http.post(api(`/platform/clients/${ALAWA}/open`)).set(as(o.access)).expect(201);
    await ds.query(`update public.platform_support_tickets set expires_at = now() - interval '1 second' where used_at is null`);
    await http.post(api('/auth/support/ticket')).send({ ticket: old.body.ticket }).expect(401); // expired
    // Always the same support membership
    const [{ n }] = await ds.query(`select count(*)::int as n from public.volunteers where tenant_id = $1 and platform_staff_id is not null`, [ALAWA]);
    expect(n).toBe(1);

    // Support-role staff can neither open clients nor sign in on a client's dashboard
    const sp = await signUp('support2@rumfa.test', 'support');
    await http.post(api(`/platform/clients/${ALAWA}/open`)).set(as(sp.access)).expect(403);
    await http.post(api('/auth/login')).send({ email: 'support2@rumfa.test', password: sp.password, tenantId: ALAWA }).expect(403);
  });

  it('places: browse with counts, correct names, registered voters from a CSV, IReV import in the background', async () => {
    const ng = (await http.get(api('/platform/places/browse')).set(as(owner)).expect(200)).body;
    const kano = ng.items.find((x: any) => x.code === '19');
    expect(kano).toMatchObject({ name: 'Kano', zone: 'NW' });
    expect(kano.units).toBeGreaterThan(0);
    const st = (await http.get(api('/platform/places/browse')).set(as(owner)).query({ parent: '19' }).expect(200)).body;
    expect(st.breadcrumb.map((b: any) => b.name)).toEqual(['Nigeria', 'Kano']);
    const [w] = await ds.query(`select code from public.wards where lga_code = '19-28' order by code limit 1`);
    const units = (await http.get(api('/platform/places/browse')).set(as(owner)).query({ parent: w.code }).expect(200)).body.items;
    expect(units.length).toBeGreaterThan(0);

    // Names: corrected and logged; a state's zone and IReV number too
    await http.patch(api(`/platform/places/${w.code}`)).set(as(owner)).send({ name: 'Renamed Ward' }).expect(200);
    expect((await ds.query(`select name from public.wards where code = $1`, [w.code]))[0].name).toBe('Renamed Ward');
    await http.patch(api(`/platform/places/${w.code}`)).set(as(owner)).send({ zone: 'NW' }).expect(400);
    await http.patch(api('/platform/places/19')).set(as(owner)).send({ irevStateNo: 20 }).expect(200);

    // Registered voters: codes in either form; unknown codes and bad lines are reported, not saved
    const [u1, u2] = units;
    const csv = `pu_code,registered_voters\n${u1.code},812\n${u2.code.replace(/-/g, '/')},"1,204"\n99-99-99-999,10\n${u1.code},lots\n`;
    const v = (await http.post(api('/platform/places/registered-voters')).set(as(owner)).send({ csv }).expect(201)).body;
    expect(v).toMatchObject({ updated: 2, unknownCount: 1, badCount: 1 });
    const saved = await ds.query(`select code, registered_voters from public.polling_units where code = any($1) order by code`, [[u1.code, u2.code]]);
    expect(saved.map((x: any) => x.registered_voters).sort()).toEqual([1204, 812].sort());
    await http.post(api('/platform/places/registered-voters')).set(as(owner)).send({ csv: 'a,b\n1,2\n' }).expect(400);

    // IReV import runs in the background (IReV stubbed: it knows no LGAs for this state)
    const realFetch = global.fetch;
    global.fetch = (async (url: any, init: any) => String(url).includes('/lga/state/')
      ? new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      : realFetch(url, init)) as any;
    try {
      const j = (await http.post(api('/platform/jobs/geography')).set(as(owner)).send({ states: ['19'], noUnits: true }).expect(201)).body;
      let job: any;
      for (let i = 0; i < 40; i++) {
        job = (await http.get(api(`/platform/jobs/${j.id}`)).set(as(owner)).expect(200)).body;
        if (job.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 250));
      }
      expect(job).toMatchObject({ status: 'done', kind: 'geography' });
      expect(job.log.join(' ')).toContain('No LGAs for Kano');
    } finally { global.fetch = realFetch; }
  });

  it('seat change: preview first; then the area follows, admins move, a room desk is added, others are only counted', async () => {
    await ds.query(`insert into public.senatorial_districts (code, state_code, name) values ('19-SD1', '19', 'Kano Central') on conflict do nothing`);
    await ds.query(`update public.lgas set senatorial_code = '19-SD1' where code = '19-28'`);
    const r = await http.post(api('/platform/clients')).set(as(owner)).send({
      name: 'Seat change client', brand: 'SEATCH', candidateName: 'C. Candidate', party: 'APC', seat: 'governorship', seatArea: '19', liveElectionId: LIVE,
      admins: [{ fullName: 'Seat Admin', email: 'seat@client.test', phone: '08031110009' }],
      coordinators: [{ fullName: 'Other LGA', phone: '08031110010', level: 'lga', areaCode: '19-29' }],
    }).expect(201);
    const id = r.body.id;
    const pv = (await http.post(api(`/platform/clients/${id}/seat`)).set(as(owner)).send({ seat: 'senate', seatArea: '19-SD1' }).expect(201)).body;
    expect(pv.changed).toBeUndefined();
    expect(pv.preview).toMatchObject({ adminsMoved: 1, outside: { n: 1, coordinators: 1 } });
    expect((await http.get(api(`/platform/clients/${id}`)).set(as(owner)).expect(200)).body.seat).toBe('governorship'); // nothing changed yet
    await http.post(api(`/platform/clients/${id}/seat`)).set(as(owner)).send({ seat: 'senate', seatArea: '19-28' }).expect(400);
    await http.post(api(`/platform/clients/${id}/seat`)).set(as(owner)).send({ seat: 'senate', seatArea: '19-SD1', confirm: true }).expect(201);
    const d = (await http.get(api(`/platform/clients/${id}`)).set(as(owner)).expect(200)).body;
    expect(d).toMatchObject({ seat: 'senate', seatArea: '19-SD1' });
    expect(d.coverage.map((c: any) => c.area_code)).toEqual(['19-28']);
    expect(d.people.find((p: any) => p.role === 'coordinator')).toMatchObject({ area_code: '19-29' }); // left where they were
    // One general desk, named after the district
    const desks = () => ds.query(`select id, kind, state_code, name from public.queues where tenant_id = $1 and kind in ('national', 'state') order by kind`, [id]);
    const [district] = await ds.query(`select name from public.senatorial_districts where code = '19-SD1'`);
    const [senate] = await desks();
    expect(await desks()).toEqual([{ id: senate.id, kind: 'state', state_code: '19', name: `${district.name} room` }]);
    // Back to President: the same desk becomes the National room (its cases and shifts stay with it), admins move to Nigeria
    await http.post(api(`/platform/clients/${id}/seat`)).set(as(owner)).send({ seat: 'presidential', seatArea: 'NG', confirm: true }).expect(201);
    await http.post(api(`/platform/clients/${id}/seat`)).set(as(owner)).send({ seat: 'presidential', seatArea: 'NG', confirm: true }).expect(201);
    expect(await desks()).toEqual([{ id: senate.id, kind: 'national', state_code: null, name: 'National room' }]);
    const [admin] = await ds.query(`select level, area_code from public.volunteers where tenant_id = $1 and role = 'admin'`, [id]);
    expect(admin).toEqual({ level: 'national', area_code: 'NG' });
    const log = (await http.get(api('/platform/audit')).set(as(owner)).query({ client: id }).expect(200)).body.map((a: any) => a.action);
    expect(log.filter((x: string) => x === 'client.seat')).toHaveLength(3);
  });

  it('constituencies: loaded from IReV state by state; a House of Reps client covers its wards\' LGAs', async () => {
    // Kano's wards in 19-28 belong to IReV federal constituency 164 and state constituency 489
    await ds.query(`update public.wards set federal_constituency = '164', state_constituency = '489' where lga_code = '19-28'`);
    await ds.query(`update public.states set irev_state_no = 20 where code = '19'`);
    const realFetch = global.fetch;
    global.fetch = (async (url: any, init: any) => {
      const u = String(url);
      if (!u.includes('/elections?election_type=')) return realFetch(url, init);
      const reps = u.includes('5f129a04df41d910dcdc1d53');
      const data = u.includes('state_id=20') ? [{ state: { code: '19' }, domain: reps
        ? { name: 'BEBEJI/KIRU', code: 'fc/168/kn', federal_constituency_id: 164 }
        : { name: 'SHANONO/BAGWAI', code: 'SC/486/KN', state_constituency_id: 489 } }] : [];
      return new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as any;
    try {
      const j = (await http.post(api('/platform/jobs/constituencies')).set(as(owner)).send({ states: ['19'] }).expect(201)).body;
      let job: any;
      for (let i = 0; i < 40; i++) {
        job = (await http.get(api(`/platform/jobs/${j.id}`)).set(as(owner)).expect(200)).body;
        if (job.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 250));
      }
      expect(job).toMatchObject({ status: 'done', progress: { federal: 1, assembly: 1 } });
    } finally { global.fetch = realFetch; }
    const places = (await http.get(api('/platform/places')).set(as(owner)).query({ parent: '19' }).expect(200)).body;
    expect(places.constituencies).toEqual([
      { code: '19-FC164', name: 'Bebeji/Kiru', kind: 'federal', lgas: ['19-28'] },
      { code: '19-SC489', name: 'Shanono/Bagwai', kind: 'state', lgas: ['19-28'] },
    ]);
    const base = { name: 'Reps client', brand: 'REPS', candidateName: 'D. Candidate', party: 'NNPP', liveElectionId: LIVE,
      admins: [{ fullName: 'Reps Admin', email: 'reps@client.test', phone: '08031110011' }] };
    await http.post(api('/platform/clients')).set(as(owner)).send({ ...base, seat: 'reps', seatArea: '19-SC489', coordinators: [] }).expect(400);
    await http.post(api('/platform/clients')).set(as(owner))
      .send({ ...base, seat: 'reps', seatArea: '19-FC164', coordinators: [{ fullName: 'Outside', phone: '08031110012', level: 'lga', areaCode: '19-29' }] }).expect(400);
    const r = await http.post(api('/platform/clients')).set(as(owner))
      .send({ ...base, seat: 'reps', seatArea: '19-FC164', coordinators: [{ fullName: 'Inside', phone: '08031110012', level: 'lga', areaCode: '19-28' }] }).expect(201);
    const d = (await http.get(api(`/platform/clients/${r.body.id}`)).set(as(owner)).expect(200)).body;
    expect(d).toMatchObject({ seat: 'reps', seatArea: '19-FC164', seatAreaName: 'Bebeji/Kiru' });
    expect(d.coverage.map((c: any) => c.area_code)).toEqual(['19-28']);
  });

  it('name matches: added for outline files (used by import:boundaries), refused when the names already match', async () => {
    await http.post(api('/platform/places/aliases')).set(as(owner)).send({ level: 'lga', fromName: 'Mopa Moro', toName: 'Mopa-Muro' }).expect(201);
    await http.post(api('/platform/places/aliases')).set(as(owner)).send({ level: 'lga', fromName: 'Dev-LGA-B', toName: 'dev lga b' }).expect(400);
    const al = (await http.get(api('/platform/places/aliases')).set(as(owner)).expect(200)).body;
    // The seeded matches are in the database (32 northern, 41 southern), so this one replaced the seeded "Mopa Moro"
    expect(al.added.length).toBe(73);
    expect(al.added.find((a: any) => a.from_key === 'mopamoro')).toMatchObject({ to_key: 'mopamuro', to_name: 'Mopa-Muro' });
    expect(al.added.find((a: any) => a.from_key === 'kogikk')).toMatchObject({ level: 'lga', to_key: 'kogi' });
    await http.delete(api('/platform/places/aliases/lga/mopamoro')).set(as(owner)).expect(204);
    expect((await http.get(api('/platform/places/aliases')).set(as(owner)).expect(200)).body.added).toHaveLength(72);
  });

  it('refresh outlines: from the files kept with the API, for one state (no state outline or zones then)', async () => {
    const before = await ds.query(`select code, updated_at from public.area_shapes where code in ('19', 'Z-NW')`);
    const j = (await http.post(api('/platform/jobs/outlines')).set(as(owner)).send({ state: '19' }).expect(201)).body;
    let job: any;
    for (let i = 0; i < 120; i++) {
      job = (await http.get(api(`/platform/jobs/${j.id}`)).set(as(owner)).expect(200)).body;
      if (job.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(job.status).toBe('done');
    expect(Object.keys(job.progress.done).sort()).toEqual(['lga', 'linked', 'senatorial', 'ward']);
    expect(job.progress.done.senatorial).toBe(3); // Kano's three districts, and no other state's
    const districts = await ds.query(`select code from public.senatorial_districts where code like '19-%' order by code`);
    expect(districts.map((d: any) => d.code)).toEqual(['19-SD1', '19-SD2', '19-SD3']);
    const after = await ds.query(`select code, updated_at from public.area_shapes where code in ('19', 'Z-NW')`);
    expect(after).toEqual(before); // the state's outline and the zones are left alone
    await http.post(api('/platform/jobs/outlines')).set(as(owner)).send({ state: 'KN' }).expect(400);
  }, 60_000);

  it('load state: places from IReV, constituencies and outlines in one go, and the state ends up ready', async () => {
    const [kat] = await ds.query(`select irev_state_no from public.states where code = '20'`);
    await ds.query(`update public.states set lga_count = 1 where code = '20'`); // the stubbed IReV below has one LGA
    const before = (await http.get(api('/platform/places/browse')).set(as(owner)).expect(200)).body.items.find((x: any) => x.code === '20');
    expect(before).toMatchObject({ status: 'not_loaded', lgas: 0 });
    const realFetch = global.fetch;
    let irevCalls = 0;
    const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
    global.fetch = (async (url: any, init: any) => {
      const u = String(url);
      if (u.includes(`/lga/state/${kat.irev_state_no}`)) irevCalls++;
      if (u.includes(`/lga/state/${kat.irev_state_no}`)) return json({ data: [{ lga: { _id: 'lga-bakori', name: 'BAKORI', code: '3' },
        wards: [{ _id: 'ward-1', name: 'BAKORI A', code: '1', federal_constituency_id: 500, state_constituency_id: 900 }] }] });
      if (u.includes('/pus?ward=ward-1')) return json({ data: [{ _id: 'pu-1', pu_code: '20/03/01/001', name: 'UNIT ONE' }, { _id: 'pu-2', pu_code: '20/03/01/002', name: 'UNIT TWO' }] });
      if (u.includes('/elections?election_type=') && u.includes(`state_id=${kat.irev_state_no}`)) {
        return json({ data: [u.includes('5f129a04df41d910dcdc1d53')
          ? { state: { code: '20' }, domain: { name: 'BAKORI/FUNTUA', code: 'fc/1/kt', federal_constituency_id: 500 } }
          : { state: { code: '20' }, domain: { name: 'BAKORI', code: 'SC/1/KT', state_constituency_id: 900 } }] });
      }
      return realFetch(url, init);
    }) as any;
    try {
      const j = (await http.post(api('/platform/jobs/states')).set(as(owner)).send({ states: ['20'] }).expect(201)).body;
      expect(j.states).toEqual(['Katsina']);
      await http.post(api('/platform/jobs/states')).set(as(owner)).send({ states: ['21'] }).expect(409); // one load at a time
      let job: any;
      for (let i = 0; i < 160; i++) {
        job = (await http.get(api(`/platform/jobs/${j.id}`)).set(as(owner)).expect(200)).body;
        if (job.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 250));
      }
      expect(job).toMatchObject({ status: 'done', progress: { statesDone: 1, ready: 1, failed: [] } });
      expect(job.log.at(-1)).toContain('Katsina: 1 LGAs, 1 wards, 2 units · 1 Reps, 1 Assembly · outlines 1/1 · ready');
      // A state with fewer LGAs than it has (a load cut short) needs attention, and "only what's missing" loads its places again
      await ds.query(`update public.states set lga_count = 2 where code = '20'`);
      const partial = (await http.get(api('/platform/places/browse')).set(as(owner)).expect(200)).body.items.find((x: any) => x.code === '20');
      expect(partial).toMatchObject({ status: 'attention', issues: ['Only 1 of 2 LGAs loaded (load cut short)'] });
      const before = irevCalls;
      const m = (await http.post(api('/platform/jobs/states')).set(as(owner)).send({ states: ['20'], mode: 'missing' }).expect(201)).body;
      for (let i = 0; i < 160; i++) {
        job = (await http.get(api(`/platform/jobs/${m.id}`)).set(as(owner)).expect(200)).body;
        if (job.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 250));
      }
      expect(job.status).toBe('done');
      expect(irevCalls).toBeGreaterThan(before);
      expect(job.log.at(-1)).not.toContain('skipped (already loaded): places');
      await ds.query(`update public.states set lga_count = 1 where code = '20'`);
    } finally { global.fetch = realFetch; }
    const after = (await http.get(api('/platform/places/browse')).set(as(owner)).expect(200)).body.items.find((x: any) => x.code === '20');
    expect(after).toMatchObject({ status: 'ready', issues: [], lgas: 1, units: 2, federal: 1, assembly: 1, lga_outlines: 1, outline: true });
    // Again, skipping what is loaded: nothing is fetched (fetch is real again, so IReV would be called if it were)
    const k = (await http.post(api('/platform/jobs/states')).set(as(owner)).send({ states: ['20'], mode: 'missing' }).expect(201)).body;
    let again: any;
    for (let i = 0; i < 80; i++) {
      again = (await http.get(api(`/platform/jobs/${k.id}`)).set(as(owner)).expect(200)).body;
      if (again.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(again).toMatchObject({ status: 'done', params: { mode: 'missing' }, progress: { ready: 1 } });
    expect(again.log.at(-1)).toContain('ready · skipped (already loaded): places, constituencies, outlines');
    // Saved data only: no IReV, outlines rebuilt from the files for the saved places
    const l = (await http.post(api('/platform/jobs/states')).set(as(owner)).send({ states: ['20'], mode: 'local' }).expect(201)).body;
    for (let i = 0; i < 80; i++) {
      again = (await http.get(api(`/platform/jobs/${l.id}`)).set(as(owner)).expect(200)).body;
      if (again.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(again).toMatchObject({ status: 'done', params: { mode: 'local' }, progress: { ready: 1, failed: [] } });
    expect(again.log.at(-1)).toContain('outlines 1/1 · ready · from saved data, no IReV');
    await http.post(api('/platform/jobs/states')).set(as(owner)).send({ states: ['21'], mode: 'local' }).expect(201); // no places: it reports, not downloads
  }, 60_000);

  it('import history: cleared by staff, finished loads only', async () => {
    for (let i = 0; i < 80; i++) { // let a load started by an earlier test finish first
      if (!(await http.get(api('/platform/jobs')).set(as(owner)).expect(200)).body.some((j: any) => j.status === 'running')) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect((await http.get(api('/platform/jobs')).set(as(owner)).expect(200)).body.length).toBeGreaterThan(0);
    const r = (await http.delete(api('/platform/jobs')).set(as(owner)).expect(200)).body;
    expect(r.removed).toBeGreaterThan(0);
    const left = (await http.get(api('/platform/jobs')).set(as(owner)).expect(200)).body;
    expect(left.every((j: any) => j.status === 'running')).toBe(true);
  });

  it('add-ons: voice outreach and airtime are off until switched on in the console, per client', async () => {
    const [{ tenant_id: tid }] = await ds.query(`select tenant_id from public.volunteers where id = $1`, [ADMIN]);
    await ds.query(`update public.tenants set settings = settings - 'addons' where id = $1`, [tid]);
    await http.get(api('/voice/campaigns')).set(as(clientAdmin)).expect(403);
    await http.get(api('/topups/plans')).set(as(clientAdmin)).expect(403);
    await http.patch(api(`/platform/clients/${tid}`)).set(as(owner)).send({ addons: { voice: true } }).expect(200);
    // Live video and sheet reading were part of every client before they became switches: on unless switched off
    expect((await http.get(api(`/platform/clients/${tid}`)).set(as(owner)).expect(200)).body.addons).toEqual({ voice: true, airtime: false, liveVideo: true, sheetReading: true });
    expect((await http.get(api('/me/context')).set(as(clientAdmin)).expect(200)).body.addons).toEqual({ voice: true, airtime: false, liveVideo: true, sheetReading: true });
    await http.get(api('/voice/campaigns')).set(as(clientAdmin)).expect(200);
    await http.get(api('/topups/plans')).set(as(clientAdmin)).expect(403);
    await http.patch(api(`/platform/clients/${tid}`)).set(as(owner)).send({ addons: { airtime: true } }).expect(200);
    await http.get(api('/topups/plans')).set(as(clientAdmin)).expect(200);
    expect((await http.get(api('/platform/clients')).set(as(owner)).expect(200)).body.find((c: any) => c.id === tid).addons).toMatchObject({ voice: true, airtime: true });
    await http.patch(api(`/platform/clients/${tid}`)).set(as(owner)).send({ addons: { voice: false } }).expect(200);
    await http.get(api('/voice/campaigns')).set(as(clientAdmin)).expect(403);

    // Live video switched off: the room can't ask an agent to stream (any case will do: the switch is checked first)
    await http.patch(api(`/platform/clients/${tid}`)).set(as(owner)).send({ addons: { liveVideo: false } }).expect(200);
    const off = await http.post(api(`/cases/${'00000000-0000-4000-8000-000000000000'}/live-view`)).set(as(clientAdmin)).send({ agentId: '00000000-0000-4000-8000-000000000000' });
    expect(off.status).toBe(403);
    expect(off.body.message).toContain('Live video from the field');
    expect((await http.get(api('/me/context')).set(as(clientAdmin)).expect(200)).body.addons.liveVideo).toBe(false);
    await http.patch(api(`/platform/clients/${tid}`)).set(as(owner)).send({ addons: { liveVideo: true } }).expect(200);
  });

  it('authority contacts: official ones added once in the console show on every client\'s dashboard', async () => {
    const r = (await http.get(api('/platform/contacts')).set(as(owner)).expect(200)).body;
    expect(r.agencies).toContain('INEC');
    await http.post(api('/platform/contacts')).set(as(owner)).send({ agency: 'Police', title: 'State Command', level: 'state', areaCode: '19-28' }).expect(400); // not a state
    await http.post(api('/platform/contacts')).set(as(owner)).send({ agency: 'Police', title: 'State Command', level: 'state', areaCode: '19' }).expect(400); // no way to reach them
    await http.post(api('/platform/contacts')).set(as(owner)).send({ agency: 'Police', title: 'State Command', level: 'state', areaCode: '19', phone: '12' }).expect(400);
    const c = (await http.post(api('/platform/contacts')).set(as(owner))
      .send({ agency: 'Police', title: 'Kano State Command', phone: '0803 222 3344', level: 'state', areaCode: '19' }).expect(201)).body;
    const kano = (await http.get(api('/platform/contacts')).set(as(owner)).query({ state: '19' }).expect(200)).body.items;
    expect(kano.find((k: any) => k.id === c.id)).toMatchObject({ phone: '+2348032223344', status: 'verified', area_name: 'Kano', source_type: 'official' });
    expect((await http.get(api('/platform/contacts')).set(as(owner)).query({ state: '20' }).expect(200)).body.items.some((k: any) => k.id === c.id)).toBe(false);
    // On the client's dashboard, as an official one
    expect((await http.get(api('/contacts')).set(as(clientAdmin)).expect(200)).body.find((k: any) => k.id === c.id)).toMatchObject({ tenant_id: null, agency: 'Police' });
    await http.patch(api(`/platform/contacts/${c.id}`)).set(as(owner)).send({ title: 'Kano Police Command', status: 'pending', email: 'pr@police.test' }).expect(200);
    expect((await http.get(api('/platform/contacts')).set(as(owner)).expect(200)).body.items.find((k: any) => k.id === c.id))
      .toMatchObject({ title: 'Kano Police Command', status: 'pending', email: 'pr@police.test', phone: '+2348032223344' });
    // A client's own contact is not the console's to change
    const [own] = await ds.query(`insert into public.authority_contacts (tenant_id, agency, title, phone, level, area_code, source_type)
      select tenant_id, 'Police', 'DPO', '+2348000000001', 'lga', '19-28', 'coordinator' from public.volunteers where id = $1 returning id`, [ADMIN]);
    await http.patch(api(`/platform/contacts/${own.id}`)).set(as(owner)).send({ title: 'Changed' }).expect(404);
    await http.delete(api(`/platform/contacts/${c.id}`)).set(as(owner)).expect(204);
    expect((await http.get(api('/contacts')).set(as(clientAdmin)).expect(200)).body.some((k: any) => k.id === c.id)).toBe(false);

    // A contact is for calling: none without a phone, not even with an address
    await http.post(api('/platform/contacts')).set(as(owner)).send({ agency: 'INEC', title: 'LGA office', level: 'state', areaCode: '19', address: 'Kano' }).expect(400);
    // Many at once: never-called ones are erased, a called one is kept for its call
    const mk = async (title: string) => (await http.post(api('/platform/contacts')).set(as(owner))
      .send({ agency: 'INEC', title, level: 'state', areaCode: '19', phone: '0803111' + String(title.length).padStart(4, '0') }).expect(201)).body.id;
    const ids = [await mk('Bulk A'), await mk('Bulk B'), await mk('Bulk C')];
    await ds.query(`insert into public.calls (tenant_id, route, contact_id) select tenant_id, 'bridged', $2 from public.volunteers where id = $1`, [ADMIN, ids[2]]);
    await http.post(api('/platform/contacts/delete')).set(as(clientAdmin)).send({ ids }).expect(401);
    await http.post(api('/platform/contacts/delete')).set(as(owner)).send({ ids: ['nope'] }).expect(400);
    const bulk = (await http.post(api('/platform/contacts/delete')).set(as(owner)).send({ ids: [...ids, own.id] }).expect(200)).body;
    expect(bulk).toEqual({ removed: 3, erased: 2, keptForCalls: 1 });   // a client's own contact is not the Console's to remove
    expect((await http.get(api('/platform/contacts')).set(as(owner)).expect(200)).body.items.some((k: any) => ids.includes(k.id))).toBe(false);
    expect((await ds.query(`select status from public.authority_contacts where id = any($1)`, [ids])).map((r: any) => r.status)).toEqual(['deleted']);
    expect(await ds.query(`select 1 from public.authority_contacts where id = $1`, [own.id])).toHaveLength(1);
  });

  it('staff: owners invite and manage staff; support cannot change clients; suspended staff lose their session', async () => {
    const inv = await http.post(api('/platform/staff')).set(as(owner)).send({ email: 'helper@rumfa.test', fullName: 'Helper', role: 'support' }).expect(201);
    expect(inv.body.inviteToken).toBeTruthy();
    const sup = await signUp('support@rumfa.test', 'support');
    await http.get(api('/platform/clients')).set(as(sup.access)).expect(200);
    await http.post(api('/platform/parties')).set(as(sup.access)).send({ acronym: 'NOPE', name: 'Nope' }).expect(403);
    await http.post(api('/platform/staff')).set(as(sup.access)).send({ email: 'x@rumfa.test', fullName: 'X', role: 'owner' }).expect(403);
    const [me] = (await http.get(api('/platform/staff')).set(as(owner)).expect(200)).body.filter((s: any) => s.email === 'owner@rumfa.test');
    await http.patch(api(`/platform/staff/${me.id}`)).set(as(owner)).send({ role: 'staff' }).expect(403); // not your own owner access
    const [s] = (await http.get(api('/platform/staff')).set(as(owner)).expect(200)).body.filter((x: any) => x.email === 'support@rumfa.test');
    await http.patch(api(`/platform/staff/${s.id}`)).set(as(owner)).send({ status: 'suspended' }).expect(200);
    await http.post(api('/platform/auth/refresh')).send({ refreshToken: sup.refresh }).expect(401);
    await http.post(api('/platform/auth/login')).send({ email: 'support@rumfa.test', password: sup.password }).expect(401);
  });
  it('IReV in the console: progress for any election, fetch jobs that belong to no client, one watcher per election', async () => {
    const st = await signUp('irev-staff@rumfa.test', 'staff');
    await ds.query(`update public.elections set irev_election_id = 'abc123abc123abc123abc123' where id = $1`, [LIVE]);
    const els = (await http.get(api('/platform/irev/elections')).set(as(st.access)).expect(200)).body;
    expect(els.find((e: any) => e.id === LIVE)).toMatchObject({ watcher: null });
    const sum = (await http.get(api('/platform/irev/summary')).query({ election: LIVE, parent: '19' }).set(as(st.access)).expect(200)).body;
    expect(sum.length).toBeGreaterThan(0);
    expect(sum.every((r: any) => /^19-\d{2}$/.test(r.area_code) && r.name)).toBe(true);

    const job = (await http.post(api('/platform/irev/jobs')).set(as(st.access)).send({ electionId: LIVE, jobType: 'live', areaCode: '19-28', keep: 'file' }).expect(201)).body;
    expect(job).toMatchObject({ tenant_id: null, area_level: 'lga', keep: 'file' });
    await http.patch(api(`/platform/irev/jobs/${job.id}`)).set(as(st.access)).send({ status: 'cancelled' }).expect(200);

    // The watcher: links only, rechecking; starting again replaces it; stopping cancels it
    const w = (await http.post(api('/platform/irev/watch')).set(as(st.access)).send({ electionId: LIVE, on: true, intervalMin: 15, areaCode: '19' }).expect(201)).body;
    expect(w).toMatchObject({ watcher: true, keep: 'link', auto_recheck: true, interval_min: 15, area_code: '19', job_type: 'live' });
    await http.post(api('/platform/irev/watch')).set(as(st.access)).send({ electionId: LIVE, on: true, intervalMin: 30 }).expect(201);
    const [{ n }] = await ds.query(`select count(*)::int as n from public.irev_fetch_jobs where election_id = $1 and watcher and status = 'queued'`, [LIVE]);
    expect(n).toBe(1);
    expect((await http.get(api('/platform/irev/elections')).set(as(st.access)).expect(200)).body.find((e: any) => e.id === LIVE).watcher.interval_min).toBe(30);
    // A client's dashboard sees the watcher, and its Pull now only ever saves links
    expect((await http.get(api('/irev/status')).query({ election: LIVE }).set(as(clientAdmin)).expect(200)).body.watcher).toMatchObject({ interval_min: 30 });
    // (a ward in Kano is already covered by the watcher)
    await http.post(api('/irev/jobs')).set(as(clientAdmin)).send({ electionId: LIVE, jobType: 'live', areaLevel: 'ward', areaCode: '19-28-02', keep: 'file' }).expect(409);
    const pull = (await http.post(api('/irev/jobs')).set(as(clientAdmin)).send({ electionId: LIVE, jobType: 'live', areaLevel: 'ward', areaCode: '02-21-06', keep: 'file' }).expect(201)).body;
    expect(pull.keep).toBe('link');
    await http.post(api('/platform/irev/watch')).set(as(st.access)).send({ electionId: LIVE, on: false }).expect(201);
    await ds.query(`update public.irev_fetch_jobs set status = 'cancelled' where election_id = $1 and status in ('queued','running')`, [LIVE]);
    await http.get(api('/platform/irev/elections')).set(as(clientAdmin)).expect(401);
    await ds.query(`update public.elections set irev_election_id = null where id = $1`, [LIVE]);
  });
  it('bulk reads: estimate in naira before anything is spent, a random ward, refused when the estimate was not accepted, over the limit or live', async () => {
    const st = await signUp('batch-staff@rumfa.test', 'staff');
    const sup = await signUp('batch-support@rumfa.test', 'support');
    const W = '19-28-02';
    const units: string[] = (await ds.query(`select code from public.polling_units where code like $1 order by code`, [`${W}-%`])).map((r: any) => r.code);
    for (const pu of units) {
      await ds.query(`insert into public.irev_availability (election_id, pu_code, status, sheet_url, first_seen_at) values ($1, $2, 'on_irev', $3, now())
                      on conflict (election_id, pu_code) do update set sheet_url = excluded.sheet_url, status = 'on_irev'`, [BASE, pu, `https://cdn.test/${pu}.jpg`]);
    }
    // One sheet a person already confirmed: the accuracy test compares against it; a past-election read skips it
    await ds.query(`insert into public.irev_sheet_results (election_id, pu_code, sheet_version, registered, accredited, rejected, total_valid, votes, ocr_status)
                    values ($1, $2, 1, 500, 300, 5, 295, '{"APC":150,"PDP":145}', 'confirmed') on conflict do nothing`, [BASE, units[0]]);
    const q = { election: BASE, area: W, purpose: 'accuracy', model: 'claude-sonnet-5-5', effort: 'medium' };
    try {
      const est = (await http.get(api('/platform/irev/batch/estimate')).query(q).set(as(sup.access)).expect(200)).body;
      expect(est).toMatchObject({ units: units.length, available: units.length, sheets: units.length, with_truth: 1, in_progress: false, staff_limit_ngn: 50000 });
      expect(est.estimate).toMatchObject({ batch: true, sheets: units.length });
      expect(est.estimate.totalNgn[0]).toBeGreaterThan(0);
      expect(Math.abs(est.live_estimate.totalNgn[1] - est.estimate.totalNgn[1] * 2)).toBeLessThanOrEqual(1);
      const base = (await http.get(api('/platform/irev/batch/estimate')).query({ ...q, purpose: 'baseline' }).set(as(st.access)).expect(200)).body;
      expect(base).toMatchObject({ sheets: units.length - 1, already_read: 1 });
      expect((await http.get(api('/platform/irev/batch/estimate')).query({ ...q, max: 2 }).set(as(st.access)).expect(200)).body.sheets).toBe(2);
      await http.get(api('/platform/irev/batch/estimate')).query({ ...q, model: 'gpt-x' }).set(as(st.access)).expect(400);

      expect((await http.get(api('/platform/irev/batch/random-area')).query({ election: BASE, level: 'ward', within: '19' }).set(as(st.access)).expect(200)).body)
        .toMatchObject({ area_code: W, sheets: units.length });
      expect((await http.get(api('/platform/irev/batch/random-area')).query({ election: BASE, level: 'lga' }).set(as(st.access)).expect(200)).body.area_code).toBe('19-28');
      await http.get(api('/platform/irev/batch/random-area')).query({ election: LIVE, level: 'ward' }).set(as(st.access)).expect(400);

      const body = { electionId: BASE, areaCode: W, purpose: 'accuracy', model: 'claude-sonnet-5-5', effort: 'medium', acceptNgn: est.estimate.totalNgn[1] };
      await http.post(api('/platform/irev/batches')).set(as(sup.access)).send(body).expect(403);
      // The estimate shown must be the one accepted
      await http.post(api('/platform/irev/batches')).set(as(st.access)).send({ ...body, acceptNgn: est.estimate.totalNgn[1] - 1 }).expect(400);
      await http.post(api('/platform/irev/batches')).set(as(st.access)).send({ ...body, acceptNgn: undefined }).expect(400);
      // Over the staff limit: only the owner
      process.env.NGN_PER_USD = '10000000';
      const big = (await http.get(api('/platform/irev/batch/estimate')).query(q).set(as(st.access)).expect(200)).body.estimate.totalNgn[1];
      expect(big).toBeGreaterThan(50000);
      const over = await http.post(api('/platform/irev/batches')).set(as(st.access)).send({ ...body, acceptNgn: big }).expect(400);
      expect(over.body.message).toContain('only the owner');
      delete process.env.NGN_PER_USD;
      // Not while an election is being counted
      await ds.query(`update public.elections set status = 'live' where id = $1`, [BASE]);
      await http.post(api('/platform/irev/batches')).set(as(st.access)).send(body).expect(400);
      await ds.query(`update public.elections set status = 'closed' where id = $1`, [BASE]);

      // Started: a random sample when capped, each with the figures a person confirmed (if any)
      const run = (await http.post(api('/platform/irev/batches')).set(as(st.access)).send(body).expect(201)).body;
      expect(run).toMatchObject({ status: 'queued', sheets: units.length, purpose: 'accuracy', model: 'claude-sonnet-5-5' });
      const items = await ds.query(`select pu_code, truth from public.ocr_batch_items where run_id = $1 order by pu_code`, [run.id]);
      expect(items).toHaveLength(units.length);
      expect(items[0].truth).toMatchObject({ totalValid: 295, votes: { APC: 150 } });
      expect(items.filter((i: any) => i.truth).length).toBe(1);
      const small = (await http.post(api('/platform/irev/batches')).set(as(owner)).send({ ...body, maxSheets: 2 }).expect(201)).body;
      expect((await ds.query(`select count(*)::int n from public.ocr_batch_items where run_id = $1`, [small.id]))[0].n).toBe(2);

      const list = (await http.get(api('/platform/irev/batches')).query({ election: BASE }).set(as(sup.access)).expect(200)).body;
      expect(list[0]).toMatchObject({ id: small.id, area_name: expect.any(String), requested_by_name: 'Test Staff' });
      expect((await http.get(api(`/platform/irev/batches/${run.id}/items`)).set(as(st.access)).expect(200)).body).toHaveLength(units.length);
      await http.post(api(`/platform/irev/batches/${run.id}/cancel`)).set(as(sup.access)).expect(403);
      await http.post(api(`/platform/irev/batches/${run.id}/cancel`)).set(as(st.access)).expect(200);
      await http.post(api(`/platform/irev/batches/${run.id}/cancel`)).set(as(st.access)).expect(400);
      expect((await ds.query(`select count(*)::int n from public.platform_audit where action = 'irev.batch'`))[0].n).toBe(2);
      await http.get(api('/platform/irev/batches')).query({ election: BASE }).set(as(clientAdmin)).expect(401);
    } finally {
      delete process.env.NGN_PER_USD;
      await ds.query(`update public.elections set status = 'closed' where id = $1`, [BASE]);
      await ds.query(`delete from public.ocr_batch_runs where election_id = $1`, [BASE]);
      await ds.query(`delete from public.irev_sheet_results where election_id = $1 and pu_code like $2`, [BASE, `${W}-%`]);
      await ds.query(`delete from public.irev_availability where election_id = $1 and pu_code like $2`, [BASE, `${W}-%`]);
    }
  });
  it('background jobs: worker heartbeats and every queue in one view; failed notifications can be tried again', async () => {
    const st = await signUp('jobs-staff@rumfa.test', 'staff');
    await ds.query(`insert into public.worker_heartbeats (task, every_s, last_run_at, last_ok_at, runs) values ('outbox', 5, now(), now(), 12)
                    on conflict (task) do update set last_run_at = now()`);
    await ds.query(`insert into public.outbox (channel, to_phone, template, data, status, attempts, last_error) values ('sms', '+2348000000001', 'raw', '{"text":"x"}', 'failed', 5, 'SMS provider said no')`);
    const o = (await http.get(api('/platform/background/overview')).set(as(st.access)).expect(200)).body;
    expect(o.worker.find((b: any) => b.task === 'outbox')).toMatchObject({ every_s: 5 });
    expect(o.outbox.failures[0]).toMatchObject({ channel: 'sms', last_error: 'SMS provider said no' });
    expect(o).toHaveProperty('irev'); expect(o).toHaveProperty('ocr.waiting');
    expect((await http.post(api('/platform/background/outbox/retry')).set(as(st.access)).send({}).expect(200)).body.requeued).toBeGreaterThan(0);
    await http.get(api('/platform/background/overview')).set(as(clientAdmin)).expect(401);
  });

  it('providers: staff choose who sends SMS and top-ups, in order; only known providers; support can look, not change', async () => {
    process.env.BULKSMSNIGERIA_TOKEN = 'bsn'; process.env.BULKSMSNIGERIA_SENDER = 'ALAWA';
    await ds.query(`delete from public.platform_settings where key = 'providers'`);
    const st = await signUp('providers-staff@rumfa.test', 'staff');
    const sup = await signUp('providers-support@rumfa.test', 'support');
    let g = (await http.get(api('/platform/providers')).set(as(sup.access)).expect(200)).body;
    expect(g.order).toEqual({ sms: ['bulksmsnigeria', 'africastalking'], topups: ['airtimenigeria', 'vtpass', 'africastalking'] });
    expect(g.updatedAt).toBeNull();
    expect(g.providers.find((p: any) => p.id === 'bulksmsnigeria')).toMatchObject({ configured: true, missing: [], hasBalance: true });
    expect(g.providers.find((p: any) => p.id === 'airtimenigeria')).toMatchObject({ configured: false, missing: ['AIRTIMENIGERIA_TOKEN'] });
    const order = { sms: ['africastalking', 'bulksmsnigeria'], topups: ['vtpass'] };
    await http.put(api('/platform/providers')).set(as(sup.access)).send(order).expect(403);
    await http.put(api('/platform/providers')).set(as(st.access)).send({ sms: ['vtpass'], topups: ['vtpass'] }).expect(400);
    await http.put(api('/platform/providers')).set(as(st.access)).send({ sms: [], topups: ['vtpass'] }).expect(400);
    await http.put(api('/platform/providers')).set(as(st.access)).send({ sms: ['bulksmsnigeria', 'bulksmsnigeria'], topups: ['vtpass'] }).expect(400);
    await http.put(api('/platform/providers')).set(as(st.access)).send({ ...order, smsNight: { mode: 'gateway', gateway: '' } }).expect(400);
    await http.put(api('/platform/providers')).set(as(st.access)).send({ ...order, smsNight: { mode: 'next', from: '25:00', to: '08:00' } }).expect(400);
    expect(g.smsNight).toEqual({ mode: 'next', gateway: '', from: '19:45', to: '08:00', mtnOnly: false });
    g = (await http.put(api('/platform/providers')).set(as(st.access)).send({ ...order, smsNight: { mode: 'gateway', gateway: 'direct-corporate', from: '19:30', to: '08:00', mtnOnly: true } }).expect(200)).body;
    expect(g.smsNight).toEqual({ mode: 'gateway', gateway: 'direct-corporate', from: '19:30', to: '08:00', mtnOnly: true });
    // Saving the order alone keeps the night rule
    g = (await http.put(api('/platform/providers')).set(as(st.access)).send(order).expect(200)).body;
    expect(g.order).toEqual(order);
    expect(g.smsNight.mode).toBe('gateway');
    expect(g.updatedBy).toBe('Test Staff');
    expect((await ds.query(`select count(*)::int n from public.platform_audit where action = 'providers.order'`))[0].n).toBeGreaterThan(0);
    await http.post(api('/platform/providers/test-sms')).set(as(st.access)).send({ phone: 'not a phone' }).expect(400);
    // The test message can be edited; empty sends the standard text; at most three SMS pages
    {
      const realFetch = global.fetch;
      const sent: string[] = [];
      global.fetch = (async (_url: any, init: any) => {
        sent.push(JSON.parse(String(init?.body ?? '{}')).body ?? '');
        return new Response(JSON.stringify({ status: 'success', data: { message_id: 'm1', cost: 5 } }));
      }) as any;
      try {
        await http.post(api('/platform/providers/test-sms')).set(as(st.access)).send({ phone: '08031234567', provider: 'bulksmsnigeria', message: '  Hello agents, testing the new route  ' }).expect(200);
        await http.post(api('/platform/providers/test-sms')).set(as(st.access)).send({ phone: '08031234567', provider: 'bulksmsnigeria', message: '' }).expect(200);
        await http.post(api('/platform/providers/test-sms')).set(as(st.access)).send({ phone: '08031234567', provider: 'bulksmsnigeria', message: 'x'.repeat(460) }).expect(400);
      } finally { global.fetch = realFetch; }
      expect(sent).toEqual(['Hello agents, testing the new route', 'Rumfa: test SMS from the Rumfa Console. No reply needed.']);
      const [a] = await ds.query(`select details as data from public.platform_audit where action = 'providers.test_sms' order by id desc limit 1`);
      expect(a.data.message).toBe('Rumfa: test SMS from the Rumfa Console. No reply needed.');
    }
    await http.post(api('/platform/providers/test-sms')).set(as(st.access)).send({ phone: '08031234567', provider: 'africastalking' }).expect(400);
    await http.get(api('/platform/providers')).set(as(clientAdmin)).expect(401);
    await ds.query(`delete from public.platform_settings where key = 'providers'`);
    process.env.BULKSMSNIGERIA_TOKEN = ''; process.env.BULKSMSNIGERIA_SENDER = '';
  });

  it('data plans: imported from AirtimeNigeria, codes added by hand, prices kept; client admins pick from them with prices', async () => {
    process.env.AIRTIMENIGERIA_TOKEN = 'an'; process.env.VTPASS_API_KEY = 'vt'; process.env.VTPASS_SECRET_KEY = 'vs';
    await ds.query(`delete from public.platform_settings where key = 'providers'`); forgetProviderOrder();
    const st = await signUp('plans-staff@rumfa.test', 'staff');
    const sup = await signUp('plans-support@rumfa.test', 'support');
    const realFetch = global.fetch;
    let price = 280;
    global.fetch = (async () => new Response(JSON.stringify({ data: [
      { network_operator: 'mtn', plan_summary: 'MTN 1GB 30 days', package_code: 'mtn_1gb_30d', agent_price: price, validity: '30 days' },
      { network_operator: 'glo', plan_summary: 'Glo 1GB', package_code: 'glo_1gb', agent_price: 250 },
    ] }))) as any;
    try {
      let r = (await http.post(api('/platform/data-bundles/import')).set(as(st.access)).send({ provider: 'airtimenigeria' }).expect(200)).body;
      expect(r).toMatchObject({ added: 2, priceChanged: 0 });
      await http.post(api('/platform/data-bundles/import')).set(as(sup.access)).send({ provider: 'airtimenigeria' }).expect(403);
      // AirtimeNigeria changes a price: shown, not applied until someone says so
      price = 300;
      r = (await http.post(api('/platform/data-bundles/import')).set(as(st.access)).send({ provider: 'airtimenigeria' }).expect(200)).body;
      expect(r).toMatchObject({ added: 0, priceChanged: 1 });
      const mtn = r.bundles.find((b: any) => b.code === 'mtn_1gb_30d');
      expect([Number(mtn.price_ngn), Number(mtn.provider_price_ngn)]).toEqual([280, 300]);
      r = (await http.post(api('/platform/data-bundles/use-provider-prices')).set(as(st.access)).send({}).expect(200)).body;
      expect(r.updated).toBe(1);
    } finally { global.fetch = realFetch; }
    // A VTpass code by hand; a price changed by hand; one hidden
    const vt = (await http.post(api('/platform/data-bundles')).set(as(st.access))
      .send({ provider: 'vtpass', network: 'airtel', code: 'airt-1000', name: 'Airtel 1.5GB', priceNgn: 1000, validity: '30 days' }).expect(201)).body;
    await http.post(api('/platform/data-bundles')).set(as(st.access)).send({ provider: 'vtpass', network: 'airtel', code: 'airt-1000', name: 'Again', priceNgn: 1 }).expect(400);
    await http.post(api('/platform/data-bundles')).set(as(st.access)).send({ provider: 'vtpass', network: 'airtel', code: 'bad code!', name: 'x', priceNgn: 5 }).expect(400);
    await http.patch(api(`/platform/data-bundles/${vt.id}`)).set(as(st.access)).send({ priceNgn: 950 }).expect(200);
    const glo = (await ds.query(`select id from public.data_bundles where code = 'glo_1gb'`))[0];
    await http.patch(api(`/platform/data-bundles/${glo.id}`)).set(as(st.access)).send({ active: false }).expect(200);
    await http.patch(api(`/platform/data-bundles/${glo.id}`)).set(as(sup.access)).send({ active: true }).expect(403);

    // The client's admin sees what is offered, by provider and network, with prices
    await ds.query(`update public.tenants set settings = coalesce(settings, '{}') || '{"addons":{"airtime":true}}' where id = (select tenant_id from public.volunteers where id = $1)`, [ADMIN]);
    const offer = (await http.get(api('/topups/data-bundles')).set(as(clientAdmin)).expect(200)).body;
    expect(offer.providers.map((p: any) => p.provider)).toEqual(['airtimenigeria', 'vtpass']);
    expect(offer.providers[0].networks).toEqual({ mtn: [{ code: 'mtn_1gb_30d', name: 'MTN 1GB 30 days', price: 300, validity: '30 days' }] });
    expect(offer.providers[1].networks.airtel[0]).toMatchObject({ code: 'airt-1000', price: 950 });
    // A data plan: no amount typed; it is the dearest bundle chosen; unknown codes dropped
    const plan = (await http.post(api('/topups/plans')).set(as(clientAdmin)).send({ name: 'Data test', kind: 'data', targetRoles: ['agent'],
      dataBundles: { airtimenigeria: { mtn: 'mtn_1gb_30d', glo: 'glo_1gb' }, vtpass: { airtel: 'airt-1000' } } }).expect(201)).body;
    expect(plan.amount_ngn).toBe(950);
    expect(plan.data_bundles).toEqual({ airtimenigeria: { mtn: 'mtn_1gb_30d' }, vtpass: { airtel: 'airt-1000' } });
    await http.post(api('/topups/plans')).set(as(clientAdmin)).send({ name: 'No bundle', kind: 'data', targetRoles: ['agent'], dataBundles: {} }).expect(400);
    await http.post(api('/topups/plans')).set(as(clientAdmin)).send({ name: 'Airtime', kind: 'airtime', targetRoles: ['agent'] }).expect(400);
  });

  it('send to numbers: Rumfa staff top up typed-in numbers through a provider; each result kept; the provider reports back', async () => {
    process.env.AIRTIMENIGERIA_TOKEN = 'an'; process.env.VTPASS_API_KEY = 'vt'; process.env.VTPASS_SECRET_KEY = 'vs';
    await ds.query(`insert into public.platform_settings (key, value) values ('providers', '{"sms":["africastalking"],"topups":["airtimenigeria","vtpass"]}')
                    on conflict (key) do update set value = excluded.value`); forgetProviderOrder();
    const st = await signUp('send-staff@rumfa.test', 'staff');
    const sup = await signUp('send-support@rumfa.test', 'support');
    const realFetch = global.fetch;
    const calls: { url: string; body: any }[] = [];
    global.fetch = (async (url: any, init: any) => {
      const body = JSON.parse(init.body); calls.push({ url: String(url), body });
      if (String(url).includes('airtimenigeria')) {
        if (body.phone === '08031111111') return new Response(JSON.stringify({ success: false, message: 'Insufficient wallet balance' }));
        return new Response(JSON.stringify({ success: true, message: 'Order Submitted Successfully', details: { reference: `an-${body.customer_reference}`, total_cost: 49 } }));
      }
      return new Response(JSON.stringify({ code: '000', content: { transactions: { status: 'delivered', total_amount: 97 } } }));
    }) as any;
    try {
      const send = (b: object, who = st.access) => http.post(api('/platform/topup-tests')).set(as(who)).send(b);
      await send({ numbers: [{ phone: '08090906919' }], kind: 'airtime', amountNgn: 50 }, sup.access).expect(403);
      await send({ numbers: [{ phone: '12345' }], kind: 'airtime', amountNgn: 50 }).expect(400);
      await send({ numbers: [{ phone: '08090906919' }], kind: 'airtime' }).expect(400);
      await send({ numbers: Array.from({ length: 5 }, (_, i) => ({ phone: `0803000000${i}` })), kind: 'airtime', amountNgn: 5000 }).expect(400);   // over ₦20,000
      expect(calls).toEqual([]);
      // 9mobile by prefix; an MTN number whose first provider refuses goes to VTpass
      const rows = (await send({ numbers: [{ phone: '0809 090 6919' }, { phone: '+2348031111111' }], kind: 'airtime', amountNgn: 100 }).expect(200)).body;
      expect(rows.map((r: any) => [r.phone, r.network, r.status, r.provider])).toEqual([
        ['+2348090906919', '9mobile', 'pending', 'airtimenigeria'], ['+2348031111111', 'mtn', 'success', 'vtpass']]);
      expect(calls[0].body).toMatchObject({ network_operator: '9mobile', phone: '08090906919', amount: 100, customer_reference: rows[0].id });
      // AirtimeNigeria's report reaches the Console send
      await request(app.getHttpServer()).post(`/api/v1/webhooks/airtimenigeria?key=${WEBHOOK_KEY}`)
        .send({ reference: `an-${rows[0].id}`, customer_reference: rows[0].id, delivery_status: 'success' }).expect(200);
      const list = (await http.get(api('/platform/topup-tests')).set(as(sup.access)).expect(200)).body;
      expect(list.find((r: any) => r.id === rows[0].id)).toMatchObject({ status: 'success', sent_by: 'Test Staff' });
      // Data: the bundle chosen for the network, at most its price
      const [b] = await ds.query(`insert into public.data_bundles (provider, network, code, name, price_ngn) values ('airtimenigeria', '9mobile', '9m_500mb', '9mobile 500MB', 145.5) returning id`);
      calls.length = 0;
      const d = (await send({ numbers: [{ phone: '08090906919' }], kind: 'data', bundles: { '9mobile': b.id }, provider: 'airtimenigeria' }).expect(200)).body;
      expect(d[0]).toMatchObject({ kind: 'data', bundle_code: '9m_500mb', status: 'pending' });
      expect(calls[0].body).toMatchObject({ package_code: '9m_500mb', max_amount: '146' });
      await send({ numbers: [{ phone: '08031234567' }], kind: 'data', bundles: { '9mobile': b.id } }).expect(400);   // no MTN bundle chosen
      expect((await ds.query(`select count(*)::int n from public.platform_audit where action = 'providers.test_topup'`))[0].n).toBe(2);
    } finally {
      global.fetch = realFetch;
      await ds.query(`delete from public.platform_settings where key = 'providers'`); forgetProviderOrder();
      process.env.AIRTIMENIGERIA_TOKEN = ''; process.env.VTPASS_API_KEY = ''; process.env.VTPASS_SECRET_KEY = '';
    }
  });

  it('load and health: controls with ranges and defaults, saved and reset; the health numbers', async () => {
    const st = await signUp('load-staff@rumfa.test', 'staff');
    const sup = await signUp('load-support@rumfa.test', 'support');
    let r = (await http.get(api('/platform/runtime')).set(as(st.access)).expect(200)).body;
    expect(r.settings).toMatchObject({ liveCountEverySeconds: 2, liveCountBusySeconds: 5, urgentOnly: false, chatMedia: true });
    expect(r.ranges.liveCountEverySeconds).toEqual([0, 120]);
    await http.put(api('/platform/runtime')).set(as(st.access)).send({ liveCountEverySeconds: 500 }).expect(400);
    await http.put(api('/platform/runtime')).set(as(st.access)).send({ nonsense: 1 }).expect(400);
    await http.put(api('/platform/runtime')).set(as(sup.access)).send({ liveCountEverySeconds: 10 }).expect(403);   // support can look, not change
    r = (await http.put(api('/platform/runtime')).set(as(st.access)).send({ liveCountEverySeconds: 10, chatMedia: false }).expect(200)).body;
    expect(r.settings).toMatchObject({ liveCountEverySeconds: 10, chatMedia: false, summaryPushSeconds: 1 });
    expect(r.updatedBy).toBeTruthy();
    r = (await http.post(api('/platform/runtime/reset')).set(as(st.access)).expect(200)).body;
    expect(r.settings).toEqual(r.defaults);
    const log = (await ds.query(`select action from public.platform_audit where action like 'runtime.%' order by id`)).map((x: any) => x.action);
    expect(log).toEqual(['runtime.change', 'runtime.reset']);

    const h = (await http.get(api('/platform/health')).set(as(sup.access)).expect(200)).body;
    expect(h).toMatchObject({ api: { copies: expect.any(Number) }, database: { connections: expect.any(Number), max_connections: expect.any(Number) },
      queues: { results: expect.any(Number), notifications: expect.any(Number) }, flow: { live_counts_last_minute: expect.any(Number) } });
    await http.get(api('/platform/health')).set(as(clientAdmin)).expect(401);
  });

  it('election day questions: draft, check, publish; locked within 24 hours of polls', async () => {
    const list = (await http.get(api('/platform/day-templates')).set(as(owner)).expect(200)).body;
    expect(list.templates.map((t: any) => t.key)).toContain('general');
    const t = (await http.get(api('/platform/day-templates/general')).set(as(owner)).expect(200)).body;
    const draft = { ...t.draft, questions: [...t.draft.questions, { code: 'queue_long', phase: 'day', stage: 'voting', kind: 'yesno', text: 'Is the queue very long?' }] };
    // A built-in event cannot be removed; codes must be unique
    await http.put(api('/platform/day-templates/general/draft')).set(as(owner)).send({ template: { ...draft, events: { order: [], labels: {} } } }).expect(400);
    await http.put(api('/platform/day-templates/general/draft')).set(as(owner)).send({ template: { ...draft, questions: [...draft.questions, draft.questions[0]] } }).expect(400);
    await http.put(api('/platform/day-templates/general/draft')).set(as(owner)).send({ template: draft }).expect(200);
    expect((await http.post(api('/platform/day-templates/general/publish')).set(as(owner)).expect(200)).body.version).toBe(1);
    const again = (await http.get(api('/platform/day-templates/general')).set(as(owner)).expect(200)).body;
    expect(again.hasDraft).toBe(false);
    expect(again.published.questions.map((q: any) => q.code)).toContain('queue_long');
    // An election using it is today: locked
    await ds.query(`insert into public.elections (name, election_type, election_date, status, day_template) values ('Polls today', 'governorship', (now() at time zone 'Africa/Lagos')::date, 'upcoming', 'general')`);
    await http.put(api('/platform/day-templates/general/draft')).set(as(owner)).send({ template: draft }).expect(200);
    const r = await http.post(api('/platform/day-templates/general/publish')).set(as(owner)).expect(400);
    expect(r.body.message).toContain('Polls today');
  });
});
