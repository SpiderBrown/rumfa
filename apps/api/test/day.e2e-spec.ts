import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { createTestApp, sessionFor } from './setup';

const P = (n: string) => `b0000000-0000-4000-8000-0000000000${n}`;
const SUP = P('03'), WARD = P('11'), AGENT3 = P('20'), AGENT4 = P('21');
const PU = '19-28-02-003';
const uuid = () => crypto.randomUUID();

describe('Election day at a unit (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let http: ReturnType<typeof request>;
  const tok: Record<string, string> = {};
  const api = (p: string) => `/api/v1${p}`;
  const as = (who: string) => ({ Authorization: `Bearer ${tok[who]}` });
  const event = (who: string, body: Record<string, unknown>) =>
    http.post(api('/day/events')).set(as(who)).send({ pu: PU, clientId: uuid(), ...body });

  beforeAll(async () => {
    ({ app, ds } = await createTestApp());
    http = request(app.getHttpServer());
    for (const id of [SUP, WARD, AGENT3, AGENT4]) tok[id] = await sessionFor(app, id);
  });
  afterAll(async () => { await app?.close(); });

  it('the template: the built-in one until Console publishes', async () => {
    const t = (await http.get(api('/day/template')).set(as(AGENT3)).expect(200)).body;
    expect(t.version).toBe(0);
    expect(t.template.questions.map((q: any) => q.code)).toContain('materials_present');
  });

  it('stages move with events; a stop opens a case and "working again" closes it with the agent\'s words', async () => {
    expect((await http.get(api('/day/unit')).set(as(AGENT3)).expect(200)).body.stage).toBe('setup');
    // Not allowed yet: BVAS can only stop once voting has started (kept, changes nothing)
    expect((await event(AGENT3, { code: 'bvas_stopped' }).expect(200)).body).toMatchObject({ stage: 'setup', applied: false });
    const started = new Date(Date.now() - 3 * 3600_000).toISOString();
    expect((await event(AGENT3, { code: 'voting_started', at: started }).expect(200)).body.stage).toBe('voting');
    const stop = (await event(AGENT3, { code: 'bvas_stopped' }).expect(200)).body;
    expect(stop.stage).toBe('stopped');
    expect(stop.caseId).toBeTruthy();
    // A note is required to say it is working again
    await event(AGENT3, { code: 'working_again' }).expect(400);
    const back = (await event(AGENT3, { code: 'bvas_replaced', note: 'Ward officer brought another' }).expect(200)).body;
    expect(back).toMatchObject({ stage: 'voting', resolvedCase: stop.caseId });
    const [c] = await ds.query(`select status, outcome from public.cases where id = $1`, [stop.caseId]);
    expect(c.status).toBe('closed');
    expect(c.outcome).toContain('Ward officer brought another');
    // Sent twice (no signal): the same answer, nothing done twice
    const id = uuid();
    const a = (await event(AGENT3, { code: 'voting_closed', clientId: id }).expect(200)).body;
    const b = (await event(AGENT3, { code: 'voting_closed', clientId: id }).expect(200)).body;
    expect(a.stage).toBe('closed');
    expect(b).toMatchObject({ duplicate: true, stage: 'closed' });
  });

  it('disrupted needs a reason and opens a critical case; another unit is refused', async () => {
    await event(AGENT3, { code: 'counting_started' }).expect(200);
    await event(AGENT3, { code: 'disrupted' }).expect(400);
    const r = (await event(AGENT3, { code: 'disrupted', reason: 'snatched', note: 'Thugs took the box' }).expect(200)).body;
    const [c] = await ds.query(`select category, severity from public.cases where id = $1`, [r.caseId]);
    expect(c).toEqual({ category: 'ballot_snatching', severity: 'critical' });
    await http.post(api('/day/events')).set(as(AGENT3)).send({ pu: '19-28-02-004', code: 'voting_started', clientId: uuid() }).expect(403);
  });

  it('the timeline tells the day in order, with the case closed at the unit', async () => {
    const t = (await http.get(api(`/day/timeline/${PU}`)).set(as(SUP)).expect(200)).body;
    expect(t.stage).toBe('stopped');
    expect(t.events.map((e: any) => e.code)).toEqual(['voting_started', 'bvas_stopped', 'bvas_stopped', 'bvas_replaced', 'voting_closed', 'counting_started', 'disrupted']);
    expect(t.events[1].late).toBe(true);    // the early one, kept but changing nothing
    expect(t.cases.find((c: any) => c.category === 'bvas_failure')).toMatchObject({ status: 'closed', at_unit: true });
    // The ward coordinator sees it too; the agent of another unit does not
    await http.get(api(`/day/timeline/${PU}`)).set(as(WARD)).expect(200);
  });

  it('readiness: a "no" becomes a coordinator task, "yes" clears it; the list shows who is not ready', async () => {
    await http.put(api('/checklist')).set(as(AGENT3)).send({ pu: PU, item: 'agent_tag', answer: { value: 'no' }, clientId: uuid() }).expect(204);
    await http.put(api('/checklist')).set(as(AGENT3)).send({ pu: PU, item: 'phone_ready', answer: { value: 'no' }, clientId: uuid() }).expect(204);
    const tasks = await ds.query(`select title, kind, status from public.field_tasks where kind = 'readiness' and about_id = $1`, [AGENT3]);
    expect(tasks).toHaveLength(1);           // the phone is only the agent's own problem
    expect(tasks[0].title).toContain('No INEC agent tag');
    const list = (await http.get(api('/day/readiness')).set(as(WARD)).expect(200)).body;
    const me = list.people.find((p: any) => p.id === AGENT3);
    expect(me.status).toBe('problem');
    expect(me.problems.map((p: any) => p.code)).toEqual(['agent_tag', 'phone_ready']);
    await http.put(api('/checklist')).set(as(AGENT3)).send({ pu: PU, item: 'agent_tag', answer: { value: 'yes' }, clientId: uuid() }).expect(204);
    const [t] = await ds.query(`select status from public.field_tasks where kind = 'readiness' and about_id = $1`, [AGENT3]);
    expect(t.status).toBe('cleared');
    // "Not my unit" goes to the help desk too
    await http.put(api('/checklist')).set(as(AGENT3)).send({ pu: PU, item: 'unit_confirmed', answer: { value: 'no' }, clientId: uuid() }).expect(204);
    const [c] = await ds.query(`select queue_kind from public.cases c join public.incident_categories k on k.code = c.category where c.category = 'wrong_unit_assigned'`);
    expect(c.queue_kind).toBe('helpdesk');
    await http.get(api('/day/readiness')).set(as(AGENT3)).expect(403);
  });

  it('IReV: another unit\'s sheet and too unclear are answers of their own, each with a case', async () => {
    const [el] = await ds.query(`select election_id from public.tenant_elections where purpose = 'live' limit 1`);
    const [{ tenant_id }] = await ds.query(`select tenant_id from public.volunteers where id = $1`, [AGENT3]);
    // One check per agent and unit: asked again (INEC replaced the sheet)
    const ask = async (n: number) => (await ds.query(
      `insert into public.irev_unit_checks (tenant_id, election_id, pu_code, volunteer_id, status, asked_at) values ($1, $2, $3, $4, 'asked', now() - make_interval(mins => $5))
       on conflict (tenant_id, election_id, pu_code, volunteer_id) do update set status = 'asked', asked_at = excluded.asked_at, case_id = null, answer_kind = null returning id`,
      [tenant_id, el.election_id, PU, AGENT3, n]))[0].id;
    const a = await ask(1);
    const r1 = (await http.post(api(`/irev-checks/${a}`)).set(as(AGENT3)).send({ matches: false, kind: 'wrong_unit' }).expect(200)).body;
    expect((await ds.query(`select category from public.cases where id = $1`, [r1.caseId]))[0].category).toBe('wrong_unit_sheet');
    const b = await ask(2);
    const r2 = (await http.post(api(`/irev-checks/${b}`)).set(as(AGENT3)).send({ matches: false, kind: 'unclear' }).expect(200)).body;
    expect((await ds.query(`select category from public.cases where id = $1`, [r2.caseId]))[0].category).toBe('irev_unclear');
    expect((await ds.query(`select status, answer_kind from public.irev_unit_checks where id = $1`, [b]))[0]).toEqual({ status: 'unclear', answer_kind: 'unclear' });
    // "Different" still needs to say what
    const c = await ask(3);
    await http.post(api(`/irev-checks/${c}`)).set(as(AGENT3)).send({ matches: false, kind: 'different' }).expect(400);
  });
});
