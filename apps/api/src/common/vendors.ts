// SMS and top-up providers, shared by the API (Console settings, balances, data bundles) and the worker (sending).
// Which ones are used, and in which order, is chosen in the Rumfa Console (platform_settings 'providers'); their
// keys stay in the server environment. A provider "refusing" (VendorError with definite = true) means nothing was
// sent or charged, so the next one may be tried; anything else (no answer, a server error) is not known and must
// never be resent to another provider.

type Q = (sql: string, params?: unknown[]) => Promise<any[]>;
export type Service = 'sms' | 'topups';

export interface VendorInfo { id: string; name: string; services: Service[]; does: string; env: string[];
  /** A service that needs more settings than the provider's basics */
  serviceEnv?: Partial<Record<Service, string[]>> }
export const VENDORS: VendorInfo[] = [
  { id: 'bulksmsnigeria', name: 'BulkSMSNigeria', services: ['sms'], does: 'SMS, with delivery reports',
    env: ['BULKSMSNIGERIA_TOKEN', 'BULKSMSNIGERIA_SENDER'] },
  { id: 'airtimenigeria', name: 'AirtimeNigeria', services: ['topups'], does: 'Airtime on all four networks; data on MTN, Airtel and Glo (no 9mobile data); delivery reports',
    env: ['AIRTIMENIGERIA_TOKEN'] },
  { id: 'vtpass', name: 'VTpass', services: ['topups'], does: 'Airtime and data on all four networks', env: ['VTPASS_API_KEY', 'VTPASS_SECRET_KEY'] },
  { id: 'africastalking', name: "Africa's Talking", services: ['sms', 'topups'], does: 'SMS (once AT_SENDER_ID is an approved sender ID), and airtime (no data)',
    env: ['AT_API_KEY'],
    // Without an approved sender ID Africa's Talking still answers "Success" but Nigerian networks don't deliver the
    // SMS, so nothing else would be tried: it is not used for SMS until the sender ID is set
    serviceEnv: { sms: ['AT_API_KEY', 'AT_SENDER_ID'] } },
];
/** Used when nothing has been chosen in the Console yet */
export const DEFAULT_ORDER: Record<Service, string[]> = { sms: ['bulksmsnigeria', 'africastalking'], topups: ['airtimenigeria', 'vtpass', 'africastalking'] };
export const MAX_PROVIDERS = 3;

const env = (k: string) => process.env[k] ?? '';
/** Settings a provider still needs (for one service, when that service needs more than the provider's basics) */
export function missingEnv(id: string, service?: Service): string[] {
  const v = VENDORS.find((x) => x.id === id);
  return ((service && v?.serviceEnv?.[service]) ?? v?.env ?? []).filter((k) => !env(k));
}
export function isConfigured(id: string, service?: Service) { return !!VENDORS.find((v) => v.id === id) && missingEnv(id, service).length === 0; }

/** A valid order for a service (known, able to do it, no repeats, at most 3); throws with the problem in plain words */
export function checkOrder(service: Service, v: unknown): string[] {
  if (!Array.isArray(v) || !v.length) throw new Error(`Choose at least one provider for ${service === 'sms' ? 'SMS' : 'airtime and data'}`);
  if (v.length > MAX_PROVIDERS) throw new Error(`At most ${MAX_PROVIDERS} providers`);
  const out: string[] = [];
  for (const id of v) {
    const p = VENDORS.find((x) => x.id === id);
    if (!p || !p.services.includes(service)) throw new Error(`${String(id)} can't send ${service === 'sms' ? 'SMS' : 'airtime or data'}`);
    if (out.includes(id)) throw new Error(`${p.name} is listed twice`);
    out.push(id);
  }
  return out;
}

/** The chosen order (as saved, whether or not each one is set up) */
export async function savedOrder(q: Q): Promise<Record<Service, string[]>> {
  const [row] = await q(`select value from public.platform_settings where key = 'providers'`);
  const v = row?.value ?? {};
  const pick = (s: Service) => { try { return checkOrder(s, v[s]); } catch { return DEFAULT_ORDER[s]; } };
  return { sms: pick('sms'), topups: pick('topups') };
}

/**
 * SMS at night. MTN stops delivering BulkSMSNigeria's regular route from about 7:45pm to 8am (Lagos time): those
 * messages are "sent" and charged but arrive in the morning. At night either
 *   next    – the next provider sends it (BulkSMSNigeria only if every other one refuses: late beats never), or
 *   gateway – BulkSMSNigeria sends it on another route (its corporate route, which MTN delivers at night), or
 *   off     – no change.
 */
