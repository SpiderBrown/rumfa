// Unit tests for the worker's pure parts (no database): OCR parsing, CSV, trend rule, provider helpers,
// duplicate-sheet hashing on real 2023 IReV samples, and message templates.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseCsv } from '../scripts/csv';
import { NetworkError, deadLinks, describeFetchError, documentUrls, download, puCodeFromIrev } from './irev/client';
import { DUPLICATE_MAX_DISTANCE, hamming, prepareSheet } from './irev/image';
import { render } from './notify/outbox';
import { parseEc8a, wordsToNumber } from './ocr/ec8a-parser';
import { type ClaudeSheet, sheetSchema, toParsedSheet } from './ocr/claude-reader';
import { readSheet, sheetIsClean } from './ocr/pipeline';
import { figuresDiff, reviewReason } from './ocr/batch';
import { actualCostUsd, estimateCost } from './ocr/cost';
import { outliers } from './rules/trend';
import { vtRequestId } from './topups/send';
import { lagosMinutes } from './voice/dialer';

const SAMPLES = resolve(__dirname, '../../../../samples');

test('words to number', () => {
  assert.equal(wordsToNumber('one hundred and forty-nine'), 149);
  assert.equal(wordsToNumber('EIGHTY THREE'), 83);
  assert.equal(wordsToNumber('two thousand three hundred'), 2300);
  assert.equal(wordsToNumber('nil'), 0);
  assert.equal(wordsToNumber('APC'), null);
});

test('EC8A parser reads header, parties and cross-checks words', () => {
  const lines = [
    { text: 'Polling Unit Code: 19/28/02/003', confidence: 0.99 },
    { text: 'Number of Voters on the Register 607', confidence: 0.98 },
    { text: 'Number of Accredited Voters 265', confidence: 0.97 },
    { text: 'Number of Rejected Ballots 0', confidence: 0.96 },
    { text: 'Total Number of Valid Votes 265', confidence: 0.95 },
    { text: '1 APC 83 Eighty three', confidence: 0.9 },
    { text: '2 NNPP 149 one hundred and forty nine', confidence: 0.9 },
    { text: '3 PDP 32 thirty two', confidence: 0.9 },
    { text: '4 ADP 1 one', confidence: 0.9 },
  ];
  const p = parseEc8a(lines, ['APC', 'NNPP', 'PDP', 'ADP']);
  assert.equal(p.sheetPuCode, '19-28-02-003');
  assert.deepEqual(p.figures, { registered: 607, accredited: 265, rejected: 0, totalValid: 265, votes: { APC: 83, NNPP: 149, PDP: 32, ADP: 1 } });
  assert.deepEqual(p.missing, []);
  assert.ok(p.confidence['votes.APC'] >= 0.97, 'words agree -> high confidence');
  assert.ok(p.minConfidence >= 0.9);
});

test('EC8A parser picks up the ballot papers (items 3, 4, 5, 8) without mixing "used" and "unused"', () => {
  const p = parseEc8a([
    { text: '3. Number of Ballot Papers issued to the Polling Unit 300', confidence: 0.9 },
    { text: '4. Number of Unused Ballot Papers 30', confidence: 0.9 },
    { text: '5. Number of Spoilt Ballot Papers 5', confidence: 0.9 },
    { text: '8. Total Number of Used Ballot Papers', confidence: 0.8 },
    { text: '270', confidence: 0.8 },
  ], ['APC']);
  assert.deepEqual(p.ballots, { ballots_received: 300, unused: 30, spoiled: 5, used: 270 });
  assert.equal(p.confidence['used'], 0.8);
  assert.ok(!p.missing.includes('used'), 'ballot papers are never required');
});

test('EC8A parser lowers confidence when figures and words disagree', () => {
  const p = parseEc8a([{ text: 'APC 93 eighty three', confidence: 0.95 }], ['APC']);
  assert.ok(p.confidence['votes.APC'] <= 0.4);
  assert.ok(p.missing.includes('registered'));
  assert.equal(p.minConfidence, 0);
});

// What Claude returns for samples/ec8a_32-06-01-001 (Rivers, Asari-Toru, Suku George Compound, 2023 presidential)
const P2023 = ['A', 'AA', 'AAC', 'ADC', 'ADP', 'APC', 'APGA', 'APM', 'APP', 'BP', 'LP', 'NNPP', 'NRM', 'PDP', 'PRP', 'SDP', 'YPP', 'ZLP'];
const suku = (): ClaudeSheet => ({
  pu_code: '32-06-01-001', serial_no: 'PE/0001071',
  summary: { registered: 378, accredited: 58, ballots_received: 378, unused: 320, spoiled: 0, rejected: 6, total_valid: 52, used: 58 },
  total_valid_words: 'Fifty Two',
  parties: P2023.map((party) => {
    const v: Record<string, [number, string]> = { A: [1, 'One'], APC: [22, 'Twenty-Two'], LP: [11, 'Eleven'], PDP: [18, 'Eighteen'] };
    return v[party] ? { party, figure: v[party][0], words: v[party][1], blank: false } : { party, figure: null, words: null, blank: true };
  }),
  doubtful: [],
});

