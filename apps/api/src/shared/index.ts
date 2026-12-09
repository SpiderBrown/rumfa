// GENERATED from shared/src/index.ts by scripts/sync-shared.sh. Do not edit.
// Shared constants and pure functions used by the agent app, the dashboard,
// the Edge Functions (Deno) and the Node worker.
// Keep this file dependency-free and self-contained (no imports), so every
// runtime can load it as-is.

// ---------------------------------------------------------------------------
// Roles and levels
// ---------------------------------------------------------------------------

export const ROLES = [
  'agent',        // polling-unit agent
  'volunteer',    // ward/unit volunteer without agent accreditation
  'coordinator',  // ward, LGA or state coordinator (level says which)
  'operator',     // situation room operator
  'supervisor',   // situation room supervisor / team lead
  'analyst',      // results analyst
  'legal',        // legal desk
  'security',     // security liaison
  'voice_ops',    // voice outreach operator
  'admin',
] as const;
export type Role = (typeof ROLES)[number];

export const LEVELS = ['pu', 'ward', 'lga', 'state', 'national'] as const;
export type Level = (typeof LEVELS)[number];

// ---------------------------------------------------------------------------
// Polling unit codes: SS-LL-WW-PPP (INEC state, LGA, ward, unit)
// ---------------------------------------------------------------------------

const PU_RE = /^(\d{2})-(\d{2})-(\d{2})-(\d{3})$/;

export interface PuParts { state: string; lga: string; ward: string; pu: string }

export function parsePuCode(code: string): PuParts | null {
  const m = PU_RE.exec(code.trim());
  if (!m) return null;
  return { state: m[1], lga: m[2], ward: m[3], pu: m[4] };
}

export function normalisePuCode(raw: string): string | null {
  const digits = raw.replace(/[^0-9]/g, '');
  if (digits.length !== 9) return null;
  return `${digits.slice(0, 2)}-${digits.slice(2, 4)}-${digits.slice(4, 6)}-${digits.slice(6)}`;
}

export function wardCodeOf(puCode: string): string { return puCode.slice(0, 8); }
export function lgaCodeOf(code: string): string { return code.slice(0, 5); }
export function stateCodeOf(code: string): string { return code.slice(0, 2); }

/** Area code of a unit at a given level, e.g. ('19-28-02-003','lga') -> '19-28'. */
export function areaAt(puCode: string, level: Level): string {
  switch (level) {
    case 'pu': return puCode;
    case 'ward': return wardCodeOf(puCode);
    case 'lga': return lgaCodeOf(puCode);
    case 'state': return stateCodeOf(puCode);
    case 'national': return 'NG';
  }
}

// ---------------------------------------------------------------------------
// Incidents, severities and deadlines
// ---------------------------------------------------------------------------

export const SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export type Severity = (typeof SEVERITIES)[number];

export function severityRank(s: Severity): number {
  return { critical: 4, high: 3, medium: 2, low: 1 }[s];
}
export function maxSeverity(a: Severity, b: Severity): Severity {
  return severityRank(a) >= severityRank(b) ? a : b;
}

/** Minutes to acknowledge and to resolve, per severity. */
export const SLA: Record<Severity, { ackMin: number; resolveMin: number }> = {
  critical: { ackMin: 2, resolveMin: 10 },
  high: { ackMin: 5, resolveMin: 20 },
  medium: { ackMin: 15, resolveMin: 45 },
  low: { ackMin: 30, resolveMin: 120 },
};

export type QueueKind = 'state' | 'security' | 'legal' | 'helpdesk' | 'national';

export interface IncidentCategory {
  code: string;          // stable code stored in the database and SMS
  sms: string;           // 1-3 letter code used in the SMS fallback
  label: string;
  severity: Severity;    // default severity
  queue: QueueKind;
  related?: string[];    // categories suggested as related at the same unit
}

// Draft taxonomy; to be approved by the campaign before go-live.
export const INCIDENT_CATEGORIES: IncidentCategory[] = [
  // Sent by holding SOS in the agent app, before saying what is happening (the agent may add that after)
  { code: 'sos', sms: 'SOS', label: 'Emergency (SOS)', severity: 'critical', queue: 'security' },
  { code: 'violence', sms: 'V', label: 'Violence or attack', severity: 'critical', queue: 'security' },
  { code: 'ballot_snatching', sms: 'BS', label: 'Ballot box snatching', severity: 'critical', queue: 'security' },
  { code: 'thugs', sms: 'TH', label: 'Thugs or intimidation', severity: 'high', queue: 'security' },
  { code: 'agent_denied', sms: 'AD', label: 'Our agent denied entry', severity: 'high', queue: 'legal' },
  { code: 'vote_buying', sms: 'VB', label: 'Vote buying observed', severity: 'medium', queue: 'legal' },
  { code: 'materials_late', sms: 'ML', label: 'Materials or officials not arrived', severity: 'medium', queue: 'state', related: ['bvas_failure', 'voters_turned_away'] },
  { code: 'bvas_failure', sms: 'BF', label: 'BVAS not working', severity: 'high', queue: 'state', related: ['voters_turned_away', 'materials_late'] },
  { code: 'voters_turned_away', sms: 'VT', label: 'Voters turned away', severity: 'high', queue: 'state', related: ['bvas_failure'] },
  { code: 'result_not_posted', sms: 'RP', label: 'Result (EC60E) not posted', severity: 'medium', queue: 'legal' },
  { code: 'result_dispute', sms: 'RD', label: 'Dispute over result sheet', severity: 'high', queue: 'legal' },
  { code: 'upload_failed', sms: 'UF', label: 'Result not uploaded to IReV', severity: 'medium', queue: 'legal' },
  { code: 'app_problem', sms: 'AP', label: 'App or phone problem', severity: 'low', queue: 'helpdesk' },
  { code: 'other', sms: 'O', label: 'Other', severity: 'medium', queue: 'state' },
];

