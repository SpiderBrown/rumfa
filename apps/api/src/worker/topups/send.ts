// Sends approved airtime/data top-ups through the providers chosen in the Rumfa Console, in order (AirtimeNigeria,
// VTpass, Africa's Talking for airtime). Money rules:
//  - each top-up gets a fixed reference before its first try, reused on every retry (a provider sees the same order);
//  - a provider that refuses (nothing charged) → the next one is tried;
//  - no answer, or a server error → "unknown": never resent anywhere; someone checks it on the provider's site;
//  - VTpass orders still pending are re-checked; AirtimeNigeria reports back to its callback (unknown after 30 min).

import { json, log, one, q } from '../context';
import { VendorError, airtimeNigeriaTopup, localPhone, providerOrder } from '../../common/vendors';

interface Topup { id: string; tenant_id: string; batch_id: string; volunteer_id: string; phone: string; network: string | null;
  kind: 'airtime' | 'data'; amount_ngn: number; status: string; provider: string | null; provider_ref: string | null;
  request_id: string | null; idempotency_key: string; attempts: number; plan_id: string; updated_at: string }
interface Plan { data_plan_code: string | null; data_bundles: Record<string, Record<string, string>> | null }
type Outcome = { status: 'success' | 'pending'; ref: string | null; cost: number | null };
/** One top-up to send: a client's (public.topups) or one Rumfa staff send from the Console (public.topup_tests) */
export interface TopupOrder { id: string; kind: 'airtime' | 'data'; network: string | null; phone: string; amount_ngn: number }
/** The data bundle to buy from a provider for this order, with its price from the Console's list (null: none chosen) */
export type BundleFor = (provider: string) => Promise<{ code: string; price: number | null } | null>;
export type TopupResult = { status: 'success' | 'pending' | 'unknown' | 'failed'; provider: string | null; ref: string | null; cost: number | null; error: string | null };

// Keys are read when used (the API reads .env after this file is loaded)
const vtCfg = () => ({ baseUrl: process.env.VTPASS_BASE_URL || 'https://sandbox.vtpass.com/api',
  apiKey: process.env.VTPASS_API_KEY ?? '', secretKey: process.env.VTPASS_SECRET_KEY ?? '' });
const atCfg = () => ({ username: process.env.AT_USERNAME || 'sandbox', apiKey: process.env.AT_API_KEY ?? '' });

/** How long AirtimeNigeria has to report back before someone should check */
const REPORT_WAIT_MIN = 30;
/** A top-up left "sending" this long (the worker stopped mid-way) is unknown */
const STUCK_MIN = 10;

const VT_SERVICE: Record<string, { airtime: string; data: string }> = {
  mtn: { airtime: 'mtn', data: 'mtn-data' }, airtel: { airtime: 'airtel', data: 'airtel-data' },
  glo: { airtime: 'glo', data: 'glo-data' }, '9mobile': { airtime: 'etisalat', data: 'etisalat-data' },
};

/** VTpass request_id: YYYYMMDDHHmm in Africa/Lagos time + unique suffix (provider requirement). Made once per top-up. */
export function vtRequestId(key: string, now = new Date()): string {
  const lagos = new Date(now.getTime() + 60 * 60 * 1000);   // WAT = UTC+1, no DST
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = `${lagos.getUTCFullYear()}${p(lagos.getUTCMonth() + 1)}${p(lagos.getUTCDate())}${p(lagos.getUTCHours())}${p(lagos.getUTCMinutes())}`;
  return `${stamp}${key.replace(/[^a-zA-Z0-9]/g, '').slice(-20)}`;
}

/** The bundle code for this provider and network (VTpass falls back to the plan's single code from before) */
export function bundleFor(plan: Plan, provider: string, network: string | null): string | null {
  const code = network ? plan.data_bundles?.[provider]?.[network] : undefined;
  return code || (provider === 'vtpass' ? plan.data_plan_code : null);
}