test('Claude read of a sheet becomes figures, ballot papers and confidence', () => {
  const p = toParsedSheet(suku(), P2023);
  assert.equal(p.sheetPuCode, '32-06-01-001');
  assert.equal(p.serialNo, 'PE/0001071');
  assert.deepEqual({ ...p.figures, votes: undefined }, { registered: 378, accredited: 58, rejected: 6, totalValid: 52, votes: undefined });
  assert.deepEqual(p.figures.votes, { ...Object.fromEntries(P2023.map((x) => [x, 0])), A: 1, APC: 22, LP: 11, PDP: 18 });
  assert.deepEqual(p.ballots, { ballots_received: 378, unused: 320, spoiled: 0, used: 58 });
  assert.deepEqual(p.missing, []);
  assert.equal(p.confidence['votes.APC'], 0.97, 'figures and words agree');
  assert.equal(p.confidence.totalValid, 0.95);
  assert.ok(sheetIsClean(p, '32-06-01-001'), 'every check passes');
  assert.ok(!sheetIsClean(p, '32-06-01-002'), 'a sheet from another unit is never accepted');
});

test('Claude read: doubtful, disagreeing or unread figures go to review', () => {
  const doubtful = suku();
  doubtful.doubtful = [{ field: 'votes.LP', reason: 'written between the LP and NNPP rows' }];
  const d = toParsedSheet(doubtful, P2023);
  assert.equal(d.confidence['votes.LP'], 0.5);
  assert.ok(!sheetIsClean(d, '32-06-01-001'));

  const words = suku();
  words.parties.find((x) => x.party === 'PDP')!.words = 'Eighty';
  assert.equal(toParsedSheet(words, P2023).confidence['votes.PDP'], 0.4);

  const unread = suku();
  unread.summary.accredited = null;
  unread.parties = unread.parties.filter((x) => x.party !== 'ZLP');
  const u = toParsedSheet(unread, P2023);
  assert.deepEqual(u.missing, ['accredited', 'votes.ZLP']);
  assert.equal(u.minConfidence, 0);

  const notSheet = suku();
  notSheet.doubtful = [{ field: 'sheet', reason: 'not an EC8A' }];
  assert.equal(toParsedSheet(notSheet, P2023).minConfidence, 0);
});

test('Claude schema allows only the ballot\'s parties and no extra fields', () => {
  const s = sheetSchema(['APC', 'PDP']) as any;
  assert.equal(s.additionalProperties, false);
  assert.deepEqual(s.properties.parties.items.properties.party.enum, ['APC', 'PDP']);
  assert.equal(s.properties.summary.required.length, 8);
});

test('A sheet that fails the checks gets the second, stronger read; a clean one does not', async () => {
  const calls: string[] = [];
  const reader = (name: string, sheet: ClaudeSheet) => ({
    name, extract: async (_b: Buffer, _c: string, parties: string[]) => { calls.push(name); return toParsedSheet(sheet, parties); },
  });
  const wrong = suku();
  wrong.parties.find((x) => x.party === 'APC')!.figure = 27;   // sums no longer match
  const r = await readSheet(Buffer.from(''), 'image/jpeg', P2023, '32-06-01-001', { ...reader('sonnet', wrong), reread: reader('opus', suku()) });
  assert.deepEqual(calls, ['sonnet', 'opus']);
  assert.equal(r.provider, 'opus');
  assert.equal(r.parsed.figures.votes.APC, 22);

  calls.length = 0;
  const c = await readSheet(Buffer.from(''), 'image/jpeg', P2023, '32-06-01-001', { ...reader('sonnet', suku()), reread: reader('opus', suku()) });
  assert.deepEqual(calls, ['sonnet']);
  assert.equal(c.provider, 'sonnet');
});

test('CSV parser handles quotes and headers', () => {
  const rows = parseCsv('Full Name,Phone,Area Code\n"Musa, Ali",0803 123 4567,19/28/02/003\r\n"Said ""Big""",08031234568,\n');
  assert.deepEqual(rows, [
    { full_name: 'Musa, Ali', phone: '0803 123 4567', area_code: '19/28/02/003' },
    { full_name: 'Said "Big"', phone: '08031234568', area_code: '' },
  ]);
});

