import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { decodeSms, encodeLiveCountSms, encodeResultSms } from '../src/shared';
import { loadRuntime } from '../src/common/runtime';
import { ProvidersService } from '../src/common/providers.service';
import { createTestApp, sessionFor } from './setup';

const T_A = 'a1a1a1a1-0000-4000-8000-000000000001';
const T_B = 'a2a2a2a2-0000-4000-8000-000000000002';
const P = (n: string) => `b0000000-0000-4000-8000-0000000000${n}`;
const ADMIN = P('01'), SUP = P('03'), OP_HA = P('04'), OP_EN = P('05'), WARD = P('11'), AGENT3 = P('20'), AGENT4 = P('21'), LGA = P('10');
const LIVE = '2027a000-0000-4000-8000-000000000001';
const KEY = 'e2e-webhook-key-long-enough';
const uuid = () => crypto.randomUUID();

describe('API endpoints and webhooks (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let http: ReturnType<typeof request>;
  const tok: Record<string, string> = {};
  const api = (p: string) => `/api/v1${p}`;
  const as = (who: string) => ({ Authorization: `Bearer ${tok[who]}` });

  beforeAll(async () => {
    process.env.WEBHOOK_KEY = KEY;
    process.env.STORAGE_DRIVER = 'local';
    process.env.STORAGE_DIR = `${process.env.TMPDIR ?? '/tmp'}/rumfa-e2e-storage`;
    ({ app, ds } = await createTestApp());
    http = request(app.getHttpServer());
    for (const id of [ADMIN, SUP, OP_HA, OP_EN, WARD, AGENT3, AGENT4, LGA]) tok[id] = await sessionFor(app, id);
    // Client B with its own admin, and the agent3 phone also working there (agent code ZZ9)
    await ds.query(`insert into public.tenants (id, name, settings) values ($1, 'Client B', '{"brand":"CLB"}')`, [T_B]);
    await ds.query(`insert into public.tenant_elections values ($1, $2, 'live')`, [T_B, LIVE]);
    await ds.query(
      `insert into public.volunteers (id, tenant_id, full_name, phone, role, level, area_code, agent_code, status) values
         ('c0000000-0000-4000-8000-000000000001', $1, 'Admin B', '+2348000000901', 'admin', 'national', 'NG', null, 'active'),
         ('c0000000-0000-4000-8000-000000000020', $1, 'Agent at B', '+2348000000020', 'agent', 'pu', '19-28-02-004', 'ZZ9', 'active')`, [T_B]);
    tok.adminB = await sessionFor(app, 'c0000000-0000-4000-8000-000000000001');
  });
  afterAll(async () => { await app?.close(); });

  it('my profile: field people update their own details; room staff cannot', async () => {
    const r = await http.patch(api('/me/profile')).set(as(AGENT4))
      .send({ fullName: '  Musa   Ibrahim ', email: 'Musa@Example.com', languages: ['ha', 'en'], network: 'mtn' }).expect(200);
    expect(r.body).toMatchObject({ full_name: 'Musa Ibrahim', email: 'musa@example.com', languages: ['ha', 'en'], network: 'mtn' });
    expect((await http.get(api('/me/context')).set(as(AGENT4)).expect(200)).body.me).toMatchObject({ full_name: 'Musa Ibrahim', email: 'musa@example.com' });
    // Cleared, and refused when invalid
    expect((await http.patch(api('/me/profile')).set(as(AGENT4)).send({ email: null }).expect(200)).body).toMatchObject({ email: null });
    await http.patch(api('/me/profile')).set(as(AGENT4)).send({ email: 'not an email' }).expect(400);
    await http.patch(api('/me/profile')).set(as(AGENT4)).send({ network: 'etisalat' }).expect(400);
    await http.patch(api('/me/profile')).set(as(AGENT4)).send({ fullName: 'A' }).expect(400);
    await http.patch(api('/me/profile')).set(as(SUP)).send({ fullName: 'Someone Else' }).expect(403);
    await http.patch(api('/me/profile')).set(as(AGENT4)).send({ fullName: 'Agent 004' }).expect(200); // as the other tests expect
  });

  it('my coordinator: the nearest one above my area', async () => {
    const c = (await http.get(api('/me/coordinator')).set(as(AGENT3)).expect(200)).body;
    expect(c).toMatchObject({ id: WARD, level: 'ward' });
    expect('19-28-02-003'.startsWith(c.area_code)).toBe(true);
  });

  it('context: brand, elections, parties and categories for the signed-in client', async () => {
    const r = await http.get(api('/me/context')).set(as(AGENT3)).expect(200);
    expect(r.body.me).toMatchObject({ id: AGENT3, brand: 'ALAWA', role: 'agent' });
    expect(r.body.elections.live).toBe(LIVE);
    expect(r.body.parties).toContain('APC');
    expect(r.body.categories.length).toBeGreaterThan(5);
  });

  let caseId: string;
  it('agent reports an incident; room works the case through to close', async () => {
    const rep = await http.post(api('/incidents')).set(as(AGENT3))
      .send({ pu: '19-28-02-003', category: 'bvas_failure', description: 'BVAS will not start', clientId: uuid() }).expect(200);
    caseId = rep.body.case_id;
    expect(caseId).toBeDefined();
    // Agents cannot act on cases
    await http.post(api(`/cases/${caseId}/resolve`)).set(as(AGENT3)).send({ text: 'x' }).expect(403);

    const d = await http.get(api(`/cases/${caseId}`)).set(as(SUP)).expect(200);
    expect(d.body.incidents[0].volunteer.id).toBe(AGENT3);
    // Shown by problem and place name (the stored title keeps the code)
    const [pl] = await ds.query(`select p.name as pu, w.name as ward, l.name as lga, s.name as state from public.polling_units p
      join public.wards w on w.code = p.ward_code join public.lgas l on l.code = w.lga_code join public.states s on s.code = l.state_code
      where p.code = '19-28-02-003'`);
    expect(d.body.case).toMatchObject({ what: 'BVAS not working',
      where: { name: pl.pu, parents: [pl.ward, `${pl.lga} LGA`, pl.state], code: '19-28-02-003', level: 'pu' } });
    const listed = (await http.get(api('/cases')).set(as(SUP)).expect(200)).body.find((c: any) => c.id === caseId);
    expect(listed).toMatchObject({ what: 'BVAS not working', where: { code: '19-28-02-003' }, report_count: 1, reporter_count: 1, alert_count: 0 });
    expect(d.body.people.some((p: any) => p.id === WARD)).toBe(true);
    const assignee = d.body.case.assigned_to;
    expect([OP_HA, OP_EN]).toContain(assignee);
    const ack = await http.post(api(`/cases/${caseId}/acknowledge`)).set(as(assignee));
    expect([ack.status, ack.body.message]).toEqual([204, undefined]);
    await http.post(api(`/cases/${caseId}/notes`)).set(as(assignee)).send({ text: 'Called the ward coordinator' }).expect(204);
    await http.post(api(`/cases/${caseId}/resolve`)).set(as(assignee)).send({ text: 'INEC replaced the BVAS' }).expect(204);
    // A non-critical case closes when resolved; only critical ones wait for a supervisor
    const after = await http.get(api(`/cases/${caseId}`)).set(as(SUP)).expect(200);
    expect(after.body.case.status).toBe('closed');
    await http.post(api(`/cases/${caseId}/close`)).set(as(assignee)).expect(403);
    // A business-rule error from the database comes back as 400 with its message
    const bad = await http.post(api(`/cases/${caseId}/close`)).set(as(SUP)).expect(400);
    expect(bad.body.message).toBe('Case must be resolved first');

    // Critical: SOS waits for the supervisor's confirmation
    const sos = await http.post(api('/incidents')).set(as(AGENT4)).send({ pu: '19-28-02-004', category: 'violence', sos: true, clientId: uuid() }).expect(200);
    const sc = (await http.get(api(`/cases/${sos.body.case_id}`)).set(as(SUP)).expect(200)).body.case;
    expect(sc.severity).toBe('critical');
    await http.post(api(`/cases/${sc.id}/reassign`)).set(as(SUP)).send({ to: OP_EN }).expect(204);
    await http.post(api(`/cases/${sc.id}/acknowledge`)).set(as(OP_EN)).expect(204);
    await http.post(api(`/cases/${sc.id}/resolve`)).set(as(OP_EN)).send({ text: 'Police on site' }).expect(204);
    expect((await http.get(api(`/cases/${sc.id}`)).set(as(SUP))).body.case.status).toBe('resolved');
    await http.post(api(`/cases/${sc.id}/close`)).set(as(SUP)).expect(204);
  });

  it('SOS sends first: an emergency with no type, then what is happening, a note; or "sent by mistake"', async () => {
    const id = uuid();
    const sos = (await http.post(api('/incidents')).set(as(AGENT4)).send({ pu: '19-28-02-004', category: 'sos', sos: true, clientId: id }).expect(200)).body;
    let d = (await http.get(api(`/cases/${sos.case_id}`)).set(as(SUP)).expect(200)).body;
    expect(d.case).toMatchObject({ category: 'sos', severity: 'critical' });
    await http.post(api('/incidents/details')).set(as(AGENT4)).send({ clientId: id, category: 'thugs', note: 'Five men with sticks' }).expect(200);
    d = (await http.get(api(`/cases/${sos.case_id}`)).set(as(SUP)).expect(200)).body;
    expect(d.case).toMatchObject({ category: 'thugs', severity: 'critical', title: 'Thugs or intimidation at 19-28-02-004' });
    expect(d.incidents.find((i: any) => i.client_id === id)).toMatchObject({ category: 'thugs', is_sos: true, description: 'Five men with sticks' });
    expect(d.events.some((e: any) => e.body === 'The agent added: Thugs or intimidation · Five men with sticks')).toBe(true);
    // A photo on its own (this once failed with "malformed array literal")
    const [{ tenant_id: tid }] = await ds.query(`select tenant_id from public.volunteers where id = $1`, [AGENT4]);
    const photo = `${tid}/incident/19-28-02-004/sos-photo.jpg`;
    await http.post(api('/incidents/details')).set(as(AGENT4)).send({ clientId: id, mediaPaths: [photo] }).expect(200);
    d = (await http.get(api(`/cases/${sos.case_id}`)).set(as(SUP)).expect(200)).body;
    expect(d.incidents.find((i: any) => i.client_id === id).media_paths).toEqual([photo]);
    expect(d.events.some((e: any) => e.body === 'The agent added: a photo')).toBe(true);
    // Only the reporter can add to their report
    await http.post(api('/incidents/details')).set(as(AGENT3)).send({ clientId: id, note: 'x' }).expect(400);

    // Sent by mistake: the case closes (nobody has taken it yet), and the room can see why
    const oops = uuid();
    const m = (await http.post(api('/incidents')).set(as(AGENT3)).send({ pu: '19-28-02-003', category: 'sos', sos: true, clientId: oops }).expect(200)).body;
    await http.post(api('/incidents/details')).set(as(AGENT3)).send({ clientId: oops, mistake: true }).expect(200);
    d = (await http.get(api(`/cases/${m.case_id}`)).set(as(SUP)).expect(200)).body;
    expect(d.case).toMatchObject({ status: 'closed', severity: 'low', outcome: 'Sent by mistake (the reporter cancelled it)' });
    expect(d.incidents.find((i: any) => i.client_id === oops)).toMatchObject({ is_sos: false, severity: 'low' });
  });

  it('election day figures on the map: check-ins, turnout, our final and live votes, and an estimate', async () => {
    const pu = '19-28-02-005';
    await http.post(api('/quick-tallies')).set(as(AGENT3)).send({ pu: '19-28-02-003', votes: { APC: 40, PDP: 20 }, clientId: uuid() });
    const [ck] = await ds.query(`insert into public.checkins (tenant_id, election_id, volunteer_id, pu_code) select tenant_id, $2, id, area_code from public.volunteers where id = $1 returning id`, [AGENT3, LIVE]);
    const d = (await http.get(api('/map')).set(as(SUP)).query({ parent: '19-28-02' }).expect(200)).body;
    const t = d.totals;
    expect(t.units).toBe(d.children.reduce((a: number, c: any) => a + c.units, 0));
    for (const c of d.children) {
      // A unit counts once in our result: our final, or its live count until the final comes in (IReV is apart)
      expect(Object.keys(c.votes).every((p) => (c.final[p] ?? 0) + (c.ahead[p] ?? 0) === c.votes[p])).toBe(true);
      expect(c.checked_in).toBeGreaterThanOrEqual(0);
    }
    const party = Object.keys(t.estimate)[0];
    if (party) expect(t.estimate[party]).toBeGreaterThanOrEqual((t.final[party] ?? 0) + (t.ahead[party] ?? 0));
    expect(t.checked_in).toBeGreaterThan(0);
    expect(d.children.find((c: any) => c.code === pu)).toBeDefined();
    await ds.query(`delete from public.checkins where id = $1`, [ck.id]); // later tests start without check-ins
  });

  it('the agent sees the check on their result, is notified, and can settle it themselves', async () => {
    const pu = '19-28-02-004';
    const sent = await http.post(api('/results')).set(as(AGENT4)).send({
      pu, registered: 400, accredited: 230, rejected: 3, totalValid: 220, votes: { APC: 120, PDP: 100 }, clientId: uuid() }).expect(200);
    try {
      await ds.query(
        `insert into public.ocr_extractions (tenant_id, election_id, pu_code, source, submission_id, figures, min_confidence, provider)
         values ($1, $2, $3, 'agent_photo', $4, $5, 0.96, 'test')`,
        [T_A, LIVE, pu, sent.body.submission_id, JSON.stringify({ registered: 400, accredited: 230, rejected: 3, totalValid: 220, votes: { APC: 112, PDP: 108 } })]);
      await ds.query(`select public.svc_verify_unit($1, $2)`, [LIVE, pu]);
      const mine = (await http.get(api('/results/mine')).set(as(AGENT4)).expect(200)).body;
      expect(mine.review).toMatchObject({ review: 'needed', diff: ['votes.APC', 'votes.PDP'], sheet: { votes: { APC: 112, PDP: 108 } } });
      expect(mine.election_id).toBeUndefined();
      const [push] = await ds.query(`select data from public.outbox where to_volunteer = $1 and template = 'result_review' order by created_at desc limit 1`, [AGENT4]);
      expect(push.data).toMatchObject({ pu, diff: ['votes.APC', 'votes.PDP'] });
      // checking again doesn't notify again
      await ds.query(`select public.svc_verify_unit($1, $2)`, [LIVE, pu]);
      const [{ n }] = await ds.query(`select count(*)::int as n from public.outbox where to_volunteer = $1 and template = 'result_review'`, [AGENT4]);
      expect(n).toBe(1);
      // only "mine" or "the sheet" from the app (to correct, the agent sends the result again)
      await http.post(api('/results/mine/resolve')).set(as(AGENT4)).send({ choice: 'custom' }).expect(400);
      await http.post(api('/results/mine/resolve')).set(as(AGENT4)).send({ choice: 'agent' }).expect(200);
      const [f] = await ds.query(`select source, choice, votes from public.final_results where election_id = $1 and pu_code = $2`, [LIVE, pu]);
      expect(f).toMatchObject({ source: 'review', choice: 'agent', votes: { APC: 120, PDP: 100 } });
      const after = (await http.get(api('/results/mine')).set(as(AGENT4)).expect(200)).body;
      expect(after.review).toMatchObject({ review: 'resolved', final_choice: 'agent', decided_by: 'you' });
    } finally {
      await ds.query(`delete from public.outbox where to_volunteer = $1 and template = 'result_review'`, [AGENT4]);
      await ds.query(`delete from public.ocr_extractions where election_id = $1 and pu_code = $2 and provider = 'test'`, [LIVE, pu]);
      await ds.query(`delete from public.final_result_history where election_id = $1 and pu_code = $2`, [LIVE, pu]);
      await ds.query(`delete from public.final_results where election_id = $1 and pu_code = $2`, [LIVE, pu]);
      await ds.query(`delete from public.verifications where election_id = $1 and pu_code = $2`, [LIVE, pu]);
      await ds.query(`delete from public.result_submissions where election_id = $1 and pu_code = $2`, [LIVE, pu]);
    }
  });

  it('our final: the agent input, a differing sheet reading is flagged, the decision becomes our final, every record kept', async () => {
    const pu = '19-28-02-004';
    const sent = await http.post(api('/results')).set(as(AGENT4)).send({
      pu, registered: 400, accredited: 230, rejected: 3, totalValid: 220, votes: { APC: 120, PDP: 100 }, clientId: uuid() }).expect(200);
    try {
      // the agent's input is our final at once
      const [f1] = await ds.query(`select source, votes from public.final_results where election_id = $1 and pu_code = $2`, [LIVE, pu]);
      expect(f1).toMatchObject({ source: 'agent', votes: { APC: 120, PDP: 100 } });
      // the sheet reading says APC 102: the unit needs a review
      await ds.query(
        `insert into public.ocr_extractions (tenant_id, election_id, pu_code, source, submission_id, figures, min_confidence, provider)
         values ($1, $2, $3, 'agent_photo', $4, $5, 0.97, 'test')`,
        [T_A, LIVE, pu, sent.body.submission_id, JSON.stringify({ registered: 400, accredited: 230, rejected: 3, totalValid: 202, votes: { APC: 102, PDP: 100 } })]);
      await ds.query(`select public.svc_verify_unit($1, $2)`, [LIVE, pu]);
      const list = (await http.get(api('/results/review')).set(as(SUP)).query({ election: LIVE }).expect(200)).body;
      const item = list.find((x: any) => x.pu_code === pu);
      expect(item.diff).toEqual(expect.arrayContaining(['votes.APC', 'totalValid']));
      expect(item.agent.votes).toMatchObject({ APC: 120, PDP: 100 });
      expect(item.sheet.figures.votes).toEqual({ APC: 102, PDP: 100 });
      // another unit's agent can't decide it
      await http.post(api('/results/review/resolve')).set(as(AGENT3)).send({ electionId: LIVE, pu, choice: 'sheet' }).expect(400);
      // the room says the sheet is right: that is our final; the agent's input stays as typed
      const r = (await http.post(api('/results/review/resolve')).set(as(SUP)).send({ electionId: LIVE, pu, choice: 'sheet', note: 'Photo is clear' }).expect(200)).body;
      expect(r.final.votes).toEqual({ APC: 102, PDP: 100 });
      expect((await http.get(api('/results/review')).set(as(SUP)).query({ election: LIVE })).body.some((x: any) => x.pu_code === pu)).toBe(false);
      const [v] = await ds.query(`select review from public.verifications where election_id = $1 and pu_code = $2`, [LIVE, pu]);
      expect(v.review).toBe('resolved');
      const [mine] = await ds.query(`select votes from public.result_submissions where id = $1`, [sent.body.submission_id]);
      expect(mine.votes).toMatchObject({ APC: 120, PDP: 100 });
      const hist = (await http.get(api('/results/final-history')).set(as(SUP)).query({ election: LIVE, pu }).expect(200)).body;
      expect(hist.map((h: any) => `${h.source}:${h.choice ?? ''}`)).toEqual(['review:sheet', 'agent:']);
      // Election day: the unit is in our result with the decided figures
      const d = (await http.get(api('/map')).set(as(SUP)).query({ parent: '19-28-02' }).expect(200)).body;
      expect(d.children.find((c: any) => c.code === pu).final).toMatchObject({ APC: 102 });
      // a corrected input from the agent later is our final again, and checked against the sheet again
      await http.post(api('/results')).set(as(AGENT4)).send({
        pu, registered: 400, accredited: 230, rejected: 3, totalValid: 202, votes: { APC: 102, PDP: 100 }, clientId: uuid() }).expect(200);
      await ds.query(`select public.svc_verify_unit($1, $2)`, [LIVE, pu]);
      const [f2] = await ds.query(`select source, votes from public.final_results where election_id = $1 and pu_code = $2`, [LIVE, pu]);
      expect(f2).toMatchObject({ source: 'agent', votes: { APC: 102, PDP: 100 } });
      const [v2] = await ds.query(`select review from public.verifications where election_id = $1 and pu_code = $2`, [LIVE, pu]);
      expect(v2.review).toBeNull();
    } finally {
      await ds.query(`delete from public.ocr_extractions where election_id = $1 and pu_code = $2 and provider = 'test'`, [LIVE, pu]);
      await ds.query(`delete from public.final_result_history where election_id = $1 and pu_code = $2`, [LIVE, pu]);
      await ds.query(`delete from public.final_results where election_id = $1 and pu_code = $2`, [LIVE, pu]);
      await ds.query(`delete from public.verifications where election_id = $1 and pu_code = $2`, [LIVE, pu]);
      await ds.query(`delete from public.result_submissions where election_id = $1 and pu_code = $2`, [LIVE, pu]);
    }
  });

  it('my field team: who needs following up in an area, Done hides them for an hour, and an announcement', async () => {
    const t = (await http.get(api('/team')).set(as(SUP)).query({ area: '19-28-02' }).expect(200)).body;
    expect(t).toMatchObject({ area: '19-28-02', childLevel: 'pu' });
    const a4 = t.people.find((p: any) => p.id === AGENT4);
    expect(a4.needs).toContain('notin'); // no check-in for the live election yet
    expect(t.counts.notin).toBeGreaterThan(0);
    // Done: off the list (shown as followed up) until the hour is over; undo brings them back
    await http.post(api('/team/follow-ups')).set(as(SUP)).send({ volunteerId: AGENT4, need: 'notin' }).expect(204);
    let again = (await http.get(api('/team')).set(as(SUP)).query({ area: '19-28-02' }).expect(200)).body;
    expect(again.people.find((p: any) => p.id === AGENT4)).toMatchObject({ followed: [{ need: 'notin' }] });
    expect(again.people.find((p: any) => p.id === AGENT4).needs).not.toContain('notin');
    await http.post(api('/team/follow-ups/undo')).set(as(SUP)).send({ volunteerId: AGENT4 }).expect(204);
    again = (await http.get(api('/team')).set(as(SUP)).query({ area: '19-28-02' }).expect(200)).body;
    expect(again.people.find((p: any) => p.id === AGENT4).needs).toContain('notin');
    // Only within your own area
    await http.get(api('/team')).set(as(WARD)).query({ area: '20' }).expect(403);
    await http.post(api('/team/follow-ups')).set(as('adminB')).send({ volunteerId: AGENT4, need: 'notin' }).expect(403);
    // Announcement: in the announcements inbox of everyone picked, with a notification (SMS only if the client turns it on)
    const r = (await http.post(api('/team/announce')).set(as(SUP)).send({ area: '19-28-02', audience: 'list', ids: [AGENT3, AGENT4], text: 'Test announcement: send turnout now' }).expect(200)).body;
    expect(r).toMatchObject({ sent: 2, sms: 0 });
    const out = await ds.query(`select channel, template, count(*)::int n from public.outbox where data->>'text' like '%Test announcement%' group by 1, 2 order by 1`);
    expect(out).toEqual([{ channel: 'push', template: 'announcement', n: 2 }]);
    expect(await ds.query(`select 1 from public.messages where body like '%Test announcement%'`)).toEqual([]);   // not in a chat group
    await ds.query(`delete from public.outbox where data->>'text' like '%Test announcement%'`); // the worker tests count the outbox
    await ds.query(`delete from public.announcements where body like 'Test announcement%'`);
    await http.post(api('/team/announce')).set(as(SUP)).send({ area: '19-28-02', audience: 'list', text: 'x y' }).expect(400);
  });

  it('client B cannot see or touch client A records', async () => {
    await http.get(api(`/cases/${caseId}`)).set(as('adminB')).expect(404);
    expect((await http.get(api('/cases')).set(as('adminB')).expect(200)).body).toEqual([]);
    const people = (await http.get(api('/people')).set(as('adminB')).expect(200)).body;
    expect(people.map((p: any) => p.full_name).sort()).toEqual(['Admin B', 'Agent at B']);
    await http.post(api(`/cases/${caseId}/notes`)).set(as('adminB')).send({ text: 'x' }).expect(400);
  });

  it('EC8A photo: upload link, result with photo, view link for the room', async () => {
    const up = await http.post(api('/media/upload-url')).set(as(AGENT3)).send({ kind: 'ec8a', ext: 'jpg', pu: '19-28-02-003' }).expect(200);
    expect(up.body.path.startsWith(`${T_A}/ec8a/19-28-02-003/`)).toBe(true);
    const url = new URL(up.body.url);
    await http.put(url.pathname + url.search).send(Buffer.from('fake-jpeg')).set('Content-Type', 'application/octet-stream').expect(200);
    // A tampered link is refused
    await http.put(url.pathname + url.search.replace(/sig=[^&]+/, 'sig=AAAA')).send(Buffer.from('x')).expect(404);

    const res = await http.post(api('/results')).set(as(AGENT3)).send({
      pu: '19-28-02-003', registered: 500, accredited: 300, rejected: 5, totalValid: 290,
      votes: { APC: 150, PDP: 100, LP: 40 }, photoPath: up.body.path, clientId: uuid() }).expect(200);
    expect(res.body.version).toBe(1);
    // Another client's file path is refused
    await http.post(api('/results')).set(as(AGENT3)).send({ pu: '19-28-02-003', registered: 1, accredited: 1, rejected: 0, totalValid: 1,
      votes: { APC: 1 }, photoPath: `${T_B}/ec8a/x.jpg`, clientId: uuid() }).expect(400);
    // Agents may not upload what only voice staff upload
    await http.post(api('/media/upload-url')).set(as(AGENT3)).send({ kind: 'voice_recording', ext: 'mp3' }).expect(403);

    const view = await http.post(api('/media/view-url')).set(as(SUP)).send({ kind: 'ec8a', id: res.body.submission_id }).expect(200);
    const v = new URL(view.body.url);
    const file = await http.get(v.pathname + v.search).buffer(true).parse((r, cb) => { const c: Buffer[] = []; r.on('data', (d: Buffer) => c.push(d)); r.on('end', () => cb(null, Buffer.concat(c))); }).expect(200);
    expect(Buffer.from(file.body).toString()).toBe('fake-jpeg');
    // Shown in the browser and loadable from the dashboard's origin (PDF sheets are drawn there with pdf.js)
    expect(file.headers['content-type']).toMatch(/^image\/jpeg/);
    expect(file.headers['content-disposition']).toBe('inline');
    expect(file.headers['cross-origin-resource-policy']).toBe('cross-origin');
    await http.post(api('/media/view-url')).set(as('adminB')).send({ kind: 'ec8a', id: res.body.submission_id }).expect(404);
  });

  it('results overview for room staff only', async () => {
    const r = await http.get(api(`/results/overview?election=${LIVE}`)).set(as(SUP)).expect(200);
    expect(r.body.find((x: any) => x.area_code === '19').ec8a_reported).toBeGreaterThan(0);
    await http.get(api(`/results/overview?election=${LIVE}`)).set(as(AGENT3)).expect(403);
  });

  it('callback: agent asks, ward coordinator sees and completes it', async () => {
    await http.post(api('/callbacks')).set(as(AGENT4)).send({ reason: 'form' }).expect(201);
    const mine = await http.get(api('/callbacks/mine')).set(as(AGENT4)).expect(200);
    expect(mine.body.status).toBe('waiting');
    const list = await http.get(api('/callbacks?status=waiting')).set(as(WARD)).expect(200);
    const req = list.body.find((c: any) => c.id === mine.body.id);
    expect(req.requester.full_name).toBe('Agent 004');
    await http.post(api(`/callbacks/${req.id}/complete`)).set(as(WARD)).send({ answered: true, outcome: 'Explained the form' }).expect(204);
    expect((await http.get(api('/callbacks/mine')).set(as(AGENT4)).expect(200)).body).toEqual({});
  });

  it('tasks: a report from the team becomes a task for the ward coordinator, who follows it up; agents see only their own', async () => {
    const rep = await http.post(api('/incidents')).set(as(AGENT4))
      .send({ pu: '19-28-02-004', category: 'vote_buying', description: 'Cash at the queue', clientId: uuid() }).expect(200);
    const mine = (await http.get(api('/tasks/mine')).set(as(WARD)).expect(200)).body;
    const task = mine.find((t: any) => t.case_id === rep.body.case_id);
    expect(task).toMatchObject({ kind: 'team_report', status: 'open', pu_code: '19-28-02-004', about: { id: AGENT4 } });
    expect(task.seen_at).toBeNull();
    // Opening marks it seen; status and notes are kept, and logged on the case for the room
    expect((await http.get(api(`/tasks/${task.id}`)).set(as(WARD)).expect(200)).body.seen_at).not.toBeNull();
    const onWay = (await http.post(api(`/tasks/${task.id}/status`)).set(as(WARD)).send({ status: 'on_way', note: "I'm going to the PU" }).expect(200)).body;
    expect(onWay).toMatchObject({ status: 'on_way' });
    expect(onWay.on_way_at).not.toBeNull();
    await http.post(api(`/tasks/${task.id}/notes`)).set(as(WARD)).send({ body: 'Agent not reachable' }).expect(200);
    const events = await ds.query(`select body from public.case_events where case_id = $1 and kind = 'note' order by at`, [rep.body.case_id]);
    expect(events.map((e: any) => e.body)).toEqual(expect.arrayContaining(["Task: On my way: I'm going to the PU", 'Task note: Agent not reachable']));
    // Someone else's task: not found; agents have no tasks here
    await http.get(api(`/tasks/${task.id}`)).set(as(AGENT4)).expect(404);
    expect((await http.get(api('/tasks/mine')).set(as(AGENT4)).expect(200)).body).toEqual([]);
    // The room resolves the case: the task clears by itself, with the reason
    await ds.query(`update public.cases set status = 'resolved', resolved_at = now() where id = $1`, [rep.body.case_id]);
    const after = (await http.get(api(`/tasks/${task.id}`)).set(as(WARD)).expect(200)).body;
    expect(after).toMatchObject({ status: 'cleared', cleared_reason: 'The situation room resolved the case' });
  });

  it('tasks: an agent not checked in once voting starts becomes a task, cleared when they check in', async () => {
    const [a] = await ds.query(`select tenant_id, area_code from public.volunteers where id = $1`, [AGENT4]);
    const [{ id }] = await ds.query(`select app.open_field_task($1, $2, $3, 'not_checked_in', 'Agent 004 has not checked in', null, 'high', $4, $5, null, null, $6) as id`,
      [a.tenant_id, LIVE, WARD, AGENT4, a.area_code, `checkin:e2e:${uuid()}`]);
    expect((await http.get(api(`/tasks/${id}`)).set(as(WARD)).expect(200)).body.status).toBe('open');
    const ck = uuid();
    await ds.query(`insert into public.checkins (tenant_id, election_id, volunteer_id, pu_code, at, client_id) values ($1, $2, $3, $4, now(), $5)`,
      [a.tenant_id, LIVE, AGENT4, a.area_code, ck]);
    const t = (await http.get(api(`/tasks/${id}`)).set(as(WARD)).expect(200)).body;
    expect(t).toMatchObject({ status: 'cleared', cleared_reason: 'The agent checked in' });
    expect(t.notes.at(-1)).toMatchObject({ kind: 'auto', body: 'The agent checked in' });
    await ds.query(`delete from public.checkins where client_id = $1`, [ck]);   // later tests count this agent's check-ins
  });

  it('coordinator adds an agent in their ward (with a fresh agent code), not elsewhere', async () => {
    const r = await http.post(api('/people')).set(as(WARD)).send({ fullName: 'New Agent', phone: '0803 000 0055', role: 'agent', level: 'pu', areaCode: '19-28-02-005' }).expect(201);
    expect(r.body.agent_code).toMatch(/^[2-9A-Z]{4}$/);
    expect(r.body.phone).toBe('+2348030000055');
    await http.post(api('/people')).set(as(WARD)).send({ fullName: 'Elsewhere', phone: '08030000056', role: 'agent', level: 'pu', areaCode: '19-29-01-001' }).expect(403);
    await http.post(api('/people')).set(as(WARD)).send({ fullName: 'Admin?', phone: '08030000057', role: 'admin', level: 'national', areaCode: 'NG' }).expect(403);
  });

  it('who a coordinator may add: one level down plus volunteers, and a deputy only for themselves; supervisors add volunteers', async () => {
    const add = (who: string, b: Record<string, unknown>) => http.post(api('/people')).set(as(who)).send({ fullName: 'Someone', ...b });
    // A ward coordinator adds agents and volunteers, not other coordinators
    await add(WARD, { phone: '08030000060', role: 'coordinator', level: 'ward', areaCode: '19-28-02' }).expect(403);
    await add(WARD, { phone: '08030000061', role: 'volunteer', level: 'pu', areaCode: '19-28-02-006' }).expect(201);
    // A deputy: same level and area, for themselves only
    const dep = await add(WARD, { phone: '08030000062', role: 'coordinator', level: 'ward', areaCode: '19-28-02', deputyOf: WARD }).expect(201);
    expect(dep.body.deputy_of).toBe(WARD);
    await add(WARD, { phone: '08030000063', role: 'coordinator', level: 'ward', areaCode: '19-28-02', deputyOf: ADMIN }).expect(403);
    // An LGA coordinator adds agents in the LGA too (not outside it)
    await add(LGA, { phone: '08030000066', role: 'agent', level: 'pu', areaCode: '19-28-02-007' }).expect(201);
    await add(LGA, { phone: '08030000067', role: 'agent', level: 'pu', areaCode: '19-29-01-001' }).expect(403);
    // Supervisors: volunteers at units, nothing else
    await add(SUP, { phone: '08030000064', role: 'volunteer', level: 'pu', areaCode: '19-28-02-006' }).expect(201);
    await add(SUP, { phone: '08030000065', role: 'agent', level: 'pu', areaCode: '19-28-02-006' }).expect(403);
  });

  it('coordinators and issues in their area: a note, send it up (serious makes it critical); not for agents', async () => {
    const rep = await http.post(api('/incidents')).set(as(AGENT3))
      .send({ pu: '19-28-02-003', category: 'violence', description: 'Fight at the queue', clientId: uuid() }).expect(200);
    const id = rep.body.case_id;
    const list = (await http.get(api('/cases')).query({ status: 'queued,assigned,in_progress,escalated' }).set(as(WARD)).expect(200)).body;
    expect(list.some((c: any) => c.id === id)).toBe(true);
    await http.post(api(`/cases/${id}/field-note`)).set(as(WARD)).send({ text: 'On my way to the unit' }).expect(204);
    await http.post(api(`/cases/${id}/raise`)).set(as(WARD)).send({ text: 'Armed men, two hurt', serious: true }).expect(204);
    const d = (await http.get(api(`/cases/${id}`)).set(as(WARD)).expect(200)).body;
    expect(d.case).toMatchObject({ status: 'escalated', severity: 'critical' });
    expect(d.events.find((e: any) => e.kind === 'note' && e.body === 'On my way to the unit')).toMatchObject({ actor_name: 'Ward Coordinator' });
    await http.post(api(`/cases/${id}/field-note`)).set(as(AGENT3)).send({ text: 'x' }).expect(403);
  });

  it('a coordinator enters the result of a unit with no agent, sees it on the unit page and confirms it; not outside their area', async () => {
    const PU = '19-28-02-006';
    await http.post(api('/results')).set(as(WARD)).send({ pu: PU, registered: 520, accredited: 210, rejected: 4, totalValid: 206,
      votes: { APC: 120, PDP: 60, LP: 26 }, clientId: uuid() }).expect(200);
    const v = (await http.get(api(`/team/unit/${PU}`)).set(as(WARD)).expect(200)).body;
    expect(v.unit.code).toBe(PU);
    expect(v.result).toMatchObject({ total_valid: 206, sent_by_role: 'coordinator', has_photo: false, confirmed_at: null });
    await http.post(api(`/team/results/${v.result.id}/confirm`)).set(as(WARD)).expect(204);
    const after = (await http.get(api(`/team/unit/${PU}`)).set(as(WARD)).expect(200)).body;
    expect(after.result.confirmed_by).toBe('Ward Coordinator');
    await http.get(api('/team/unit/19-29-01-001')).set(as(WARD)).expect(403);
    // An agent still only sends their own unit
    await http.post(api('/results')).set(as(AGENT3)).send({ pu: PU, registered: 1, accredited: 1, rejected: 0, totalValid: 1,
      votes: { APC: 1 }, clientId: uuid() }).expect((r) => expect(r.status).toBeGreaterThanOrEqual(400));
    // later tests count the results on the map
    await ds.query(`delete from public.verifications where pu_code = $1`, [PU]);
    await ds.query(`delete from public.result_submissions where pu_code = $1`, [PU]);
    await ds.query(`delete from public.final_result_history where pu_code = $1`, [PU]);   // our final is kept apart from the inputs
    await ds.query(`delete from public.final_results where pu_code = $1`, [PU]);
  });

  it('coded SMS: key required, the agent code picks the client, retries are ignored', async () => {
    const body = encodeResultSms({ puCode: '19-28-02-004', version: 1, agentCode: 'ZZ9', registered: 400, accredited: 200, rejected: 2, totalValid: 190, votes: { APC: 100, PDP: 90 } });
    await http.post(api('/webhooks/at/sms?key=wrong')).type('form').send({ from: '+2348000000020', text: body, id: 'sms-1' }).expect(401);
    await http.post(api(`/webhooks/at/sms?key=${KEY}`)).type('form').send({ from: '+2348000000020', text: body, id: 'sms-1' }).expect(200);
    const dup = await http.post(api(`/webhooks/at/sms?key=${KEY}`)).type('form').send({ from: '+2348000000020', text: body, id: 'sms-1' }).expect(200);
    expect(dup.body.duplicate).toBe(true);
    const [sub] = await ds.query(`select tenant_id, source from public.result_submissions where pu_code = '19-28-02-004'`);
    expect(sub).toMatchObject({ tenant_id: T_B, source: 'sms' });
    const [reply] = await ds.query(`select tenant_id, data from public.outbox where to_phone = '+2348000000020' order by id desc limit 1`);
    expect(reply.tenant_id).toBe(T_B);
    // Same phone, wrong code: stored as an error, nothing ingested
    await http.post(api(`/webhooks/at/sms?key=${KEY}`)).type('form').send({ from: '+2348000000020', text: body.replace('ZZ9', 'QQ1'), id: 'sms-2' }).expect(200);
    const [log] = await ds.query(`select error from public.sms_inbound where provider_id = 'sms-2'`);
    expect(log.error).toBeTruthy();
  });

  it('voice webhook connects a bridged call to the second person', async () => {
    const [call] = await ds.query(
      `insert into public.calls (tenant_id, caller_id, callee_id, to_phone, route) values ($1, $2, $3, '+2348000000020', 'bridged') returning id`, [T_A, WARD, AGENT3]);
    const r = await http.post(api(`/webhooks/at/voice?key=${KEY}`)).type('form').send({ sessionId: 'ATVid_1', isActive: '1', clientRequestId: call.id }).expect(200);
    expect(r.headers['content-type']).toMatch(/xml/);
    expect(r.text).toContain('<Dial phoneNumbers="+2348000000020"');
    await http.post(api(`/webhooks/at/voice?key=${KEY}`)).type('form').send({ sessionId: 'ATVid_1', isActive: '0', durationInSeconds: '42', status: 'Success' }).expect(200);
    const [done] = await ds.query(`select status, duration_s from public.calls where id = $1`, [call.id]);
    expect(done).toEqual({ status: 'completed', duration_s: 42 });
    // Unknown callers get a polite message, not a call
    const other = await http.post(api(`/webhooks/at/voice?key=${KEY}`)).type('form').send({ sessionId: 'ATVid_2', isActive: '1', callerNumber: '+2348099999999' }).expect(200);
    expect(other.text).toContain('<Say>');
  });

  it('groups for the room: busy ones first, the area tree with unread rolled up, pinned ones on top of Chats', async () => {
    // An agent writes in the ward group 19-28-02 (and the LGA team exists too)
    const ward = (await http.get(api('/channels/area')).set(as(WARD)).expect(200)).body.find((c: any) => c.kind === 'ward');
    await http.get(api('/channels/area')).set(as(LGA)).expect(200);
    await http.post(api(`/channels/${ward.id}/messages`)).set(as(AGENT4)).send({ body: 'Forms are short at PU 004', clientId: uuid() }).expect(201);
    // Active: the ward group, with its unread count; the level chip narrows it
    const active = (await http.get(api('/channels/groups')).set(as(SUP)).expect(200)).body;
    expect(active.find((g: any) => g.id === ward.id)).toMatchObject({ kind: 'ward', pinned: false });
    expect(active.find((g: any) => g.id === ward.id).unread).toBeGreaterThan(0);
    expect((await http.get(api('/channels/groups')).query({ level: 'state' }).set(as(SUP)).expect(200)).body.some((g: any) => g.id === ward.id)).toBe(false);
    // Search by code
    expect((await http.get(api('/channels/groups')).query({ q: '19-28-02' }).set(as(SUP)).expect(200)).body.some((g: any) => g.id === ward.id)).toBe(true);
    // The tree: Kano → its LGA → the ward, the unread count following the way down
    // All: every group, states before LGAs before wards, quiet or busy
    const all = (await http.get(api('/channels/groups')).query({ view: 'all' }).set(as(SUP)).expect(200)).body;
    const kinds = all.map((g: any) => g.kind);
    expect(kinds.indexOf('ward')).toBeGreaterThan(kinds.lastIndexOf('lga'));
    expect(all.some((g: any) => g.id === ward.id)).toBe(true);
    expect((await http.get(api('/channels/groups')).query({ view: 'all', level: 'lga' }).set(as(SUP)).expect(200)).body.every((g: any) => g.kind === 'lga')).toBe(true);
    const states = (await http.get(api('/channels/groups')).query({ view: 'area', parent: 'NG' }).set(as(SUP)).expect(200)).body;
    const kano = states.find((x: any) => x.code === '19');
    expect(kano).toMatchObject({ level: 'state', can_open_inside: true });
    expect(kano.unread).toBeGreaterThan(0);
    const lgas = (await http.get(api('/channels/groups')).query({ view: 'area', parent: '19' }).set(as(SUP)).expect(200)).body;
    expect(lgas.find((x: any) => x.code === '19-28')).toMatchObject({ level: 'lga' });
    const wards = (await http.get(api('/channels/groups')).query({ view: 'area', parent: '19-28' }).set(as(SUP)).expect(200)).body;
    expect(wards.find((x: any) => x.code === '19-28-02')).toMatchObject({ level: 'ward', channel_id: ward.id, can_open_inside: false });
    await http.get(api('/channels/groups')).query({ view: 'area', parent: '19-28-02' }).set(as(SUP)).expect(400);
    // Pinned: on top of Chats
    await http.post(api(`/channels/${ward.id}/pin`)).set(as(SUP)).expect(204);
    expect((await http.get(api('/channels/groups')).query({ view: 'pinned' }).set(as(SUP)).expect(200)).body.map((g: any) => g.id)).toEqual([ward.id]);
    await http.delete(api(`/channels/${ward.id}/pin`)).set(as(SUP)).expect(204);
    expect((await http.get(api('/channels/groups')).query({ view: 'pinned' }).set(as(SUP)).expect(200)).body).toEqual([]);
    await ds.query(`delete from public.outbox where template in ('new_message', 'new_message_sms')`);
  });

  it('messages on the case channel', async () => {
    const d = await http.get(api(`/cases/${caseId}`)).set(as(SUP)).expect(200);
    const ch = d.body.channelId;
    expect(ch).toBeTruthy();
    await http.post(api(`/channels/${ch}/messages`)).set(as(SUP)).send({ body: 'Is the BVAS working now?', clientId: uuid() }).expect(201);

    // The list names conversations by place, problem or person (not codes), with the last message and unread count
    const before = (await http.get(api('/channels')).set(as(AGENT3)).expect(200)).body.find((c: any) => c.id === ch);
    expect(before).toMatchObject({ label: { caseStatus: 'closed', code: expect.stringMatching(/^19-28-02-/) },
      last: { body: 'Is the BVAS working now?', sender: 'Supervisor Kano', mine: false }, unread: 1 });
    expect(before.label.category).not.toMatch(/\d{2}-\d{2}/);
    const teams = (await http.get(api('/channels/area')).set(as(AGENT3)).expect(200)).body;
    const ward = teams.find((c: any) => c.kind === 'ward');
    const [nm] = await ds.query(`select w.name as ward, l.name as lga, s.name as state from public.wards w join public.lgas l on l.code = w.lga_code
                                join public.states s on s.code = l.state_code where w.code = $1`, [ward.area_code]);
    expect(ward.label).toEqual({ place: nm.ward, parents: [`${nm.lga} LGA`, nm.state], code: ward.area_code });
    // An agent is in one team: their ward's (led by the ward coordinator)
    expect(teams.map((c: any) => c.kind)).toEqual(['ward']);
    const lgaTeams = (await http.get(api('/channels/area')).set(as(LGA)).expect(200)).body;
    expect(lgaTeams.find((c: any) => c.kind === 'state').label).toMatchObject({ place: nm.state, parents: [] });

    const seen = await http.get(api(`/channels/${ch}`)).set(as(AGENT3)).expect(200);
    expect(seen.body.channel.label.caseStatus).toBe('closed'); // the case was closed in the test above
    // Opening it marks it read
    expect((await http.get(api('/channels')).set(as(AGENT3)).expect(200)).body.find((c: any) => c.id === ch).unread).toBe(0);
    expect(seen.body.messages.some((m: any) => m.body === 'Is the BVAS working now?' && m.sender_name === 'Supervisor Kano')).toBe(true);
    await http.get(api(`/channels/${ch}`)).set(as('adminB')).expect(404);

    // Call from the chat: the agent sees the supervisor who wrote, gets the number, and the call is logged
    const people = await http.get(api(`/channels/${ch}/people`)).set(as(AGENT3)).expect(200);
    const sup = people.body.find((p: any) => p.full_name === 'Supervisor Kano');
    expect(sup).toBeTruthy();
    expect(sup.phone).toBeUndefined();
    const c = await http.post(api(`/channels/${ch}/call`)).set(as(AGENT3)).send({ personId: sup.id }).expect(200);
    expect(c.body.phone).toMatch(/^\+234/);
    await http.get(api(`/channels/${ch}/people`)).set(as('adminB')).expect(404);
    await http.post(api(`/channels/${ch}/call`)).set(as('adminB')).send({ personId: sup.id }).expect(404);

    // Each organisation switches the calling options on or off; the API enforces them
    const ctx = await http.get(api('/me/context')).set(as(AGENT3)).expect(200);
    expect(ctx.body.calls).toEqual({ phone: true, bridged: true, webrtc: false, inapp: false });
    await http.patch(api('/settings/calls')).set(as(SUP)).send({ phone: false }).expect(403);
    const off = await http.patch(api('/settings/calls')).set(as(ADMIN)).send({ phone: false, bridged: false }).expect(200);
    expect(off.body).toEqual({ phone: false, bridged: false, webrtc: false, inapp: false });
    await http.post(api(`/channels/${ch}/call`)).set(as(AGENT3)).send({ personId: sup.id, mode: 'phone' }).expect(403);
    await http.post(api(`/channels/${ch}/call`)).set(as(AGENT3)).send({ personId: sup.id, mode: 'bridged' }).expect(403);
    await http.post(api(`/channels/${ch}/call`)).set(as(AGENT3)).send({ personId: sup.id, mode: 'webrtc' }).expect(403);
    await http.post(api('/calls/token')).set(as(AGENT3)).expect(403);
    await http.post(api('/calls/bridge')).set(as(AGENT3)).send({ volunteerId: sup.id }).expect(403);
    await http.patch(api('/settings/calls')).set(as(ADMIN)).send({ webrtc: true }).expect(200);
    const w = await http.post(api(`/channels/${ch}/call`)).set(as(AGENT3)).send({ personId: sup.id, mode: 'webrtc' }).expect(200);
    expect(w.body.phone).toMatch(/^\+234/);
    expect((await http.get(api('/settings')).set(as(ADMIN)).expect(200)).body.calls).toEqual({ phone: false, bridged: false, webrtc: true, inapp: false });
    await http.patch(api('/settings/calls')).set(as(ADMIN)).send({ phone: true, bridged: true, webrtc: false }).expect(200);
  });

  it('app calls: ring, answer, hang up; busy, decline and the on/off switch', async () => {
    const d = await http.get(api(`/cases/${caseId}`)).set(as(SUP)).expect(200);
    const ch = d.body.channelId;
    // Off by default
    expect((await http.get(api('/me/context')).set(as(AGENT3)).expect(200)).body.calls.inapp).toBe(false);
    await http.post(api('/calls/app')).set(as(SUP)).send({ volunteerId: AGENT3 }).expect(403);
    await http.patch(api('/settings/calls')).set(as(ADMIN)).send({ inapp: true }).expect(200);

    // Supervisor rings the agent from the dashboard
    const start = await http.post(api('/calls/app')).set(as(SUP)).send({ volunteerId: AGENT3, caseId }).expect(200);
    expect(start.body).toMatchObject({ url: 'wss://livekit.test', callee: { id: AGENT3 } });
    expect(start.body.token.split('.')).toHaveLength(3);
    const id = start.body.callId;
    const inc = await http.get(api('/calls/app/incoming')).set(as(AGENT3)).expect(200);
    expect(inc.body.map((c: any) => c.id)).toContain(id);
    expect((await http.get(api(`/calls/app/${id}`)).set(as(AGENT3)).expect(200)).body).toMatchObject({ status: 'ringing', me: 'callee', caller: { id: SUP } });
    await http.get(api(`/calls/app/${id}`)).set(as(AGENT4)).expect(404);
    const [push] = await ds.query(`select template, data from public.outbox where to_volunteer = $1 and template = 'app_call' order by id desc limit 1`, [AGENT3]);
    expect(push.data.call_id).toBe(id);
    // "Calling…" until the agent's phone rings: their app says so, or the notification reaches it (its address has a key for this call)
    expect((await http.get(api(`/calls/app/${id}`)).set(as(SUP)).expect(200)).body.rang).toBe(false);
    const rangUrl = new URL(push.data.rang_url);
    expect(rangUrl.pathname).toBe(`/api/v1/calls/app/${id}/rang`);
    await http.post(api(`/calls/app/${id}/rang?key=wrong-key-wrong-key-xxxx`)).expect(403);
    await http.post(api(`/calls/app/${id}/ringing`)).set(as(AGENT4)).expect(204);   // not theirs: nothing changes
    expect((await http.get(api(`/calls/app/${id}`)).set(as(SUP)).expect(200)).body.rang).toBe(false);
    await http.post(rangUrl.pathname + rangUrl.search).expect(204);
    expect((await http.get(api(`/calls/app/${id}`)).set(as(SUP)).expect(200)).body).toMatchObject({ status: 'ringing', rang: true });   // "Ringing…"
    await http.post(api(`/calls/app/${id}/ringing`)).set(as(AGENT3)).expect(204);   // the app too: still once

    // Busy while ringing; only the callee can answer, once
    await http.post(api('/calls/app')).set(as(ADMIN)).send({ volunteerId: AGENT3 }).expect(409);
    await http.post(api(`/calls/app/${id}/answer`)).set(as(SUP)).expect(409);
    const ans = await http.post(api(`/calls/app/${id}/answer`)).set(as(AGENT3)).expect(200);
    expect(ans.body.token).toBeTruthy();
    await http.post(api(`/calls/app/${id}/answer`)).set(as(AGENT3)).expect(409);
    const end = await http.post(api(`/calls/app/${id}/end`)).set(as(SUP)).send({}).expect(200);
    expect(end.body.status).toBe('completed');
    expect((await http.post(api(`/calls/app/${id}/end`)).set(as(AGENT3)).send({}).expect(200)).body.status).toBe('ended');

    // From the case chat: the agent rings the supervisor, who declines
    const chat = await http.post(api(`/channels/${ch}/call`)).set(as(AGENT3)).send({ personId: SUP, mode: 'inapp' }).expect(200);
    expect(chat.body.mode).toBe('inapp');
    expect(chat.body.phone).toBeUndefined();
    const dec = await http.post(api(`/calls/app/${chat.body.callId}/end`)).set(as(SUP)).send({ reason: 'declined' }).expect(200);
    expect(dec.body.status).toBe('busy');

    await http.patch(api('/settings/calls')).set(as(ADMIN)).send({ inapp: false }).expect(200);
  });

  it('map by senatorial district: a state by district, a district by its LGAs, district kept in the path', async () => {
    await ds.query(`insert into public.senatorial_districts (code, state_code, name) values ('19-SD1', '19', 'Kano Central'), ('19-SD2', '19', 'Kano North')
                    on conflict do nothing`);
    await ds.query(`update public.lgas set senatorial_code = case code when '19-28' then '19-SD1' else '19-SD2' end where code in ('19-28', '19-29')`);
    const [u] = await ds.query(`select count(*)::int as n from public.polling_units where code like '19-28-%'`);

    const st = (await http.get(api('/map')).set(as(SUP)).query({ group: 'senatorial' }).expect(200)).body;
    expect(st).toMatchObject({ parent: '19', childLevel: 'senatorial', group: 'senatorial' });
    expect(st.children.map((c: any) => c.code)).toEqual(['19-SD1', '19-SD2']);
    expect(st.children[0]).toMatchObject({ name: 'Kano Central', units: u.n, coordinator: null });

    const d = (await http.get(api('/map')).set(as(SUP)).query({ parent: '19-SD1' }).expect(200)).body;
    expect(d).toMatchObject({ parent: '19-SD1', level: 'senatorial', childLevel: 'lga' });
    expect(d.children.map((c: any) => c.code)).toEqual(['19-28']);
    expect(d.breadcrumb.map((b: any) => b.name)).toEqual(['Kano', 'Kano Central']);

    const lga = (await http.get(api('/map')).set(as(SUP)).query({ parent: '19-28', group: 'senatorial' }).expect(200)).body;
    expect(lga.breadcrumb.map((b: any) => b.code)).toEqual(['19', '19-SD1', '19-28']);
    // Outside the person's area: refused
    await http.get(api('/map')).set(as(WARD)).query({ parent: '19-SD2' }).expect(403);
  });

  it('map by geopolitical zone: the country by zone, a zone by its states, zone kept in the path (national staff only)', async () => {
    const [u] = await ds.query(`select count(*)::int as n from public.polling_units where code like '19-%'`);
    const ng = (await http.get(api('/map')).set(as(ADMIN)).query({ group: 'zone' }).expect(200)).body;
    expect(ng).toMatchObject({ parent: 'NG', childLevel: 'zone', group: 'zone' });
    const nw = ng.children.find((c: any) => c.code === 'Z-NW');
    expect(nw).toMatchObject({ name: 'North West', coordinator: null });
    expect(nw.units).toBeGreaterThanOrEqual(u.n);

    const z = (await http.get(api('/map')).set(as(ADMIN)).query({ parent: 'Z-NW', group: 'zone' }).expect(200)).body;
    expect(z).toMatchObject({ parent: 'Z-NW', level: 'zone', childLevel: 'state' });
    expect(z.children.map((c: any) => c.code)).toContain('19');
    expect(z.children.every((c: any) => ['17', '18', '19', '20', '21', '33', '36'].includes(c.code))).toBe(true);
    expect(z.breadcrumb.map((b: any) => b.name)).toEqual(['Nigeria', 'North West']);

    const lga = (await http.get(api('/map')).set(as(ADMIN)).query({ parent: '19-28', group: 'zone,senatorial' }).expect(200)).body;
    expect(lga.breadcrumb.map((b: any) => b.code).slice(0, 3)).toEqual(['NG', 'Z-NW', '19']);
    // Not for people with a smaller area: no zones, and the path never shows one
    await http.get(api('/map')).set(as(SUP)).query({ parent: 'Z-NW' }).expect(403);
    const sup = (await http.get(api('/map')).set(as(SUP)).query({ group: 'zone' }).expect(200)).body;
    expect(sup).toMatchObject({ parent: '19', childLevel: 'lga' });
    expect(sup.breadcrumb.map((b: any) => b.code)).toEqual(['19']);
  });

  it('map: wards and units with no outline or location get rough places inside their parent', async () => {
    const [w] = await ds.query(`select code from public.wards where lga_code = '19-29' order by code limit 1`);
    const saved = await ds.query(`select * from public.area_shapes where code = $1`, [w.code]);
    await ds.query(`delete from public.area_shapes where code = $1`, [w.code]);
    const unitsSaved = await ds.query(`select code, lat, lng from public.polling_units where ward_code = $1`, [w.code]);
    await ds.query(`update public.polling_units set lat = null, lng = null where ward_code = $1`, [w.code]);
    try {
      const lga = (await http.get(api('/map')).set(as(SUP)).query({ parent: '19-29' }).expect(200)).body;
      const ward = lga.children.find((c: any) => c.code === w.code);
      expect(ward).toMatchObject({ shape: null, approx: true });
      expect(typeof ward.lat).toBe('number');
      expect(ward.radius_m).toBeGreaterThan(0);

      // Opening it: the ward sits at the same rough place, its units around it, so the map can zoom there
      const units = (await http.get(api('/map')).set(as(SUP)).query({ parent: w.code }).expect(200)).body;
      expect(units.approxArea).toMatchObject({ lat: ward.lat, lng: ward.lng });
      expect(units.center).toMatchObject({ lat: ward.lat, lng: ward.lng });
      expect(units.children.length).toBe(unitsSaved.length);
      expect(units.children.every((c: any) => typeof c.lat === 'number' && typeof c.lng === 'number')).toBe(true);
      expect(units.children.some((c: any) => c.approx)).toBe(true);
    } finally {
      for (const s of saved) await ds.query(`insert into public.area_shapes (code, level, geometry, center_lat, center_lng, source) values ($1, $2, $3, $4, $5, $6)`,
        [s.code, s.level, s.geometry, s.center_lat, s.center_lng, s.source]);
      for (const u of unitsSaved) await ds.query(`update public.polling_units set lat = $2, lng = $3 where code = $1`, [u.code, u.lat, u.lng]);
    }
  });

  it('map: sub-areas with votes and issues, scoped to the person\'s area and organisation', async () => {
    await http.post(api('/incidents')).set(as(AGENT3)).send({ pu: '19-28-02-003', category: 'materials_late', clientId: uuid() }).expect(200);

    // State supervisor: defaults to their state, children are its LGAs with outlines
    const st = await http.get(api('/map')).set(as(SUP)).expect(200);
    expect(st.body).toMatchObject({ scope: '19', parent: '19', level: 'state', childLevel: 'lga' });
    expect(st.body.breadcrumb.map((b: any) => b.code)).toEqual(['19']);
    const lgaA = st.body.children.find((c: any) => c.code === '19-28');
    expect(lgaA.shape.type).toBe('Polygon');
    expect(lgaA).toMatchObject({ units: 12, reported: 1, ec8a: 1, votes: { APC: 150, PDP: 100, LP: 40 } });
    expect(lgaA.leader).toMatchObject({ party: 'APC', votes: 150 });
    expect(lgaA.open).toBeGreaterThanOrEqual(1);
    expect(st.body.children.find((c: any) => c.code === '19-29')).toMatchObject({ reported: 0, open: 0, leader: null });

    // Drill down to a ward's polling units: points, the agent count, the coordinator of the ward shows on the ward
    const lga = await http.get(api('/map')).set(as(SUP)).query({ parent: '19-28' }).expect(200);
    expect(lga.body.children.find((c: any) => c.code === '19-28-02').coordinator).toMatchObject({ full_name: 'Ward Coordinator' });
    const ward = await http.get(api('/map')).set(as(SUP)).query({ parent: '19-28-02' }).expect(200);
    expect(ward.body.childLevel).toBe('pu');
    const pu = ward.body.children.find((c: any) => c.code === '19-28-02-003');
    expect(pu).toMatchObject({ agents: 1, reported: 1 });
    expect(typeof pu.lat).toBe('number');
    await http.get(api('/map')).set(as(SUP)).query({ parent: '19-28-02-003' }).expect(400);

    // Ward coordinator: only their ward and below; national admin starts at Nigeria
    const wc = await http.get(api('/map')).set(as(WARD)).expect(200);
    expect(wc.body).toMatchObject({ scope: '19-28-02', parent: '19-28-02', childLevel: 'pu' });
    await http.get(api('/map')).set(as(WARD)).query({ parent: '19-28' }).expect(403);
    await http.get(api('/map')).set(as(SUP)).query({ parent: '20' }).expect(403);
    const nat = await http.get(api('/map')).set(as(ADMIN)).expect(200);
    expect(nat.body).toMatchObject({ parent: 'NG', childLevel: 'state' });
    expect(nat.body.children.find((c: any) => c.code === '19').reported).toBe(1);

    // Agents have no map; another organisation sees none of client A's numbers
    await http.get(api('/map')).set(as(AGENT3)).expect(403);
    const b = await http.get(api('/map')).set(as('adminB')).query({ parent: '19' }).expect(200);
    // (its own data counts; client A's results and cases never do)
    const [own] = await ds.query(
      `select (select count(*) from public.cases where tenant_id = $1 and area_code like '19-28%' and status not in ('resolved','closed','merged'))::int as open,
              (select count(distinct pu_code) from public.result_submissions where tenant_id = $1 and pu_code like '19-28%')::int as ec8a`, [T_B]);
    expect(b.body.children.find((c: any) => c.code === '19-28')).toMatchObject({ open: own.open, ec8a: own.ec8a });
    expect(lgaA.open).toBeGreaterThan(0);
  });

  it('live count: running totals while sorting, never double-counted, summed for any area', async () => {
    const send = (seq: number, counts: Record<string, number>, invalid = 0, done?: boolean) =>
      http.post(api('/live-counts')).set(as(AGENT3)).send({ pu: '19-28-02-003', seq, counts, invalid, done });
    expect((await send(1, { APC: 3, PDP: 1 }, 1).expect(200)).body).toMatchObject({ seq: 1, status: 'counting' });
    // Repeats and late messages change nothing
    expect((await send(1, { APC: 99 }).expect(200)).body).toMatchObject({ seq: 1, stale: true });
    await send(3, { APC: 5, PDP: 2, LP: 1 }, 1).expect(200);
    expect((await send(2, { APC: 4, PDP: 2 }, 1).expect(200)).body).toMatchObject({ seq: 3, stale: true });
    expect((await http.get(api('/live-counts/mine')).set(as(AGENT3)).expect(200)).body).toMatchObject({ seq: 3, total: 9, counts: { APC: 5, PDP: 2, LP: 1 } });

    // Only the agent at that unit, only parties on the ballot
    await send(4, { XYZ: 1 }).expect(400);
    await http.post(api('/live-counts')).set(as(AGENT3)).send({ pu: '19-28-02-004', seq: 1, counts: { APC: 1 }, invalid: 0 }).expect(403);
    await http.post(api('/live-counts')).set(as(SUP)).send({ pu: '19-28-02-003', seq: 9, counts: { APC: 1 }, invalid: 0 }).expect(403);

    // The room sees it summed at state level and per LGA; the ward coordinator at ward level; agents see no summary
    const st = await http.get(api('/live-counts/summary')).set(as(SUP)).expect(200);
    expect(st.body).toMatchObject({ area: '19', units: 1, counting: 1, done: 0, ballots: 9, invalid: 1, votes: { APC: 5, PDP: 2, LP: 1 }, childLevel: 'lga' });
    expect(st.body.children.find((c: any) => c.code === '19-28')).toMatchObject({ units: 1, votes: { APC: 5 } });
    const wc = await http.get(api('/live-counts/summary')).set(as(WARD)).expect(200);
    expect(wc.body.children.find((c: any) => c.code === '19-28-02-003')).toMatchObject({ counting: 1, ballots: 9 });
    await http.get(api('/live-counts/summary')).set(as(WARD)).query({ area: '19' }).expect(403);
    await http.get(api('/live-counts/summary')).set(as(AGENT3)).expect(403);
    expect((await http.get(api('/live-counts/summary')).set(as('adminB')).query({ area: '19' }).expect(200)).body.votes).toEqual({});

    // Finishing also stores the unit's quick count for the sample estimate
    expect((await send(5, { APC: 6, PDP: 2, LP: 1 }, 1, true).expect(200)).body.status).toBe('done');
    const [qt] = await ds.query(`select votes from public.quick_tallies where pu_code = '19-28-02-003' and tenant_id = $1 order by at desc limit 1`, [T_A]);
    expect(qt.votes).toEqual({ APC: 6, PDP: 2, LP: 1 });
    expect((await http.get(api('/live-counts/summary')).set(as(SUP)).expect(200)).body).toMatchObject({ done: 1, counting: 0 });
  });

  it('check-in: only on election day (or practice), first one is the arrival time, own unit only', async () => {
    const pu = '19-28-02-003';
    // The live election is in January 2027: too early, so refused with the opening time
    const early = await http.post(api('/checkins')).set(as(AGENT3)).send({ pu, clientId: uuid() }).expect(400);
    expect(early.body.message).toMatch(/opens at 6:00.*16 January/);
    expect((await http.get(api('/checkins/mine')).set(as(AGENT3)).expect(200)).body)
      .toMatchObject({ first: null, count: 0, window: { open: false, anyDay: false, electionDate: '2027-01-16', opensAt: '2027-01-16T05:00:00.000Z' } });

    // Practice mode (admins only) allows any day; the phone's tap time counts when it arrives late
    await http.patch(api('/settings/checkin')).set(as(SUP)).send({ anyDay: true }).expect(403);
    await http.patch(api('/settings/checkin')).set(as(ADMIN)).send({ anyDay: true, opens: '25:00' }).expect(400);
    expect((await http.patch(api('/settings/checkin')).set(as(ADMIN)).send({ anyDay: true }).expect(200)).body).toEqual({ opens: '06:00', anyDay: true });
    const tapped = new Date(Date.now() - 3600_000).toISOString();
    await http.post(api('/checkins')).set(as(AGENT3)).send({ pu, at: tapped, clientId: uuid() }).expect(204);
    await http.post(api('/checkins')).set(as(AGENT3)).send({ pu, at: '2030-01-01T00:00:00Z', clientId: uuid() }).expect(204); // future: server time
    await http.post(api('/checkins')).set(as(AGENT3)).send({ pu: '19-28-02-004', clientId: uuid() }).expect(400);
    const mine = (await http.get(api('/checkins/mine')).set(as(AGENT3)).expect(200)).body;
    expect(mine).toMatchObject({ first: tapped, count: 2, window: { open: true, anyDay: true } });
    expect(Date.parse(mine.last)).toBeLessThanOrEqual(Date.now());

    // Checked against the ward outline; outside is accepted with a note and shown to the room
    const [a4] = await ds.query(`select area_code from public.volunteers where id = $1`, [AGENT4]);
    expect((await http.get(api('/checkins/mine')).set(as(AGENT4)).expect(200)).body.fence).toMatchObject({ level: 'ward', code: a4.area_code.slice(0, 8) });
    await http.post(api('/checkins')).set(as(AGENT4)).send({ pu: a4.area_code, lat: 0, lng: 0, note: 'Unit moved to the school', clientId: uuid() }).expect(204);
    expect((await http.get(api('/checkins/mine')).set(as(AGENT4)).expect(200)).body).toMatchObject({ count: 1, arrival: null, lastInside: false });
    const outside = (await http.get(api('/checkins/summary')).set(as(SUP)).expect(200)).body;
    expect(outside.people.find((p: any) => p.id === AGENT4)).toMatchObject({ outside: true, note: 'Unit moved to the school', against: 'ward' });
    expect(outside.people.find((p: any) => p.id === AGENT4).distance).toBeGreaterThan(1000_000);
    // A second check-in, still outside: the first is kept, and the latest is what the room is shown
    await new Promise((r) => setTimeout(r, 20));
    await http.post(api('/checkins')).set(as(AGENT4)).send({ pu: a4.area_code, lat: 0, lng: 0.01, clientId: uuid() }).expect(204);
    const again = (await http.get(api('/checkins/summary')).set(as(SUP)).expect(200)).body.people.find((p: any) => p.id === AGENT4);
    expect(again).toMatchObject({ outside: true, arrival: null, count: 2 });
    expect(Date.parse(again.last)).toBeGreaterThan(Date.parse(again.first));
    // Checking in again from inside the ward corrects it; both are kept
    await http.post(api('/checkins')).set(as(AGENT4)).send({ pu: a4.area_code, lat: 12.1, lng: 8.3, clientId: uuid() }).expect(204);
    expect((await http.get(api('/checkins/mine')).set(as(AGENT4)).expect(200)).body).toMatchObject({ count: 3, lastInside: true });
    const sum = (await http.get(api('/checkins/summary')).set(as(SUP)).expect(200)).body;
    expect(sum).toMatchObject({ area: '19', childLevel: 'lga', onTimeBy: '07:30', window: { open: true } });
    expect(sum.checkedIn).toBe(sum.onTime + sum.late);
    expect(sum.agents).toBe(sum.checkedIn + sum.notYet);
    const p3 = sum.people.find((p: any) => p.id === AGENT3);
    expect(p3).toMatchObject({ pu, count: 2, first: tapped });
    expect(sum.people.find((p: any) => p.id === AGENT4)).toMatchObject({ count: 3, outside: false, unverified: false });
    expect(p3).toMatchObject({ unverified: true }); // checked in without a location
    expect(sum.outside).toBe(0);
    const lga = sum.children.find((c: any) => c.code === '19-28');
    expect(lga.checkedIn).toBeGreaterThanOrEqual(1);
    // Ward coordinator: own ward only; agents: none; another organisation: none of these people
    const ward = (await http.get(api('/checkins/summary')).set(as(WARD)).expect(200)).body;
    expect(ward.people.every((p: any) => p.pu.startsWith(ward.area))).toBe(true);
    await http.get(api('/checkins/summary')).set(as(WARD)).query({ area: '19' }).expect(403);
    await http.get(api('/checkins/summary')).set(as(AGENT3)).expect(403);
    const b = (await http.get(api('/checkins/summary')).set(as('adminB')).query({ area: '19' }).expect(200)).body;
    expect(b.people.some((p: any) => p.id === AGENT3)).toBe(false);
    await http.patch(api('/settings/checkin')).set(as(ADMIN)).send({ anyDay: false }).expect(200);
  });

  it('checklist answers come back after a reinstall; own party set by admins', async () => {
    await http.put(api('/checklist')).set(as(AGENT3)).send({ pu: '19-28-02-003', item: 'bvas_working', answer: { value: 'no' }, clientId: uuid() }).expect(204);
    expect((await http.get(api('/checklist/mine')).set(as(AGENT3)).expect(200)).body).toMatchObject({ bvas_working: 'no' });
    expect((await http.get(api('/checklist/mine')).set(as(AGENT4)).expect(200)).body.bvas_working).toBeUndefined();

    await http.patch(api('/settings/party')).set(as(ADMIN)).send({ party: 'apc' }).expect(400);
    await http.patch(api('/settings/party')).set(as(ADMIN)).send({ party: 'PDP' }).expect(200);
    expect((await http.get(api('/me/context')).set(as(AGENT3)).expect(200)).body.ownParty).toBe('PDP');
    expect((await http.get(api('/settings')).set(as(ADMIN)).expect(200)).body).toMatchObject({ party: 'PDP', checkin: { opens: '06:00' } });
    expect((await http.get(api('/me/context')).set(as('adminB')).expect(200)).body.ownParty).toBeNull();
    await http.patch(api('/settings/party')).set(as(ADMIN)).send({ party: 'XYZ' }).expect(200); // not on the ballot: ignored
    expect((await http.get(api('/me/context')).set(as(AGENT3)).expect(200)).body.ownParty).toBeNull();
    await http.patch(api('/settings/party')).set(as(ADMIN)).send({ party: null }).expect(200);
  });

  it('polling-day figures: sent stage by stage, flagged to the right desk, summed for the room', async () => {
    const pu = '19-28-02-003';
    const send = (stage: string, figures: Record<string, number>, clientId = uuid()) =>
      http.post(api('/unit-figures')).set(as(AGENT3)).send({ pu, stage, figures, clientId });
    expect((await send('setup', { registered: 650, ballots_received: 650 }).expect(200)).body).toMatchObject({ flags: [], final: false });
    await send('accreditation', { accredited: 180 }).expect(200);
    // A figure going down is flagged (and the same message resent changes nothing)
    const again = uuid();
    expect((await send('accreditation', { accredited: 150 }, again).expect(200)).body.flags.map((f: any) => f.flag)).toEqual(['accreditation_dropped']);
    expect((await send('accreditation', { accredited: 150 }, again).expect(200)).body.flags).toEqual([]);
    // Impossible figure: more accredited than the register -> a critical case on the legal desk
    expect((await send('accreditation', { accredited: 700 }).expect(200)).body.flags.map((f: any) => f.flag)).toContain('over_registered');
    const [cs] = await ds.query(`select c.severity, q.kind from public.cases c join public.queues q on q.id = c.queue_id
                                  where c.tenant_id = $1 and c.category = 'over_registered' and c.pu_code = $2`, [T_A, pu]);
    expect(cs).toMatchObject({ severity: 'critical', kind: 'legal' });
    // Close of poll and result: ballots balance (650 = 2 + 8 + 290 used + 350 unused)
    expect((await send('close', { accredited: 300, unused: 350, spoiled: 2 }).expect(200)).body.final).toBe(true);
    const res = (await send('result', { rejected: 8, total_valid: 290 }).expect(200)).body;
    expect(res.latest).toEqual({ registered: 650, ballots_received: 650, accredited: 300, unused: 350, spoiled: 2, rejected: 8, total_valid: 290 });
    expect(res.flags.map((f: any) => f.flag)).not.toContain('ballots_unbalanced');
    // Announced item 8 differing from 5 + 6 + 7 is flagged
    expect((await send('result', { used: 310 }).expect(200)).body.flags.map((f: any) => f.flag)).toContain('used_mismatch');

    // Only the agent at the unit; unknown figures refused
    await http.post(api('/unit-figures')).set(as(AGENT4)).send({ pu, stage: 'setup', figures: { registered: 1 }, clientId: uuid() }).expect(403);
    await send('setup', { voters: 5 }).expect(400);
    expect((await http.get(api('/unit-figures/mine')).set(as(AGENT3)).expect(200)).body).toMatchObject({ final: true, latest: { accredited: 300 } });

    // The room: turnout for the state and per LGA, and the feed with the flags; the ward coordinator for the ward
    const sum = (await http.get(api('/unit-figures/summary')).set(as(SUP)).expect(200)).body;
    expect(sum).toMatchObject({ area: '19', unitsReporting: 1, unitsClosed: 1, registered: 650, accredited: 300, childLevel: 'lga' });
    expect(sum.turnout).toBeCloseTo(300 / 650);
    expect(sum.flags).toBeGreaterThanOrEqual(2);
    const feed = (await http.get(api('/unit-figures/feed')).set(as(SUP)).expect(200)).body;
    expect(feed.updates[0]).toMatchObject({ pu_code: pu, stage: 'result', registered: 650 });
    expect(feed.flags.map((f: any) => f.rule)).toEqual(expect.arrayContaining(['over_registered', 'used_mismatch', 'accreditation_dropped']));
    expect((await http.get(api('/unit-figures/summary')).set(as(WARD)).expect(200)).body.unitsReporting).toBe(1);
    await http.get(api('/unit-figures/summary')).set(as(WARD)).query({ area: '19' }).expect(403);
    await http.get(api('/unit-figures/feed')).set(as(AGENT3)).expect(403);
    expect((await http.get(api('/unit-figures/feed')).set(as('adminB')).query({ area: '19' }).expect(200)).body.updates).toEqual([]);
  });

  it('two admins are needed for a top-up batch', async () => {
    // A premium add-on: refused until Rumfa switches it on for the client
    await http.get(api('/topups/plans')).set(as(ADMIN)).expect(403);
    await http.get(api('/voice/campaigns')).set(as(ADMIN)).expect(403);
    const ctx = (await http.get(api('/me/context')).set(as(ADMIN)).expect(200)).body;
    expect(ctx.addons).toMatchObject({ voice: false, airtime: false });
    await ds.query(`update public.tenants set settings = settings || '{"addons":{"airtime":true}}' where id = (select tenant_id from public.volunteers where id = $1)`, [ADMIN]);
    const plan = await http.post(api('/topups/plans')).set(as(ADMIN)).send({ name: 'Election day airtime', kind: 'airtime', amountNgn: 500, targetRoles: ['agent'] }).expect(201);
    const b = await http.post(api('/topups/batches')).set(as(ADMIN)).send({ planId: plan.body.id }).expect(201);
    await http.post(api(`/topups/batches/${b.body.batchId}/approve`)).set(as(ADMIN)).send({ approve: true }).expect(400);
    await http.get(api('/topups/plans')).set(as(SUP)).expect(403);
    // While it waits, the admin who prepared it can take it back
    await http.post(api(`/topups/batches/${b.body.batchId}/approve`)).set(as(ADMIN)).send({ approve: false }).expect(204);
    const [gone] = await ds.query(`select status, approved_by from public.topup_batches where id = $1`, [b.body.batchId]);
    expect(gone).toEqual({ status: 'cancelled', approved_by: null });
  });

  it('operating rules: admins set case timings and routing; new cases follow them; "stay" keeps an overdue case', async () => {
    const s = (await http.get(api('/settings')).set(as(ADMIN)).expect(200)).body;
    expect(s.rules).toEqual(s.defaults);
    expect(s.categories.some((c: any) => c.code === 'sos')).toBe(false);     // SOS can't be re-routed
    const rules = structuredClone(s.rules);
    rules.cases.high = { take: 4, resolve: 17, onMiss: 'up' };
    rules.cases.medium = { take: 9, resolve: 33, onMiss: 'stay' };
    rules.routing = { vote_buying: { queue: 'state', severity: 'high' } };
    rules.team.silentMin = 45;
    // Automatic SMS: all off by default; an admin turns one on
    expect(s.defaults.sms).toEqual({ tasks: false, requests: false, callbacks: false, messages: false, announcements: false });
    rules.sms.tasks = true;

    await http.put(api('/settings/rules')).set(as(SUP)).send(rules).expect(403);
    await http.put(api('/settings/rules')).set(as(ADMIN)).send({ ...rules, sms: { ...rules.sms, tasks: 'yes' } }).expect(400);
    const bad = await http.put(api('/settings/rules')).set(as(ADMIN)).send({ ...rules, cases: { ...rules.cases, low: { take: 50, resolve: 20, onMiss: 'national' } } }).expect(400);
    expect(bad.body.message).toContain("Low: resolve time can't be shorter than take time");
    await http.put(api('/settings/rules')).set(as(ADMIN)).send({ ...rules, routing: { sos: { severity: 'low' } } }).expect(400);
    expect((await http.put(api('/settings/rules')).set(as(ADMIN)).send(rules).expect(200)).body).toEqual(rules);
    const hist = (await http.get(api('/settings/rules/history')).set(as(ADMIN)).expect(200)).body;
    expect(hist[0].changes).toEqual(expect.arrayContaining(['cases.high.take: 5 → 4', 'routing.vote_buying.severity: default → high', 'team.silentMin: 60 → 45',
      'sms.tasks: false → true']));

    // The app is told: vote buying now starts as high, in the state room
    const ctx = (await http.get(api('/me/context')).set(as(AGENT3)).expect(200)).body;
    expect(ctx.categories.find((c: any) => c.code === 'vote_buying')).toMatchObject({ severity: 'high', queue_kind: 'state' });

    const vb = (await http.post(api('/incidents')).set(as(AGENT3)).send({ pu: '19-28-02-003', category: 'vote_buying', clientId: uuid() }).expect(200)).body.case_id;
    const [c1] = await ds.query(`select c.severity, q.kind, round(extract(epoch from c.due_at - c.created_at) / 60) as resolve
      from public.cases c join public.queues q on q.id = c.queue_id where c.id = $1`, [vb]);
    expect(c1).toEqual({ severity: 'high', kind: 'national', resolve: '17' }); // the client's general desk (it covers the country)

    // Medium with "stay": past its deadline it stays put, supervisors are told once
    const ml = (await http.post(api('/incidents')).set(as(AGENT4)).send({ pu: '19-28-02-004', category: 'materials_late', clientId: uuid() }).expect(200)).body.case_id;
    const [c2] = await ds.query(`select severity, round(extract(epoch from due_at - created_at) / 60) as resolve from public.cases where id = $1`, [ml]);
    expect(c2).toEqual({ severity: 'medium', resolve: '33' });
    await ds.query(`update public.cases set due_at = now() - interval '1 minute' where id = $1`, [ml]);
    await ds.query(`select app.tick_cases()`);
    await ds.query(`select app.tick_cases()`);
    const [after] = await ds.query(`select status, overdue_at is not null as flagged,
      (select count(*)::int from public.case_events e where e.case_id = c.id and e.kind = 'overdue') as events from public.cases c where c.id = $1`, [ml]);
    expect(after.status).not.toBe('escalated');
    expect(after).toMatchObject({ flagged: true, events: 1 });

    // Back to the defaults, and the two cases out of the way of other tests
    await http.put(api('/settings/rules')).set(as(ADMIN)).send(s.defaults).expect(200);
    await ds.query(`update public.cases set status = 'closed', closed_at = now() where id = any($1)`, [[vb, ml]]);
  });

  it('chat alerts: every message notifies (a burst merges), Room staff too; SMS only to the field when away; agents only raise the ward badge', async () => {
    // notifications are queued just after the API answers (the sender doesn't wait for them): a moment, then look
    const alerts = async () => { await new Promise((r) => setTimeout(r, 400));
      return ds.query(`select to_volunteer, channel, template, data from public.outbox where template in ('new_message', 'new_message_sms') order by created_at`); };
    await ds.query(`delete from public.outbox where template in ('new_message', 'new_message_sms')`);
    // Room staff write to an agent directly; the agent's app hasn't been seen, so an SMS goes too
    const { channelId } = (await http.post(api('/channels/direct')).set(as(ADMIN)).send({ otherId: AGENT3 }).expect(201)).body;
    const cid = uuid();
    await http.post(api(`/channels/${channelId}/messages`)).set(as(ADMIN)).send({ body: 'Please send the EC8A photo', clientId: cid }).expect(201);
    await http.post(api(`/channels/${channelId}/messages`)).set(as(ADMIN)).send({ body: 'Please send the EC8A photo', clientId: cid }).expect(201);   // app resend
    await http.post(api(`/channels/${channelId}/messages`)).set(as(ADMIN)).send({ body: 'Thanks', clientId: uuid() }).expect(201);   // before the first went out
    let a = await alerts();
    expect(a.map((x: any) => [x.to_volunteer, x.channel, x.template])).toEqual([[AGENT3, 'push', 'new_message'], [AGENT3, 'sms', 'new_message_sms']]);
    // the waiting notification is brought up to the latest message, with how many there are
    expect(a[0].data).toMatchObject({ channel_id: channelId, text: 'Thanks', kind: 'direct', where: null, count: 2 });
    // Room staff get notified too (on browsers where they turned it on); never by SMS
    await http.post(api(`/channels/${channelId}/messages`)).set(as(AGENT3)).send({ body: 'Sending now', clientId: uuid() }).expect(201);
    a = await alerts();
    expect(a.map((x: any) => [x.to_volunteer, x.channel])).toEqual([[AGENT3, 'push'], [AGENT3, 'sms'], [ADMIN, 'push']]);
    expect(a[2].data).toMatchObject({ sender: 'Agent 003', text: 'Sending now', count: 1 });

    // Ward chat: an agent's message only raises badges; the ward coordinator's reaches everyone in the ward
    const ward = (await http.get(api('/channels/area')).set(as(WARD)).expect(200)).body.find((c: any) => c.kind === 'ward');
    await http.post(api(`/channels/${ward.id}/messages`)).set(as(AGENT4)).send({ body: 'Anyone have spare forms?', clientId: uuid() }).expect(201);
    expect((await alerts()).length).toBe(3);
    await http.post(api(`/channels/${ward.id}/messages`)).set(as(WARD)).send({ body: 'Check in by 8:30 please', clientId: uuid() }).expect(201);
    a = (await alerts()).filter((x: any) => x.data.channel_id === ward.id);
    expect(a.map((x: any) => x.to_volunteer)).toEqual(expect.arrayContaining([AGENT3, AGENT4]));
    expect(a.every((x: any) => x.channel === 'push' && x.to_volunteer !== WARD)).toBe(true);
    expect(a[0].data.where).toMatch(/ ward team$/);   // the notification says which group
    await ds.query(`delete from public.outbox where template in ('new_message', 'new_message_sms')`);
  });

  it('message ticks: sent, then delivered when their app loads their chats, then read when they open the chat', async () => {
    const { channelId } = (await http.post(api('/channels/direct')).set(as(ADMIN)).send({ otherId: AGENT4 }).expect(201)).body;
    await http.get(api(`/channels/${channelId}`)).set(as(AGENT4)).expect(200);   // start from "read up to now"
    await new Promise((r) => setTimeout(r, 20));
    const sent = (await http.post(api(`/channels/${channelId}/messages`)).set(as(ADMIN)).send({ body: 'Are you at the unit?', clientId: uuid() }).expect(201)).body;
    const ticks = async () => (await http.get(api(`/channels/${channelId}/receipts`)).set(as(ADMIN)).expect(200)).body;
    // the chat list shows the same ticks on my last message
    const listTick = async () => (await http.get(api('/channels')).set(as(ADMIN)).expect(200)).body.find((c: any) => c.id === channelId)?.last?.tick;
    let t = await ticks();
    expect(new Date(t.delivered_at) < new Date(sent.created_at)).toBe(true);    // ✓ only
    expect(await listTick()).toBe('sent');
    await http.get(api('/channels')).set(as(AGENT4)).expect(200);               // their app loads its chats
    await new Promise((r) => setTimeout(r, 100));
    t = await ticks();
    expect(new Date(t.delivered_at) >= new Date(sent.created_at)).toBe(true);   // ✓✓
    expect(new Date(t.read_at) < new Date(sent.created_at)).toBe(true);         // not blue yet
    expect(await listTick()).toBe('delivered');
    const opened = (await http.get(api(`/channels/${channelId}`)).set(as(AGENT4)).expect(200)).body;
    expect(Object.keys(opened.receipts).sort()).toEqual(['delivered_at', 'read_at']);   // they see the admin's side (direct chats have ticks)
    t = await ticks();
    expect(new Date(t.read_at) >= new Date(sent.created_at)).toBe(true);        // blue ✓✓
    expect(await listTick()).toBe('read');
    // their list has no ticks on my message (not theirs)
    expect((await http.get(api('/channels')).set(as(AGENT4)).expect(200)).body.find((c: any) => c.id === channelId).last.tick).toBeUndefined();
    // the chat's open screen also gets them with the messages; group chats have none (direct chats only)
    expect((await http.get(api(`/channels/${channelId}`)).set(as(ADMIN)).expect(200)).body.receipts.read_at).toBe(t.read_at);
    await ds.query(`delete from public.outbox where template in ('new_message', 'new_message_sms')`);
  });

  it('chats open at the first unread message and load older ones a page at a time', async () => {
    const { channelId } = (await http.post(api('/channels/direct')).set(as(ADMIN)).send({ otherId: AGENT4 }).expect(201)).body;
    await http.get(api(`/channels/${channelId}`)).set(as(AGENT4)).expect(200);   // read up to now
    // 60 old ones the agent has read, then 5 new
    await ds.query(`insert into public.messages (channel_id, sender_id, kind, body, client_id, created_at, tenant_id)
                    select $1, $2, 'text', 'old ' || g, gen_random_uuid(), now() - interval '2 hours' + g * interval '1 second', c.tenant_id
                      from generate_series(1, 60) g, public.channels c where c.id = $1`, [channelId, ADMIN]);
    await http.get(api(`/channels/${channelId}`)).set(as(AGENT4)).expect(200);
    await new Promise((r) => setTimeout(r, 20));
    const fresh: string[] = [];
    for (let i = 1; i <= 5; i++) fresh.push((await http.post(api(`/channels/${channelId}/messages`)).set(as(ADMIN)).send({ body: `new ${i}`, clientId: uuid() }).expect(201)).body.id);
    const open = (await http.get(api(`/channels/${channelId}`)).set(as(AGENT4)).expect(200)).body;
    expect(open.messages.length).toBe(40);                   // one page, not the whole chat
    expect(open.has_more).toBe(true);
    expect(open.first_unread).toBe(fresh[0]);                // opens at "5 unread messages"
    expect(open.unread).toBe(5);
    expect(open.messages.at(-1).body).toBe('new 5');         // oldest first, latest last
    // scrolling up: the page before, oldest first, until there's nothing more
    const p1 = (await http.get(api(`/channels/${channelId}/messages`)).query({ before: open.messages[0].id }).set(as(AGENT4)).expect(200)).body;
    expect(p1.has_more).toBe(false);                        // the rest of the chat (60 old ones and what was there before)
    expect(p1.messages.length).toBeGreaterThanOrEqual(25);
    expect(p1.messages.filter((m: any) => /^old /.test(m.body)).map((m: any) => m.body).slice(0, 2)).toEqual(['old 1', 'old 2']);
    expect(p1.messages.at(-1).created_at <= open.messages[0].created_at).toBe(true);
    // opened again: nothing unread now
    expect((await http.get(api(`/channels/${channelId}`)).set(as(AGENT4)).expect(200)).body.first_unread).toBeNull();
    // while open: only what came after the last one shown, and it's read at once
    const more = (await http.post(api(`/channels/${channelId}/messages`)).set(as(ADMIN)).send({ body: 'one more', clientId: uuid() }).expect(201)).body;
    const after = (await http.get(api(`/channels/${channelId}/messages`)).query({ after: fresh[4] }).set(as(AGENT4)).expect(200)).body;
    expect(after.messages.map((m: any) => m.id)).toEqual([more.id]);
    const t = (await http.get(api(`/channels/${channelId}/receipts`)).set(as(ADMIN)).expect(200)).body;
    expect(new Date(t.read_at) >= new Date(more.created_at)).toBe(true);
    // someone outside the chat gets nothing
    await http.get(api(`/channels/${channelId}/messages`)).query({ before: fresh[0] }).set(as(AGENT3)).expect(404);
    await ds.query(`delete from public.outbox where template in ('new_message', 'new_message_sms')`);
  });

  it('messages and calls: a direct chat carries the person, their call requests and calls; the room sees the call log', async () => {
    await http.post(api('/callbacks')).set(as(AGENT3)).send({ reason: 'unit' }).expect(201);
    const req = (await http.get(api('/callbacks/mine')).set(as(AGENT3)).expect(200)).body;
    // Room staff take it from Messages: start (whatever kind of call follows), then record the outcome
    await http.post(api(`/callbacks/${req.id}/start`)).set(as(ADMIN)).expect(204);
    await http.post(api(`/callbacks/${req.id}/start`)).set(as(AGENT4)).expect(403);
    await ds.query(`insert into public.calls (tenant_id, caller_id, callee_id, to_phone, route, status, duration_s, reason, callback_id)
                    values ($1, $2, $3, '+2348000000020', 'inapp', 'completed', 95, 'callback', $4)`, [T_A, ADMIN, AGENT3, req.id]);
    // The call opened the chat: the agent has it in their chats, with the call as its last line, before anyone writes
    const opened = (await http.get(api('/channels')).set(as(AGENT3)).expect(200)).body.find((c: any) => c.kind === 'direct' && c.label?.person !== undefined
      && [c.member_a, c.member_b].includes(ADMIN));
    expect(opened?.last).toMatchObject({ kind: 'call', body: '📞 Called you · 2 min' });
    const { channelId } = (await http.post(api('/channels/direct')).set(as(ADMIN)).send({ otherId: AGENT3 }).expect(201)).body;
    expect(channelId).toBe(opened.id);
    const d = (await http.get(api(`/channels/${channelId}`)).set(as(ADMIN)).expect(200)).body;
    expect(d.person).toMatchObject({ id: AGENT3, full_name: 'Agent 003', role: 'agent' });
    expect(d.requests[0]).toMatchObject({ id: req.id, reason: 'unit', status: 'calling', attempts: 1 });
    expect(d.calls[0]).toMatchObject({ caller_id: ADMIN, callee_id: AGENT3, status: 'completed', duration_s: 95, callee_name: 'Agent 003' });
    // Area and case chats have no person
    const ward = (await http.get(api('/channels/area')).set(as(WARD)).expect(200)).body.find((c: any) => c.kind === 'ward');
    expect((await http.get(api(`/channels/${ward.id}`)).set(as(WARD)).expect(200)).body).toMatchObject({ person: null, calls: [], requests: [] });

    const log = (await http.get(api('/calls/log')).set(as(ADMIN)).expect(200)).body;
    expect(log[0]).toMatchObject({ caller_name: expect.any(String), callee_name: 'Agent 003', status: 'completed' });
    await http.get(api('/calls/log')).set(as(AGENT3)).expect(403);

    await http.post(api(`/callbacks/${req.id}/complete`)).set(as(ADMIN)).send({ answered: true, outcome: 'Sorted' }).expect(204);
    await ds.query(`delete from public.calls where callback_id = $1`, [req.id]);
    await ds.query(`delete from public.outbox where template in ('new_message', 'new_message_sms', 'callback_request', 'callback_request_sms')`);
  });

  it('sheet review: confirming saves the ballot papers (items 3, 4, 5, 8) when given, and checks them', async () => {
    const pu = '19-28-02-002', v = 7;
    await ds.query(`insert into public.irev_sheet_results (election_id, pu_code, sheet_version, registered, accredited, rejected, total_valid, votes, ocr_status)
                    values ($1, $2, $3, 0, 0, 0, 0, '{}', 'needs_review')`, [LIVE, pu, v]);
    const base = { electionId: LIVE, pu, version: v, registered: 500, accredited: 300, rejected: 5, totalValid: 280, votes: { APC: 200, PDP: 80 } };
    // Issued 300 but used (2 + 5 + 280 = 287) + unused 20 = 307; and item 8 written as 290
    await http.post(api('/irev/sheets/confirm')).set(as(ADMIN)).send({ ...base, ballotsReceived: 300, unused: 20, spoiled: 2, used: 290 }).expect(204);
    let [r] = await ds.query(`select ballots_received, unused, spoiled, used, ocr_status, check_issues from public.irev_sheet_results where election_id = $1 and pu_code = $2 and sheet_version = $3`, [LIVE, pu, v]);
    expect(r).toMatchObject({ ballots_received: 300, unused: 20, spoiled: 2, used: 290, ocr_status: 'confirmed' });
    expect(r.check_issues.map((i: any) => i.code).sort()).toEqual(['ballots_unbalanced', 'used_mismatch']);
    // Without them (unreadable on the sheet): stored empty, no ballot checks
    await http.post(api('/irev/sheets/confirm')).set(as(ADMIN)).send(base).expect(204);
    [r] = await ds.query(`select ballots_received, used, check_issues from public.irev_sheet_results where election_id = $1 and pu_code = $2 and sheet_version = $3`, [LIVE, pu, v]);
    expect(r).toEqual({ ballots_received: null, used: null, check_issues: [] });
    await http.post(api('/irev/sheets/confirm')).set(as(ADMIN)).send({ ...base, unused: -1 }).expect(400);
    await ds.query(`delete from public.irev_sheet_results where election_id = $1 and pu_code = $2 and sheet_version = $3`, [LIVE, pu, v]);
  });

  it('the seat caps the hierarchy: a governor\'s cases move up only to the state room; an LGA chairman has no state chat', async () => {
    await ds.query(`update public.tenants set seat = 'governorship', seat_area = '19' where id = $1`, [T_A]);
    await ds.query(`select app.fold_room_desks($1)`, [T_A]); // its desk follows the seat, as a seat change does
    const [lvl] = await ds.query(`select app.seat_level($1) as level, (select kind from public.queues where id = app.top_queue($1, '19-28-02-003')) as top`, [T_A]);
    expect(lvl).toEqual({ level: 'state', top: 'state' });
    expect((await http.get(api('/settings')).set(as(ADMIN)).expect(200)).body.hierarchy).toMatchObject({ level: 'state', seat: 'governorship', topRoom: expect.any(String) });

    // A security case escalated by a supervisor goes to the state room, not the national room
    const id = (await http.post(api('/incidents')).set(as(AGENT3)).send({ pu: '19-28-02-003', category: 'thugs', clientId: uuid() }).expect(200)).body.case_id;
    await http.post(api(`/cases/${id}/escalate`)).set(as(SUP)).send({ text: 'Needs the state room' }).expect(204);
    let [c] = await ds.query(`select c.status, q.kind from public.cases c join public.queues q on q.id = c.queue_id where c.id = $1`, [id]);
    expect(c).toEqual({ status: 'escalated', kind: 'state' });
    // Already in the top room and out of time: it stays there and its supervisors are told (never national)
    await ds.query(`update public.cases set status = 'queued', due_at = now() - interval '1 minute' where id = $1`, [id]);
    await ds.query(`select app.tick_cases()`);
    [c] = await ds.query(`select c.status, q.kind, c.overdue_at is not null as flagged from public.cases c join public.queues q on q.id = c.queue_id where c.id = $1`, [id]);
    expect(c.kind).toBe('state');
    expect(c.flagged).toBe(true);
    // A report routed to "national" goes to the client's own room instead
    await ds.query(`update public.tenants set settings = jsonb_set(settings, '{rules}', '{"routing":{"thugs":{"queue":"national"}}}') where id = $1`, [T_A]);
    const [r] = await ds.query(`select kind from public.queues where id = app.route_queue($1, 'thugs', '19-28-02-003')`, [T_A]);
    expect(r.kind).toBe('state');
    await ds.query(`update public.tenants set settings = settings - 'rules' where id = $1`, [T_A]);

    // LGA chairman: team chats stop at the LGA
    await ds.query(`update public.tenants set seat = 'chairman', seat_area = '19-28' where id = $1`, [T_A]);
    await ds.query(`select app.fold_room_desks($1)`, [T_A]); // its desk follows the seat, as a seat change does
    const kinds = (await http.get(api('/channels/area')).set(as(AGENT3)).expect(200)).body.map((x: any) => x.kind).sort();
    expect(kinds).toEqual(['ward']);
    // the LGA coordinator leads the LGA team and is in no team above it
    expect((await http.get(api('/channels/area')).set(as(LGA)).expect(200)).body.map((x: any) => `${x.kind} ${x.lead}`)).toEqual(['lga true']);

    await ds.query(`update public.tenants set seat = null, seat_area = null where id = $1`, [T_A]);
    await ds.query(`select app.fold_room_desks($1)`, [T_A]); // its desk follows the seat, as a seat change does
    await ds.query(`update public.cases set status = 'closed', closed_at = now() where id = $1`, [id]);
    expect((await http.get(api('/channels/area')).set(as(AGENT3)).expect(200)).body.map((x: any) => x.kind).sort()).toEqual(['ward']);
  });
  it('team chats: two per person, the team I lead and the team I am in; coordinators above the ward make no short-coded chats', async () => {
    const lga = (await http.get(api('/channels/area')).set(as(LGA)).expect(200)).body;
    expect(lga.map((c: any) => `${c.kind} ${c.area_code} ${c.lead}`)).toEqual(['lga 19-28 true', 'state 19 false']);
    const ward = (await http.get(api('/channels/area')).set(as(WARD)).expect(200)).body;
    expect(ward.map((c: any) => `${c.kind} ${c.area_code} ${c.lead}`)).toEqual(['ward 19-28-02 true', 'lga 19-28 false']);
    // Who is in each: the LGA team is its coordinator and the ward coordinators, not the agents
    const lgaId = lga[0].id;
    const members = (await ds.query(`select v.full_name, v.role, v.level from app.team_members($1) t join public.volunteers v on v.id = t`, [lgaId]));
    expect(members.every((m: any) => m.role === 'coordinator' && ['lga', 'ward'].includes(m.level))).toBe(true);
    // Agents can't open a team above theirs; coordinators above can open the teams inside their area
    await http.get(api(`/channels/${lgaId}`)).set(as(AGENT3)).expect(404);
    await http.get(api(`/channels/${ward[0].id}`)).set(as(LGA)).expect(200);
    // A state coordinator (area "19") makes no "LGA 19" or "Ward 19"
    await ds.query(`update public.volunteers set level = 'state', area_code = '19' where id = $1`, [LGA]);
    try {
      expect((await http.get(api('/channels/area')).set(as(LGA)).expect(200)).body.map((c: any) => `${c.kind} ${c.area_code}`)).toEqual(['state 19']);
    } finally {
      await ds.query(`update public.volunteers set level = 'lga', area_code = '19-28' where id = $1`, [LGA]);
    }
    const agent = (await http.get(api('/channels/area')).set(as(AGENT3)).expect(200)).body;
    expect(agent.map((c: any) => `${c.kind} ${c.area_code} ${c.lead}`)).toEqual(['ward 19-28-02 false']);
    await expect(ds.query(`insert into public.channels (tenant_id, kind, area_code, name) values ($1, 'ward', '19-28', 'Ward 19-28')`, [T_A]))
      .rejects.toThrow(/channels_area_code_fits/);
  });
  it('team chats: the leader asks polls and gives the team a task; members answer and say how far they are', async () => {
    const chats = (await http.get(api('/channels/area')).set(as(WARD)).expect(200)).body;
    const ward = chats.find((c: any) => c.kind === 'ward').id, state = chats.find((c: any) => c.kind === 'lga').id;
    const poll = { question: 'Are your units open?', options: ['Yes', 'Not yet', 'No materials'] };

    // Only whoever leads the chat: not an agent, not a ward coordinator in their LGA's chat
    await http.post(api(`/channels/${ward}/polls`)).set(as(AGENT3)).send({ ...poll, clientId: uuid() }).expect(403);
    await http.post(api(`/channels/${state}/polls`)).set(as(WARD)).send({ ...poll, clientId: uuid() }).expect(403);
    await http.post(api(`/channels/${ward}/polls`)).set(as(WARD)).send({ question: 'Same?', options: ['Yes', 'yes'], clientId: uuid() }).expect(400);
    const clientId = uuid();
    const m = (await http.post(api(`/channels/${ward}/polls`)).set(as(WARD)).send({ ...poll, clientId }).expect(201)).body;
    expect(m).toMatchObject({ kind: 'poll', body: '📊 Are your units open?' });
    expect((await http.post(api(`/channels/${ward}/polls`)).set(as(WARD)).send({ ...poll, clientId }).expect(201)).body.id).toBe(m.id); // resent: once

    let view = (await http.get(api(`/channels/${ward}`)).set(as(AGENT3)).expect(200)).body;
    expect(view.lead).toBe(false);
    const pollId = view.polls[m.id].id;
    await http.post(api(`/channels/${ward}/polls/${pollId}/vote`)).set(as(AGENT3)).send({ choices: [1] }).expect(200);
    await http.post(api(`/channels/${ward}/polls/${pollId}/vote`)).set(as(AGENT4)).send({ choices: [0] }).expect(200);
    await http.post(api(`/channels/${ward}/polls/${pollId}/vote`)).set(as(AGENT3)).send({ choices: [0, 1] }).expect(400); // one answer only
    const card = (await http.post(api(`/channels/${ward}/polls/${pollId}/vote`)).set(as(AGENT3)).send({ choices: [0] }).expect(200)).body; // changed
    expect(card).toMatchObject({ counts: [2, 0, 0], voters: 2, mine: [0] });
    expect(card.answers).toBeUndefined(); // who answered what: the leader only
    view = (await http.get(api(`/channels/${ward}`)).set(as(WARD)).expect(200)).body;
    expect(view.lead).toBe(true);
    expect(view.polls[m.id].answers.map((a: any) => a.name).sort()).toEqual(['Agent 003', 'Agent 004']);
    await http.post(api(`/channels/${ward}/polls/${pollId}/close`)).set(as(AGENT3)).expect(403);
    await http.post(api(`/channels/${ward}/polls/${pollId}/close`)).set(as(WARD)).expect(200);
    await http.post(api(`/channels/${ward}/polls/${pollId}/vote`)).set(as(AGENT4)).send({ choices: [1] }).expect(400);
    await http.post(api(`/channels/${ward}/polls/${pollId}/vote`)).set(as('adminB')).send({ choices: [1] }).expect(404); // another client

    // A task for the whole ward: each agent gets their own, on their Tasks tab
    const tm = (await http.post(api(`/channels/${ward}/tasks`)).set(as(WARD)).send({ title: 'Send a photo of the queue', clientId: uuid() }).expect(201)).body;
    expect(tm.kind).toBe('task');
    const mine = (await http.get(api('/tasks/mine')).set(as(AGENT3)).expect(200)).body.find((t: any) => t.title === 'Send a photo of the queue');
    expect(mine).toMatchObject({ kind: 'group', task_type: 'simple', status: 'open' });
    view = (await http.get(api(`/channels/${ward}`)).set(as(AGENT3)).expect(200)).body;
    const total = view.tasks[tm.id].total;
    expect(total).toBeGreaterThanOrEqual(2);
    expect(view.tasks[tm.id]).toMatchObject({ done: 0, percent: 0, mine: { taskId: mine.id, status: 'open' } });
    expect(view.tasks[tm.id].people).toBeUndefined();

    await http.post(api(`/tasks/${mine.id}/progress`)).set(as(AGENT3)).send({ percent: 30 }).expect(400);
    await http.post(api(`/tasks/${mine.id}/progress`)).set(as(AGENT4)).send({ percent: 50 }).expect(404); // not theirs
    await http.post(api(`/tasks/${mine.id}/progress`)).set(as(AGENT3)).send({ percent: 50, note: 'Queue is long' }).expect(200);
    view = (await http.get(api(`/channels/${ward}`)).set(as(WARD)).expect(200)).body;
    expect(view.tasks[tm.id]).toMatchObject({ done: 0, started: 1, percent: Math.round(50 / total) });
    expect(view.tasks[tm.id].people.find((p: any) => p.name === 'Agent 003')).toMatchObject({ status: 'started', progress: 50, note: 'Queue is long' });
    const done = (await http.post(api(`/tasks/${mine.id}/progress`)).set(as(AGENT3)).send({ percent: 100 }).expect(200)).body;
    expect(done).toMatchObject({ status: 'done', progress: 100 });
    view = (await http.get(api(`/channels/${ward}`)).set(as(AGENT3)).expect(200)).body;
    expect(view.tasks[tm.id]).toMatchObject({ done: 1, percent: Math.round(100 / total), mine: { status: 'done', progress: 100 } });

    // Not in a case or direct chat
    const direct = (await http.post(api('/channels/direct')).set(as(WARD)).send({ otherId: AGENT3 }).expect(201)).body.channelId;
    await http.post(api(`/channels/${direct}/tasks`)).set(as(WARD)).send({ title: 'Something', clientId: uuid() }).expect(400);
    // The LGA coordinator leads the LGA chat: its tasks go to the ward coordinators
    const lgaChat = (await http.get(api('/channels/area')).set(as(LGA)).expect(200)).body.find((c: any) => c.kind === 'lga').id;
    const lm = (await http.post(api(`/channels/${lgaChat}/tasks`)).set(as(LGA)).send({ title: 'Confirm your agents are in place', clientId: uuid() }).expect(201)).body;
    const parts = (await http.get(api(`/channels/${lgaChat}`)).set(as(LGA)).expect(200)).body.tasks[lm.id].people.map((p: any) => p.name);
    const [{ names }] = await ds.query(`select array_agg(full_name order by full_name) as names from public.volunteers
      where tenant_id = $1 and role = 'coordinator' and level = 'ward' and area_code like '19-28%' and status = 'active'`, [T_A]);
    expect(parts.sort()).toEqual(names);
  });
  it('rooms by level: an LGA room answers first when it is signed in; the state sees it as local, takes it or gets it when sent up', async () => {
    const LGA_OP = 'd0000000-0000-4000-8000-000000000001', OTHER_LGA_OP = 'd0000000-0000-4000-8000-000000000002';
    await ds.query(`update public.tenants set seat = 'governorship', seat_area = '19', settings = jsonb_set(settings, '{rules}', '{"staffing":{"useShifts":false,"autoAssign":false}}') where id = $1`, [T_A]);
    await ds.query(`select app.fold_room_desks($1)`, [T_A]); // its desk follows the seat, as a seat change does
    await ds.query(`insert into public.volunteers (id, tenant_id, full_name, phone, role, level, area_code, status) values
      ($2, $1, 'LGA Room Op', '+2348000000801', 'operator', 'lga', '19-28', 'active'),
      ($3, $1, 'Other LGA Op', '+2348000000802', 'operator', 'lga', '19-29', 'active')`, [T_A, LGA_OP, OTHER_LGA_OP]);
    await ds.query(`insert into public.staff_status (volunteer_id, tenant_id, status) values ($2, $1, 'available'), ($3, $1, 'available')
      on conflict (volunteer_id) do update set status = 'available'`, [T_A, LGA_OP, OTHER_LGA_OP]);
    tok[LGA_OP] = await sessionFor(app, LGA_OP);
    tok[OTHER_LGA_OP] = await sessionFor(app, OTHER_LGA_OP);
    const report = async (category: string) => (await http.post(api('/incidents')).set(as(AGENT3)).send({ pu: '19-28-02-003', category, clientId: uuid() }).expect(200)).body.case_id;
    const scopeFor = async (who: string, id: string) => (await http.get(api('/cases')).set(as(who)).expect(200)).body.find((c: any) => c.id === id)?.scope ?? null;
    const level = async (id: string) => (await ds.query(`select room_level from public.cases where id = $1`, [id]))[0].room_level;
    const ids: string[] = [];
    // (start clean: earlier tests leave cases at this unit that new reports would join or reopen)
    await ds.query(`update public.cases set status = case when status = 'merged' then status else 'closed' end, closed_at = now() - interval '1 day',
      resolved_at = case when resolved_at is null then null else now() - interval '1 day' end where tenant_id = $1 and area_code = '19-28-02-003'`, [T_A]);
    try {
      // The LGA room is signed in: it answers first; the state sees it as being handled locally; other LGAs don't see it
      const a = await report('bvas_failure'); ids.push(a);
      expect(await level(a)).toBe('lga');
      expect(await scopeFor(LGA_OP, a)).toBe('ours');
      expect(await scopeFor(OP_HA, a)).toBe('local');
      expect(await scopeFor(OTHER_LGA_OP, a)).toBeNull();
      const waiting = async (who: string) => (await http.get(api('/queues/counts')).set(as(who)).expect(200)).body.reduce((n: number, q: any) => n + q.waiting, 0);
      expect(await waiting(LGA_OP)).toBeGreaterThanOrEqual(1);
      await http.post(api(`/cases/${a}/escalate`)).set(as(OTHER_LGA_OP)).send({ text: 'Not mine' }).expect(400);
      // Auto-assign picks someone in the LGA room first
      const [{ q }] = await ds.query(`select queue_id as q from public.cases where id = $1`, [a]);
      await ds.query(`update public.tenants set settings = jsonb_set(settings, '{rules}', '{"staffing":{"useShifts":false}}') where id = $1`, [T_A]);
      expect((await ds.query(`select app.pick_operator($1, '{}', '19-28-02-003', 'lga') as id`, [q]))[0].id).toBe(LGA_OP);
      await ds.query(`update public.tenants set settings = jsonb_set(settings, '{rules}', '{"staffing":{"useShifts":false,"autoAssign":false}}') where id = $1`, [T_A]);

      // Sent up by hand: the state's now; the LGA room still sees it, as sent up
      await http.post(api(`/cases/${a}/escalate`)).set(as(LGA_OP)).send({ text: 'Needs the state' }).expect(204);
      expect(await level(a)).toBe('state');
      expect(await scopeFor(LGA_OP, a)).toBe('up');
      expect(await scopeFor(OP_HA, a)).toBe('ours');

      // Out of time: up to the state by itself
      const b = await report('materials_late'); ids.push(b);
      expect(await level(b)).toBe('lga');
      await ds.query(`update public.cases set due_at = now() - interval '1 minute' where id = $1`, [b]);
      await ds.query(`select app.tick_cases()`);
      expect(await level(b)).toBe('state');

      // Taken by someone in the state room: theirs
      const c = await report('voters_turned_away'); ids.push(c);
      await ds.query(`select app.assign_case($1, $2, $2, 'Taking it')`, [c, OP_HA]);
      expect(await level(c)).toBe('state');

      // The LGA room signed out: new cases go straight to the state, no waiting
      await ds.query(`update public.staff_status set status = 'offline' where volunteer_id = $1`, [LGA_OP]);
      const d = await report('other'); ids.push(d);
      expect(await level(d)).toBe('state');
    } finally {
      // (closed long enough ago that the next tests' reports open new cases, not reopen these)
      await ds.query(`update public.cases set status = 'closed', closed_at = now() - interval '1 day', resolved_at = null where id = any($1)`, [ids]);
      await ds.query(`update public.staff_status set status = 'offline' where volunteer_id in ($1, $2)`, [LGA_OP, OTHER_LGA_OP]);
      await ds.query(`update public.volunteers set status = 'removed' where id in ($1, $2)`, [LGA_OP, OTHER_LGA_OP]);
      await ds.query(`update public.tenants set seat = null, seat_area = null, settings = settings - 'rules' where id = $1`, [T_A]);
      await ds.query(`select app.fold_room_desks($1)`, [T_A]); // its desk follows the seat, as a seat change does
    }
  });
  it('shifts and auto-assign are optional: without shifts a queue is everyone whose role fits; without auto-assign cases wait', async () => {
    const setStaffing = (v: object) => ds.query(`update public.tenants set settings = jsonb_set(settings, '{rules}', $2::jsonb) where id = $1`, [T_A, JSON.stringify({ staffing: v })]);
    await ds.query(`insert into public.staff_status (volunteer_id, tenant_id, status) values ($1, $3, 'available'), ($2, $3, 'available')
                    on conflict (volunteer_id) do update set status = 'available'`, [OP_EN, OP_HA, T_A]);
    await ds.query(`update public.shifts set ends_at = starts_at + interval '1 second' where tenant_id = $1 and now() between starts_at and ends_at`, [T_A]);

    // No shifts: an operator covering Kano gets a Kano case (both speak the reporter's English)
    await setStaffing({ useShifts: false, autoAssign: true });
    const a = (await http.post(api('/incidents')).set(as(AGENT4)).send({ pu: '19-28-02-004', category: 'bvas_failure', clientId: uuid() }).expect(200)).body.case_id;
    const [ca] = await ds.query(`select assigned_to, q.kind from public.cases c join public.queues q on q.id = c.queue_id where c.id = $1`, [a]);
    expect(ca.kind).toBe('national'); // the client's general desk
    expect([OP_EN, OP_HA]).toContain(ca.assigned_to);
    const staff = (await http.get(api('/people/room-staff')).set(as(SUP)).expect(200)).body;
    const en = staff.find((x: any) => x.id === OP_EN);
    expect(en.on_shift).toBe(false);
    expect(en.queues.length).toBeGreaterThan(0);          // the general desk and the helpdesk, by role

    // No auto-assign: the case waits; the operator takes it with Take next (no queue: across their own queues)
    await setStaffing({ useShifts: false, autoAssign: false });
    const b = (await http.post(api('/incidents')).set(as(AGENT3)).send({ pu: '19-28-02-003', category: 'voters_turned_away', clientId: uuid() }).expect(200)).body.case_id;
    const [cb] = await ds.query(`select assigned_to, status from public.cases where id = $1`, [b]);
    expect(cb).toEqual({ assigned_to: null, status: 'queued' });
    const [sec] = await ds.query(`select id from public.queues where tenant_id = $1 and kind = 'security'`, [T_A]);
    const other = await http.post(api('/cases/next')).set(as(OP_EN)).send({ queueId: sec.id });
    expect(other.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(other.body)).toContain('another team');
    expect((await http.post(api('/cases/next')).set(as(OP_EN)).send({}).expect(200)).body.caseId).toBe(b);

    await ds.query(`update public.tenants set settings = settings - 'rules' where id = $1`, [T_A]);
    await ds.query(`update public.shifts set ends_at = now() + interval '12 hours' where tenant_id = $1 and ends_at = starts_at + interval '1 second'`, [T_A]);
    await ds.query(`update public.cases set status = 'closed', closed_at = now() where id = any($1)`, [[a, b]]);
  });

  it('import list: every line is checked first, then new people are added as invited; people already here are left alone', async () => {
    const bad = 'full_name,phone,role,level,area_code\nAmina Bala,0803 999 0001,agent,pu,19-28-02-003\nNo Phone,,agent,pu,19-28-02-003\nGhost,08039990003,agent,pu,99-99-99-999';
    const r1 = (await http.post(api('/people/import')).set(as(ADMIN)).send({ csv: bad, dryRun: false }).expect(200)).body;
    expect(r1.added).toBe(0);
    expect(r1.problems).toEqual(expect.arrayContaining([expect.stringContaining('Line 3'), expect.stringContaining("99-99-99-999 doesn't exist")]));
    await http.post(api('/people/import')).set(as(SUP)).send({ csv: bad }).expect(403);

    const good = 'full_name,phone,role,level,area_code,languages\nAmina Bala,0803 999 0001,agent,pu,19-28-02-003,ha;en\nAgent 003 again,+2348000000020,agent,pu,19-28-02-003,';
    expect((await http.post(api('/people/import')).set(as(ADMIN)).send({ csv: good, dryRun: true }).expect(200)).body).toMatchObject({ valid: 2, already: 1, added: 0, problemCount: 0 });
    expect((await http.post(api('/people/import')).set(as(ADMIN)).send({ csv: good }).expect(200)).body).toMatchObject({ added: 1, already: 1 });
    const [p] = await ds.query(`select status, languages, agent_code is not null as coded from public.volunteers where tenant_id = $1 and phone = '+2348039990001'`, [T_A]);
    expect(p).toEqual({ status: 'invited', languages: ['ha', 'en'], coded: true });
    const list = (await http.get(api('/people')).set(as(ADMIN)).expect(200)).body;
    const agent = list.find((x: any) => x.phone === '+2348000000020');
    expect(agent.where).toMatchObject({ code: '19-28-02-003' });
    expect(agent).toHaveProperty('last_seen');
    expect(agent).not.toHaveProperty('user_id');
    await ds.query(`delete from public.volunteers where tenant_id = $1 and phone = '+2348039990001'`, [T_A]);
  });
  it('group call: rings everyone of the chosen roles in an area into one room; phones only after the caller asks, when set up', async () => {
    await http.patch(api('/settings/calls')).set(as(ADMIN)).send({ inapp: true }).expect(200);
    // Who: coordinators in the LGA (the ward coordinator, the deputy and the LGA coordinator); agents can't start one
    const pre = (await http.post(api('/calls/group/preview')).set(as(SUP)).send({ area: '19-28', roles: ['coordinator'] }).expect(200)).body;
    expect(pre.people.map((p: any) => p.role)).toEqual(expect.arrayContaining(['coordinator']));
    expect(pre.people.every((p: any) => p.role === 'coordinator' && p.area_code.startsWith('19-28'))).toBe(true);
    await http.post(api('/calls/group/preview')).set(as(AGENT3)).send({ area: '19-28', roles: ['coordinator'] }).expect(403);
    await http.post(api('/calls/group/preview')).set(as(WARD)).send({ area: '19-30', roles: ['agent'] }).expect(403);   // outside their ward

    const g = (await http.post(api('/calls/group')).set(as(SUP)).send({ area: '19-28-02', roles: ['agent'], title: 'Agents in the ward' }).expect(200)).body;
    expect(g).toMatchObject({ url: 'wss://livekit.test', canPhone: false });
    const legs = await ds.query(`select id, callee_id, status from public.calls where group_id = $1`, [g.groupId]);
    expect(legs.map((l: any) => l.callee_id).sort()).toEqual([AGENT3, AGENT4].sort());
    // The agent sees it as an incoming app call and answers into the group's room
    const leg3 = legs.find((l: any) => l.callee_id === AGENT3);
    expect((await http.get(api('/calls/app/incoming')).set(as(AGENT3)).expect(200)).body.map((c: any) => c.id)).toContain(leg3.id);
    const ans = (await http.post(api(`/calls/app/${leg3.id}/answer`)).set(as(AGENT3)).expect(200)).body;
    expect(ans.group).toBe(true);
    const payload = JSON.parse(Buffer.from(ans.token.split('.')[1], 'base64url').toString());
    expect(payload.video.room).toBe(`group-${g.groupId}`);

    const st = (await http.get(api(`/calls/group/${g.groupId}`)).set(as(SUP)).expect(200)).body;
    expect(st.people.find((p: any) => p.id === AGENT3).app).toBe('answered');
    expect(st.people.find((p: any) => p.id === AGENT4).app).toBe('ringing');
    // Phoning needs Africa's Talking voice and LiveKit SIP: not set up in tests, so it says so and rings nobody
    const ph = await http.post(api(`/calls/group/${g.groupId}/phone`)).set(as(SUP)).send({ people: [AGENT4] });
    expect(ph.status).toBe(503);
    expect(ph.body.message).toContain('LIVEKIT_SIP_DIAL');

    expect((await http.post(api(`/calls/group/${g.groupId}/end`)).set(as(SUP)).expect(200)).body.status).toBe('ended');
    const after = await ds.query(`select callee_id, status from public.calls where group_id = $1 order by callee_id`, [g.groupId]);
    expect(Object.fromEntries(after.map((a: any) => [a.callee_id, a.status]))).toEqual({ [AGENT3]: 'completed', [AGENT4]: 'no_answer' });
    await http.patch(api('/settings/calls')).set(as(ADMIN)).send({ inapp: false }).expect(200);
  });
  it('results by area: each sub-area with our sheets, IReV, matches and differences, down to the polling unit', async () => {
    const ng = (await http.get(api('/results/by-area')).query({ election: LIVE }).set(as(ADMIN)).expect(200)).body;
    const kano = ng.find((r: any) => r.code === '19');
    expect(kano).toMatchObject({ name: expect.any(String), units: expect.any(Number) });
    expect(kano.units).toBeGreaterThan(0);
    const lga = (await http.get(api('/results/by-area')).query({ election: LIVE, area: '19' }).set(as(ADMIN)).expect(200)).body;
    expect(lga.every((r: any) => /^19-\d{2}$/.test(r.code))).toBe(true);
    const units = (await http.get(api('/results/by-area')).query({ election: LIVE, area: '19-28-02' }).set(as(ADMIN)).expect(200)).body;
    expect(units.every((r: any) => /^19-28-02-\d{3}$/.test(r.code))).toBe(true);
    for (const r of units) expect(typeof r.our_votes).toBe('object');
    await http.get(api('/results/by-area')).query({ election: LIVE }).set(as(AGENT3)).expect(403);
  });
  it('agents check IReV: asked when the sheet is published; "matches" verifies the unit, "different" opens a legal case', async () => {
    const PU = '19-28-02-003';
    await ds.query(`delete from public.irev_unit_checks where pu_code = $1`, [PU]);
    await ds.query(`delete from public.outbox where template = 'irev_check'`);
    // The agent has sent a result
    await http.post(api('/results')).set(as(AGENT3)).send({ pu: PU, registered: 500, accredited: 300, rejected: 5, totalValid: 295,
      votes: { APC: 150, PDP: 145 }, clientId: uuid() }).expect(200);
    // INEC publishes the unit's sheet: the agent is asked
    await ds.query(`insert into public.irev_availability (election_id, pu_code, status, first_seen_at, irev_updated_at, sheet_url)
                    values ($1, $2, 'on_irev', now(), now(), 'https://example.org/s.pdf')
                    on conflict (election_id, pu_code) do update set status = 'on_irev', irev_updated_at = now(), sheet_url = excluded.sheet_url`, [LIVE, PU]);
    const [push] = await ds.query(`select to_volunteer, data from public.outbox where template = 'irev_check'`);
    expect(push).toMatchObject({ to_volunteer: AGENT3, data: { pu: PU } });
    let mine = (await http.get(api('/irev-checks/mine')).set(as(AGENT3)).expect(200)).body;
    expect(mine[0]).toMatchObject({ pu_code: PU, status: 'asked', mine: { total_valid: 295 } });
    // Their own unit's sheet is theirs to open; another unit's isn't
    const own = await http.post(api('/media/view-url')).set(as(AGENT3)).send({ kind: 'irev', electionId: LIVE, pu: PU });
    expect(own.status).toBe(200);
    expect(own.body.source).toBe('inec');
    await http.post(api('/media/view-url')).set(as(AGENT3)).send({ kind: 'irev', electionId: LIVE, pu: '19-28-02-004' }).expect(403);

    // It matches: verified for the client, nothing for the room to type
    await http.post(api(`/irev-checks/${mine[0].id}`)).set(as(AGENT4)).send({ matches: true }).expect((r) => expect(r.status).toBeGreaterThanOrEqual(400));
    expect((await http.post(api(`/irev-checks/${mine[0].id}`)).set(as(AGENT3)).send({ matches: true }).expect(200)).body.caseId).toBeNull();
    const [v] = await ds.query(`select status from public.verifications where tenant_id = $1 and election_id = $2 and pu_code = $3`, [T_A, LIVE, PU]);
    expect(v.status).toBe('verified');

    // INEC replaces the sheet: asked again; this time it's different, so the legal desk gets a case
    await ds.query(`update public.irev_availability set status = 'replaced', replaced_count = replaced_count + 1, irev_updated_at = now() + interval '1 minute' where election_id = $1 and pu_code = $2`, [LIVE, PU]);
    mine = (await http.get(api('/irev-checks/mine')).set(as(AGENT3)).expect(200)).body;
    expect(mine[0].status).toBe('asked');
    await http.post(api(`/irev-checks/${mine[0].id}`)).set(as(AGENT3)).send({ matches: false }).expect(400);
    const caseId = (await http.post(api(`/irev-checks/${mine[0].id}`)).set(as(AGENT3)).send({ matches: false, note: 'APC 150 on mine, 250 on IReV' }).expect(200)).body.caseId;
    const [c] = await ds.query(`select c.category, q.kind from public.cases c join public.queues q on q.id = c.queue_id where c.id = $1`, [caseId]);
    expect(c).toEqual({ category: 'irev_mismatch', kind: 'legal' });
    const d = (await http.get(api(`/cases/${caseId}`)).set(as(SUP)).expect(200)).body;
    expect(d.alerts[0].details).toMatchObject({ source: 'agent', note: 'APC 150 on mine, 250 on IReV' });

    // Asking Rumfa to look at IReV for my unit: this election has no IReV id yet
    expect((await http.post(api('/irev/check-mine')).set(as(AGENT3)).expect(200)).body).toMatchObject({ queued: false });
    await ds.query(`update public.cases set status = 'closed', closed_at = now() where id = $1`, [caseId]);
    await ds.query(`delete from public.irev_availability where election_id = $1 and pu_code = $2`, [LIVE, PU]);
  });
  it('sheet photo: read the moment it arrives; the agent hears matches, differs, unreadable or another unit; a retake replaces it', async () => {
    const pu = '19-28-02-004';
    const figs = { pu, registered: 400, accredited: 230, rejected: 3, totalValid: 220, votes: { APC: 120, PDP: 100 } };
    const sub = (await http.post(api('/results')).set(as(AGENT4)).send({ ...figs, clientId: uuid() }).expect(200)).body.submission_id;
    const sheet = (votes: Record<string, number>) => JSON.stringify({ registered: 400, accredited: 230, rejected: 3, totalValid: 220, votes });
    // what the worker does after reading: the reading goes in, then svc_sheet_read_done says what it found
    const read = async (figures: string, sheetPu: string, complete: boolean) => {
      const [x] = await ds.query(
        `insert into public.ocr_extractions (tenant_id, election_id, pu_code, source, submission_id, sheet_pu_code, figures, min_confidence, provider)
         values ($1, $2, $3, 'agent_photo', $4, $5, $6, 0.96, 'test') returning id`, [T_A, LIVE, pu, sub, sheetPu, figures]);
      return (await ds.query(`select public.svc_sheet_read_done($1, $2, $3) as s`, [sub, x.id, complete]))[0].s;
    };
    const row = async () => (await ds.query(`select sheet_photo_path, sheet_status, sheet_note from public.result_submissions where id = $1`, [sub]))[0];
    const lastPush = async () => (await ds.query(`select data from public.outbox where to_volunteer = $1 and template = 'sheet_read' order by id desc limit 1`, [AGENT4]))[0]?.data;
    const [{ start }] = await ds.query(`select coalesce(max(id), 0) as start from public.outbox`);
    try {
      // The photo follows the figures: "reading" at once, and queued for the reader
      await http.post(api('/results')).set(as(AGENT4)).send({ ...figs, photoPath: `${T_A}/ec8a/one.jpg`, clientId: uuid() }).expect(200);
      expect(await row()).toMatchObject({ sheet_photo_path: `${T_A}/ec8a/one.jpg`, sheet_status: 'reading' });
      expect(await ds.query(`select kind from public.sheet_reads where submission_id = $1`, [sub])).toEqual([{ kind: 'agent_photo' }]);
      expect((await http.get(api('/results/mine')).set(as(AGENT4)).expect(200)).body.sheet_status).toBe('reading');

      // Read: it matches what was typed
      expect(await read(sheet({ APC: 120, PDP: 100 }), pu, true)).toBe('matches');
      expect((await http.get(api('/results/mine')).set(as(AGENT4)).expect(200)).body).toMatchObject({
        sheet_status: 'matches', sheet_note: 'Sheet read: it matches the figures you sent.' });
      expect(await lastPush()).toMatchObject({ pu, status: 'matches' });

      // A retake replaces the first photo and is read again
      await ds.query(`delete from public.sheet_reads where submission_id = $1`, [sub]);
      await http.post(api('/results')).set(as(AGENT4)).send({ ...figs, photoPath: `${T_A}/ec8a/two.jpg`, clientId: uuid() }).expect(200);
      expect(await row()).toMatchObject({ sheet_photo_path: `${T_A}/ec8a/two.jpg`, sheet_status: 'reading' });
      expect((await ds.query(`select count(*)::int as n from public.sheet_reads where submission_id = $1`, [sub]))[0].n).toBe(1);

      // It differs: the agent is told which figures (one message: the general "check your result" is replaced)
      expect(await read(sheet({ APC: 102, PDP: 100 }), pu, true)).toBe('differs');
      expect((await row()).sheet_note).toContain('APC 120 → 102');
      expect(await lastPush()).toMatchObject({ status: 'differs', diff: ['votes.APC'] });
      expect((await ds.query(`select count(*)::int as n from public.outbox where to_volunteer = $1 and template = 'result_review' and id > $2`, [AGENT4, start]))[0].n).toBe(0);
      expect((await http.get(api('/results/mine')).set(as(AGENT4)).expect(200)).body.review).toMatchObject({ review: 'needed', diff: ['votes.APC'] });

      // Blurred or cut off: take it again
      expect(await read(sheet({ APC: 120 }), pu, false)).toBe('unreadable');
      expect((await row()).sheet_note).toContain('take it again');
      // Another unit's sheet: the agent is told, and the legal desk gets a case of its own kind
      expect(await read(sheet({ APC: 120, PDP: 100 }), '19-28-02-099', true)).toBe('wrong_unit');
      expect((await row()).sheet_note).toContain('19-28-02-099');
      const [c] = await ds.query(`select c.category, q.kind from public.cases c join public.queues q on q.id = c.queue_id
                                   where c.pu_code = $1 and c.category = 'wrong_unit_agent_sheet' and c.status <> 'closed'`, [pu]);
      expect(c).toEqual({ category: 'wrong_unit_agent_sheet', kind: 'legal' });

      // The reader gave up (service down): the photo is with the room
      await http.post(api('/results')).set(as(AGENT4)).send({ ...figs, photoPath: `${T_A}/ec8a/three.jpg`, clientId: uuid() }).expect(200);
      await ds.query(`select public.svc_sheet_read_gave_up($1)`, [sub]);
      expect((await row()).sheet_status).toBe('not_read');
      // SMS by default doesn't go for these; push failures fall back to SMS only for things the agent must act on
      const { smsWhenNoPush } = await import('../src/worker/notify/outbox');
      expect([smsWhenNoPush('sheet_read', { status: 'differs' }), smsWhenNoPush('sheet_read', { status: 'matches' }),
              smsWhenNoPush('irev_check', { outcome: 'matches' }), smsWhenNoPush('irev_check', {})]).toEqual([true, false, false, true]);
    } finally {
      await ds.query(`update public.cases set status = 'closed', closed_at = now() where pu_code = $1 and category = 'wrong_unit_agent_sheet'`, [pu]);
      await ds.query(`delete from public.sheet_reads where election_id = $1 and pu_code = $2`, [LIVE, pu]);
      await ds.query(`delete from public.outbox where to_volunteer = $1 and template in ('sheet_read', 'result_review', 'result_processed')`, [AGENT4]);
      await ds.query(`delete from public.ocr_extractions where election_id = $1 and pu_code = $2 and provider = 'test'`, [LIVE, pu]);
      await ds.query(`delete from public.final_result_history where election_id = $1 and pu_code = $2`, [LIVE, pu]);
      await ds.query(`delete from public.final_results where election_id = $1 and pu_code = $2`, [LIVE, pu]);
      await ds.query(`delete from public.verifications where election_id = $1 and pu_code = $2`, [LIVE, pu]);
      await ds.query(`delete from public.result_jobs where submission_id in (select id from public.result_submissions where election_id = $1 and pu_code = $2)`, [LIVE, pu]);
      await ds.query(`delete from public.result_submissions where election_id = $1 and pu_code = $2`, [LIVE, pu]);
    }
  });
  it('IReV on election day: the sheet is read first, then the agent hears "matches" (nothing to do) or what differs', async () => {
    const PU = '19-28-02-003';
    const [{ status: was }] = await ds.query(`select status from public.elections where id = $1`, [LIVE]);
    const irev = async (version: number, apc: number) => {
      await ds.query(`insert into public.irev_sheet_results (election_id, pu_code, sheet_version, registered, accredited, rejected, total_valid, votes, min_confidence, ocr_status)
                      values ($1, $2, $3, 500, 300, 5, 295, $4, 0.97, 'read')`, [LIVE, PU, version, JSON.stringify({ APC: apc, PDP: 295 - apc })]);
      await ds.query(`update public.irev_availability set ocr_status = 'read' where election_id = $1 and pu_code = $2`, [LIVE, PU]);
      await ds.query(`select public.svc_verify_unit($1, $2)`, [LIVE, PU]);
      await ds.query(`select public.svc_irev_read_done($1, $2)`, [LIVE, PU]);
    };
    const pushes = async () => (await ds.query(`select data from public.outbox where template = 'irev_check' and to_volunteer = $1 order by id`, [AGENT3])).map((r: any) => r.data);
    try {
      await ds.query(`update public.elections set status = 'live' where id = $1`, [LIVE]);
      await ds.query(`delete from public.irev_unit_checks where pu_code = $1`, [PU]);
      await ds.query(`delete from public.outbox where template = 'irev_check'`);
      await ds.query(`delete from public.irev_sheet_results where election_id = $1 and pu_code = $2`, [LIVE, PU]);
      await http.post(api('/results')).set(as(AGENT3)).send({ pu: PU, registered: 500, accredited: 300, rejected: 5, totalValid: 295,
        votes: { APC: 150, PDP: 145 }, clientId: uuid() }).expect(200);
      // INEC publishes the sheet: queued for reading, nobody asked yet
      await ds.query(`insert into public.irev_availability (election_id, pu_code, status, first_seen_at, irev_updated_at, sheet_url)
                      values ($1, $2, 'on_irev', now(), now(), 'https://example.org/s.pdf')
                      on conflict (election_id, pu_code) do update set status = 'on_irev', irev_updated_at = now(), sheet_url = excluded.sheet_url, ocr_status = 'not_read'`, [LIVE, PU]);
      expect(await ds.query(`select kind from public.sheet_reads where election_id = $1 and pu_code = $2 and kind = 'irev'`, [LIVE, PU])).toEqual([{ kind: 'irev' }]);
      expect(await pushes()).toEqual([]);

      // Read: it matches, so the agent is told and has nothing to answer
      await irev(1, 150);
      let mine = (await http.get(api('/irev-checks/mine')).set(as(AGENT3)).expect(200)).body;
      expect(mine[0]).toMatchObject({ pu_code: PU, status: 'matches', auto: true, irev: { total_valid: 295, votes: { APC: 150 } } });
      expect(await pushes()).toEqual([expect.objectContaining({ pu: PU, outcome: 'matches' })]);

      // INEC replaces it with different figures: read again, and the agent is asked with what differs
      await ds.query(`delete from public.sheet_reads where election_id = $1 and pu_code = $2 and kind = 'irev'`, [LIVE, PU]);
      await ds.query(`update public.irev_availability set status = 'replaced', replaced_count = replaced_count + 1, irev_updated_at = now() + interval '2 minutes',
                      ocr_status = 'not_read' where election_id = $1 and pu_code = $2`, [LIVE, PU]);
      expect((await ds.query(`select count(*)::int as n from public.sheet_reads where election_id = $1 and pu_code = $2 and kind = 'irev'`, [LIVE, PU]))[0].n).toBe(1);
      await irev(2, 250);
      mine = (await http.get(api('/irev-checks/mine')).set(as(AGENT3)).expect(200)).body;
      expect(mine[0]).toMatchObject({ status: 'asked', auto: false, diff: expect.arrayContaining(['votes.APC']) });
      expect((await pushes()).at(-1)).toMatchObject({ outcome: 'differs', replaced: true, changes: expect.stringContaining('APC 150 → 250') });
    } finally {
      await ds.query(`update public.elections set status = $2 where id = $1`, [LIVE, was]);
      await ds.query(`update public.cases set status = 'closed', closed_at = now() where pu_code = $1 and status <> 'closed'`, [PU]);
      await ds.query(`delete from public.sheet_reads where election_id = $1 and pu_code = $2`, [LIVE, PU]);
      await ds.query(`delete from public.irev_sheet_results where election_id = $1 and pu_code = $2`, [LIVE, PU]);
      await ds.query(`delete from public.irev_availability where election_id = $1 and pu_code = $2`, [LIVE, PU]);
      await ds.query(`delete from public.irev_unit_checks where pu_code = $1`, [PU]);
    }
  });
  it('announcements inbox: a state-wide announcement reaches every agent at their unit, with who sent it; seen by; no one else sees it', async () => {
    // A supervisor of Kano (19) to everyone in the state: an agent at a polling unit gets it (not only the state chat's members)
    const sent = (await http.post(api('/team/announce')).set(as(SUP)).send({ area: '19', audience: 'all', text: 'Polls close at 2:30 pm. Stay at your unit.' }).expect(200)).body;
    expect(sent.sent).toBeGreaterThanOrEqual(2);
    const mine = (await http.get(api('/announcements/inbox')).set(as(AGENT4)).expect(200)).body;
    const item = mine.items.find((x: any) => x.id === sent.id);
    expect(item).toMatchObject({ kind: 'text', body: 'Polls close at 2:30 pm. Stay at your unit.', sender: 'Supervisor Kano', sender_role: 'supervisor', seen_at: null });
    expect(mine.unread).toBeGreaterThanOrEqual(1);
    // The sender sees who it went to and who has seen it
    let stats = (await http.get(api('/announcements/sent')).set(as(SUP)).expect(200)).body.find((x: any) => x.id === sent.id);
    expect(stats).toMatchObject({ sent: sent.sent, seen: 0 });
    // The agent opens the inbox: seen
    expect((await http.post(api('/announcements/inbox/seen')).query({ ids: sent.id }).set(as(AGENT4)).expect(200)).body.unread).toBe(mine.unread - 1);
    stats = (await http.get(api('/announcements/sent')).set(as(SUP)).expect(200)).body.find((x: any) => x.id === sent.id);
    expect(stats.seen).toBe(1);
    const unseen = (await http.get(api(`/announcements/${sent.id}/unseen`)).set(as(SUP)).expect(200)).body;
    expect(unseen.some((p: any) => p.id === AGENT4)).toBe(false);
    expect(unseen.some((p: any) => p.id === AGENT3)).toBe(true);
    // Another client's people never see it; an agent can't see who has seen it
    expect((await http.get(api('/announcements/inbox')).set(as('adminB')).expect(200)).body.items.some((x: any) => x.id === sent.id)).toBe(false);
    await http.get(api(`/announcements/${sent.id}/unseen`)).set(as(AGENT3)).expect(404);
    await ds.query(`delete from public.outbox where template = 'announcement'`);
    await ds.query(`delete from public.announcements where id = $1`, [sent.id]);
  });

  it('one Announce for text and voice: agents only, a picked list, phone calls optional; one list of both', async () => {
    // Text to agents only, in the ward: no coordinator gets it
    const t = (await http.post(api('/team/announce')).set(as(SUP)).send({ area: '19-28-02', audience: 'all', roles: ['agent'], text: 'Agents: send turnout' }).expect(200)).body;
    const got = await ds.query(`select v.role from public.announcement_recipients r join public.volunteers v on v.id = r.volunteer_id where r.announcement_id = $1`, [t.id]);
    expect(got.length).toBeGreaterThan(0);
    expect(got.every((x: any) => x.role === 'agent')).toBe(true);
    // Voice to a picked list (one agent), phone calls off even if voice is set up
    const up = (await http.post(api('/media/upload-url')).set(as(SUP)).send({ kind: 'announcement', ext: 'wav' }).expect((r) => expect(r.status).toBeLessThan(300))).body;
    const pre = (await http.post(api('/announcements/voice/preview')).set(as(SUP)).send({ area: '19-28-02', roles: ['agent', 'coordinator', 'volunteer'], ids: [AGENT4] }).expect(200)).body;
    expect(pre.count).toBe(1);
    const voice = jest.spyOn(app.get(ProvidersService), 'atVoiceReady').mockReturnValue(true);
    const v = (await http.post(api('/announcements/voice')).set(as(SUP)).send({ area: '19-28-02', roles: ['agent', 'coordinator', 'volunteer'], ids: [AGENT4],
      audioPath: up.path, durationS: 5, title: 'Only you', call: false }).expect(200)).body;
    voice.mockRestore();
    expect(v).toMatchObject({ people: 1, canCall: false });
    expect(await ds.query(`select 1 from public.voice_announcement_calls where announcement_id = $1`, [v.id])).toEqual([]);
    expect((await http.get(api('/announcements/inbox')).set(as(AGENT4)).expect(200)).body.items.some((x: any) => x.body === 'Only you')).toBe(true);
    expect((await http.get(api('/announcements/inbox')).set(as(AGENT3)).expect(200)).body.items.some((x: any) => x.body === 'Only you')).toBe(false);
    // One list of both, newest first: the voice message knows its own id (to stop its calls)
    const list = (await http.get(api('/announcements/sent')).set(as(SUP)).expect(200)).body;
    expect(list.find((x: any) => x.body === 'Only you')).toMatchObject({ kind: 'voice', voice_id: v.id, sent: 1, seen: 0, copied: false, calls: null });
    expect(list.find((x: any) => x.id === t.id)).toMatchObject({ kind: 'text', copied: false });
    await ds.query(`delete from public.outbox where template = 'announcement'`);
    await ds.query(`delete from public.announcements where id = $1 or body = 'Only you'`, [t.id]);
  });

  it('voice messages: recorded once, every agent chosen gets a call that plays it; missed calls are tried again', async () => {
    const pre = (await http.post(api('/announcements/voice/preview')).set(as(SUP)).send({ area: '19-28-02', roles: ['agent'] }).expect(200)).body;
    expect(pre.count).toBe(2);
    await http.post(api('/announcements/voice/preview')).set(as(AGENT3)).send({ area: '19-28-02', roles: ['agent'] }).expect(403);
    await http.post(api('/announcements/voice')).set(as(SUP)).send({ area: '19-28-02', roles: ['agent'], audioPath: 'elsewhere/x.wav' }).expect(400);
    const up = (await http.post(api('/media/upload-url')).set(as(SUP)).send({ kind: 'announcement', ext: 'wav' }).expect((r) => expect(r.status).toBeLessThan(300))).body;
    // Without Africa's Talking voice: it arrives in the app only (each agent's announcements inbox), nothing left "sending"
    const inApp = (await http.post(api('/announcements/voice')).set(as(SUP)).send({ area: '19-28-02', roles: ['agent'], audioPath: up.path, durationS: 12, title: 'Check in now' }).expect(200)).body;
    expect(inApp).toMatchObject({ people: 2, canCall: false, inApp: true });
    expect(await ds.query(`select 1 from public.messages where media_path = $1`, [up.path])).toEqual([]);   // not in a chat group
    expect((await ds.query(`select status from public.voice_announcements where id = $1`, [inApp.id]))[0].status).toBe('done');
    expect(await ds.query(`select 1 from public.voice_announcement_calls where announcement_id = $1`, [inApp.id])).toEqual([]);
    // An agent in the ward plays it from their inbox
    const box = (await http.get(api('/announcements/inbox')).set(as(AGENT3)).expect(200)).body;
    const note = box.items.find((x: any) => x.body === 'Check in now');
    expect(note).toMatchObject({ kind: 'voice', duration_s: 12, sender: 'Supervisor Kano', seen_at: null });
    await http.post(api('/media/view-url')).set(as(AGENT3)).send({ kind: 'announcement', id: note.id }).expect((r) => expect(r.status).toBeLessThan(300));
    await ds.query(`delete from public.announcements where media_path = $1`, [up.path]);
    await ds.query(`delete from public.outbox where template = 'announcement'`);

    // With voice set up, everyone chosen also gets a phone call that plays it
    const voice = jest.spyOn(app.get(ProvidersService), 'atVoiceReady').mockReturnValue(true);
    const sent = (await http.post(api('/announcements/voice')).set(as(SUP)).send({ area: '19-28-02', roles: ['agent'], audioPath: up.path, durationS: 20, title: 'Stay at your unit' }).expect(200)).body;
    voice.mockRestore();
    expect(sent.people).toBe(2);
    const calls = await ds.query(`select id, volunteer_id, status from public.voice_announcement_calls where announcement_id = $1 order by volunteer_id`, [sent.id]);
    expect(calls.map((c: any) => c.status)).toEqual(['waiting', 'waiting']);

    // The worker rang the first; it's answered: the message plays, then the call ends and counts as heard
    await ds.query(`update public.voice_announcement_calls set status = 'calling', attempts = 1 where id = $1`, [calls[0].id]);
    const xml = await http.post(api(`/webhooks/at/voice?key=${KEY}`)).type('form').send({ sessionId: 'ATVid_ann1', isActive: '1', clientRequestId: `ann-${calls[0].id}` }).expect(200);
    expect(xml.text).toContain('<Play url=');
    expect(xml.text).toContain('A message from Supervisor Kano');
    await http.post(api(`/webhooks/at/voice?key=${KEY}`)).type('form').send({ sessionId: 'ATVid_ann1', isActive: '0', durationInSeconds: '25', status: 'Success' }).expect(200);
    // The second was out of network: not answered, to be tried again
    await ds.query(`update public.voice_announcement_calls set status = 'calling', attempts = 1, provider_session_id = 'ATVid_ann2' where id = $1`, [calls[1].id]);
    await http.post(api(`/webhooks/at/voice?key=${KEY}`)).type('form').send({ sessionId: 'ATVid_ann2', isActive: '0', durationInSeconds: '0', status: 'NotAnswered' }).expect(200);
    const d = (await http.get(api(`/announcements/voice/${sent.id}`)).set(as(SUP)).expect(200)).body;
    expect(Object.fromEntries(d.people.map((p: any) => [p.id, p.status]))).toEqual({ [calls[0].volunteer_id]: 'heard', [calls[1].volunteer_id]: 'no_answer' });
    // The room listens again from its list; an agent can't fetch it by the voice message's own id
    await http.post(api('/media/view-url')).set(as(SUP)).send({ kind: 'announcement', id: sent.id }).expect((r) => expect(r.status).toBeLessThan(300));
    await http.post(api('/media/view-url')).set(as(AGENT3)).send({ kind: 'announcement', id: sent.id }).expect(404);
    const listed = (await http.get(api('/announcements/voice')).set(as(SUP)).expect(200)).body[0];
    expect(listed.counts).toEqual({ heard: 1, no_answer: 1 });
    expect(listed).toMatchObject({ in_app: 2, seen: 0 });                    // in both agents' announcements, not opened yet
    // Cancelled: no more tries
    await http.post(api(`/announcements/voice/${sent.id}/cancel`)).set(as(SUP)).expect(200);
    const [after] = await ds.query(`select status from public.voice_announcement_calls where id = $1`, [calls[1].id]);
    expect(after.status).toBe('cancelled');
  });

  it('geotags: where a report was made pins its issue and task; reports from outside the LGA are flagged; photo EXIF kept', async () => {
    const clientId = uuid();
    const rep = (await http.post(api('/incidents')).set(as(AGENT4))
      .send({ pu: '19-28-02-004', category: 'violence', description: 'Thugs at the unit', clientId }).expect(200)).body;
    // Inside the LGA (its centre), then the same report again: the first one is kept
    const at = new Date().toISOString();
    await http.post(api('/geotags')).set(as(AGENT4)).send({ kind: 'incident', clientId, pu: '19-28-02-004', lat: 12, lng: 8.375, accuracy: 12, at }).expect(204);
    await http.post(api('/geotags')).set(as(AGENT4)).send({ kind: 'incident', clientId, lat: 6.5, lng: 3.3, at }).expect(204);
    const d = (await http.get(api(`/cases/${rep.case_id}`)).set(as(SUP)).expect(200)).body;
    expect(d.incidents.find((i: any) => i.client_id === clientId).geo).toMatchObject({ lat: 12, lng: 8.375, accuracy_m: 12, outside_lga: false });
    // A task on the case (here from the room) takes the coordinator to that spot
    const [t] = await ds.query(`insert into public.field_tasks (tenant_id, kind, title, assignee_id, case_id, pu_code) values ($1, 'room', 'Go and see', $2, $3, '19-28-02-004') returning id`,
      [T_A, WARD, rep.case_id]);
    expect((await http.get(api(`/tasks/${t.id}`)).set(as(WARD)).expect(200)).body.geo).toMatchObject({ lat: 12, lng: 8.375 });
    await ds.query(`delete from public.field_tasks where id = $1`, [t.id]);
    // A result sent from Lagos by an agent who works in this LGA: flagged for the room to check
    const far = uuid();
    await http.post(api('/geotags')).set(as(AGENT4)).send({ kind: 'result', clientId: far, lat: 6.5, lng: 3.3, accuracy: 20, at }).expect(204);
    const out = (await http.get(api('/geotags/outside')).set(as(SUP)).expect(200)).body;
    expect(out.find((g: any) => g.client_id === far)).toMatchObject({ kind: 'result', full_name: expect.any(String), lga_code: '19-28', pu_code: '19-28-02-004' });
    expect(out.some((g: any) => g.client_id === clientId)).toBe(false);
    await http.get(api('/geotags/outside')).set(as(AGENT4)).expect(403);
    await http.post(api('/geotags')).set(as(SUP)).send({ kind: 'result', clientId: uuid(), lat: 6.5, lng: 3.3, at }).expect(403);
    await http.post(api('/geotags')).set(as(AGENT4)).send({ kind: 'result', clientId: uuid(), lat: 95, lng: 3.3, at }).expect(400);
    // A photo's EXIF, only for this organisation's own files
    const path = `${T_A}/incident/19-28-02-004/x.jpg`;
    await http.post(api('/media/meta')).set(as(AGENT4)).send({ path, kind: 'incident', clientId, source: 'camera', takenAt: at, lat: 12.01, lng: 8.37,
      locationSource: 'exif', make: 'TECNO', model: 'KI5', width: 4000, height: 3000, exif: { Make: 'TECNO', ISO: 100 } }).expect(204);
    await http.post(api('/media/meta')).set(as(AGENT4)).send({ path: `${T_B}/incident/x.jpg`, kind: 'incident' }).expect(400);
    const [m] = await ds.query(`select make, model, location_source, exif from public.media_meta where path = $1`, [path]);
    expect(m).toEqual({ make: 'TECNO', model: 'KI5', location_source: 'exif', exif: { Make: 'TECNO', ISO: 100 } });
    await ds.query(`delete from public.field_geotags where client_id = any($1)`, [[clientId, far]]);
    await ds.query(`update public.cases set status = 'resolved', resolved_at = now() where id = $1`, [rep.case_id]);
  });

  it('tasks: the Finished tab keeps tasks finished in the last 7 days, however long ago they were made', async () => {
    const [t] = await ds.query(
      `insert into public.field_tasks (tenant_id, kind, title, assignee_id, status, created_at, done_at)
       values ($1, 'room', 'Old task finished today', $2, 'done', now() - interval '5 days', now()) returning id`, [T_A, WARD]);
    const all = (await http.get(api('/tasks/mine')).query({ all: 1 }).set(as(WARD)).expect(200)).body;
    expect(all.some((x: any) => x.id === t.id)).toBe(true);
    expect((await http.get(api('/tasks/mine')).set(as(WARD)).expect(200)).body.some((x: any) => x.id === t.id)).toBe(false);
    await ds.query(`delete from public.field_tasks where id = $1`, [t.id]);
  });

  it('unit locations: the agent pins it, a coordinator confirms or sets it; tasks get it for directions', async () => {
    const pu = '19-28-02-003';
    const [a4] = await ds.query(`select area_code from public.volunteers where id = $1`, [AGENT4]);
    await ds.query(`delete from public.unit_locations where pu_code = $1`, [pu]);
    const loc = async (who: string) => (await http.get(api(`/units/${pu}/location`)).set(as(who)).expect(200)).body;
    expect((await loc(AGENT3)).status).toMatch(/^(none|official)$/);
    // Only precise fixes, only their own unit
    await http.put(api(`/units/${pu}/location`)).set(as(AGENT3)).send({ lat: 12.0751, lng: 8.4917, accuracy: 120 }).expect(400);
    await http.put(api(`/units/${pu}/location`)).set(as(AGENT3)).send({ lat: 12.0751, lng: 8.4917 }).expect(400);
    if (a4.area_code !== pu) await http.put(api(`/units/${pu}/location`)).set(as(AGENT4)).send({ lat: 12.0751, lng: 8.4917, accuracy: 10 }).expect(403);
    let l = (await http.put(api(`/units/${pu}/location`)).set(as(AGENT3)).send({ lat: 12.0751, lng: 8.4917, accuracy: 12.4, landmark: '  Beside the central mosque ' }).expect(200)).body;
    expect(l).toMatchObject({ status: 'agent', lat: 12.0751, lng: 8.4917, accuracy_m: 12, landmark: 'Beside the central mosque', set_role: 'agent', confirmed_at: null });
    // The ward coordinator sees it on the unit, and confirms it; then the agent cannot move it
    expect((await http.get(api(`/team/unit/${pu}`)).set(as(WARD)).expect(200)).body.location).toMatchObject({ status: 'agent', landmark: 'Beside the central mosque' });
    await http.post(api(`/units/${pu}/location/confirm`)).set(as(AGENT3)).expect(403);
    l = (await http.post(api(`/units/${pu}/location/confirm`)).set(as(WARD)).expect(200)).body;
    expect(l).toMatchObject({ status: 'confirmed', lat: 12.0751 });
    expect(l.confirmed_by).toBeTruthy();
    await http.put(api(`/units/${pu}/location`)).set(as(AGENT3)).send({ lat: 12.08, lng: 8.5, accuracy: 10 }).expect(409);
    await http.put(api(`/units/${pu}/location`)).set(as(AGENT3)).send({ landmark: 'Elsewhere' }).expect(409);
    // A coordinator's own pin far from the agent's: kept, confirmed, and the gap shown
    await ds.query(`update public.unit_locations set confirmed_at = null, confirmed_by = null where pu_code = $1`, [pu]);
    l = (await http.put(api(`/units/${pu}/location`)).set(as(WARD)).send({ lat: 12.0851, lng: 8.4917, accuracy: 8 }).expect(200)).body;
    expect(l).toMatchObject({ status: 'confirmed', set_role: 'coordinator', landmark: 'Beside the central mosque' });
    expect(l.differs_m).toBeGreaterThan(1000);
    // Outside their area: refused
    await http.put(api('/units/20-01-01-001/location')).set(as(WARD)).send({ landmark: 'x' }).expect(403);
    // A task about the unit: where it is, how sure, the landmark, and its agent to call
    const t = (await http.post(api('/tasks')).set(as(WARD)).send({ to: AGENT3, type: 'go_there', title: 'Check the queue', pu }).expect(201)).body;
    const k = (await http.get(api(`/tasks/${t.id}`)).set(as(WARD)).expect(200)).body;
    expect(k).toMatchObject({ pu_loc: 'confirmed', pu_lat: 12.0851, pu_landmark: 'Beside the central mosque' });
    expect(k.pu_agent).toMatchObject({ id: AGENT3 });
    await ds.query(`delete from public.field_task_notes where task_id = $1`, [t.id]).catch(() => undefined);
    await ds.query(`delete from public.field_tasks where id = $1`, [t.id]);
    await ds.query(`delete from public.unit_locations where pu_code = $1`, [pu]);
  });

  it('task types: each has its own steps; calls are counted; the type can change; arrival is checked against the place', async () => {
    // The type a task starts as: by why it exists, and for reports by category (which the client can change)
    const def = async (kind: string, cat: string | null) => (await ds.query(`select app.default_task_type($1, $2, $3) as t`, [T_A, kind, cat]))[0].t;
    expect(await def('not_checked_in', null)).toBe('phone_call');
    expect(await def('team_report', 'violence')).toBe('go_there');
    expect(await def('team_report', 'vote_buying')).toBe('check_report');
    await ds.query(`update public.tenants set settings = jsonb_set(coalesce(settings, '{}'), '{rules}', coalesce(settings->'rules', '{}') || '{"routing": {"vote_buying": {"task": "go_there"}}}') where id = $1`, [T_A]);
    expect(await def('team_report', 'vote_buying')).toBe('go_there');
    await ds.query(`update public.tenants set settings = settings #- '{rules,routing,vote_buying}' where id = $1`, [T_A]);
    const rep = (await http.post(api('/incidents')).set(as(AGENT3))
      .send({ pu: '19-28-02-003', category: 'vote_buying', description: 'Money at the gate', clientId: uuid() }).expect(200)).body;
    // The room sends a phone task from the case
    await http.post(api(`/cases/${rep.case_id}/tasks`)).set(as(SUP)).send({ to: WARD, text: 'Call the agent', type: 'phone_call' }).expect(204);
    await http.post(api(`/cases/${rep.case_id}/tasks`)).set(as(SUP)).send({ to: WARD, text: 'x', type: 'fly_there' }).expect(400);
    const k = (await http.get(api('/tasks/mine')).set(as(WARD)).expect(200)).body.find((x: any) => x.case_id === rep.case_id && x.kind === 'room');
    expect(k).toMatchObject({ task_type: 'phone_call', status: 'open', tries: 0 });
    // The person doing it cannot change what they were asked to do
    await http.post(api(`/tasks/${k.id}/type`)).set(as(WARD)).send({ type: 'simple' }).expect(403);
    await http.post(api(`/tasks/${k.id}/type`)).set(as(WARD)).send({ type: 'go_there' }).expect(403);
    // Three calls, not answered: counted (the app then suggests going there)
    for (const result of ['no_answer', 'busy', 'off']) await http.post(api(`/tasks/${k.id}/tries`)).set(as(WARD)).send({ result }).expect(200);
    let t = (await http.get(api(`/tasks/${k.id}`)).set(as(WARD)).expect(200)).body;
    expect(t).toMatchObject({ status: 'started', tries: 3, missed: 3 });
    expect(t.started_at).not.toBeNull();
    await http.post(api(`/tasks/${k.id}/tries`)).set(as(AGENT3)).send({ result: 'answered' }).expect(404);
    // After unanswered calls they may turn it into a visit (only that): back to open, then arriving 0 m from the unit, then reported back with an outcome
    t = (await http.post(api(`/tasks/${k.id}/type`)).set(as(WARD)).send({ type: 'go_there' }).expect(200)).body;
    expect(t).toMatchObject({ task_type: 'go_there', status: 'open' });
    await ds.query(`update public.polling_units set lat = 12.01, lng = 8.38 where code = '19-28-02-003' and lat is null`);
    const [pu] = await ds.query(`select lat, lng from public.polling_units where code = '19-28-02-003'`);
    await http.post(api(`/tasks/${k.id}/status`)).set(as(WARD)).send({ status: 'on_way' }).expect(200);
    t = (await http.post(api(`/tasks/${k.id}/status`)).set(as(WARD)).send({ status: 'arrived', lat: Number(pu.lat), lng: Number(pu.lng) }).expect(200)).body;
    if (!t.geo) expect(t.arrived_distance_m).toBe(0);
    else expect(t.arrived_distance_m).toBeGreaterThanOrEqual(0);
    t = (await http.post(api(`/tasks/${k.id}/status`)).set(as(WARD)).send({ status: 'done', outcome: 'sorted', note: 'They left' }).expect(200)).body;
    expect(t).toMatchObject({ status: 'done', outcome: 'sorted' });
    expect(t.notes.map((n: any) => n.body)).toEqual(expect.arrayContaining(['Called, no answer', 'Changed to Go there', 'Reported back: Sorted. They left']));
    // The room sees it on the case
    const ev = await ds.query(`select body from public.case_events where case_id = $1 and body like 'Task:%'`, [rep.case_id]);
    expect(ev.length).toBeGreaterThanOrEqual(6);
    const onCase = (await http.get(api(`/tasks/case/${rep.case_id}`)).set(as(SUP)).expect(200)).body;
    expect(onCase.find((x: any) => x.id === k.id)).toMatchObject({ task_type: 'go_there', outcome: 'sorted', tries: 3, assignee: { id: WARD } });
    await http.get(api(`/tasks/case/${rep.case_id}`)).set(as(WARD)).expect(403);
    await ds.query(`delete from public.field_tasks where case_id = $1`, [rep.case_id]);
  });

  it('coordinator tasks: down the chain only (LGA → ward coordinators → agents); whoever gave it follows and can take it back', async () => {
    // Who each can task
    const lgaPeople = (await http.get(api('/tasks/people')).set(as(LGA)).expect(200)).body.map((p: any) => p.id);
    expect(lgaPeople).toContain(WARD);
    expect(lgaPeople).not.toContain(AGENT3);
    const wardPeople = (await http.get(api('/tasks/people')).set(as(WARD)).expect(200)).body.map((p: any) => p.id);
    expect(wardPeople).toEqual(expect.arrayContaining([AGENT3, AGENT4, P('12')]));
    expect(wardPeople).not.toContain(LGA);
    await http.get(api('/tasks/people')).set(as(AGENT3)).expect(403);
    // Not down the chain: refused
    await http.post(api('/tasks')).set(as(LGA)).send({ to: AGENT3, type: 'simple', title: 'Skip the ward' }).expect(403);
    await http.post(api('/tasks')).set(as(WARD)).send({ to: LGA, type: 'simple', title: 'Up the chain' }).expect(403);
    await http.post(api('/tasks')).set(as(AGENT3)).send({ to: AGENT4, type: 'simple', title: 'Agent to agent' }).expect(403);
    // LGA → ward coordinator; ward → agent
    const a = (await http.post(api('/tasks')).set(as(LGA)).send({ to: WARD, type: 'check_report', title: 'Check the queues at your units', priority: 'high' }).expect(201)).body;
    expect(a).toMatchObject({ kind: 'direct', task_type: 'check_report', priority: 'high', created_by_name: expect.any(String) });
    const b = (await http.post(api('/tasks')).set(as(WARD)).send({ to: AGENT3, type: 'simple', title: 'Send a photo of the queue', pu: '19-28-02-003' }).expect(201)).body;
    // The agent sees and finishes theirs; the ward coordinator follows it under Sent
    expect((await http.get(api('/tasks/mine')).set(as(AGENT3)).expect(200)).body.map((x: any) => x.id)).toContain(b.id);
    await http.post(api(`/tasks/${b.id}/status`)).set(as(AGENT3)).send({ status: 'done' }).expect(200);
    const sent = (await http.get(api('/tasks/sent')).set(as(WARD)).expect(200)).body;
    expect(sent.find((x: any) => x.id === b.id)).toMatchObject({ status: 'done', assignee: { id: AGENT3 } });
    await http.get(api(`/tasks/${b.id}`)).set(as(WARD)).expect(200);
    await http.get(api(`/tasks/${b.id}`)).set(as(AGENT4)).expect(404);
    // Only the person doing it moves it on; whoever gave it can take it back
    await http.post(api(`/tasks/${a.id}/status`)).set(as(LGA)).send({ status: 'started' }).expect(403);
    await http.post(api(`/tasks/${a.id}/cancel`)).set(as(WARD)).expect(403);
    const c = (await http.post(api(`/tasks/${a.id}/cancel`)).set(as(LGA)).expect(200)).body;
    expect(c.status).toBe('cleared');
    expect(c.cleared_reason).toMatch(/^Taken back by/);
    await ds.query(`delete from public.field_tasks where id = any($1)`, [[a.id, b.id]]);
  });

  it('authority contacts: by place (which places have which agencies), and deleted by whoever added them or the room', async () => {
    const add = (who: string, b: Record<string, unknown>) => http.post(api('/contacts')).set(as(who))
      .send({ agency: 'Police', title: 'DPO', phone: '08031112222', level: 'ward', areaCode: '19-28-02', ...b });
    const a = (await add(WARD, {}).expect(201)).body.id;
    const b = (await add(SUP, { agency: 'Media', title: 'Radio Kano desk', phone: '08031113333' }).expect(201)).body.id;
    const cov = (await http.get(api('/contacts/coverage')).query({ area: '19-28' }).set(as(SUP)).expect(200)).body;
    expect(cov.childLevel).toBe('ward');
    expect(cov.children.find((k: any) => k.code === '19-28-02').by_agency).toMatchObject({ Police: 1, Media: 1 });
    await http.get(api('/contacts/coverage')).query({ area: '37' }).set(as(WARD)).expect(403);
    // The whole country (the page's first view) and a state
    const ng = (await http.get(api('/contacts/coverage')).query({ area: 'NG' }).set(as(ADMIN)).expect(200)).body;
    expect(ng.childLevel).toBe('state');
    expect(ng.children.find((k: any) => k.code === '19').total).toBeGreaterThanOrEqual(2);
    expect((await http.get(api('/contacts/coverage')).query({ area: '19' }).set(as(SUP)).expect(200)).body.childLevel).toBe('lga');
    // The ward coordinator can delete their own, not the room's; the room can delete any of the organisation's
    await http.delete(api(`/contacts/${b}`)).set(as(WARD)).expect((r) => expect(r.status).toBeGreaterThanOrEqual(400));
    await http.delete(api(`/contacts/${a}`)).set(as(WARD)).expect(204);
    await http.delete(api(`/contacts/${b}`)).set(as(SUP)).expect(204);
    const left = (await http.get(api('/contacts')).query({ area: '19-28-02' }).set(as(SUP)).expect(200)).body;
    expect(left.some((k: any) => k.id === a || k.id === b)).toBe(false);
    expect((await ds.query(`select status from public.authority_contacts where id = $1`, [a]))[0].status).toBe('deleted');
  });

  it('signing out unlinks the phone from push notifications', async () => {
    await http.post(api('/me/device-tokens')).set(as(AGENT3)).send({ token: 'tok-e2e-1', platform: 'android' }).expect(204);
    await http.post(api('/me/device-tokens/remove')).set(as(AGENT4)).send({ token: 'tok-e2e-1' }).expect(204);   // not theirs: kept
    expect(await ds.query(`select volunteer_id from public.device_tokens where token = 'tok-e2e-1'`)).toEqual([{ volunteer_id: AGENT3 }]);
    await http.post(api('/me/device-tokens/remove')).set(as(AGENT3)).send({ token: 'tok-e2e-1' }).expect(204);
    expect(await ds.query(`select 1 from public.device_tokens where token = 'tok-e2e-1'`)).toEqual([]);

    // The installed web app (Web Push): one public key for Rumfa, made once and kept; a browser's subscription
    // (much longer than a phone token) is its "device"
    const k1 = (await http.get(api('/me/push-key')).set(as(AGENT3)).expect(200)).body.publicKey;
    expect(k1).toMatch(/^[A-Za-z0-9_-]{80,}$/);
    expect((await http.get(api('/me/push-key')).set(as(SUP)).expect(200)).body.publicKey).toBe(k1);
    const sub = JSON.stringify({ endpoint: 'https://push.example.test/' + 'x'.repeat(300), expirationTime: null,
      keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) } });
    await http.post(api('/me/device-tokens')).set(as(AGENT3)).send({ token: sub, platform: 'web' }).expect(204);
    expect(await ds.query(`select platform from public.device_tokens where token = $1`, [sub])).toEqual([{ platform: 'web' }]);
    await http.post(api('/me/device-tokens/remove')).set(as(AGENT3)).send({ token: sub }).expect(204);
  });

  it('search: cases, people and places from the top bar', async () => {
    const r = (await http.get(api('/search')).query({ q: 'Agent 00' }).set(as(SUP)).expect(200)).body;
    expect(r.people.map((p: any) => p.full_name)).toEqual(expect.arrayContaining(['Agent 003', 'Agent 004']));
    const p = (await http.get(api('/search')).query({ q: '19-28-02-003' }).set(as(SUP)).expect(200)).body;
    expect(p.places[0]).toMatchObject({ code: '19-28-02-003', level: 'pu' });
    await http.get(api('/search')).query({ q: 'Agent' }).set(as(AGENT3)).expect(403);
    expect((await http.get(api('/me/context')).set(as(SUP)).expect(200)).body.liveElection).toMatchObject({ name: expect.any(String) });
  });
  it('results: zones and senatorial districts; one unit compared; the full sheet photo asked for and sent', async () => {
    const zones = (await http.get(api('/results/by-area')).query({ election: LIVE, group: 'zone' }).set(as(ADMIN)).expect(200)).body;
    expect(zones.every((r: any) => /^Z-(NC|NE|NW|SE|SS|SW)$/.test(r.code))).toBe(true);
    const nw = zones.find((r: any) => r.code === 'Z-NW');
    expect(nw.name).toBe('North West');
    const nwStates = (await http.get(api('/results/by-area')).query({ election: LIVE, area: 'Z-NW' }).set(as(ADMIN)).expect(200)).body;
    expect(nwStates.map((r: any) => r.code)).toContain('19');
    expect(nwStates.reduce((n: number, r: any) => n + r.units, 0)).toBe(nw.units);
    await http.get(api('/results/by-area')).query({ election: LIVE, area: '19', group: 'senatorial' }).set(as(ADMIN)).expect(200);

    // One unit, both sides: our agent's sheet (sent from the app, so it has a client id)
    const PU = '19-28-02-003';
    await http.post(api('/results')).set(as(AGENT3)).send({ pu: PU, registered: 500, accredited: 300, rejected: 5, totalValid: 295,
      votes: { APC: 150, PDP: 145 }, photoPath: `${T_A}/ec8a/${PU}/light.jpg`, clientId: uuid() }).expect(200);
    const u = (await http.get(api('/results/unit')).query({ election: LIVE, pu: PU }).set(as(ADMIN)).expect(200)).body;
    expect(u.ours).toMatchObject({ total_valid: expect.any(Number), has_full: false });
    // The room asks for the full photo; the agent's app finds the request and sends it
    await http.post(api(`/results/${u.ours.id}/request-full-photo`)).set(as(SUP)).expect(204);
    await http.post(api(`/results/${u.ours.id}/request-full-photo`)).set(as(AGENT3)).expect(403);
    const asked = (await http.get(api('/results/full-photo-requests')).set(as(AGENT3)).expect(200)).body;
    {
      expect(asked.map((a: any) => a.id)).toContain(u.ours.id);
      const [push] = await ds.query(`select template from public.outbox where to_volunteer = $1 and template = 'full_photo_request'`, [AGENT3]);
      expect(push).toBeTruthy();
      await http.post(api(`/results/${u.ours.id}/full-photo`)).set(as(AGENT3)).send({ path: 'elsewhere/x.jpg' }).expect(400);
      await http.post(api(`/results/${u.ours.id}/full-photo`)).set(as(AGENT3)).send({ path: `${T_A}/ec8a/${PU}/full.jpg` }).expect(204);
      expect((await http.get(api('/results/unit')).query({ election: LIVE, pu: PU }).set(as(ADMIN)).expect(200)).body.ours.has_full).toBe(true);
      expect((await http.get(api('/results/full-photo-requests')).set(as(AGENT3)).expect(200)).body).toEqual([]);
    }
  });
  it('IReV from the dashboard: an LGA or ward at a time, once, never repeated within 10 minutes; automatic rechecks only around election day', async () => {
    const job = (b: object) => http.post(api('/irev/jobs')).set(as(ADMIN)).send({ electionId: LIVE, jobType: 'live', keep: 'link', ...b });
    await job({ areaLevel: 'national', areaCode: 'NG' }).expect(400);
    await job({ areaLevel: 'state', areaCode: '19' }).expect(400);
    const first = (await job({ areaLevel: 'ward', areaCode: '19-28-02', autoRecheck: true }).expect(201)).body;
    expect(first.auto_recheck).toBe(false);
    expect((await job({ areaLevel: 'ward', areaCode: '19-28-02' })).status).toBe(409);       // being checked
    expect((await job({ areaLevel: 'lga', areaCode: '19-28' })).status).toBe(409);           // covers that ward
    await ds.query(`update public.irev_fetch_jobs set status = 'done', created_at = now() - interval '5 minutes' where id = $1`, [first.id]);
    expect((await job({ areaLevel: 'ward', areaCode: '19-28-02' })).status).toBe(409);       // checked 5 minutes ago
    await ds.query(`update public.irev_fetch_jobs set created_at = now() - interval '11 minutes' where id = $1`, [first.id]);
    const again = (await job({ areaLevel: 'ward', areaCode: '19-28-02' }).expect(201)).body;
    await ds.query(`update public.irev_fetch_jobs set status = 'cancelled' where id = $1`, [again.id]);

    // An automatic recheck job waits until election day: the worker doesn't pick it up today
    const [{ election_date: was }] = await ds.query(`select election_date::text from public.elections where id = $1`, [LIVE]);
    await ds.query(`update public.elections set election_date = current_date + 30 where id = $1`, [LIVE]);
    const [auto] = await ds.query(`insert into public.irev_fetch_jobs (election_id, job_type, area_level, area_code, auto_recheck, keep, watcher)
                                   values ($1, 'live', 'ward', '19-28-02', true, 'link', true) returning id`, [LIVE]);
    const { setWorkerContext } = await import('../src/worker/context');
    const { Db } = await import('../src/database/db.service');
    const { StorageService } = await import('../src/common/storage.service');
    setWorkerContext({ db: app.get(Db), storage: app.get(StorageService) });
    const { claimJob } = await import('../src/worker/irev/jobs');
    const claimed = await claimJob();
    expect(claimed?.id).not.toBe(auto.id);
    await ds.query(`update public.irev_fetch_jobs set status = 'cancelled' where election_id = $1 and status in ('queued','running')`, [LIVE]);
    await ds.query(`update public.elections set election_date = $2 where id = $1`, [LIVE, was]);
  });
  it('results by SMS with no data network: one short text, merged with the app copy later (photo and full-photo request work)', async () => {
    const PU = '19-28-02-004';
    await ds.query(`delete from public.result_submissions where pu_code = $1`, [PU]);
    const votes = { APC: 120, PDP: 95, LP: 0, NNPP: 7, ADC: 0 };
    const sms = encodeResultSms({ puCode: PU, version: 1, agentCode: '7F4', registered: 500, accredited: 230, rejected: 3, totalValid: 222, votes });
    expect(sms).not.toContain('LP0');                 // zero parties left out
    expect(sms.length).toBeLessThanOrEqual(160);
    // The agent has no data: the phone's SMS app sends it
    await http.post(api(`/webhooks/at/sms?key=${KEY}`)).type('form').send({ from: '+2348000000021', text: sms, id: 'sms-offline-1' }).expect(200);
    const [r] = await ds.query(`select id, source, votes, client_id from public.result_submissions where pu_code = $1`, [PU]);
    expect(r.source).toBe('sms');
    expect(r.votes).toEqual(votes);                   // every ballot party, 0 where left out
    const [reply] = await ds.query(`select data from public.outbox where to_phone = '+2348000000021' and template = 'raw' order by id desc limit 1`);
    expect(reply.data.text).toContain(`Result for ${PU} received`);

    // Later, with data, the app sends its copy (same figures, its id and the photo): one result, not two
    const clientId = uuid();
    const app2 = (await http.post(api('/results')).set(as(AGENT4)).send({ pu: PU, registered: 500, accredited: 230, rejected: 3, totalValid: 222, votes,
      photoPath: `${T_A}/ec8a/${PU}/p.jpg`, clientId }).expect(200)).body;
    expect(app2).toMatchObject({ submission_id: r.id, duplicate: true });
    const [merged] = await ds.query(`select count(*) over () as n, client_id, sheet_photo_path from public.result_submissions where pu_code = $1`, [PU]);
    expect(merged).toMatchObject({ n: '1', client_id: clientId, sheet_photo_path: `${T_A}/ec8a/${PU}/p.jpg` });
    await http.post(api(`/results/${r.id}/request-full-photo`)).set(as(SUP)).expect(204);
    expect((await http.get(api('/results/full-photo-requests')).set(as(AGENT4)).expect(200)).body.map((x: any) => x.client_id)).toContain(clientId);

    // The same code from another line: not accepted, but the sender is told why
    await http.post(api(`/webhooks/at/sms?key=${KEY}`)).type('form').send({ from: '+2348099990000', text: sms, id: 'sms-offline-2' }).expect(200);
    const [other] = await ds.query(`select data from public.outbox where to_phone = '+2348099990000' and template = 'raw'`);
    expect(other.data.text).toContain('not the one registered');
    expect((await ds.query(`select count(*)::int as n from public.result_submissions where pu_code = $1`, [PU]))[0].n).toBe(1);
  });

  it('results: SMS first, app later: one result; a correction is a new version saying what changed; a late older SMS is not used', async () => {
    const PU = '19-28-02-004';
    await ds.query(`delete from public.result_submissions where pu_code = $1`, [PU]);
    const lastReply = async () => (await ds.query(`select data from public.outbox where to_phone = '+2348000000021' and template = 'raw' order by id desc limit 1`))[0]?.data.text;
    const v1 = { registered: 500, accredited: 230, rejected: 3, totalValid: 222, votes: { APC: 120, PDP: 95, NNPP: 7 } };
    const sms1 = encodeResultSms({ puCode: PU, version: 1, agentCode: '7F4', ...v1 });
    await http.post(api(`/webhooks/at/sms?key=${KEY}`)).type('form').send({ from: '+2348000000021', text: sms1, id: 'res-v1' }).expect(200);
    // The app's copy of the same sheet (version 1): merged
    expect((await http.post(api('/results')).set(as(AGENT4)).send({ pu: PU, ...v1, clientId: uuid(), version: 1 }).expect(200)).body.duplicate).toBe(true);
    // The agent corrects APC and the total (version 2): a new version, flagged with what changed
    const v2 = { ...v1, totalValid: 224, votes: { APC: 122, PDP: 95, NNPP: 7 } };
    const r2 = (await http.post(api('/results')).set(as(AGENT4)).send({ pu: PU, ...v2, clientId: uuid(), version: 2 }).expect(200)).body;
    expect(r2).toMatchObject({ version: 2, changed: true });
    const changed = r2.issues.find((i: any) => i.code === 'changed');
    expect(changed).toMatchObject({ from_version: 1, fields: ['totalValid', 'votes.APC'] });
    expect(changed.message).toContain('APC 120 → 122');
    expect(changed.message).toContain('Total valid 222 → 224');
    // The agent got "saved" at once; the worker then checks it, opens a case for the room and tells the agent
    expect((await http.get(api('/results/mine')).set(as(AGENT4)).expect(200)).body).toMatchObject({ version: 2, processed_at: null });
    expect((await ds.query(`select public.svc_process_result_jobs(100) as n`))[0].n).toBeGreaterThanOrEqual(1);
    const mine = (await http.get(api('/results/mine')).set(as(AGENT4)).expect(200)).body;
    expect(mine).toMatchObject({ version: 2, review_needed: true, outcome: expect.stringContaining('differs from what you sent before') });
    const [push] = await ds.query(`select data from public.outbox where to_volunteer = $1 and template = 'result_processed' order by id desc limit 1`, [AGENT4]);
    expect(push.data).toMatchObject({ pu: PU, version: 2, review: true });
    // The room gets a case for it (legal desk), saying what changed
    const [alert] = await ds.query(`select a.details, c.category from public.alerts a join public.cases c on c.id = a.case_id
      where a.rule = 'result_changed' and a.pu_code = $1`, [PU]);
    expect(alert).toMatchObject({ category: 'result_changed', details: { from_version: 1, to_version: 2 } });
    expect(alert.details.message).toContain('APC 120 → 122');
    // The SMS of version 1 arrives again, late (a network delay): not used, the agent is told
    await http.post(api(`/webhooks/at/sms?key=${KEY}`)).type('form').send({ from: '+2348000000021', text: sms1, id: 'res-v1-late' }).expect(200);
    const late = encodeResultSms({ puCode: PU, version: 1, agentCode: '7F4', ...v1, rejected: 4 }); // an older, different sheet
    await http.post(api(`/webhooks/at/sms?key=${KEY}`)).type('form').send({ from: '+2348000000021', text: late, id: 'res-v1-other' }).expect(200);
    expect(await lastReply()).toContain('not used: version 2 from your phone is already in');
    const rows = await ds.query(`select version, total_valid from public.result_submissions where pu_code = $1 order by version`, [PU]);
    expect(rows).toEqual([{ version: 1, total_valid: 222 }, { version: 2, total_valid: 224 }]);
    // Version 2 by SMS after the app's version 2: the same sheet, merged
    await http.post(api(`/webhooks/at/sms?key=${KEY}`)).type('form').send({ from: '+2348000000021',
      text: encodeResultSms({ puCode: PU, version: 2, agentCode: '7F4', ...v2 }), id: 'res-v2' }).expect(200);
    expect((await ds.query(`select count(*)::int n from public.result_submissions where pu_code = $1`, [PU]))[0].n).toBe(2);
  });

  it('live count by SMS: running totals when there is no data; the newest count wins, by SMS or by app; nothing counts twice', async () => {
    const PU = '19-28-02-004';
    await ds.query(`delete from public.live_counts where pu_code = $1`, [PU]);
    const reply = async () => (await ds.query(`select data from public.outbox where to_phone = '+2348000000021' and template = 'raw' order by id desc limit 1`))[0]?.data.text;
    const row = async () => (await ds.query(`select seq, counts, invalid, total, status, source from public.live_counts where pu_code = $1`, [PU]))[0];
    // The codec: parties at 0 left out, END when finished, the checksum catches an edited figure
    const sms = encodeLiveCountSms({ puCode: PU, seq: 57, counts: { APC: 83, PDP: 32, NNPP: 149, LP: 0 }, invalid: 4, done: false, agentCode: '7F4' });
    expect(sms).toMatch(/^L1 19-28-02-004 N57 APC83 PDP32 NNPP149 IV4 K7F4 C\d{2}$/);
    expect(decodeSms(sms)).toMatchObject({ kind: 'live_count', seq: 57, counts: { APC: 83, PDP: 32, NNPP: 149 }, invalid: 4, done: false });
    expect(() => decodeSms(sms.replace('APC83', 'APC88'))).toThrow('Checksum does not match');

    // No data at the unit: the totals come by SMS and show in the room
    await http.post(api(`/webhooks/at/sms?key=${KEY}`)).type('form').send({ from: '+2348000000021', text: sms, id: 'lc-57' }).expect(200);
    expect(await row()).toMatchObject({ seq: 57, total: 268, status: 'counting', source: 'sms' });
    expect(await reply()).toContain(`Live count for ${PU} received: 268 ballots`);
    // Data back: the app sends the same count (57) -> nothing changes; then its newer count (60) wins
    const same = (await http.post(api('/live-counts')).set(as(AGENT4)).send({ pu: PU, seq: 57, counts: { APC: 83, PDP: 32, NNPP: 149 }, invalid: 4 }).expect(200)).body;
    expect(same).toMatchObject({ seq: 57, stale: true });
    const newer = (await http.post(api('/live-counts')).set(as(AGENT4)).send({ pu: PU, seq: 60, counts: { APC: 85, PDP: 33, NNPP: 149 }, invalid: 4 }).expect(200)).body;
    expect(newer).toMatchObject({ seq: 60, everyMs: expect.any(Number) });
    expect(await row()).toMatchObject({ seq: 60, total: 271, source: 'app' });
    // An older SMS arriving late changes nothing (and no reply to pay for)
    const before = await reply();
    await http.post(api(`/webhooks/at/sms?key=${KEY}`)).type('form').send({ from: '+2348000000021',
      text: encodeLiveCountSms({ puCode: PU, seq: 58, counts: { APC: 84 }, invalid: 4, done: false, agentCode: '7F4' }), id: 'lc-58' }).expect(200);
    expect(await row()).toMatchObject({ seq: 60, total: 271 });
    expect(await reply()).toBe(before);
    // Finished with no data: END by SMS
    await http.post(api(`/webhooks/at/sms?key=${KEY}`)).type('form').send({ from: '+2348000000021',
      text: encodeLiveCountSms({ puCode: PU, seq: 75, counts: { APC: 90, PDP: 35, NNPP: 150 }, invalid: 5, done: true, agentCode: '7F4' }), id: 'lc-75' }).expect(200);
    expect(await row()).toMatchObject({ seq: 75, total: 280, status: 'done', source: 'sms' });
    expect(await reply()).toContain('280 ballots, finished');
    // Someone else's unit: refused
    await http.post(api(`/webhooks/at/sms?key=${KEY}`)).type('form').send({ from: '+2348000000021',
      text: encodeLiveCountSms({ puCode: '19-28-02-003', seq: 99, counts: { APC: 1 }, invalid: 0, done: false, agentCode: '7F4' }), id: 'lc-other' }).expect(200);
    expect(await reply()).toContain('could not be processed');
    await ds.query(`delete from public.live_counts where pu_code = $1`, [PU]);
  });

  // ---- Election-day load --------------------------------------------------------------------------------
  const setRuntime = async (v: object | null) => {
    if (v) await ds.query(`insert into public.platform_settings (key, value) values ('runtime', $1) on conflict (key) do update set value = excluded.value`, [JSON.stringify(v)]);
    else await ds.query(`delete from public.platform_settings where key = 'runtime'`);
    await loadRuntime((sql, p) => ds.query(sql, p));
  };

  it('busy: when the API is overloaded (or staff say "urgent only"), only urgent requests are served; the rest are told when to come back', async () => {
    await setRuntime({ urgentOnly: true, busyRetrySeconds: 25 });
    try {
      const r = await http.get(api('/cases')).set(as(SUP)).expect(503);
      expect(r.headers['retry-after']).toBe('25');
      expect(r.body).toMatchObject({ retryAfter: 25 });
      // Results, reports, live counts and sign-in still go through
      await http.post(api('/live-counts')).set(as(AGENT3)).send({ pu: '19-28-02-003', seq: 900001, counts: { APC: 1 }, invalid: 0 }).expect(200);
      await http.post(api('/incidents')).set(as(AGENT3)).send({ pu: '19-28-02-003', category: 'app_problem', clientId: uuid() }).expect(200);
      await http.get(api('/runtime')).set(as(AGENT3)).expect(200);
    } finally { await setRuntime(null); }
    await http.get(api('/cases')).set(as(SUP)).expect(200);
    await ds.query(`delete from public.live_counts where pu_code = '19-28-02-003' and seq = 900001`);
  });

  it('limits count per signed-in person, not per internet address (many phones share one)', async () => {
    await setRuntime({ personPerMinute: 60 });
    try {
      const codes: number[] = [];
      for (let i = 0; i < 61; i++) codes.push((await http.get(api('/runtime')).set(as(AGENT4))).status);
      expect(codes.filter((c) => c === 200)).toHaveLength(60);
      expect(codes.at(-1)).toBe(429);
      // Someone else on the same address is not affected
      await http.get(api('/runtime')).set(as(WARD)).expect(200);
    } finally { await setRuntime(null); }
  });

  it('switches: chat photos and app calls can be paused; the apps read the timings and switches', async () => {
    expect((await http.get(api('/runtime')).set(as(AGENT3)).expect(200)).body).toMatchObject({ liveCountEverySeconds: 2, chatMedia: true, appCalls: true });
    await setRuntime({ chatMedia: false, appCalls: false, liveCountEverySeconds: 15 });
    try {
      expect((await http.get(api('/runtime')).set(as(AGENT3)).expect(200)).body).toMatchObject({ liveCountEverySeconds: 15, chatMedia: false, appCalls: false });
      const ward = (await http.get(api('/channels/area')).set(as(WARD)).expect(200)).body.find((c: any) => c.kind === 'ward').id;
      await http.post(api(`/channels/${ward}/messages`)).set(as(WARD)).send({ kind: 'photo', mediaPath: `${T_A}/chat/x.jpg`, clientId: uuid() }).expect(503);
      await http.post(api(`/channels/${ward}/messages`)).set(as(WARD)).send({ body: 'Text still goes', clientId: uuid() }).expect(201);
      await http.post(api('/media/upload-url')).set(as(WARD)).send({ kind: 'chat', ext: 'jpg' }).expect(503);
      // Phones are told the new live count timing with their next send
      const r = (await http.post(api('/live-counts')).set(as(AGENT3)).send({ pu: '19-28-02-003', seq: 900002, counts: { APC: 1 }, invalid: 0 }).expect(200)).body;
      expect(r.everyMs).toBe(15000);
    } finally { await setRuntime(null); }
    await ds.query(`delete from public.live_counts where pu_code = '19-28-02-003' and seq = 900002`);
  });

  it('live count totals are kept per ward as counts arrive; area summaries add up wards', async () => {
    const PU = '19-28-01-002';
    await ds.query(`delete from public.live_counts where pu_code = $1`, [PU]);
    const agent = (await ds.query(`insert into public.volunteers (tenant_id, full_name, phone, role, level, area_code, agent_code, status)
      values ($1, 'Agent Burji 2', '+2348000000777', 'agent', 'pu', $2, 'B2W', 'active') returning id`, [T_A, PU]))[0].id;
    tok[agent] = await sessionFor(app, agent);
    const ward = async () => (await ds.query(`select units, done, invalid, ballots, votes from public.ward_live_totals where ward_code = '19-28-01'`))[0];
    const before = await ward() ?? { units: 0, done: 0, invalid: 0, ballots: 0, votes: {} };
    await http.post(api('/live-counts')).set(as(agent)).send({ pu: PU, seq: 1, counts: { APC: 10, PDP: 4 }, invalid: 1 }).expect(200);
    await http.post(api('/live-counts')).set(as(agent)).send({ pu: PU, seq: 2, counts: { APC: 12, PDP: 4 }, invalid: 1, done: true }).expect(200);
    const after = await ward();
    expect(after.units - before.units).toBe(1);
    expect(after.done - before.done).toBe(1);
    expect(after.ballots - before.ballots).toBe(17);
    expect((after.votes.APC ?? 0) - (before.votes.APC ?? 0)).toBe(12);
    // The LGA summary (from ward totals) agrees with adding every unit up
    const sum = (await http.get(api('/live-counts/summary')).query({ area: '19-28' }).set(as(SUP)).expect(200)).body;
    const [direct] = await ds.query(`select sum(total)::int as ballots, count(*)::int as units from public.live_counts where tenant_id = $1 and pu_code like '19-28-%'`, [T_A]);
    expect({ ballots: sum.ballots, units: sum.units }).toEqual(direct);
    await ds.query(`delete from public.live_counts where pu_code = $1`, [PU]);
    expect((await ward()).ballots).toBe(before.ballots);
    await ds.query(`update public.volunteers set status = 'removed' where id = $1`, [agent]);
  });

  it('the room fetches one changed case by id (instead of its whole list)', async () => {
    const id = (await http.post(api('/incidents')).set(as(AGENT3)).send({ pu: '19-28-02-003', category: 'voters_turned_away', clientId: uuid() }).expect(200)).body.case_id;
    const one = (await http.get(api('/cases')).query({ id }).set(as(SUP)).expect(200)).body;
    expect(one.map((c: any) => c.id)).toEqual([id]);
    expect(one[0]).toHaveProperty('scope');
    expect((await http.get(api('/cases')).query({ id }).set(as('adminB')).expect(200)).body).toEqual([]);   // another client
    await http.get(api('/cases')).query({ id: 'nope' }).set(as(SUP)).expect(400);
    await ds.query(`update public.cases set status = 'closed', closed_at = now() - interval '1 day' where id = $1`, [id]);
  });
});
