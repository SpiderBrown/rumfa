import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from 'node:crypto';
import { encryptForBrowser, generateWebPushKeys, vapidAuth } from './web-push';

/** What a browser does with what we send: its keys, then decrypting (RFC 8291) */
function browser() {
  const ecdh = createECDH('prime256v1');
  const pub = ecdh.generateKeys();
  const auth = randomBytes(16);
  const sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: pub.toString('base64url'), auth: auth.toString('base64url') } };
  const decrypt = (body: Buffer) => {
    const salt = body.subarray(0, 16), idlen = body[20], asPublic = body.subarray(21, 21 + idlen), ct = body.subarray(21 + idlen);
    const shared = ecdh.computeSecret(asPublic);
    const ikm = Buffer.from(hkdfSync('sha256', shared, auth, Buffer.concat([Buffer.from('WebPush: info\0'), pub, asPublic]), 32));
    const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
    const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
    const d = createDecipheriv('aes-128-gcm', cek, nonce);
    d.setAuthTag(ct.subarray(ct.length - 16));
    const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
    expect(plain[plain.length - 1]).toBe(2);           // the last record's padding mark
    return plain.subarray(0, plain.length - 1).toString();
  };
  return { sub, decrypt };
}

describe('web push', () => {
  it('encrypts a message only the browser can read', () => {
    const b = browser();
    const msg = JSON.stringify({ title: 'New message', body: 'Hello from the room', data: { template: 'new_message' } });
    const body = encryptForBrowser(b.sub, Buffer.from(msg));
    expect(body.readUInt32BE(16)).toBe(4096);
    expect(b.decrypt(body)).toBe(msg);
    // a fresh key each time: the same message never looks the same twice
    expect(encryptForBrowser(b.sub, Buffer.from(msg)).equals(body)).toBe(false);
  });

  it('signs a VAPID token the push service can check with our public key', () => {
    const k = { ...generateWebPushKeys(), subject: 'mailto:support@rumfa.ng' };
    expect(Buffer.from(k.publicKey, 'base64url')).toHaveLength(65);
    const now = 1_800_000_000;
    const h = vapidAuth('https://web.push.apple.com/QGh3?x=1', k, now);
    const [, t, key] = /^vapid t=([^,]+), k=(.+)$/.exec(h)!;
    expect(key).toBe(k.publicKey);
    const [head, claims, sig] = t.split('.');
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toEqual({ aud: 'https://web.push.apple.com', exp: now + 12 * 3600, sub: 'mailto:support@rumfa.ng' });
    const pub = Buffer.from(k.publicKey, 'base64url');
    const pk = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') } });
    expect(verify('sha256', Buffer.from(`${head}.${claims}`), { key: pk, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url'))).toBe(true);
  });
});