export interface SmsNight { mode: 'off' | 'next' | 'gateway'; gateway: string; from: string; to: string; mtnOnly: boolean }
export const DEFAULT_NIGHT: SmsNight = { mode: 'next', gateway: '', from: '19:45', to: '08:00', mtnOnly: false };
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** A valid night rule; throws with the problem in plain words */
export function checkNight(v: unknown): SmsNight {
  const o = (v && typeof v === 'object' ? v : {}) as Partial<SmsNight>;
  const n: SmsNight = { ...DEFAULT_NIGHT, ...o, gateway: String(o.gateway ?? '').trim(), mtnOnly: !!o.mtnOnly };
  if (!['off', 'next', 'gateway'].includes(n.mode)) throw new Error('Choose what happens to SMS at night');
  if (!HHMM.test(n.from) || !HHMM.test(n.to) || n.from === n.to) throw new Error('Night hours: two different times, like 19:45 and 08:00');
  if (n.mode === 'gateway' && !/^[A-Za-z0-9_-]{1,40}$/.test(n.gateway)) throw new Error("Enter BulkSMSNigeria's night route (gateway), e.g. direct-corporate");
  return { mode: n.mode, gateway: n.gateway, from: n.from, to: n.to, mtnOnly: n.mtnOnly };
}
export async function savedNight(q: Q): Promise<SmsNight> {
  const [row] = await q(`select value from public.platform_settings where key = 'providers'`);
  try { return checkNight(row?.value?.smsNight ?? DEFAULT_NIGHT); } catch { return DEFAULT_NIGHT; }
}

/** Is it night (in Lagos, UTC+1) by this rule? */
export function isNight(n: SmsNight, now = new Date()): boolean {
  const m = (now.getUTCHours() * 60 + now.getUTCMinutes() + 60) % 1440;
  const [f, t] = [n.from, n.to].map((x) => Number(x.slice(0, 2)) * 60 + Number(x.slice(3)));
  return f < t ? m >= f && m < t : m >= f || m < t;
}

/** The providers to try for one SMS, in order, with the route to use (BulkSMSNigeria's night gateway) */
export function smsRoute(order: string[], night: SmsNight, phone: string, now = new Date()): { provider: string; gateway?: string }[] {
  const plain = order.map((provider) => ({ provider }));
  if (night.mode === 'off' || !order.includes('bulksmsnigeria') || !isNight(night, now)) return plain;
  if (night.mtnOnly && guessNetwork(phone) !== 'mtn') return plain;
  if (night.mode === 'gateway') return order.map((provider) => provider === 'bulksmsnigeria' ? { provider, gateway: night.gateway } : { provider });
  return [...order.filter((p) => p !== 'bulksmsnigeria'), 'bulksmsnigeria'].map((provider) => ({ provider }));
}

let cache: { at: number; order: Record<Service, string[]>; night: SmsNight } | null = null;
async function cached(q: Q) {
  if (!cache || Date.now() - cache.at > 20_000) cache = { at: Date.now(), order: await savedOrder(q), night: await savedNight(q) };
  return cache;
}
/** The providers to use, in order, leaving out those whose keys are not set (cached for 20 s) */
export async function providerOrder(q: Q, service: Service): Promise<string[]> {
  return (await cached(q)).order[service].filter((id) => isConfigured(id, service));
}
/** The night rule for SMS (cached for 20 s) */
export async function smsNight(q: Q): Promise<SmsNight> { return (await cached(q)).night; }
export function forgetProviderOrder() { cache = null; }

export class VendorError extends Error {
  /** definite: the provider refused, nothing was sent or charged (another provider may be tried) */
  constructor(message: string, readonly definite: boolean) { super(message); }
}

/** Where providers send delivery reports; none when this server can't be reached from the internet */
export function callbackUrl(path: string): string | undefined {
  const base = env('API_PUBLIC_URL').replace(/\/+$/, ''), key = env('WEBHOOK_KEY');
  if (!base || !key || /\/\/(localhost|127\.|0\.0\.0\.0|\[::1\])/.test(base)) return undefined;
  return `${base}/api/v1/webhooks/${path}?key=${encodeURIComponent(key)}`;
}