async function vtpass(path: string, body: Record<string, unknown>): Promise<any> {
  let res: Response;
  const config = { vtpass: vtCfg() };
  try {
    res = await fetch(`${config.vtpass.baseUrl}/${path}`, {
      method: 'POST', signal: AbortSignal.timeout(45_000),
      headers: { 'api-key': config.vtpass.apiKey, 'secret-key': config.vtpass.secretKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (e) { throw new VendorError(`VTpass did not answer (${(e as Error).message})`, false); }
  if (res.status >= 500) throw new VendorError(`VTpass server error ${res.status}`, false);
  try { return await res.json(); } catch { throw new VendorError('VTpass sent an unreadable answer', false); }
}

async function vtpassSend(t: TopupOrder, bundle: { code: string; price: number | null } | null, ref: string): Promise<Outcome> {
  const svc = VT_SERVICE[t.network ?? ''];
  if (!svc) throw new VendorError('VTpass: the network of this line is not known', true);
  const phone = localPhone(t.phone);
  const body: Record<string, unknown> = { request_id: ref, serviceID: t.kind === 'data' ? svc.data : svc.airtime, phone, amount: t.amount_ngn };
  if (t.kind === 'data') {
    if (!bundle) throw new VendorError(`VTpass: no data bundle chosen for ${t.network}`, true);
    body.billersCode = phone; body.variation_code = bundle.code;
    if (bundle.price != null) body.amount = bundle.price;
  }
  const j = await vtpass('pay', body);
  const st = j?.content?.transactions?.status;
  if (j?.code === '000' && st === 'delivered') return { status: 'success', ref, cost: num(j?.content?.transactions?.total_amount) };
  if (j?.code === '099' || st === 'pending' || st === 'initiated') return { status: 'pending', ref, cost: null };
  if (j?.code === '019') return { status: 'pending', ref, cost: null };   // same request_id already received: check it, never pay again
  throw new VendorError(`VTpass: ${j?.response_description ?? JSON.stringify(j).slice(0, 200)}`, true);
}

async function vtpassRequery(ref: string): Promise<'success' | 'pending' | 'failed'> {
  const j = await vtpass('requery', { request_id: ref });
  const st = j?.content?.transactions?.status;
  if (st === 'delivered') return 'success';
  if (st === 'failed' || st === 'reversed') return 'failed';
  return 'pending';
}

async function atAirtime(t: TopupOrder, ref: string): Promise<Outcome> {
  if (t.kind !== 'airtime') throw new VendorError("Africa's Talking can't send data", true);
  const config = { at: atCfg() };
  const base = config.at.username === 'sandbox' ? 'https://api.sandbox.africastalking.com' : 'https://api.africastalking.com';
  let res: Response;
  try {
    res = await fetch(`${base}/version1/airtime/send`, {
      method: 'POST', signal: AbortSignal.timeout(45_000),
      headers: { apiKey: config.at.apiKey, Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: config.at.username,
        recipients: JSON.stringify([{ phoneNumber: t.phone, currencyCode: 'NGN', amount: t.amount_ngn }]),
        maxNumRetry: '0', idempotencyKey: ref } as any),
    });
  } catch (e) { throw new VendorError(`Africa's Talking did not answer (${(e as Error).message})`, false); }
  if (res.status >= 500) throw new VendorError(`Africa's Talking server error ${res.status}`, false);
  const j = await res.json().catch(() => null) as any;
  const r = j?.responses?.[0];
  if (r?.status === 'Sent' || r?.status === 'Success') return { status: 'success', ref: r.requestId ?? ref, cost: num(String(r.discount ?? '').replace(/[^0-9.]/g, '')) };
  throw new VendorError(`Africa's Talking: ${r?.errorMessage ?? j?.errorMessage ?? `HTTP ${res.status}`}`, true);
}

async function sendVia(provider: string, t: TopupOrder, ref: string, bundleFor: BundleFor): Promise<Outcome> {
  switch (provider) {
    case 'airtimenigeria': {
      const b = t.kind === 'data' ? await bundleFor('airtimenigeria') : null;
      // The most it may cost: the bundle's price in the Console's list (never above the approved amount)
      const maxCost = b?.price != null ? Math.min(Math.ceil(b.price), t.amount_ngn) : t.amount_ngn;
      return airtimeNigeriaTopup({ kind: t.kind, network: t.network, phone: t.phone, amount: t.amount_ngn, bundle: b?.code ?? null, maxCost, reference: t.id });
    }
    case 'vtpass': return vtpassSend(t, t.kind === 'data' ? await bundleFor('vtpass') : null, ref);
    case 'africastalking': return atAirtime(t, ref);
    default: throw new VendorError(`Unknown provider ${provider}`, true);
  }
}

/**
 * Tries the providers in order. A refusal (nothing charged) moves on to the next; no answer stops at once as
 * "unknown" (it may have gone: never sent again anywhere). `ref` is fixed before the first try.
 */
export async function tryProviders(order: string[], t: TopupOrder, ref: string, bundleFor: BundleFor): Promise<TopupResult> {
  const errors: string[] = [];
  for (const provider of order) {
    try {
      const r = await sendVia(provider, t, ref, bundleFor);
      return { status: r.status, provider, ref: r.ref, cost: r.cost, error: null };
    } catch (e) {
      const msg = (e as Error).message;
      errors.push(msg);
      if (!(e instanceof VendorError) || !e.definite) {
        return { status: 'unknown', provider, ref: null, cost: null, error: `${msg}. Check it on the provider's site before sending again.` };
      }
    }
  }
  return { status: 'failed', provider: null, ref: null, cost: null, error: (errors.join(' · ') || 'No provider can send this').slice(0, 1000) };
}

/** A client plan's bundle for one person: the code chosen for their network, priced from the Console's list */
function planBundles(plan: Plan, network: string | null): BundleFor {
  return async (provider) => {
    const code = bundleFor(plan, provider, network);
    if (!code) return null;
    const row = await one<{ price_ngn: string }>(`select price_ngn from public.data_bundles where provider = $1 and code = $2`, [provider, code]);
    return { code, price: row ? num(row.price_ngn) : null };
  };
}

/** Marks a top-up delivered (once) and tells the person by SMS */
export async function topupDelivered(id: string, cost?: number | null): Promise<boolean> {
  const t = await one<Topup>(
    `update public.topups set status = 'success', cost_ngn = coalesce($2, cost_ngn), last_error = null, updated_at = now()
      where id = $1 and status in ('queued','sending','pending','unknown') returning *`, [id, cost ?? null]);
  if (!t) return false;
  await q(`insert into public.outbox (tenant_id, channel, to_volunteer, template, data) values ($1, 'sms', $2, 'topup_sent', $3)`,
    [t.tenant_id, t.volunteer_id, json({ amount: t.amount_ngn, kind: t.kind })]);
  return true;
}

export async function processTopups(limit = 30): Promise<number> {
  // Approved batches start sending
  await q(`update public.topup_batches set status = 'sending' where status = 'approved'`);
  // Left "sending" (the worker stopped mid-way): not known whether it went
  await q(`update public.topups set status = 'unknown', last_error = 'Stopped while sending: check it on the provider''s site before sending again', updated_at = now()
            where status = 'sending' and updated_at < now() - make_interval(mins => $1)`, [STUCK_MIN]);
  // Only clients with the Airtime and data add-on switched on (others wait until it is)
  const batches = await q<{ id: string } & Plan>(
    `select b.id, p.data_plan_code, p.data_bundles from public.topup_batches b join public.topup_plans p on p.id = b.plan_id
       join public.tenants t on t.id = b.tenant_id where b.status = 'sending' and t.settings->'addons'->>'airtime' = 'true'`);
  if (!batches.length) return 0;
  const order = await providerOrder(q, 'topups');
  let n = 0;
  for (const b of batches) {
    const items = await q<Topup>(
      `select * from public.topups where batch_id = $1 and status in ('queued','pending') and attempts < 4 order by created_at limit $2`, [b.id, limit]);
    for (const t of items) {
      if (t.status === 'pending') { if (await checkPending(t)) n++; continue; }
      if (!order.length) {
        await q(`update public.topups set last_error = 'No airtime provider is set up (Rumfa Console → Providers)', updated_at = now() where id = $1`, [t.id]);
        continue;
      }
      // Claim it, and fix its reference before anything is sent
      const claimed = await one<Topup>(
        `update public.topups set status = 'sending', attempts = attempts + 1, updated_at = now(), request_id = coalesce(request_id, $2)
          where id = $1 and status = 'queued' returning *`, [t.id, vtRequestId(t.idempotency_key)]);
      if (!claimed) continue;
      const r = await tryProviders(order, claimed, claimed.request_id!, planBundles(b, claimed.network));
      if (r.status === 'success') {
        await q(`update public.topups set provider = $2, provider_ref = $3 where id = $1`, [t.id, r.provider, r.ref]);
        await topupDelivered(t.id, r.cost);
      } else if (r.status === 'pending') {
        await q(`update public.topups set status = 'pending', provider = $2, provider_ref = $3, cost_ngn = $4, last_error = null, updated_at = now() where id = $1`,
          [t.id, r.provider, r.ref, r.cost]);
      } else if (r.status === 'unknown') {
        // Not known whether it went: never send it again, anywhere
        await q(`update public.topups set status = 'unknown', provider = $2, last_error = $3, updated_at = now() where id = $1`, [t.id, r.provider, r.error]);
      } else {
        await q(`update public.topups set status = 'failed', last_error = $2, updated_at = now() where id = $1`, [t.id, r.error]);
      }
      n++;
    }
    const open = await one(`select 1 from public.topups where batch_id = $1 and status in ('queued','sending','pending') limit 1`, [b.id]);
    if (!open) await q(`update public.topup_batches set status = 'done' where id = $1`, [b.id]);
  }
  if (n) log('topups', `processed ${n}`);
  return n;
}

/** A top-up the provider accepted but hasn't confirmed: VTpass is asked; AirtimeNigeria has 30 minutes to report */
async function checkPending(t: Topup): Promise<boolean> {
  if (t.provider === 'vtpass' && (t.provider_ref || t.request_id)) {
    let st: 'success' | 'pending' | 'failed';
    try { st = await vtpassRequery(t.provider_ref ?? t.request_id!); } catch { return false; }
    if (st === 'success') return topupDelivered(t.id);
    if (st === 'failed') { await q(`update public.topups set status = 'failed', last_error = 'VTpass: failed or reversed', updated_at = now() where id = $1 and status = 'pending'`, [t.id]); return true; }
    return false;
  }
  if (Date.now() - new Date(t.updated_at).getTime() > REPORT_WAIT_MIN * 60_000) {
    await q(`update public.topups set status = 'unknown', last_error = $2, updated_at = now() where id = $1 and status = 'pending'`,
      [t.id, `No delivery report after ${REPORT_WAIT_MIN} minutes: check it on the provider's site`]);
    return true;
  }
  return false;
}

function num(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}
