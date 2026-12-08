import { INestApplication } from '@nestjs/common';
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DataSource } from 'typeorm';
import { StorageService } from '../src/common/storage.service';
import { Db } from '../src/database/db.service';
import { setWorkerContext } from '../src/worker/context';
import { processUnit, type Job } from '../src/worker/irev/jobs';
import { processSheetReads } from '../src/worker/ocr/pipeline';
import * as claudeReader from '../src/worker/ocr/claude-reader';
import { processBatchRuns } from '../src/worker/ocr/batch';
import { drainOutbox, forgetSmsRules } from '../src/worker/notify/outbox';
import { processTopups } from '../src/worker/topups/send';
import { forgetProviderOrder, isNight, smsRoute, DEFAULT_NIGHT } from '../src/common/vendors';
import request from 'supertest';
import { createTestApp, sessionFor } from './setup';

const T_A = 'a1a1a1a1-0000-4000-8000-000000000001';
const LIVE = '2027a000-0000-4000-8000-000000000001';
const SAMPLES = resolve(__dirname, '../../../samples');
const realFetch = global.fetch;
const WEBHOOK_KEY = 'worker-e2e-webhook-key-long-enough-1234';
/** Set up providers for one test (keys in the environment, the Console order) */
async function useProviders(ds: DataSource, keys: Record<string, string>, order?: { sms: string[]; topups: string[]; smsNight?: object }) {
  for (const k of ['BULKSMSNIGERIA_TOKEN', 'BULKSMSNIGERIA_SENDER', 'AIRTIMENIGERIA_TOKEN', 'VTPASS_API_KEY', 'VTPASS_SECRET_KEY', 'AT_API_KEY', 'AT_SENDER_ID']) process.env[k] = keys[k] ?? '';
  await ds.query(`delete from public.platform_settings where key = 'providers'`);
  if (order) await ds.query(`insert into public.platform_settings (key, value) values ('providers', $1)`, [JSON.stringify(order)]);
  forgetProviderOrder();
}