/** +2348031234567 → 08031234567 (what Nigerian vending APIs expect) */
export const localPhone = (p: string) => p.replace(/^\+?234/, '0');
/** The network a Nigerian number was issued on, from its prefix (a ported number may be on another one) */
const PREFIXES: Record<string, string[]> = {
  mtn: ['0703', '0704', '0706', '07025', '07026', '0803', '0806', '0810', '0813', '0814', '0816', '0903', '0906', '0913', '0916'],
  airtel: ['0701', '0708', '0802', '0808', '0812', '0901', '0902', '0904', '0907', '0911', '0912'],
  glo: ['0705', '0805', '0807', '0811', '0815', '0905', '0915'],
  '9mobile': ['0809', '0817', '0818', '0908', '0909'],
};
export function guessNetwork(phone: string): string | null {
  const p = localPhone(phone.replace(/[\s-]/g, ''));
  let best: string | null = null, len = 0;
  for (const [net, list] of Object.entries(PREFIXES)) for (const x of list) if (p.startsWith(x) && x.length > len) { best = net; len = x.length; }
  return best;
}
/** +2348031234567 → 2348031234567 */
export const intlPhone = (p: string) => p.replace(/^\+/, '').replace(/^0/, '234');

async function call(url: string, init: RequestInit, who: string): Promise<{ status: number; body: any }> {
  let res: Response;
  try { res = await fetch(url, { ...init, signal: AbortSignal.timeout(45_000) }); }
  catch (e) { throw new VendorError(`${who} did not answer (${(e as Error).message})`, false); }
  const text = await res.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text.slice(0, 200) }; }
  return { status: res.status, body };
}

// ---- BulkSMSNigeria (SMS) --------------------------------------------------------------------------
const bsnBase = () => (env('BULKSMSNIGERIA_BASE_URL') || 'https://www.bulksmsnigeria.com/api/v2').replace(/\/+$/, '');
const bsnHeaders = () => ({ Authorization: `Bearer ${env('BULKSMSNIGERIA_TOKEN')}`, Accept: 'application/json', 'Content-Type': 'application/json' });

/**
 * BulkSMSNigeria's route for one-time codes (sign-in, activation). Their rules: codes and other transactional messages
 * must go on the corporate/OTP route (gateway corporate, direct-corporate or otp), which also reaches DND numbers; on
 * the default route (direct-refund) they are accepted but may never arrive. BULKSMSNIGERIA_OTP_GATEWAY changes it.
 */
export const bsnOtpGateway = () => env('BULKSMSNIGERIA_OTP_GATEWAY') || 'otp';

export async function bulkSmsNigeriaSend(to: string, text: string, reference?: string, gateway?: string): Promise<{ ref: string | null; cost: number | null; notice?: string }> {
  const body: Record<string, unknown> = { from: env('BULKSMSNIGERIA_SENDER'), to: intlPhone(to), body: text };
  // Route: the night route when it's night (Console), else BULKSMSNIGERIA_GATEWAY; when left out BulkSMSNigeria
  // picks its regular route (direct-refund for API sends)
  const route = gateway || env('BULKSMSNIGERIA_GATEWAY');
  if (route) body.gateway = route;
  if (reference) body.customer_reference = reference;
  const cb = callbackUrl('bulksmsnigeria');
  if (cb) body.callback_url = cb;
  const r = await call(`${bsnBase()}/sms`, { method: 'POST', headers: bsnHeaders(), body: JSON.stringify(body) }, 'BulkSMSNigeria');
  const code = r.body?.code ?? r.body?.error?.code;
  if (r.status === 409 || code === 'BSNG-2012') return { ref: null, cost: null };   // the same SMS was sent a moment ago
  // Accepted (HTTP 2xx and not an explicit error): it is sent and charged, whatever words the reply uses.
  // Treating such a reply as a failure would send the SMS again through the next provider.
  const said = String(r.body?.status ?? '').toLowerCase();
  if (r.status < 300 && !['error', 'failed', 'fail', 'false'].includes(said) && r.body?.success !== false) {
    const d = r.body?.data ?? r.body ?? {};
    const m = Array.isArray(d) ? d[0] ?? {} : d;
    // The corporate/OTP route skips numbers on networks where the sender ID isn't approved for it, or falls back to
    // the default route: say so, it explains a code that never arrives
    const skipped = m.skipped_recipients ?? d.skipped_recipients ?? r.body?.skipped_recipients;
    const notice = [m.route_notice ?? d.route_notice ?? r.body?.route_notice,
      Array.isArray(skipped) && skipped.length ? `skipped: ${skipped.length} number(s) (sender ID not approved on that network for this route)` : null]
      .filter(Boolean).join(' · ') || undefined;
    return { ref: m.message_id ?? m.id ?? m.messageId ?? null, cost: num(m.cost ?? m.total_cost ?? r.body?.cost), ...(notice ? { notice: String(notice).slice(0, 300) } : {}) };
  }
  const fields = r.body?.data?.errors ? Object.values(r.body.data.errors).flat().join(' ') : '';
  const msg = [r.body?.error?.message ?? r.body?.message ?? (r.body?.raw ? `HTTP ${r.status} ${r.body.raw}` : `HTTP ${r.status}`), fields].filter(Boolean).join(': ');
  // 4xx (no funds, sender ID not approved, bad number, wrong token): refused, nothing sent
  throw new VendorError(`BulkSMSNigeria: ${msg}${code ? ` (${code})` : ''}`, r.status >= 400 && r.status < 500);
}
export async function bulkSmsNigeriaBalance(): Promise<number | null> {
  const r = await call(`${bsnBase()}/balance`, { headers: bsnHeaders() }, 'BulkSMSNigeria');
  const b = r.body?.data?.balance ?? r.body?.balance ?? r.body?.data;
  return num(b?.total_balance ?? b?.sms_wallet ?? b?.universal_wallet ?? (typeof b === 'number' || typeof b === 'string' ? b : null));
}