export function categoryByCode(code: string): IncidentCategory | undefined {
  return INCIDENT_CATEGORIES.find((c) => c.code === code);
}
export function categoryBySms(sms: string): IncidentCategory | undefined {
  return INCIDENT_CATEGORIES.find((c) => c.sms === sms.toUpperCase());
}

export const CALLBACK_REASONS = [
  { code: 'form', sms: 'F', label: 'Question about a form' },
  { code: 'unit', sms: 'U', label: 'Problem at my polling unit' },
  { code: 'app', sms: 'A', label: 'App or phone problem' },
  { code: 'other', sms: 'O', label: 'Other' },
] as const;

/** Minutes before a callback request escalates, by reason. */
export function callbackDueMinutes(reason: string): number {
  return reason === 'unit' ? 5 : 10;
}

// Merge windows (settings; tuned at the dry run)
export const MERGE_WINDOW_MIN = 60;
export const REOPEN_WINDOW_MIN = 120;
export const RELATED_WINDOW_MIN = 30;

// ---------------------------------------------------------------------------
// Results arithmetic
// ---------------------------------------------------------------------------

export interface ResultFigures {
  registered: number;
  accredited: number;
  rejected: number;
  totalValid: number;
  votes: Record<string, number>; // party acronym -> votes
}

export interface CheckIssue { code: string; message: string }

export function checkResult(r: ResultFigures): CheckIssue[] {
  const issues: CheckIssue[] = [];
  const sum = Object.values(r.votes).reduce((a, b) => a + b, 0);
  for (const [k, v] of Object.entries({ registered: r.registered, accredited: r.accredited, rejected: r.rejected, totalValid: r.totalValid })) {
    if (!Number.isInteger(v) || v < 0) issues.push({ code: 'bad_number', message: `${k} must be a whole number` });
  }
  if (sum !== r.totalValid) issues.push({ code: 'sum_mismatch', message: `Party votes add up to ${sum}, but total valid votes is ${r.totalValid}` });
  if (r.totalValid + r.rejected > r.accredited) issues.push({ code: 'over_accredited', message: `Valid + rejected (${r.totalValid + r.rejected}) is more than accredited voters (${r.accredited})` });
  if (r.accredited > r.registered) issues.push({ code: 'over_registered', message: `Accredited (${r.accredited}) is more than registered voters (${r.registered})` });
  return issues;
}

/** Field-by-field comparison of two result sheets. Returns the differing fields. */
export function diffResults(a: ResultFigures, b: ResultFigures): string[] {
  const out: string[] = [];
  for (const k of ['registered', 'accredited', 'rejected', 'totalValid'] as const) if (a[k] !== b[k]) out.push(k);
  const parties = new Set([...Object.keys(a.votes), ...Object.keys(b.votes)]);
  for (const p of parties) if ((a.votes[p] ?? 0) !== (b.votes[p] ?? 0)) out.push(`votes.${p}`);
  return out;
}

// ---------------------------------------------------------------------------
// SMS fallback codec
// ---------------------------------------------------------------------------
// The app builds these messages from the saved form; agents never type them.
//
// Result:   R1 19-28-02-003 V2 RG607 AC265 RJ0 TV265 APC83 NNPP149 PDP32 ADP1 K7F3 C42
//   R1 = result message, format 1; V = submission version; RG registered;
//   AC accredited; RJ rejected; TV total valid; then PARTY<votes>;
//   K agent code; C checksum (2 digits).
// Incident: I1 19-28-02-003 TBF SH K7F3 C17         (T category, S severity letter)
// Callback: B1 RU K7F3 C55                           (R reason letter)
// Live count (running totals while ballots are sorted, sent when there is no data):
//           L1 19-28-02-003 N57 APC83 NNPP149 PDP32 IV4 K7F3 C42      (N count number: newer wins; IV invalid)
//           L1 19-28-02-003 N212 APC201 NNPP388 PDP97 IV11 END K7F3 C08  (END: sorting finished)

const SEV_LETTER: Record<Severity, string> = { critical: 'C', high: 'H', medium: 'M', low: 'L' };
const LETTER_SEV: Record<string, Severity> = { C: 'critical', H: 'high', M: 'medium', L: 'low' };

/** Two-digit checksum over the message body (weighted char sum mod 97). */
export function smsChecksum(body: string): string {
  let s = 0;
  const t = body.replace(/\s+/g, ' ').trim().toUpperCase();
  for (let i = 0; i < t.length; i++) s = (s + t.charCodeAt(i) * ((i % 7) + 1)) % 97;
  return String(s).padStart(2, '0');
}

function seal(body: string): string {
  return `${body} C${smsChecksum(body)}`;
}

export interface ResultSms extends ResultFigures { kind: 'result'; puCode: string; version: number; agentCode: string }
export interface IncidentSms { kind: 'incident'; puCode: string; category: string; severity: Severity; agentCode: string }
export interface CallbackSms { kind: 'callback'; reason: string; agentCode: string }
export interface LiveCountSms { kind: 'live_count'; puCode: string; seq: number; counts: Record<string, number>; invalid: number; done: boolean; agentCode: string }
export type DecodedSms = ResultSms | IncidentSms | CallbackSms | LiveCountSms;