describe('Worker jobs on the database (e2e, providers faked)', () => {
  let app: INestApplication;
  let ds: DataSource;

  beforeAll(async () => {
    process.env.STORAGE_DRIVER = 'local';
    process.env.STORAGE_DIR = `${process.env.TMPDIR ?? '/tmp'}/rumfa-e2e-worker-storage`;
    process.env.WEBHOOK_KEY = WEBHOOK_KEY;
    ({ app, ds } = await createTestApp());
    setWorkerContext({ db: app.get(Db), storage: app.get(StorageService) });
  });
  afterAll(async () => { global.fetch = realFetch; await app?.close(); });

  it('outbox: SMS goes out in the client\'s name and is marked sent; failures retry then stop', async () => {
    await ds.query(`insert into public.outbox (tenant_id, channel, to_phone, template, data) values ($1, 'sms', '+2348000000020', 'raw', '{"text":"hello"}')`, [T_A]);
    await ds.query(`insert into public.outbox (tenant_id, channel, to_phone, template, data) values ($1, 'sms', '+2348000000021', 'raw', '{"text":"boom"}')`, [T_A]);
    const sent: string[] = [];
    const senders = { push: async () => { throw new Error('no token'); }, whatsapp: async () => undefined,
      sms: async (to: string, text: string) => { if (text.includes('boom')) throw new Error('network down'); sent.push(`${to} ${text}`); } };
    expect(await drainOutbox(50, senders as any)).toBe(1);
    expect(sent).toEqual(['+2348000000020 ALAWA: hello']);
    const [bad] = await ds.query(`select status, attempts, last_error from public.outbox where data->>'text' = 'boom'`);
    expect(bad).toEqual({ status: 'queued', attempts: 1, last_error: 'network down' });
  });

  it('push to an installed web app: encrypted for that browser, signed with our key; a gone subscription is dropped', async () => {
    const [v] = await ds.query(`select id from public.volunteers where tenant_id = $1 and role = 'agent' limit 1`, [T_A]);
    await ds.query(`delete from public.device_tokens where volunteer_id = $1`, [v.id]);
    await ds.query(`update public.outbox set status = 'sent' where status = 'queued'`);
    // a browser: its own keys, and a push service address
    const ua = createECDH('prime256v1'); const uaPub = ua.generateKeys(); const auth = randomBytes(16);
    const sub = JSON.stringify({ endpoint: 'https://push.example.test/send/abc', keys: { p256dh: uaPub.toString('base64url'), auth: auth.toString('base64url') } });
    await ds.query(`insert into public.device_tokens (token, volunteer_id, platform) values ($1, $2, 'web')`, [sub, v.id]);
    const add = async () => (await ds.query(`insert into public.outbox (tenant_id, channel, to_volunteer, template, data) values ($1, 'push', $2, 'new_message', $3) returning id`,
      [T_A, v.id, JSON.stringify({ sender: 'Supervisor Kano', text: 'Security is on the way', channel_id: 'c1' })]))[0].id;
    const calls: { url: string; headers: Record<string, string>; body: Buffer }[] = [];
    let answer = 201;
    global.fetch = (async (url: any, init: any) => { calls.push({ url: String(url), headers: init.headers, body: Buffer.from(init.body) }); return new Response('', { status: answer }); }) as any;
    try {
      const first = await add();
      await drainOutbox();
      expect((await ds.query(`select status from public.outbox where id = $1`, [first]))[0].status).toBe('sent');
      const [c] = calls;
      expect(c.url).toBe('https://push.example.test/send/abc');
      expect(c.headers).toMatchObject({ 'Content-Encoding': 'aes128gcm', Urgency: 'high' });
      const { publicKey } = (await ds.query(`select value from public.platform_settings where key = 'web_push'`))[0].value;
      expect(c.headers.Authorization).toMatch(new RegExp(`^vapid t=[^,]+, k=${publicKey}$`));
      // the browser can read it
      const salt = c.body.subarray(0, 16), asPub = c.body.subarray(21, 21 + c.body[20]), ct = c.body.subarray(21 + c.body[20]);
      const ikm = Buffer.from(hkdfSync('sha256', ua.computeSecret(asPub), auth, Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub]), 32));
      const d = createDecipheriv('aes-128-gcm', Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16)),
        Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12)));
      d.setAuthTag(ct.subarray(ct.length - 16));
      const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
      expect(JSON.parse(plain.subarray(0, plain.length - 1).toString())).toMatchObject(
        { title: 'Supervisor Kano', body: 'Security is on the way', data: { template: 'new_message', channel_id: 'c1' } });
      // the browser unsubscribed: the push service says it's gone; we stop sending there, and with nothing left it's skipped
      answer = 410;
      const second = await add();
      await drainOutbox();
      expect(await ds.query(`select 1 from public.device_tokens where token = $1`, [sub])).toEqual([]);
      expect((await ds.query(`select status from public.outbox where id = $1`, [second]))[0].status).toBe('skipped');
    } finally {
      global.fetch = realFetch;
      await ds.query(`update public.outbox set status = 'sent' where status = 'queued'`);
    }
  });

  it('IReV: downloads a sheet, stores it, and flags the same photo used for another unit', async () => {
    const job: Job = { id: '00000000-0000-4000-8000-000000000000', tenant_id: T_A, election_id: LIVE, job_type: 'baseline',
      area_level: 'ward', area_code: '19-28-02', auto_recheck: false, interval_min: 10, status: 'running', counts: {} };
    const files: Record<string, string> = { 'https://cdn.test/003_thumb.jpg': 'ec8a_19-28-02-003_thumb.jpg', 'https://cdn.test/005_thumb.jpg': 'ec8a_19-28-02-005_thumb.jpg' };
    global.fetch = (async (url: any) => {
      const f = files[String(url)];
      if (!f) return new Response('no', { status: 404 });
      const r = new Response(readFileSync(resolve(SAMPLES, f)), { headers: { 'content-type': 'image/jpeg' } });
      Object.defineProperty(r, 'url', { value: String(url) });
      return r;
    }) as any;
    expect(await processUnit(job, { _id: 'u3', pu_code: '19/28/02/003', name: 'Unit 3', document: { _id: 'd3', url: 'https://cdn.test/003_thumb.jpg' } })).toBe('downloaded');
    expect(await processUnit(job, { _id: 'u5', pu_code: '19/28/02/005', name: 'Unit 5', document: { _id: 'd5', url: 'https://cdn.test/005_thumb.jpg' } })).toBe('downloaded');
    expect(await processUnit(job, { _id: 'u1', pu_code: '19/28/02/001', name: 'Unit 1', document: null })).toBe('not_on_irev');
    // Seen again with the same document: no new download
    expect(await processUnit(job, { _id: 'u3', pu_code: '19/28/02/003', name: 'Unit 3', document: { _id: 'd3', url: 'https://cdn.test/003_thumb.jpg' } })).toBe('downloaded');

    const av = await ds.query(`select pu_code, status, storage_path, seen_doc_ids from public.irev_availability where election_id = $1 order by pu_code`, [LIVE]);
    expect(av.map((r: any) => [r.pu_code, r.status])).toEqual([['19-28-02-001', 'not_on_irev'], ['19-28-02-003', 'downloaded'], ['19-28-02-005', 'downloaded']]);
    expect(av[1].seen_doc_ids).toEqual(['d3']);
    const stored = await app.get(StorageService).get('irev', av[1].storage_path);
    expect(stored.bytes.length).toBeGreaterThan(1000);
    const [alert] = await ds.query(`select rule, details from public.alerts where tenant_id = $1 and pu_code = '19-28-02-005'`, [T_A]);
    expect(alert).toMatchObject({ rule: 'duplicate_sheet', details: { same_as: ['19-28-02-003'] } });
  });

  it('IReV links only: saves INEC\'s link instead of the file, reads it from the link, shows it through the API', async () => {
    const job: Job = { id: '00000000-0000-4000-8000-000000000000', tenant_id: T_A, election_id: LIVE, job_type: 'baseline',
      area_level: 'ward', area_code: '19-28-02', auto_recheck: false, interval_min: 10, status: 'running', counts: {}, keep: 'link' };
    let fetched = 0;
    global.fetch = (async (url: any) => {
      if (!String(url).startsWith('https://cdn.test/004')) return new Response('no', { status: 404 });
      fetched++;
      const r = new Response(readFileSync(resolve(SAMPLES, 'ec8a_19-28-02-003_thumb.jpg')), { headers: { 'content-type': 'image/jpeg' } });
      Object.defineProperty(r, 'url', { value: String(url) });
      return r;
    }) as any;
    const doc = (id: string, url: string) => ({ _id: 'u4', pu_code: '19/28/02/004', name: 'Unit 4', document: { _id: id, url } });
    expect(await processUnit(job, doc('d4', 'https://cdn.test/004_thumb.jpg'))).toBe('linked');
    expect(fetched).toBe(0);                                                    // nothing downloaded
    expect(await processUnit(job, doc('d4', 'https://cdn.test/004_thumb.jpg'))).toBe('linked');
    let [av] = await ds.query(`select status, storage_path, sheet_url, seen_doc_ids from public.irev_availability where election_id = $1 and pu_code = '19-28-02-004'`, [LIVE]);
    expect(av).toEqual({ status: 'on_irev', storage_path: null, sheet_url: 'https://cdn.test/004_thumb.jpg', seen_doc_ids: ['d4'] });
    // INEC replaces the sheet: the new link is kept and the unit marked replaced
    expect(await processUnit(job, doc('d4b', 'https://cdn.test/004b_thumb.jpg'))).toBe('replaced');
    [av] = await ds.query(`select status, storage_path, sheet_url, replaced_count from public.irev_availability where election_id = $1 and pu_code = '19-28-02-004'`, [LIVE]);
    expect(av).toEqual({ status: 'replaced', storage_path: null, sheet_url: 'https://cdn.test/004b_thumb.jpg', replaced_count: 1 });

    // Figures are read by streaming the sheet from the link; still nothing stored
    const { ocrIrevSheet } = await import('../src/worker/ocr/pipeline');
    expect(['read', 'needs_review']).toContain(await ocrIrevSheet(LIVE, '19-28-02-004'));
    expect(fetched).toBe(1);
    expect((await ds.query(`select storage_path from public.irev_availability where election_id = $1 and pu_code = '19-28-02-004'`, [LIVE]))[0].storage_path).toBeNull();

    // Review shows it through the API: a signed link that passes the sheet through from INEC
    const http = request(app.getHttpServer());
    const tok = await sessionFor(app, 'b0000000-0000-4000-8000-000000000001');
    const v = (await http.post('/api/v1/media/view-url').set({ Authorization: `Bearer ${tok}` }).send({ kind: 'irev', electionId: LIVE, pu: '19-28-02-004' }).expect(200)).body;
    expect(v.source).toBe('inec');
    const path = new URL(v.url).pathname + new URL(v.url).search;
    const img = await http.get(path).expect(200);
    expect(img.headers['content-type']).toContain('image/jpeg');
    expect(img.body.length).toBeGreaterThan(1000);
    await http.get(path.replace(/sig=[^&]+/, 'sig=forged')).expect(404);

    for (const t of ['irev_sheet_results', 'ocr_extractions', 'irev_check_log', 'irev_availability']) {
      await ds.query(`delete from public.${t} where election_id = $1 and pu_code = '19-28-02-004'`, [LIVE]);
    }
  });

  it('sheet reading queue: with no reader set up, photos go quietly to the room and IReV agents are asked at once', async () => {
    const PU = '19-28-02-003', AGENT3 = 'b0000000-0000-4000-8000-000000000020';
    const [sub] = await ds.query(
      `insert into public.result_submissions (tenant_id, election_id, volunteer_id, pu_code, version, source, registered, accredited, rejected, total_valid, votes, sheet_photo_path)
       values ($1, $2, $3, $4, 99, 'app', 500, 300, 5, 295, '{"APC":150,"PDP":145}', $5) returning id, sheet_status`, [T_A, LIVE, AGENT3, PU, `${T_A}/ec8a/q.jpg`]);
    try {
      expect(sub.sheet_status).toBe('reading');
      await ds.query(`insert into public.sheet_reads (kind, election_id, pu_code) values ('irev', $1, $2) on conflict do nothing`, [LIVE, PU]);
      await ds.query(`insert into public.irev_availability (election_id, pu_code, status, first_seen_at) values ($1, $2, 'on_irev', now())
                      on conflict (election_id, pu_code) do nothing`, [LIVE, PU]);
      await ds.query(`delete from public.outbox where template = 'irev_check'`);
      // OCR_PROVIDER is manual in tests: nothing is read
      expect(await processSheetReads(10)).toBeGreaterThanOrEqual(2);
      expect((await ds.query(`select sheet_status from public.result_submissions where id = $1`, [sub.id]))[0].sheet_status).toBeNull();
      expect(await ds.query(`select id from public.sheet_reads where election_id = $1 and pu_code = $2`, [LIVE, PU])).toEqual([]);
      const [push] = await ds.query(`select data from public.outbox where template = 'irev_check' and to_volunteer = $1`, [AGENT3]);
      expect(push.data).toMatchObject({ pu: PU });
      expect(push.data.outcome ?? null).toBeNull();
    } finally {
      await ds.query(`delete from public.outbox where template = 'irev_check'`);
      await ds.query(`delete from public.irev_unit_checks where pu_code = $1`, [PU]);
      await ds.query(`delete from public.irev_availability where election_id = $1 and pu_code = $2`, [LIVE, PU]);
      await ds.query(`delete from public.sheet_reads where election_id = $1 and pu_code = $2`, [LIVE, PU]);
      await ds.query(`delete from public.result_submissions where id = $1`, [sub.id]);
    }
  });

  it('bulk read at half price: sheets sent in one batch, answers checked, compared with confirmed figures, saved for a past election', async () => {
    const W = '19-28-02', A = `${W}-002`, B = `${W}-006`, NONE = `${W}-001`;
    const sheet = (pu: string, totalValid: number) => ({
      pu_code: pu, serial_no: null, total_valid_words: null, doubtful: [],
      summary: { registered: 500, accredited: 300, ballots_received: null, unused: null, spoiled: null, rejected: 5, total_valid: totalValid, used: null },
      parties: [{ party: 'APC', figure: 150, words: null, blank: false }, { party: 'PDP', figure: 145, words: null, blank: false },
        { party: 'LP', figure: null, words: null, blank: true }, { party: 'NNPP', figure: null, words: null, blank: true }, { party: 'ADC', figure: null, words: null, blank: true }],
    });
    const msg = (s: object) => ({ model: 'claude-sonnet-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(s) }],
      usage: { input_tokens: 3800, output_tokens: 2000 } });
    const sent: any[] = [];
    let ended = false;
    const cancelled: string[] = [];
    const fake = { messages: { batches: {
      create: async (b: any) => { sent.push(b); return { id: `batch_${sent.length}` }; },
      retrieve: async (id: string) => ({ id, processing_status: ended ? 'ended' : 'in_progress',
        request_counts: { processing: ended ? 0 : 2, succeeded: ended ? 2 : 0, errored: 0, expired: 0, canceled: 0 } }),
      results: async () => (async function* () {
        yield { custom_id: A, result: { type: 'succeeded', message: msg(sheet(A, 295)) } };
        yield { custom_id: B, result: { type: 'succeeded', message: msg(sheet(B, 290)) } };   // sums wrong: to a person
      })(),
      cancel: async (id: string) => { cancelled.push(id); return {}; },
    } } };
    const spy = jest.spyOn(claudeReader, 'anthropic').mockReturnValue(fake as any);
    process.env.ANTHROPIC_API_KEY = 'test-key';
    global.fetch = (async (url: any) => {
      const r = new Response(readFileSync(resolve(SAMPLES, 'ec8a_19-28-02-003_thumb.jpg')), { headers: { 'content-type': 'image/jpeg' } });
      Object.defineProperty(r, 'url', { value: String(url) });
      return r;
    }) as any;
    const truth = { registered: 500, accredited: 300, rejected: 5, totalValid: 295, votes: { APC: 150, PDP: 145, LP: 0, NNPP: 0, ADC: 0 } };
    for (const pu of [A, B]) {
      await ds.query(`insert into public.irev_availability (election_id, pu_code, status, sheet_url, first_seen_at) values ($1, $2, 'on_irev', $3, now())`,
        [LIVE, pu, `https://cdn.test/${pu}.jpg`]);
    }
    const [run] = await ds.query(
      `insert into public.ocr_batch_runs (election_id, area_code, purpose, model, effort, sheets, estimate) values ($1, $2, 'baseline', 'claude-sonnet-5-5', 'medium', 3, '{}') returning id`,
      [LIVE, W]);
    await ds.query(`insert into public.ocr_batch_items (run_id, pu_code, truth) values ($1, $2, $3), ($1, $4, null), ($1, $5, null)`, [run.id, A, truth, B, NONE]);
    const runRow = async () => (await ds.query(`select * from public.ocr_batch_runs where id = $1`, [run.id]))[0];
    try {
      // Prepared: both sheets in one batch, one request each; the unit with no sheet fails on its own
      await processBatchRuns();
      expect(sent).toHaveLength(1);
      expect(sent[0].requests.map((r: any) => r.custom_id).sort()).toEqual([A, B]);
      expect(sent[0].requests[0].params).toMatchObject({ model: 'claude-sonnet-5-5', output_config: { effort: 'medium' } });
      expect(await runRow()).toMatchObject({ status: 'submitted', anthropic_batches: ['batch_1'] });
      // Still being read: only progress is noted
      await processBatchRuns();
      expect(await runRow()).toMatchObject({ status: 'submitted', counts: { processing: 2, done: 0 } });
      // Read: checked, compared, saved, costed
      ended = true;
      await processBatchRuns();
      const r = await runRow();
      expect(r.status).toBe('done');
      expect(r.counts).toMatchObject({ read: 1, needs_review: 1, failed: 1, with_truth: 1, truth_match: 1, accepted_wrong: 0, reason_sums: 1 });
      expect(r.usage).toEqual({ input_tokens: 7600, output_tokens: 4000 });
      expect(Number(r.cost_usd)).toBeCloseTo((7600 * 2 + 4000 * 10) / 1e6 / 2, 6);
      const items = await ds.query(`select pu_code, status, truth_diff, error from public.ocr_batch_items where run_id = $1 order by pu_code`, [run.id]);
      expect(items.map((i: any) => [i.pu_code, i.status])).toEqual([[NONE, 'failed'], [A, 'read'], [B, 'needs_review']]);
      expect(items[1].truth_diff).toEqual([]);
      const saved = await ds.query(`select pu_code, ocr_status from public.irev_sheet_results where election_id = $1 and pu_code = any($2) order by pu_code`, [LIVE, [A, B]]);
      expect(saved).toEqual([{ pu_code: A, ocr_status: 'read' }, { pu_code: B, ocr_status: 'needs_review' }]);

      // A second run keeps what a person confirmed; cancelling a sent run stops Anthropic's side once
      await ds.query(`update public.irev_sheet_results set ocr_status = 'confirmed', total_valid = 999 where election_id = $1 and pu_code = $2`, [LIVE, B]);
      const [run2] = await ds.query(
        `insert into public.ocr_batch_runs (election_id, area_code, purpose, model, effort, sheets, estimate, status, anthropic_batches, submitted_at)
         values ($1, $2, 'baseline', 'claude-sonnet-5-5', 'medium', 2, '{}', 'submitted', '{batch_9}', now()) returning id`, [LIVE, W]);
      await ds.query(`insert into public.ocr_batch_items (run_id, pu_code, status) values ($1, $2, 'submitted'), ($1, $3, 'submitted')`, [run2.id, A, B]);
      await processBatchRuns();
      expect((await ds.query(`select total_valid, ocr_status from public.irev_sheet_results where election_id = $1 and pu_code = $2`, [LIVE, B]))[0])
        .toEqual({ total_valid: 999, ocr_status: 'confirmed' });
      await ds.query(`update public.ocr_batch_runs set status = 'cancelled' where id = $1`, [run.id]);
      await processBatchRuns();
      await processBatchRuns();
      expect(cancelled).toEqual(['batch_1']);
    } finally {
      spy.mockRestore();
      delete process.env.ANTHROPIC_API_KEY;
      await ds.query(`delete from public.ocr_batch_runs where election_id = $1`, [LIVE]);
      for (const t of ['irev_sheet_results', 'irev_availability']) await ds.query(`delete from public.${t} where election_id = $1 and pu_code = any($2)`, [LIVE, [A, B]]);
    }
  });

  it('top-ups: an approved batch is sent once, confirmed people get an SMS', async () => {
    await useProviders(ds, { VTPASS_API_KEY: 'vt', VTPASS_SECRET_KEY: 'vs' });
    await ds.query(`update public.tenants set settings = coalesce(settings, '{}') || '{"addons":{"airtime":true}}' where id = $1`, [T_A]);
    const [plan] = await ds.query(`insert into public.topup_plans (tenant_id, name, kind, amount_ngn, target_roles, created_by)
                                   values ($1, 'Day airtime', 'airtime', 200, '{agent}', 'b0000000-0000-4000-8000-000000000001') returning id`, [T_A]);
    const [b] = await ds.query(`insert into public.topup_batches (tenant_id, plan_id, status, created_by) values ($1, $2, 'approved', 'b0000000-0000-4000-8000-000000000001') returning id`, [T_A, plan.id]);
    await ds.query(`insert into public.topups (tenant_id, batch_id, plan_id, volunteer_id, phone, network, kind, amount_ngn, idempotency_key)
                    select tenant_id, $2, $3, id, phone, network, 'airtime', 200, 'tu-' || id from public.volunteers where tenant_id = $1 and role = 'agent' and status = 'active'`,
      [T_A, b.id, plan.id]);
    const calls: any[] = [];
    global.fetch = (async (url: any, init: any) => {
      calls.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ code: '000', content: { transactions: { status: 'delivered' } } }));
    }) as any;
    const n = await processTopups();
    expect(n).toBe(2);
    expect(await processTopups()).toBe(0); // nothing sent twice
    expect(calls.map((c) => c.phone).sort()).toEqual(['08000000020', '08000000021']);
    const rows = await ds.query(`select status from public.topups where batch_id = $1`, [b.id]);
    expect(rows.every((r: any) => r.status === 'success')).toBe(true);
    expect((await ds.query(`select status from public.topup_batches where id = $1`, [b.id]))[0].status).toBe('done');
    expect((await ds.query(`select count(*)::int as n from public.outbox where template = 'topup_sent'`))[0].n).toBe(2);
  });

  /** An approved batch for the two agents (both on Airtel in the seed) */
  async function batchFor(kind: 'airtime' | 'data', amount: number, bundles: Record<string, Record<string, string>> = {}) {
    await ds.query(`update public.tenants set settings = coalesce(settings, '{}') || '{"addons":{"airtime":true}}' where id = $1`, [T_A]);
    const [plan] = await ds.query(`insert into public.topup_plans (tenant_id, name, kind, amount_ngn, target_roles, created_by, data_bundles)
                                   values ($1, $2, $3, $4, '{agent}', 'b0000000-0000-4000-8000-000000000001', $5) returning id`,
      [T_A, `Test ${kind} ${Math.random()}`, kind, amount, JSON.stringify(bundles)]);
    const [b] = await ds.query(`insert into public.topup_batches (tenant_id, plan_id, status, created_by) values ($1, $2, 'approved', 'b0000000-0000-4000-8000-000000000001') returning id`, [T_A, plan.id]);
    await ds.query(`insert into public.topups (tenant_id, batch_id, plan_id, volunteer_id, phone, network, kind, amount_ngn, idempotency_key)
                    select tenant_id, $2::uuid, $3::uuid, id, phone, network, $4, $5, 'tu-' || $3::text || '-' || id from public.volunteers where tenant_id = $1 and role = 'agent' and status = 'active'`,
      [T_A, b.id, plan.id, kind, amount]);
    return b.id as string;
  }
  const rowsOf = (batch: string) => ds.query(`select id, status, provider, provider_ref, request_id, last_error from public.topups where batch_id = $1 order by phone`, [batch]);

  it('top-ups through AirtimeNigeria: the bundle for each network, a fixed reference, delivered when it reports back', async () => {
    await useProviders(ds, { AIRTIMENIGERIA_TOKEN: 'an', VTPASS_API_KEY: 'vt', VTPASS_SECRET_KEY: 'vs' }, { sms: ['africastalking'], topups: ['airtimenigeria', 'vtpass'] });
    const batch = await batchFor('data', 500, { airtimenigeria: { airtel: 'airtel_1gb_cg_30days', mtn: 'mtn_sme_1gb' } });
    // Airtel's bundle is in Rumfa's list at ₦480.30: the order may cost at most that; MTN's isn't: the plan's amount
    await ds.query(`insert into public.data_bundles (provider, network, code, name, price_ngn) values ('airtimenigeria', 'airtel', 'airtel_1gb_cg_30days', 'Airtel 1GB', 480.3)
                    on conflict (provider, code) do update set price_ngn = 480.3`);
    const calls: { url: string; body: any }[] = [];
    global.fetch = (async (url: any, init: any) => {
      const body = JSON.parse(init.body);
      calls.push({ url: String(url), body });
      return new Response(JSON.stringify({ success: true, status: 'success', message: 'Order Submitted Successfully',
        details: { reference: `an-${body.customer_reference}`, total_cost: 480, currency: 'NGN' } }));
    }) as any;
    expect(await processTopups()).toBe(2);
    global.fetch = realFetch;
    expect(calls.every((c) => c.url === 'https://www.airtimenigeria.com/api/v1/data')).toBe(true);
    expect(calls.map((c) => `${c.body.phone} ${c.body.package_code}`).sort()).toEqual(['08000000020 mtn_sme_1gb', '08000000021 airtel_1gb_cg_30days']);
    expect(calls.map((c) => `${c.body.package_code} ${c.body.max_amount}`).sort()).toEqual(['airtel_1gb_cg_30days 481', 'mtn_sme_1gb 500']);
    expect(calls[0].body).toMatchObject({
      callback_url: `https://api.rumfa.test/api/v1/webhooks/airtimenigeria?key=${WEBHOOK_KEY}` });
    expect(calls.map((c) => c.body.phone).sort()).toEqual(['08000000020', '08000000021']);
    let rows = await rowsOf(batch);
    expect(rows.every((r: any) => r.status === 'pending' && r.provider === 'airtimenigeria' && r.request_id)).toBe(true);
    // Pending ones are not sent again
    expect(await processTopups()).toBe(0);
    // Their report: delivered once (a repeat changes nothing), the person gets an SMS; a fake report is ignored
    const before = (await ds.query(`select count(*)::int n from public.outbox where template = 'topup_sent'`))[0].n;
    const hook = (b: object) => request(app.getHttpServer()).post(`/api/v1/webhooks/airtimenigeria?key=${WEBHOOK_KEY}`).send(b).expect(200);
    await hook({ reference: `an-${rows[0].id}`, customer_reference: rows[0].id, delivery_status: 'success' });
    await hook({ reference: `an-${rows[0].id}`, customer_reference: rows[0].id, delivery_status: 'success' });
    await hook({ reference: 'someone-else', customer_reference: rows[1].id, delivery_status: 'success' });
    await hook({ reference: `an-${rows[1].id}`, customer_reference: rows[1].id, data: { delivery_status: 'failed' }, gateway_response: 'Invalid number' });
    await request(app.getHttpServer()).post('/api/v1/webhooks/airtimenigeria?key=wrong').send({}).expect(401);
    rows = await rowsOf(batch);
    expect(rows.map((r: any) => r.status)).toEqual(['success', 'failed']);
    expect((await ds.query(`select count(*)::int n from public.outbox where template = 'topup_sent'`))[0].n).toBe(before + 1);
  });

  it('top-ups: a refusal moves on to the next provider; no answer means "check manually", never sent twice', async () => {
    await useProviders(ds, { AIRTIMENIGERIA_TOKEN: 'an', VTPASS_API_KEY: 'vt', VTPASS_SECRET_KEY: 'vs' }, { sms: ['africastalking'], topups: ['airtimenigeria', 'vtpass'] });
    const batch = await batchFor('airtime', 200);
    const hits: string[] = [];
    global.fetch = (async (url: any, init: any) => {
      const u = String(url), body = JSON.parse(init.body);
      hits.push(u.includes('airtimenigeria') ? `an:${body.phone}` : `vt:${body.phone}:${body.request_id}`);
      if (u.includes('airtimenigeria')) {
        // ...020: refused (price above the max); ...021: no answer
        if (body.phone === '08000000020') return new Response(JSON.stringify({ success: false, status: 'failed', message: 'Request Dropped (Price Difference Alert)' }));
        throw new Error('socket hang up');
      }
      return new Response(JSON.stringify({ code: '000', content: { transactions: { status: 'delivered' } } }));
    }) as any;
    expect(await processTopups()).toBe(2);
    expect(await processTopups()).toBe(0);
    global.fetch = realFetch;
    const rows = await rowsOf(batch);
    expect(rows[0]).toMatchObject({ status: 'success', provider: 'vtpass' });
    expect(rows[1]).toMatchObject({ status: 'unknown', provider: 'airtimenigeria' });
    expect(rows[1].last_error).toMatch(/did not answer.*Check it on the provider/);
    // VTpass got the reference fixed before the first try; the unanswered one went nowhere else
    expect(hits.filter((h) => h.startsWith('vt:'))).toEqual([`vt:08000000020:${rows[0].request_id}`]);
    expect(hits.filter((h) => h.includes('08000000021'))).toEqual(['an:08000000021']);
    // A pending one with no report for 30 minutes becomes "check manually" too
    await ds.query(`update public.topups set status = 'pending', provider = 'airtimenigeria', updated_at = now() - interval '31 minutes' where id = $1`, [rows[0].id]);
    await ds.query(`update public.topup_batches set status = 'sending' where id = $1`, [batch]);
    await processTopups();
    expect((await rowsOf(batch))[0].status).toBe('unknown');
  });

  it('SMS goes through the chosen providers in order: BulkSMSNigeria, then Africa\'s Talking when it refuses; delivery reports kept', async () => {
    await useProviders(ds, { BULKSMSNIGERIA_TOKEN: 'bsn', BULKSMSNIGERIA_SENDER: 'ALAWA', AT_API_KEY: 'at', AT_SENDER_ID: 'ALAWA' }, { sms: ['bulksmsnigeria', 'africastalking'], topups: ['vtpass'], smsNight: { mode: 'off' } });
    await ds.query(`update public.outbox set status = 'sent' where status = 'queued'`);
    const [a] = await ds.query(`insert into public.outbox (tenant_id, channel, to_phone, template, data) values ($1, 'sms', '+2348000000020', 'raw', '{"text":"first"}') returning id`, [T_A]);
    const [b] = await ds.query(`insert into public.outbox (tenant_id, channel, to_phone, template, data) values ($1, 'sms', '+2348000000021', 'raw', '{"text":"nofunds"}') returning id`, [T_A]);
    const seen: string[] = [];
    global.fetch = (async (url: any, init: any) => {
      const u = String(url);
      if (u.includes('bulksmsnigeria')) {
        const body = JSON.parse(init.body);
        seen.push(`bsn ${body.to} ${body.from} ${body.customer_reference}`);
        if (body.body.includes('nofunds')) return new Response(JSON.stringify({ status: 'error', code: 'BSNG-3001', error: { message: 'Insufficient balance' } }), { status: 402 });
        return new Response(JSON.stringify({ status: 'success', data: { message_id: 'bsn-1', cost: 6.49 } }));
      }
      seen.push(`at ${new URLSearchParams(init.body).get('to')}`);
      return new Response(JSON.stringify({ SMSMessageData: { Recipients: [{ status: 'Success', messageId: 'at-1', cost: 'NGN 4.00' }] } }));
    }) as any;
    expect(await drainOutbox()).toBe(2);
    global.fetch = realFetch;
    expect(seen).toEqual([`bsn 2348000000020 ALAWA ob-${a.id}`, `bsn 2348000000021 ALAWA ob-${b.id}`, 'at +2348000000021']);
    const rows = await ds.query(`select id, provider, provider_ref, cost_ngn from public.outbox where id = any($1) order by id`, [[a.id, b.id]]);
    expect(rows.map((r: any) => [r.provider, r.provider_ref, Number(r.cost_ngn)])).toEqual([['bulksmsnigeria', 'bsn-1', 6.49], ['africastalking', 'at-1', 4]]);
    // BulkSMSNigeria's delivery report
    await request(app.getHttpServer()).post(`/api/v1/webhooks/bulksmsnigeria?key=${WEBHOOK_KEY}`)
      .send({ message_id: 'bsn-1', recipient: '2348000000020', delivery_status: 'DELIVRD', customer_reference: `ob-${a.id}` }).expect(200);
    const [d] = await ds.query(`select delivery_status, delivered_at from public.outbox where id = $1`, [a.id]);
    expect(d.delivery_status).toBe('delivrd');
    expect(d.delivered_at).not.toBeNull();
    await useProviders(ds, {});
  });

  it('SMS: an accepted BulkSMSNigeria reply in other words is sent (charged), never sent again through Africa\'s Talking', async () => {
    await useProviders(ds, { BULKSMSNIGERIA_TOKEN: 'bsn', BULKSMSNIGERIA_SENDER: 'ALAWA', AT_API_KEY: 'at', AT_SENDER_ID: 'ALAWA' }, { sms: ['bulksmsnigeria', 'africastalking'], topups: ['vtpass'], smsNight: { mode: 'off' } });
    await ds.query(`update public.outbox set status = 'sent' where status = 'queued'`);
    const [a] = await ds.query(`insert into public.outbox (tenant_id, channel, to_phone, template, data) values ($1, 'sms', '+2348000000020', 'raw', '{"text":"hi"}') returning id`, [T_A]);
    const seen: string[] = [];
    global.fetch = (async (url: any) => {
      seen.push(String(url).includes('bulksmsnigeria') ? 'bsn' : 'at');
      return new Response(JSON.stringify({ status: 'OK', message: 'Message Sent', data: [{ messageId: 'bsn-9', cost: '4.20' }] }));
    }) as any;
    expect(await drainOutbox()).toBe(1);
    global.fetch = realFetch;
    expect(seen).toEqual(['bsn']);
    const [r] = await ds.query(`select status, provider, provider_ref, cost_ngn from public.outbox where id = $1`, [a.id]);
    expect([r.status, r.provider, r.provider_ref, Number(r.cost_ngn)]).toEqual(['sent', 'bulksmsnigeria', 'bsn-9', 4.2]);
    await useProviders(ds, {});
  });

  it('SMS at night: hours in Lagos time; the next provider first, or BulkSMSNigeria\'s night route; MTN only when chosen', async () => {
    // 20:30 UTC = 21:30 Lagos (night); 10:00 UTC = 11:00 Lagos (day); 07:30 UTC = 08:30 Lagos (day)
    const at = (h: number, m = 0) => new Date(Date.UTC(2027, 0, 15, h, m));
    expect([isNight(DEFAULT_NIGHT, at(20, 30)), isNight(DEFAULT_NIGHT, at(10)), isNight(DEFAULT_NIGHT, at(6, 59)), isNight(DEFAULT_NIGHT, at(7, 0)), isNight(DEFAULT_NIGHT, at(18, 45))])
      .toEqual([true, false, true, false, true]);
    const order = ['bulksmsnigeria', 'africastalking'];
    expect(smsRoute(order, DEFAULT_NIGHT, '+2348031234567', at(20, 30))).toEqual([{ provider: 'africastalking' }, { provider: 'bulksmsnigeria' }]);
    expect(smsRoute(order, DEFAULT_NIGHT, '+2348031234567', at(10))).toEqual([{ provider: 'bulksmsnigeria' }, { provider: 'africastalking' }]);
    const gw = { ...DEFAULT_NIGHT, mode: 'gateway' as const, gateway: 'direct-corporate' };
    expect(smsRoute(order, gw, '+2348031234567', at(20, 30))).toEqual([{ provider: 'bulksmsnigeria', gateway: 'direct-corporate' }, { provider: 'africastalking' }]);
    expect(smsRoute(order, { ...DEFAULT_NIGHT, mtnOnly: true }, '+2348021234567', at(20, 30))[0].provider).toBe('bulksmsnigeria');   // Airtel
    expect(smsRoute(order, { ...DEFAULT_NIGHT, mode: 'off' }, '+2348031234567', at(20, 30))[0].provider).toBe('bulksmsnigeria');

    // Through the outbox, with night hours around "now": Africa's Talking first; a DND refusal falls back to BulkSMSNigeria
    const lagos = (new Date().getUTCHours() + 1) % 24, hh = (h: number) => String((h + 24) % 24).padStart(2, '0') + ':00';
    const night = { ...DEFAULT_NIGHT, from: hh(lagos - 1), to: hh(lagos + 2) };
    await useProviders(ds, { BULKSMSNIGERIA_TOKEN: 'bsn', BULKSMSNIGERIA_SENDER: 'ALAWA', AT_API_KEY: 'at', AT_SENDER_ID: 'ALAWA' }, { sms: ['bulksmsnigeria', 'africastalking'], topups: ['vtpass'], smsNight: night } as any);
    await ds.query(`update public.outbox set status = 'sent' where status = 'queued'`);
    await ds.query(`insert into public.outbox (tenant_id, channel, to_phone, template, data) values ($1, 'sms', '+2348000000020', 'raw', '{"text":"ok"}'), ($1, 'sms', '+2348000000021', 'raw', '{"text":"dnd"}')`, [T_A]);
    const seen: string[] = [];
    global.fetch = (async (url: any, init: any) => {
      if (String(url).includes('bulksmsnigeria')) { const b = JSON.parse(init.body); seen.push(`bsn ${b.to} ${b.gateway ?? '-'}`); return new Response(JSON.stringify({ status: 'success', data: { id: 'b1' } })); }
      const to = new URLSearchParams(init.body).get('to'); seen.push(`at ${to}`);
      const dnd = to === '+2348000000021';
      return new Response(JSON.stringify({ SMSMessageData: { Recipients: [{ status: dnd ? 'DoNotDisturbRejection' : 'Success', messageId: 'a1', cost: 'NGN 4' }] } }));
    }) as any;
    expect(await drainOutbox()).toBe(2);
    expect(seen).toEqual(['at +2348000000020', 'at +2348000000021', 'bsn 2348000000021 -']);
    // The night route instead
    seen.length = 0;
    await useProviders(ds, { BULKSMSNIGERIA_TOKEN: 'bsn', BULKSMSNIGERIA_SENDER: 'ALAWA', AT_API_KEY: 'at', AT_SENDER_ID: 'ALAWA' }, { sms: ['bulksmsnigeria', 'africastalking'], topups: ['vtpass'], smsNight: { ...night, mode: 'gateway', gateway: 'direct-corporate' } } as any);
    await ds.query(`insert into public.outbox (tenant_id, channel, to_phone, template, data) values ($1, 'sms', '+2348000000020', 'raw', '{"text":"x"}')`, [T_A]);
    expect(await drainOutbox()).toBe(1);
    global.fetch = realFetch;
    expect(seen).toEqual(['bsn 2348000000020 direct-corporate']);
    await useProviders(ds, {});
  });

  it("one-time codes go on BulkSMSNigeria's OTP route, day and night; its route notice is kept", async () => {
    await useProviders(ds, { BULKSMSNIGERIA_TOKEN: 'bsn', BULKSMSNIGERIA_SENDER: 'ALAWA' }, { sms: ['bulksmsnigeria'], topups: ['vtpass'], smsNight: { mode: 'off' } } as any);
    await ds.query(`update public.outbox set status = 'sent' where status = 'queued'`);
    const [code] = await ds.query(`insert into public.outbox (tenant_id, channel, to_phone, template, data) values ($1, 'sms', '+2348000000020', 'activation_code', '{"text":"Code 123456"}') returning id`, [T_A]);
    const [plain] = await ds.query(`insert into public.outbox (tenant_id, channel, to_phone, template, data) values ($1, 'sms', '+2348000000021', 'raw', '{"text":"hello"}') returning id`, [T_A]);
    const seen: string[] = [];
    global.fetch = (async (_url: any, init: any) => {
      const b = JSON.parse(init.body); seen.push(`${b.to} ${b.gateway ?? '-'}`);
      return new Response(JSON.stringify({ status: 'success', data: b.gateway === 'otp'
        ? { id: 'c1', route_notice: 'Sent on direct-refund: sender ID not approved for the corporate route', skipped_recipients: [] }
        : { id: 'p1' } }));
    }) as any;
    try { expect(await drainOutbox()).toBe(2); } finally { global.fetch = realFetch; }
    expect(seen.sort()).toEqual(['2348000000020 otp', '2348000000021 -']);
    const [c] = await ds.query(`select status, provider_ref, last_error from public.outbox where id = $1`, [code.id]);
    expect(c).toMatchObject({ status: 'sent', provider_ref: 'c1' });
    expect(c.last_error).toContain('not approved for the corporate route');
    const [p2] = await ds.query(`select last_error from public.outbox where id = $1`, [plain.id]);
    expect(p2.last_error).toBeNull();
    await useProviders(ds, {});
  });

  it('automatic SMS are off unless the client turns them on: skipped, not sent; codes always go', async () => {
    await useProviders(ds, { BULKSMSNIGERIA_TOKEN: 'bsn', BULKSMSNIGERIA_SENDER: 'ALAWA' }, { sms: ['bulksmsnigeria'], topups: ['vtpass'], smsNight: { mode: 'off' } } as any);
    await ds.query(`update public.outbox set status = 'sent' where status = 'queued'`);
    const [{ settings }] = await ds.query(`select settings from public.tenants where id = $1`, [T_A]);
    const [v] = await ds.query(`select id from public.volunteers where tenant_id = $1 and phone is not null and role = 'agent' limit 1`, [T_A]);
    await ds.query(`delete from public.device_tokens where volunteer_id = $1`, [v.id]);   // the app can't be reached
    const sent: string[] = [];
    global.fetch = (async (_u: any, init: any) => { sent.push(JSON.parse(init.body).body); return new Response(JSON.stringify({ status: 'success', data: { id: 'x' } })); }) as any;
    try {
      const add = async (channel: string, template: string, data: object) =>
        (await ds.query(`insert into public.outbox (tenant_id, channel, to_volunteer, template, data) values ($1, $2, $3, $4, $5) returning id`,
          [T_A, channel, v.id, template, JSON.stringify(data)]))[0].id;
      const task = await add('sms', 'case_task_sms', { case_id: null, body: 'Go to PU 003' });
      const req = await add('push', 'callback_request', { callback_id: null });
      const code = await add('sms', 'activation_code', { text: 'Code 111222' });
      await drainOutbox();
      const st = async (id: string) => (await ds.query(`select status, last_error from public.outbox where id = $1`, [id]))[0];
      expect(await st(task)).toMatchObject({ status: 'skipped' });
      expect((await st(task)).last_error).toContain('Automatic SMS');
      // nobody to push to and no SMS instead: skipped at once (not retried five times as a failure)
      expect(await st(req)).toMatchObject({ status: 'skipped', last_error: expect.stringContaining('allows notifications') });
      expect((await st(code)).status).toBe('sent');              // codes always go
      expect(sent).toEqual(['Code 111222']);
      // The client turns task SMS on
      await ds.query(`update public.tenants set settings = coalesce(settings, '{}') || jsonb_build_object('rules', coalesce(settings->'rules', '{}') || '{"sms": {"tasks": true}}') where id = $1`, [T_A]);
      forgetSmsRules();                                          // the worker reads the switches every 30 s
      const task2 = await add('sms', 'case_task_sms', { case_id: null, body: 'Go to PU 004' });
      await drainOutbox();
      expect((await st(task2)).status).toBe('sent');
    } finally {
      global.fetch = realFetch;
      await ds.query(`update public.tenants set settings = $2 where id = $1`, [T_A, settings]);
      await ds.query(`update public.outbox set status = 'sent' where status = 'queued'`);
      await useProviders(ds, {});
    }
  });
});
