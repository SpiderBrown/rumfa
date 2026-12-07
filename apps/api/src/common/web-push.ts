// Web Push: notifications to the installed web app (Android Chrome, iPhone Home Screen apps from iOS 16.4, computers),
// with no Firebase or Apple account. One key pair for the whole of Rumfa: VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY from
// the environment when set, else made once and kept in platform_settings ('web_push'), so a new server just works.
// A browser's subscription (its endpoint and keys, as JSON) is kept in device_tokens with platform 'web'.
//
// Done with Node's own crypto (no package): the message is encrypted for the browser as RFC 8291 says (aes128gcm),
// and the push service is shown who is sending with a signed VAPID token (RFC 8292).

import { createCipheriv, createECDH, createPrivateKey, hkdfSync, randomBytes, sign } from 'node:crypto';

type Q = (sql: string, params?: unknown[]) => Promise<any[]>;
interface Keys { publicKey: string; privateKey: string; subject: string }
interface Subscription { endpoint: string; keys: { p256dh: string; auth: string } }

const b64u = (b: Buffer) => b.toString('base64url');
const unb64u = (s: string) => Buffer.from(s, 'base64url');

/** A new key pair: the public key as browsers want it (uncompressed P-256 point), the private key (32 bytes) */
export function generateWebPushKeys(): { publicKey: string; privateKey: string } {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { publicKey: b64u(ecdh.getPublicKey()), privateKey: b64u(pad32(ecdh.getPrivateKey())) };
}
function pad32(b: Buffer) { return b.length >= 32 ? b : Buffer.concat([Buffer.alloc(32 - b.length), b]); }

let cached: Keys | null = null;

/** The key pair (made and stored the first time it is needed) */
export async function webPushKeys(q: Q): Promise<Keys> {
  if (cached) return cached;
  const subject = process.env.VAPID_SUBJECT || 'mailto:support@rumfa.ng';
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    cached = { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY, subject };
    return cached;
  }
  let [row] = await q(`select value from public.platform_settings where key = 'web_push'`);
  if (!row) {
    // two servers starting at once: the first one's keys win
    await q(`insert into public.platform_settings (key, value) values ('web_push', $1) on conflict (key) do nothing`, [JSON.stringify(generateWebPushKeys())]);
    [row] = await q(`select value from public.platform_settings where key = 'web_push'`);
  }
  cached = { publicKey: row.value.publicKey, privateKey: row.value.privateKey, subject };
  return cached;
}
/** Tests: read the keys again */
export function forgetWebPushKeys() { cached = null; }

/** The body for one browser: the message encrypted with its keys (RFC 8291, one record) */
export function encryptForBrowser(sub: Subscription, payload: Buffer): Buffer {
  const uaPublic = unb64u(sub.keys.p256dh), authSecret = unb64u(sub.keys.auth);
  const me = createECDH('prime256v1');
  const asPublic = me.generateKeys();
  const shared = me.computeSecret(uaPublic);
  const ikm = Buffer.from(hkdfSync('sha256', shared, authSecret, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32));
  const salt = randomBytes(16);
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const c = createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([c.update(Buffer.concat([payload, Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}

/** "vapid t=…, k=…": a signed token saying this server is allowed to push to subscriptions made with its key */
export function vapidAuth(endpoint: string, k: Keys, now = Math.floor(Date.now() / 1000)): string {
  const pub = unb64u(k.publicKey);
  const key = createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', d: k.privateKey, x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) } });
  const part = (o: object) => b64u(Buffer.from(JSON.stringify(o)));
  const unsigned = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: new URL(endpoint).origin, exp: now + 12 * 3600, sub: k.subject })}`;
  const sig = sign('sha256', Buffer.from(unsigned), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${unsigned}.${b64u(sig)}, k=${k.publicKey}`;
}

/** A browser said its subscription is gone (unsubscribed, app removed): stop sending to it */
export class SubscriptionGone extends Error {}

/** One notification to one browser. The service worker shows it; `data` says what a tap opens. */
export async function sendWebPush(q: Q, subscription: string, msg: { title: string; body: string }, data: Record<string, unknown>): Promise<void> {
  const k = await webPushKeys(q);
  let sub: Subscription;
  try { sub = JSON.parse(subscription); } catch { throw new SubscriptionGone('Not a web subscription'); }
  if (!sub?.endpoint || !sub.keys?.p256dh || !sub.keys?.auth) throw new SubscriptionGone('Not a web subscription');
  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      Authorization: vapidAuth(sub.endpoint, k), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream',
      TTL: String(6 * 3600),            // a phone off for a few hours still gets it when it's back
      Urgency: 'high',
    },
    body: new Uint8Array(encryptForBrowser(sub, Buffer.from(JSON.stringify({ title: msg.title, body: msg.body, data })))),
  });
  if (res.status === 404 || res.status === 410) throw new SubscriptionGone(`Gone (${res.status})`);
  if (!res.ok) throw new Error(`Web push ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`.trim());
}