const RESERVED = new Set(['RG', 'AC', 'RJ', 'TV']);

export function encodeResultSms(r: Omit<ResultSms, 'kind'>): string {
  const parts = [`R1 ${r.puCode} V${r.version}`, `RG${r.registered}`, `AC${r.accredited}`, `RJ${r.rejected}`, `TV${r.totalValid}`];
  // Parties with no votes are left out so the result fits in one SMS; the server fills them in as 0
  for (const [party, v] of Object.entries(r.votes)) {
    if (!Number(v)) continue;
    const p = party.toUpperCase().replace(/[^A-Z]/g, '');
    if (!p || RESERVED.has(p) || p === 'K' || p === 'C' || p === 'V') throw new Error(`Party code not allowed in SMS: ${party}`);
    parts.push(`${p}${v}`);
  }
  parts.push(`K${r.agentCode}`);
  return seal(parts.join(' '));
}

export function encodeIncidentSms(i: Omit<IncidentSms, 'kind'>): string {
  const cat = categoryByCode(i.category);
  if (!cat) throw new Error(`Unknown category ${i.category}`);
  return seal(`I1 ${i.puCode} T${cat.sms} S${SEV_LETTER[i.severity]} K${i.agentCode}`);
}

export function encodeCallbackSms(c: Omit<CallbackSms, 'kind'>): string {
  const r = CALLBACK_REASONS.find((x) => x.code === c.reason);
  if (!r) throw new Error(`Unknown reason ${c.reason}`);
  return seal(`B1 R${r.sms} K${c.agentCode}`);
}

const LIVE_RESERVED = new Set(['N', 'IV', 'END', 'K', 'C']);

/** Running totals of a live count; parties at 0 are left out (the server reads them as 0) */
export function encodeLiveCountSms(l: Omit<LiveCountSms, 'kind'>): string {
  const parts = [`L1 ${l.puCode} N${l.seq}`];
  for (const [party, v] of Object.entries(l.counts)) {
    if (!Number(v)) continue;
    const p = party.toUpperCase().replace(/[^A-Z]/g, '');
    if (!p || LIVE_RESERVED.has(p)) throw new Error(`Party code not allowed in SMS: ${party}`);
    parts.push(`${p}${v}`);
  }
  parts.push(`IV${l.invalid}`);
  if (l.done) parts.push('END');
  parts.push(`K${l.agentCode}`);
  return seal(parts.join(' '));
}

export class SmsDecodeError extends Error {}

export function decodeSms(text: string): DecodedSms {
  const t = text.replace(/\s+/g, ' ').trim().toUpperCase();
  const m = /^(.*) C(\d{2})$/.exec(t);
  if (!m) throw new SmsDecodeError('Missing checksum');
  const [, body, sum] = m;
  if (smsChecksum(body) !== sum) throw new SmsDecodeError('Checksum does not match');
  const tok = body.split(' ');
  const agentTok = tok.pop() ?? '';
  if (!/^K[A-Z0-9]{3,8}$/.test(agentTok)) throw new SmsDecodeError('Missing agent code');
  const agentCode = agentTok.slice(1);
  const head = tok.shift();

  if (head === 'R1') {
    const puCode = tok.shift() ?? '';
    if (!parsePuCode(puCode)) throw new SmsDecodeError('Bad polling unit code');
    const ver = tok.shift() ?? '';
    if (!/^V\d+$/.test(ver)) throw new SmsDecodeError('Missing version');
    const out: ResultSms = { kind: 'result', puCode, version: Number(ver.slice(1)), agentCode, registered: NaN, accredited: NaN, rejected: NaN, totalValid: NaN, votes: {} };
    for (const x of tok) {
      const mm = /^([A-Z]+)(\d+)$/.exec(x);
      if (!mm) throw new SmsDecodeError(`Bad field ${x}`);
      const [, k, v] = mm;
      const n = Number(v);
      if (k === 'RG') out.registered = n;
      else if (k === 'AC') out.accredited = n;
      else if (k === 'RJ') out.rejected = n;
      else if (k === 'TV') out.totalValid = n;
      else out.votes[k] = n;
    }
    if ([out.registered, out.accredited, out.rejected, out.totalValid].some((n) => Number.isNaN(n))) throw new SmsDecodeError('Missing header figure');
    return out;
  }
  if (head === 'I1') {
    const puCode = tok.shift() ?? '';
    if (!parsePuCode(puCode)) throw new SmsDecodeError('Bad polling unit code');
    const catTok = tok.shift() ?? '';
    const sevTok = tok.shift() ?? '';
    const cat = catTok.startsWith('T') ? categoryBySms(catTok.slice(1)) : undefined;
    const sev = sevTok.startsWith('S') ? LETTER_SEV[sevTok.slice(1)] : undefined;
    if (!cat || !sev) throw new SmsDecodeError('Bad category or severity');
    return { kind: 'incident', puCode, category: cat.code, severity: sev, agentCode };
  }
  if (head === 'L1') {
    const puCode = tok.shift() ?? '';
    if (!parsePuCode(puCode)) throw new SmsDecodeError('Bad polling unit code');
    const n = tok.shift() ?? '';
    if (!/^N\d+$/.test(n)) throw new SmsDecodeError('Missing count number');
    const out: LiveCountSms = { kind: 'live_count', puCode, seq: Number(n.slice(1)), counts: {}, invalid: NaN, done: false, agentCode };
    for (const x of tok) {
      if (x === 'END') { out.done = true; continue; }
      const mm = /^([A-Z]+)(\d+)$/.exec(x);
      if (!mm) throw new SmsDecodeError(`Bad field ${x}`);
      if (mm[1] === 'IV') out.invalid = Number(mm[2]);
      else out.counts[mm[1]] = Number(mm[2]);
    }
    if (Number.isNaN(out.invalid)) throw new SmsDecodeError('Missing invalid ballots');
    return out;
  }
  if (head === 'B1') {
    const rTok = tok.shift() ?? '';
    const r = CALLBACK_REASONS.find((x) => `R${x.sms}` === rTok);
    if (!r) throw new SmsDecodeError('Bad reason');
    return { kind: 'callback', reason: r.code, agentCode };
  }
  throw new SmsDecodeError('Unknown message type');
}