test('trend outliers flag units that swing far from their LGA', () => {
  const units = ['001', '002', '003', '004', '005', '006'].map((n, i) => ({ pu: `19-28-02-${n}`, before: 0.4, now: i === 5 ? 0.95 : 0.45 }));
  const o = outliers(units);
  assert.deepEqual(o.map((x) => x.pu), ['19-28-02-006']);
});

test('VTpass request id starts with Lagos time stamp', () => {
  const id = vtRequestId('tu-abc-123', new Date('2027-01-15T23:30:00Z'));
  assert.ok(id.startsWith('202701160030'), id);
});

test('IReV helpers', () => {
  assert.equal(puCodeFromIrev('19/28/02/003'), '19-28-02-003');
  assert.deepEqual(documentUrls({ url: 'https://x/cached/results/1/r_thumb.jpg' }), ['https://x/cached/results/1/r_thumb.jpg', 'https://x/cached/results/1/r.jpg']);
  assert.deepEqual(documentUrls({ url: 'https://docs.inecelectionresults.net/a.pdf', document_url: 'https://spaces/a.pdf', backup_url: 'https://b/a.pdf' }),
    ['https://spaces/a.pdf', 'https://b/a.pdf']);
});

test('real IReV sheets: duplicate uploads detected, different sheets kept apart', async () => {
  // 19-28-02-003 and 19-28-02-005 on IReV (2023) carry the same photo of one sheet,
  // re-encoded (different bytes). 18-16-01-013 is a different sheet.
  const load = (f: string) => prepareSheet(readFileSync(join(SAMPLES, f)), 'image/jpeg', 1024);
  const a = await load('ec8a_19-28-02-003_thumb.jpg');
  const dup = await load('ec8a_19-28-02-005_thumb.jpg');
  const other = await load('ec8a_18-16-01-013_thumb.jpg');
  const pdf = await prepareSheet(readFileSync(join(SAMPLES, 'ec8a_18-16-01-018.pdf')), 'application/pdf', 1024);
  assert.equal(a.ext, 'jpg');
  assert.equal(pdf.ext, 'pdf');
  assert.notEqual(a.sha256, dup.sha256, 'bytes differ');
  assert.ok(hamming(a.phash!, dup.phash!) <= DUPLICATE_MAX_DISTANCE, 'same sheet detected despite different bytes');
  assert.ok(hamming(a.phash!, other.phash!) > DUPLICATE_MAX_DISTANCE * 2, 'different sheet not flagged');
});

test('Lagos time and templates', () => {
  assert.equal(lagosMinutes(new Date('2027-01-16T07:30:00Z')), 8 * 60 + 30);
  assert.match(render('callback_request_sms', { name: 'Musa', phone: '+2348031234567', reason: 'unit' }).body, /Musa .*problem at the unit/);
  assert.match(render('raw', { text: 'hello' }, 'ALAWA').body, /^ALAWA: hello$/);
  assert.match(render('raw', { text: 'hello' }).body, /^Rumfa: hello$/);
});

test('IReV downloads: a lost connection is told apart from a bad sheet', async () => {
  const offline = describeFetchError(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }), 'irev-results.lon1.digitaloceanspaces.com');
  expect(offline).toBeInstanceOf(NetworkError);
  expect(offline.message).toBe('No connection to irev-results.lon1.digitaloceanspaces.com (ENOTFOUND)');
  expect(describeFetchError(Object.assign(new Error('x'), { name: 'TimeoutError' }))).toBeInstanceOf(NetworkError);

  const real = global.fetch;
  try {
    global.fetch = (async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'EAI_AGAIN' } }); }) as any;
    await expect(download('https://cdn.example/sheet.pdf', 1)).rejects.toThrow(NetworkError);
    global.fetch = (async () => new Response('gone', { status: 404 })) as any;
    const notFound = await download('https://cdn.example/sheet.pdf', 1).catch((e) => e);
    expect(notFound).not.toBeInstanceOf(NetworkError);
    expect(notFound.message).toBe('Download 404 from cdn.example');
  } finally { global.fetch = real; }
});

test('IReV: the dead backup host is never tried', () => {
  const urls = documentUrls({
    document_url: 'https://irev-results.lon1.digitaloceanspaces.com/1292/x.pdf',
    backup_url: 'https://irevx.ams3.cdn.digitaloceanspaces.com/elections_prod/x.pdf',
  });
  expect(urls).toEqual(['https://irev-results.lon1.digitaloceanspaces.com/1292/x.pdf']);
});