// ---- Africa's Talking (SMS, airtime) ---------------------------------------------------------------
const atBase = () => (env('AT_USERNAME') === 'sandbox' || !env('AT_USERNAME') ? 'https://api.sandbox.africastalking.com' : 'https://api.africastalking.com');
const atHeaders = () => ({ apiKey: env('AT_API_KEY'), Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' });

export async function africasTalkingSms(to: string, text: string): Promise<{ ref: string | null; cost: number | null }> {
  const body = new URLSearchParams({ username: env('AT_USERNAME') || 'sandbox', to, message: text });
  if (env('AT_SENDER_ID')) body.set('from', env('AT_SENDER_ID'));
  const r = await call(`${atBase()}/version1/messaging`, { method: 'POST', headers: atHeaders(), body }, "Africa's Talking");
  const x = r.body?.SMSMessageData?.Recipients?.[0];
  if (x && ['Success', 'Sent'].includes(x.status)) return { ref: x.messageId ?? null, cost: num(String(x.cost ?? '').replace(/[^0-9.]/g, '')) };
  throw new VendorError(`Africa's Talking: ${x?.status ?? r.body?.SMSMessageData?.Message ?? `HTTP ${r.status}`}`, r.status < 500);
}
export async function africasTalkingBalance(): Promise<number | null> {
  const r = await call(`${atBase()}/version1/user?username=${encodeURIComponent(env('AT_USERNAME') || 'sandbox')}`, { headers: atHeaders() }, "Africa's Talking");
  return num(String(r.body?.UserData?.balance ?? '').replace(/[^0-9.]/g, ''));
}

// ---- AirtimeNigeria (airtime, data) ----------------------------------------------------------------
const anBase = () => (env('AIRTIMENIGERIA_BASE_URL') || 'https://www.airtimenigeria.com/api/v1').replace(/\/+$/, '');
const anHeaders = () => ({ Authorization: `Bearer ${env('AIRTIMENIGERIA_TOKEN')}`, Accept: 'application/json', 'Content-Type': 'application/json' });
export const AN_NETWORKS = ['mtn', 'airtel', 'glo', '9mobile'];

/**
 * Airtime or a data bundle. AirtimeNigeria usually queues the order ("submitted"): the result comes later to the
 * callback. maxCost: the most we accept to pay (they drop the order rather than charge more).
 */
export async function airtimeNigeriaTopup(o: { kind: 'airtime' | 'data'; network: string | null; phone: string; amount: number;
  bundle?: string | null; maxCost: number; reference: string }): Promise<{ status: 'success' | 'pending'; ref: string | null; cost: number | null }> {
  const body: Record<string, unknown> = { phone: localPhone(o.phone), max_amount: String(o.maxCost), customer_reference: o.reference };
  const cb = callbackUrl('airtimenigeria');
  if (cb) body.callback_url = cb;
  if (o.kind === 'airtime') {
    if (!o.network || !AN_NETWORKS.includes(o.network)) throw new VendorError('AirtimeNigeria: the network of this line is not known', true);
    Object.assign(body, { network_operator: o.network, amount: o.amount });
  } else {
    if (!o.bundle) throw new VendorError(`AirtimeNigeria: no data bundle chosen for ${o.network ?? 'this network'}`, true);
    body.package_code = o.bundle;
  }
  const r = await call(`${anBase()}/${o.kind === 'airtime' ? 'airtime' : 'data'}`, { method: 'POST', headers: anHeaders(), body: JSON.stringify(body) }, 'AirtimeNigeria');
  if (r.status < 300 && r.body?.success === true) {
    const d = r.body.details ?? {};
    const delivered = String(d.delivery_status ?? d.order_status ?? '').toLowerCase() === 'success';
    return { status: delivered ? 'success' : 'pending', ref: d.reference ?? null, cost: num(d.total_cost) };
  }
  const msg = r.body?.message ?? `HTTP ${r.status}`;
  // An answer that says it failed (or 4xx: bad token, bad bundle, price above max): refused, nothing charged
  throw new VendorError(`AirtimeNigeria: ${msg}`, r.status < 500 && (r.body?.success === false || r.status >= 400));
}
export async function airtimeNigeriaBalance(): Promise<number | null> {
  const r = await call(`${anBase()}/balance`, { headers: anHeaders() }, 'AirtimeNigeria');
  return num(r.body?.universal_wallet?.balance);
}
export interface Bundle { code: string; name: string; price: number | null; validity: string | null }
let anPlans: { at: number; plans: Record<string, Bundle[]> } | null = null;
/** Data bundles by network (cached 10 minutes) */
export async function airtimeNigeriaBundles(fresh = false): Promise<Record<string, Bundle[]>> {
  if (!fresh && anPlans && Date.now() - anPlans.at < 600_000) return anPlans.plans;
  const r = await call(`${anBase()}/data/plans`, { headers: anHeaders() }, 'AirtimeNigeria');
  if (r.status >= 300 || !Array.isArray(r.body?.data)) throw new VendorError(`AirtimeNigeria: ${r.body?.message ?? `HTTP ${r.status}`}`, true);
  const plans: Record<string, Bundle[]> = {};
  for (const p of r.body.data) {
    const n = String(p.network_operator ?? '').toLowerCase();
    if (!AN_NETWORKS.includes(n) || !p.package_code) continue;
    (plans[n] ??= []).push({ code: p.package_code, name: p.plan_summary ?? p.package_code, price: num(p.agent_price ?? p.regular_price), validity: p.validity ?? null });
  }
  for (const n of Object.keys(plans)) plans[n].sort((a, b) => (a.price ?? 0) - (b.price ?? 0));
  anPlans = { at: Date.now(), plans };
  return plans;
}

/** Delivery report words → our status ('success' / 'failed'; null when still on its way) */
export function deliveryOutcome(s: unknown): 'success' | 'failed' | null {
  const v = String(s ?? '').toLowerCase();
  if (['success', 'successful', 'delivered', 'delivrd', 'completed'].includes(v)) return 'success';
  if (['failed', 'failure', 'undelivered', 'undeliv', 'rejected', 'expired', 'reversed', 'refunded', 'cancelled'].includes(v)) return 'failed';
  return null;
}

function num(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

export interface SmsSent { provider: string; ref: string | null; cost: number | null; notice?: string }
const SMS_SENDERS: Record<string, (to: string, text: string, reference?: string, gateway?: string) => Promise<{ ref: string | null; cost: number | null; notice?: string }>> = {
  bulksmsnigeria: bulkSmsNigeriaSend,
  africastalking: (to, text) => africasTalkingSms(to, text),
};

/**
 * One SMS through the providers chosen in Rumfa Console → Providers, in order: when one refuses (no funds, sender not
 * approved, bad number) the next is tried; at night BulkSMSNigeria's night route, or the next provider first.
 * Used by the worker's outbox and for sign-in codes (sent at once, not queued). opts.code: a one-time code (sign-in,
 * activation), which BulkSMSNigeria must send on its OTP route.
 */
export async function sendSmsVia(q: Q, to: string, text: string, reference?: string, opts: { code?: boolean } = {}): Promise<SmsSent> {
  const order = await providerOrder(q, 'sms');
  if (!order.length) throw new Error('No SMS provider is set up (Rumfa Console → Providers)');
  const errors: string[] = [];
  for (const { provider, gateway } of smsRoute(order, await smsNight(q), to)) {
    // A one-time code: BulkSMSNigeria's OTP route, day and night (its night route is for ordinary messages)
    const route = opts.code && provider === 'bulksmsnigeria' ? bsnOtpGateway() : gateway;
    try { return { provider, ...(await SMS_SENDERS[provider](to, text, reference, route)) }; }
    catch (e) {
      errors.push((e as Error).message);
      // Not known whether it went (no answer): don't send it again through another provider
      if (e instanceof VendorError && !e.definite) break;
    }
  }
  throw new Error(errors.join(' · '));
}