// ---------------------------------------------------------------------------
// Nigerian phone numbers
// ---------------------------------------------------------------------------

/** Normalise to E.164 (+234...). Returns null if not a valid Nigerian mobile. */
export function normaliseNgPhone(raw: string): string | null {
  let d = raw.replace(/[^0-9+]/g, '');
  if (d.startsWith('+')) d = d.slice(1);
  if (d.startsWith('234')) d = d.slice(3);
  if (d.startsWith('0')) d = d.slice(1);
  if (!/^[789][01]\d{8}$/.test(d)) return null;
  return `+234${d}`;
}

// ---------------------------------------------------------------------------
// Situation-room map colours (dashboard and agent app use the same rules)
// ---------------------------------------------------------------------------

export interface AreaIssues { open: number; critical: number; high: number; medium: number; low: number }
export type MapLayer = 'issues' | 'votes' | 'reporting';

/** Weighted open-issue score: a critical case outweighs several minor ones. */
export function issueScore(i: AreaIssues): number {
  return i.critical * 8 + i.high * 4 + i.medium * 2 + i.low;
}

/** Issue heat bands, calm to severe. Any open critical case shows as the darkest band. */
export const ISSUE_BANDS = [
  { label: 'No open issues', colour: '#dfeee2' },
  { label: 'Minor', colour: '#fde68a' },
  { label: 'Several', colour: '#fb923c' },
  { label: 'Serious', colour: '#e5484d' },
  { label: 'Critical open', colour: '#8f1d1d' },
] as const;

export function issueBand(i: AreaIssues): number {
  if (i.critical > 0) return 4;
  const s = issueScore(i);
  return s === 0 ? 0 : s <= 3 ? 1 : s <= 9 ? 2 : 3;
}

/** Distinct, party-neutral colours given out in ballot order; a client can set its own per party. */
const PARTY_PALETTE = ['#2563eb', '#16a34a', '#dc2626', '#9333ea', '#ea580c', '#0891b2', '#ca8a04', '#db2777', '#4b5563', '#65a30d'];
export function partyColour(party: string, ballotOrder: string[], overrides: Record<string, string> = {}): string {
  if (overrides[party]) return overrides[party];
  const i = ballotOrder.indexOf(party);
  if (i >= 0) return PARTY_PALETTE[i % PARTY_PALETTE.length];
  let h = 0;
  for (const c of party) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return PARTY_PALETTE[h % PARTY_PALETTE.length];
}

/** Votes layer: stronger fill for a wider lead (margin is the lead over second place as a share of votes). */
export function leadOpacity(margin: number): number {
  return Math.round((0.3 + 0.6 * Math.min(1, Math.max(0, margin) * 2.5)) * 100) / 100;
}

/** Reporting layer: share of polling units with a result, in five blue steps. */
export const REPORTING_BANDS = ['#eef2f7', '#c6dbef', '#9ecae1', '#4292c6', '#08519c'] as const;
export function reportingBand(reported: number, units: number): number {
  if (!units || !reported) return 0;
  const r = reported / units;
  return r < 0.25 ? 1 : r < 0.5 ? 2 : r < 0.9 ? 3 : 4;
}

// ---------------------------------------------------------------------------
// Check-in location: is the agent within their own area?
// ---------------------------------------------------------------------------

export type Geo = { type: 'Polygon'; coordinates: number[][][] } | { type: 'MultiPolygon'; coordinates: number[][][][] };