test('IReV: a sheet listed only on the dead thumbnail server has nothing to download', () => {
  const thumbOnly = { url: 'https://inc-s3-cache.incportals.com/cached/results/5202/result_49966_1677668139_thumb.jpg' };
  expect(documentUrls(thumbOnly)).toEqual([]);
  expect(deadLinks(thumbOnly)).toEqual([thumbOnly.url]);
  expect(documentUrls({ url: 'https://inc-s3-cache.incportals.com/' })).toEqual([]);
});

test('a full ballot result fits in one SMS and reads back the same', () => {
    const { encodeResultSms, decodeSms } = require('../shared');
    const parties = ['A', 'AA', 'AAC', 'ADC', 'ADP', 'APC', 'APGA', 'APM', 'APP', 'BP', 'LP', 'NNPP', 'NRM', 'PDP', 'PRP', 'SDP', 'YPP', 'ZLP'];
    const votes = Object.fromEntries(parties.map((p, i) => [p, i % 4 === 0 ? 0 : 100 + i * 7]));
    const sms = encodeResultSms({ puCode: '19-28-02-003', version: 2, agentCode: '7F3A', registered: 1200, accredited: 845, rejected: 12, totalValid: 833, votes });
    const d = decodeSms(sms);
    expect(d).toMatchObject({ kind: 'result', puCode: '19-28-02-003', registered: 1200, accredited: 845, rejected: 12, totalValid: 833 });
    for (const p of parties) expect(d.votes[p] ?? 0).toBe(votes[p]);
    // 13 parties with votes: still about one text (multi-part SMS also works; this keeps cost and delay down)
    expect(sms.length).toBeLessThanOrEqual(160);
});

test('bulk reads: the cost estimate in naira is half the live price, ranges by care, and actual cost follows the tokens', () => {
  delete process.env.NGN_PER_USD;
  const live = estimateCost(100, 'claude-sonnet-5-5', 'medium', false);
  const batch = estimateCost(100, 'claude-sonnet-5-5', 'medium', true);
  expect(batch.ngnPerUsd).toBe(1600);
  // Sonnet, medium: (3,800 x $2 + 1,500..3,500 x $10) per million, at N1,600
  expect(live.perSheetNgn).toEqual([36.16, 68.16]);
  expect(batch.totalNgn).toEqual([1808, 3408]);
  expect(batch.totalUsd[1] * 2).toBeCloseTo(live.totalUsd[1], 2);
  const high = estimateCost(100, 'claude-sonnet-5-5', 'high', true);
  expect(high.totalNgn[1]).toBeGreaterThan(batch.totalNgn[1]);
  expect(estimateCost(100, 'claude-haiku-5-5', 'medium', true).totalNgn[1]).toBeLessThan(batch.totalNgn[0]);
  process.env.NGN_PER_USD = '1500';
  expect(estimateCost(1, 'claude-opus-5-5', 'low', false).perSheetNgn[0]).toBeCloseTo((3800 * 4 + 1000 * 20) / 1e6 * 1500, 2);
  delete process.env.NGN_PER_USD;
  expect(actualCostUsd('claude-opus-5-5', { input_tokens: 1_000_000, output_tokens: 100_000 }, true)).toBeCloseTo(3, 6);
});

test('bulk reads: what differs from confirmed figures, and why a reading goes to a person', () => {
  const a = { registered: 500, accredited: 300, rejected: 5, totalValid: 295, votes: { APC: 150, PDP: 145 } };
  expect(figuresDiff(a, { ...a, votes: { APC: 150, PDP: 145, LP: 0 } })).toEqual([]);
  expect(figuresDiff(a, { ...a, rejected: 6, votes: { APC: 151, PDP: 145 } })).toEqual(['rejected', 'votes.APC']);
  const parsed = (over: object = {}) => ({ figures: a, ballots: {}, confidence: { registered: 0.95 }, missing: [], minConfidence: 0.95,
    sheetPuCode: '19-28-02-003', serialNo: null, ...over });
  expect(reviewReason(parsed() as any, '19-28-02-003')).toBeNull();
  expect(reviewReason(parsed({ sheetPuCode: '19-28-02-004' }) as any, '19-28-02-003')).toBe('other_unit');
  expect(reviewReason(parsed({ missing: ['votes.LP'], minConfidence: 0 }) as any, '19-28-02-003')).toBe('not_read');
  expect(reviewReason(parsed({ figures: { ...a, totalValid: 290 } }) as any, '19-28-02-003')).toBe('sums');
  expect(reviewReason(parsed({ minConfidence: 0.4 }) as any, '19-28-02-003')).toBe('unsure');
});