/** Metres between two points (haversine). */
export function metres(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const r = (d: number) => (d * Math.PI) / 180;
  const h = Math.sin(r(b.lat - a.lat) / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(r(b.lng - a.lng) / 2) ** 2;
  return Math.round(2 * 6371000 * Math.asin(Math.sqrt(h)));
}

function inRing(lng: number, lat: number, ring: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > lat) !== (yj > lat) && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
/** Is the point inside a GeoJSON polygon or multipolygon (holes respected)? */
export function pointInGeometry(lat: number, lng: number, g: Geo): boolean {
  const polys = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
  return polys.some(([outer, ...holes]) => inRing(lng, lat, outer) && !holes.some((h) => inRing(lng, lat, h)));
}

/**
 * What a check-in is compared against, best first: the ward outline; else the polling unit's own position
 * (within UNIT_RADIUS_M); else the LGA outline; else the state outline. Whichever the data has.
 */
export interface CheckinFence {
  level: 'ward' | 'unit' | 'lga' | 'state';
  code: string;
  name: string;
  geometry?: Geo | null;
  center?: { lat: number; lng: number } | null;
}
export const UNIT_RADIUS_M = 1500;

export interface CheckinJudgement { inside: boolean | null; distance: number | null; against: CheckinFence['level'] | null }

/** inside: true/false, or null when there is no location or nothing to compare with. */
export function judgeCheckin(fence: CheckinFence | null | undefined, pos: { lat?: number | null; lng?: number | null }): CheckinJudgement {
  if (!fence) return { inside: null, distance: null, against: null };
  if (pos.lat == null || pos.lng == null) return { inside: null, distance: null, against: fence.level };
  const p = { lat: pos.lat, lng: pos.lng };
  const distance = fence.center ? metres(p, fence.center) : null;
  if (fence.level === 'unit') return { inside: distance != null && distance <= UNIT_RADIUS_M, distance, against: 'unit' };
  if (!fence.geometry) return { inside: null, distance, against: fence.level };
  return { inside: pointInGeometry(p.lat, p.lng, fence.geometry), distance, against: fence.level };
}

// ---------------------------------------------------------------------------
// Place names for display
// ---------------------------------------------------------------------------

const ROMAN = /^(i{1,3}|iv|v|vi{1,3}|ix|x{1,3})$/i;
// Common short forms in INEC unit and ward names, kept in capitals
const ABBREV = new Set(['FCT', 'LGA', 'LGEA', 'UBE', 'JSS', 'SSS', 'GSS', 'GDSS', 'GJSS', 'GGSS', 'GSSS', 'LEA', 'PS', 'PRY', 'NYSC', 'ECWA', 'RCM', 'CAC', 'UMCA', 'NEPA', 'NITEL', 'NNPC', 'PHC', 'MCH', 'GRA', 'II', 'III']);

/**
 * Tidies a place name for people to read: INEC lists are often in capitals ("TUDUN WADA" -> "Tudun Wada"),
 * keeping roman numerals ("Laru II") and the usual short forms ("LGEA Pri. Sch.") as they are written.
 */
export function placeName(raw: string | null | undefined): string {
  const s = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  const shouting = s === s.toUpperCase() && /[A-Z]{3}/.test(s);
  return s.replace(/[A-Za-z][A-Za-z']*/g, (w) => {
    if (ROMAN.test(w)) return w.toUpperCase();
    if (!shouting) return w;
    if (ABBREV.has(w.toUpperCase())) return w.toUpperCase();
    return w[0].toUpperCase() + w.slice(1).toLowerCase();
  });
}

// ---------------------------------------------------------------------------
// Polling-day figures (EC8A summary, sent stage by stage)
// ---------------------------------------------------------------------------

/** EC8A summary figures by item number. `used` (item 8) is spoiled + rejected + total valid. */
export interface UnitFigures {
  registered?: number;        // 1 voters on the register
  accredited?: number;        // 2 accredited voters
  ballots_received?: number;  // 3 ballot papers issued to the polling unit
  unused?: number;            // 4 unused ballot papers
  spoiled?: number;           // 5 spoiled ballot papers
  rejected?: number;          // 6 rejected ballots
  total_valid?: number;       // 7 total valid votes
  used?: number;              // 8 total used ballot papers, as announced (when it differs from 5 + 6 + 7)
}
export const UNIT_FIGURE_ITEMS: { key: keyof UnitFigures; item: number; label: string }[] = [
  { key: 'registered', item: 1, label: 'Voters on the register' },
  { key: 'accredited', item: 2, label: 'Accredited voters' },
  { key: 'ballots_received', item: 3, label: 'Ballot papers issued to the polling unit' },
  { key: 'unused', item: 4, label: 'Unused ballot papers' },
  { key: 'spoiled', item: 5, label: 'Spoiled ballot papers' },
  { key: 'rejected', item: 6, label: 'Rejected ballots' },
  { key: 'total_valid', item: 7, label: 'Total valid votes' },
  { key: 'used', item: 8, label: 'Total used ballot papers' },
];
export const UNIT_FIGURE_KEYS = UNIT_FIGURE_ITEMS.map((i) => i.key);

const has = (n: number | undefined | null): n is number => typeof n === 'number' && Number.isFinite(n);

/** Item 8 as it should be: spoiled + rejected + total valid (null until all three are known). */
export function usedBallots(f: UnitFigures): number | null {
  return has(f.spoiled) && has(f.rejected) && has(f.total_valid) ? f.spoiled + f.rejected + f.total_valid : null;
}

export type FigureFlag =
  | 'over_registered' | 'over_accredited' | 'ballots_unbalanced' | 'used_mismatch'
  | 'very_high_turnout' | 'low_turnout' | 'stronghold_low_turnout' | 'accreditation_dropped';

export interface FigureFlagResult { flag: FigureFlag; message: string; details: Record<string, unknown> }

/** Thresholds for turnout flags (share of the register). */
export const TURNOUT = { veryHigh: 0.9, veryLow: 0.1, strongholdFraction: 0.5, strongholdShare: 0.5, minRegister: 50 };

/**
 * Problems shown by a unit's figures. Used on the phone (as warnings while typing) and on the server (as flags
 * raised to the situation room). `final` means accreditation has closed (close-of-poll or result figures).
 * `baseline` is the same unit in the previous election, when known; `previousAccredited` the last figure sent.
 */
export function figureFlags(f: UnitFigures, opts: {
  final?: boolean; previousAccredited?: number | null;
  baseline?: { turnout: number | null; ownShare: number | null } | null;
} = {}): FigureFlagResult[] {
  const out: FigureFlagResult[] = [];
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  if (has(f.accredited) && has(f.registered) && f.accredited > f.registered) {
    out.push({ flag: 'over_registered', message: `Accredited (${f.accredited}) is more than voters on the register (${f.registered})`,
      details: { accredited: f.accredited, registered: f.registered } });
  }
  if (has(f.accredited) && has(f.rejected) && has(f.total_valid) && f.rejected + f.total_valid > f.accredited) {
    out.push({ flag: 'over_accredited', message: `Rejected + valid (${f.rejected + f.total_valid}) is more than accredited voters (${f.accredited})`,
      details: { accredited: f.accredited, counted: f.rejected + f.total_valid } });
  }
  const used = usedBallots(f);
  if (used !== null && has(f.unused) && has(f.ballots_received) && used + f.unused !== f.ballots_received) {
    out.push({ flag: 'ballots_unbalanced',
      message: `Used (${used}) + unused (${f.unused}) = ${used + f.unused}, but ${f.ballots_received} ballot papers were issued`,
      details: { received: f.ballots_received, used, unused: f.unused, difference: used + f.unused - f.ballots_received } });
  }
  if (used !== null && has(f.used) && f.used !== used) {
    out.push({ flag: 'used_mismatch', message: `Announced used ballot papers (${f.used}) differ from spoiled + rejected + valid (${used})`,
      details: { announced: f.used, computed: used } });
  }
  if (has(opts.previousAccredited) && has(f.accredited) && f.accredited < opts.previousAccredited) {
    out.push({ flag: 'accreditation_dropped', message: `Accredited went down from ${opts.previousAccredited} to ${f.accredited}`,
      details: { before: opts.previousAccredited, now: f.accredited } });
  }
  if (opts.final && has(f.accredited) && has(f.registered) && f.registered >= TURNOUT.minRegister && f.accredited <= f.registered) {
    const turnout = f.accredited / f.registered;
    if (turnout > TURNOUT.veryHigh) {
      out.push({ flag: 'very_high_turnout', message: `Turnout ${pct(turnout)} of the register`, details: { turnout } });
    }
    if (turnout < TURNOUT.veryLow) {
      out.push({ flag: 'low_turnout', message: `Turnout only ${pct(turnout)} of the register`, details: { turnout } });
    }
    const b = opts.baseline;
    if (b && has(b.turnout) && has(b.ownShare) && b.ownShare >= TURNOUT.strongholdShare && turnout < b.turnout * TURNOUT.strongholdFraction) {
      out.push({ flag: 'stronghold_low_turnout',
        message: `Turnout ${pct(turnout)}, less than half of last time (${pct(b.turnout)}) in a unit where we had ${pct(b.ownShare)} of the votes`,
        details: { turnout, baselineTurnout: b.turnout, ownShare: b.ownShare } });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Election day at a polling unit: fixed stages, the events that move a unit
// between them, and the template of questions and custom events (kept in the
// database, edited in Rumfa Console). Stages and built-in events stay in code:
// each one switches app behaviour (voting turns on accreditation figures,
// counting the live count, announced the result form, cancelled closes it).
// ---------------------------------------------------------------------------

export const UNIT_STAGES = ['setup', 'voting', 'stopped', 'closed', 'counting', 'announced', 'done', 'postponed', 'not_held', 'cancelled'] as const;
export type UnitStage = (typeof UNIT_STAGES)[number];
/** Stages that end the day at the unit early */
export const UNIT_STAGE_ENDS: UnitStage[] = ['postponed', 'not_held', 'cancelled'];
export const UNIT_STAGE_TITLES: Record<UnitStage, string> = {
  setup: 'Setting up', voting: 'Accreditation and voting', stopped: 'Stopped', closed: 'Voting closed', counting: 'Counting',
  announced: 'Result announced', done: 'After the result', postponed: 'Postponed', not_held: 'Not held', cancelled: 'Cancelled',
};
/** The six steps of the progress strip; stopped counts as the stage it interrupted */
export const UNIT_STRIP: UnitStage[] = ['setup', 'voting', 'closed', 'counting', 'announced', 'done'];

export interface DayEventReason { code: string; label: string; category: string; severity?: Severity }
export interface DayEventDef {
  code: string;
  label: string;
  /** Stages it can be reported from */
  from: UnitStage[];
  /** Where it moves the unit; 'back' returns to the stage before the stop; none: the stage stays */
  to?: UnitStage | 'back';
  /** Opens a case in this category (or the chosen reason's) */
  category?: string;
  severity?: Severity;
  reasons?: DayEventReason[];
  /** Closes the case the stop opened, with the agent's words */
  resolves?: boolean;
  /** What the agent must say: a note (required) or nothing */
  note?: 'required' | 'optional';
  notePrompt?: string;
  tone: 'go' | 'bad' | 'plain';
  /** Only offered while stopped for this reason */
  whenStoppedBy?: 'bvas' | 'other';
}

export const DAY_EVENTS: DayEventDef[] = [
  { code: 'voting_started', label: 'Voting has started', from: ['setup'], to: 'voting', tone: 'go' },
  { code: 'not_held', label: 'It did not hold', from: ['setup'], to: 'not_held', tone: 'bad', category: 'materials_late', severity: 'high',
    note: 'required', notePrompt: 'Why did it not hold?' },
  { code: 'postponed', label: 'Moved to tomorrow', from: ['setup', 'voting', 'stopped', 'closed', 'counting'], to: 'postponed', tone: 'plain',
    note: 'optional', notePrompt: 'Who said so, and why?' },
  { code: 'bvas_stopped', label: 'BVAS stopped', from: ['voting'], to: 'stopped', tone: 'plain', category: 'bvas_failure' },
  { code: 'disrupted', label: 'Disrupted', from: ['voting', 'closed', 'counting'], to: 'stopped', tone: 'bad', note: 'optional', notePrompt: 'What happened?', reasons: [
    { code: 'snatched', label: 'Ballot box snatched', category: 'ballot_snatching', severity: 'critical' },
    { code: 'violence', label: 'Violence or attack', category: 'violence', severity: 'critical' },
    { code: 'thugs', label: 'Thugs or intimidation', category: 'thugs', severity: 'high' },
    { code: 'other', label: 'Something else', category: 'other', severity: 'high' },
  ] },
  { code: 'working_again', label: 'Working again', from: ['stopped'], to: 'back', resolves: true, note: 'required', notePrompt: 'What happened?', tone: 'go', whenStoppedBy: 'bvas' },
  { code: 'bvas_replaced', label: 'BVAS replaced', from: ['stopped'], to: 'back', resolves: true, note: 'required', notePrompt: 'What happened?', tone: 'plain', whenStoppedBy: 'bvas' },
  { code: 'resumed', label: 'Started again', from: ['stopped'], to: 'back', resolves: true, note: 'required', notePrompt: 'What happened?', tone: 'go', whenStoppedBy: 'other' },
  { code: 'cancelled', label: 'Cancelled at this unit', from: ['voting', 'stopped', 'closed', 'counting'], to: 'cancelled', tone: 'bad',
    category: 'result_dispute', severity: 'high', note: 'required', notePrompt: 'Why was it cancelled?' },
  { code: 'voting_closed', label: 'Voting has closed', from: ['voting'], to: 'closed', tone: 'go' },
  { code: 'counting_started', label: 'Counting has started', from: ['closed'], to: 'counting', tone: 'go' },
  { code: 'result_announced', label: 'Result announced', from: ['counting'], to: 'announced', tone: 'go' },
  { code: 'sheet_snatched', label: 'Sheet or box snatched', from: ['announced', 'done'], tone: 'bad', category: 'ballot_snatching', severity: 'critical',
    note: 'optional', notePrompt: 'What happened?' },
  { code: 'resumed_next_day', label: 'Voting continues today', from: ['postponed'], to: 'setup', tone: 'go' },
];
export const dayEvent = (code: string) => DAY_EVENTS.find((e) => e.code === code);

/** A question in the day template. Codes never change meaning: answers are stored by code. */
export interface DayQuestion {
  code: string;
  phase: 'before' | 'day' | 'after';
  /** before: ready | eve; day: a unit stage; after: sheet | witness | stipend */
  stage: string;
  text: string;
  text_ha?: string;
  hint?: string;
  kind: 'yesno' | 'time' | 'number' | 'choice';
  /** Good answer first: what "yes" and "no" say */
  yes?: string; no?: string;
  /** Choices (kind choice), or the items to look for (yesno on the opening card): tapped ones say what is missing */
  options?: { code: string; label: string; category?: string }[];
  /** The problem a "no" means: a case in this category */
  problem?: string;
  /** auto: the case opens on the answer; offer: the agent is asked first */
  raise?: 'auto' | 'offer';
  severity?: Severity;
  /** Shown on the opening "is all of this true?" card */
  card?: boolean;
  /** Before election day: a "no" goes to the coordinator (urgent: they are asked to call); self: only the agent can fix it */
  readiness?: 'coordinator' | 'urgent' | 'self';
  /** What a sorted readiness problem says, e.g. "No agent tag" */
  problemTitle?: string;
  off?: boolean;
}
export interface DayCustomEvent { code: string; label: string; stages: UnitStage[]; category?: string; severity?: Severity; note?: 'required' | 'optional'; off?: boolean }
export interface DayTemplate {
  v: 1;
  questions: DayQuestion[];
  /** Built-in events: order and wording only (they cannot be removed) */
  events: { order: string[]; labels: Record<string, string> };
  custom: DayCustomEvent[];
  /** Minutes between "accredited so far" prompts while voting */
  accreditationEvery: number;
}

export const MATERIALS = ['BVAS', 'Ballot papers', 'EC8A result sheets', 'Ballot box', 'Voting cubicle', 'Indelible ink', 'Stamp and ink pad', 'Register of voters'];

/** The general-election template every new election starts from (same codes as the agent checklist always used) */
export const DEFAULT_DAY_TEMPLATE: DayTemplate = {
  v: 1,
  accreditationEvery: 120,
  events: { order: DAY_EVENTS.map((e) => e.code), labels: {} },
  custom: [
    { code: 'agents_sent_out', label: 'Agents sent out', stages: ['voting', 'closed', 'counting'], category: 'agent_denied', severity: 'high' },
    { code: 'vote_buying', label: 'Vote buying seen', stages: ['setup', 'voting'], category: 'vote_buying', severity: 'medium' },
  ],
  questions: [
    { code: 'unit_confirmed', phase: 'before', stage: 'ready', kind: 'yesno', text: 'Is this your polling unit?', yes: 'That is right', no: 'Not my unit',
      readiness: 'urgent', problemTitle: 'Says this is not their unit' },
    { code: 'agent_tag', phase: 'before', stage: 'ready', kind: 'yesno', text: 'Do you have your INEC agent tag?', yes: 'I have it', no: 'Not yet',
      readiness: 'coordinator', problemTitle: 'No INEC agent tag' },
    { code: 'training_done', phase: 'before', stage: 'ready', kind: 'yesno', text: 'Have you done the agent training?', yes: 'Done', no: 'Not yet',
      readiness: 'coordinator', problemTitle: 'Not trained' },
    { code: 'phone_ready', phase: 'before', stage: 'eve', kind: 'yesno', text: 'Are your phone and power bank charged?', yes: 'Charged', no: 'Not yet',
      readiness: 'self', problemTitle: 'Phone not charged' },
    { code: 'data_received', phase: 'before', stage: 'eve', kind: 'yesno', text: 'Do you have data on this phone?', yes: 'Yes', no: 'No data',
      readiness: 'coordinator', problemTitle: 'No data' },
    { code: 'agent_allowed', phase: 'day', stage: 'setup', kind: 'yesno', text: 'You were allowed in as party agent', yes: 'Allowed in', no: 'Refused',
      problem: 'agent_denied', raise: 'auto', card: true },
    { code: 'officials_present', phase: 'day', stage: 'setup', kind: 'yesno', text: 'All 4 polling officials are here', yes: 'All here', no: 'Some missing',
      problem: 'materials_late', raise: 'auto', card: true },
    { code: 'materials_present', phase: 'day', stage: 'setup', kind: 'yesno', text: 'The voting materials are here', yes: 'All here', no: 'Some missing',
      problem: 'materials_late', raise: 'auto', card: true, options: MATERIALS.map((m) => ({ code: m.toLowerCase().replace(/[^a-z0-9]+/g, '_'), label: m })) },
    { code: 'security_present', phase: 'day', stage: 'setup', kind: 'yesno', text: 'Security is here', yes: 'Present', no: 'Not present',
      problem: 'thugs', raise: 'offer', severity: 'medium', card: true },
    { code: 'bvas_working', phase: 'day', stage: 'voting', kind: 'yesno', text: 'Is the BVAS working?', yes: 'Working', no: 'Not working', problem: 'bvas_failure', raise: 'auto' },
    { code: 'voters_turned_away', phase: 'day', stage: 'closed', kind: 'yesno', text: 'Were registered voters turned away?', yes: 'All could vote', no: 'Some turned away',
      problem: 'voters_turned_away', raise: 'auto' },
    { code: 'count_public', phase: 'day', stage: 'counting', kind: 'yesno', text: 'Is counting done in public?', yes: 'In public', no: 'Not in public',
      problem: 'result_dispute', raise: 'auto' },
    { code: 'ec8a_signed', phase: 'day', stage: 'done', kind: 'yesno', text: 'Did you sign the EC8A and get your copy?', yes: 'Signed, I have my copy', no: 'No copy given',
      problem: 'result_dispute', raise: 'auto' },
    { code: 'ec60e_posted', phase: 'day', stage: 'done', kind: 'yesno', text: 'Was the result poster (EC60E) put up?', yes: 'Put up', no: 'Not put up',
      problem: 'result_not_posted', raise: 'offer' },
    { code: 'irev_upload', phase: 'day', stage: 'done', kind: 'yesno', text: 'Did you see the sheet uploaded with the BVAS?', yes: 'Uploaded', no: 'Not uploaded',
      problem: 'upload_failed', raise: 'offer' },
    { code: 'ec8a_handed', phase: 'after', stage: 'sheet', kind: 'yesno', text: 'Did you hand your EC8A copy to your coordinator?', hint: 'Tribunals accept the paper copy as evidence.',
      yes: 'Handed in', no: 'Not yet' },
    { code: 'stipend_received', phase: 'after', stage: 'stipend', kind: 'yesno', text: 'Have you received your stipend?', yes: 'Received', no: 'Not yet' },
  ],
};

/** The events a unit in this stage can report, in the template's order (built-in first, then custom ones that apply) */
export function eventsFor(stage: UnitStage, t: DayTemplate, stoppedBy?: 'bvas' | 'other' | null): { code: string; label: string; tone: 'go' | 'bad' | 'plain'; builtin: boolean }[] {
  const order = t.events.order.length ? t.events.order : DAY_EVENTS.map((e) => e.code);
  const built = order.map(dayEvent).filter((e): e is DayEventDef => !!e)
    .filter((e) => e.from.includes(stage) && (!e.whenStoppedBy || !stoppedBy || e.whenStoppedBy === stoppedBy))
    .map((e) => ({ code: e.code, label: t.events.labels[e.code] || e.label, tone: e.tone, builtin: true }));
  const custom = t.custom.filter((c) => !c.off && c.stages.includes(stage)).map((c) => ({ code: c.code, label: c.label, tone: 'plain' as const, builtin: false }));
  return [...built, ...custom];
}

/** Checks a template from Console before it is saved: codes unique, built-in events all there, stages known */
export function checkDayTemplate(t: DayTemplate): string[] {
  const errs: string[] = [];
  const codes = new Set<string>();
  for (const q of t.questions ?? []) {
    if (!/^[a-z][a-z0-9_]{1,39}$/.test(q.code)) errs.push(`Question code "${q.code}" must be lower case letters, digits and _`);
    if (codes.has(q.code)) errs.push(`Question code "${q.code}" is used twice`);
    codes.add(q.code);
    if (!q.text?.trim()) errs.push(`Question "${q.code}" has no wording`);
    if (q.phase === 'day' && !(UNIT_STAGES as readonly string[]).includes(q.stage)) errs.push(`Question "${q.code}" is in an unknown stage`);
    if (q.kind === 'choice' && !(q.options?.length)) errs.push(`Question "${q.code}" needs choices`);
  }
  for (const e of DAY_EVENTS) if (!t.events?.order?.includes(e.code)) errs.push(`Built-in event "${e.code}" is missing`);
  for (const c of t.custom ?? []) {
    if (dayEvent(c.code) || codes.has(c.code)) errs.push(`Event code "${c.code}" is already used`);
    if (!c.label?.trim()) errs.push(`Event "${c.code}" has no wording`);
    if (!c.stages?.length) errs.push(`Event "${c.code}" is in no stage`);
  }
  return errs;
}
