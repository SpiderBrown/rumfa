// Election-day load: what each API copy is doing (for Rumfa Console → Load and health), and turning away requests
// that can wait when it is overloaded, so results, reports, SOS and live counts still get through.
//
// "Busy" means: more requests in progress than busyInFlight, or more waiting for a database connection than
// busyDbWaiting, or Rumfa staff switched on "urgent only". Then everything except the urgent routes below gets
// 503 with Retry-After; the apps wait that long (plus a random spread, so they don't all come back at once).
import type { NextFunction, Request, Response } from 'express';
import { hostname } from 'node:os';
import { runtime } from './runtime';

/** Always let through, however busy: what the room can't do without, sign-in, and Rumfa staff (to change settings) */
const URGENT: [string, RegExp][] = [
  ['POST', /^\/api\/v1\/results$/],
  ['POST', /^\/api\/v1\/incidents(\/details)?$/],
  ['POST', /^\/api\/v1\/live-counts$/],
  ['POST', /^\/api\/v1\/unit-figures$/],
  ['POST', /^\/api\/v1\/checkins$/],
  ['POST', /^\/api\/v1\/callbacks$/],
  ['POST', /^\/api\/v1\/media\/(upload-url|meta)$/],
  ['*', /^\/api\/v1\/auth\//],
  ['*', /^\/api\/v1\/webhooks\//],
  ['*', /^\/api\/v1\/platform\//],
  ['GET', /^\/api\/v1\/(health|runtime)$/],
];
export function isUrgent(method: string, path: string): boolean {
  return URGENT.some(([m, re]) => (m === '*' || m === method) && re.test(path));
}

/** A rolling minute of requests on this copy */
class Metrics {
  readonly instance = `${hostname()}:${process.pid}`;
  /** This process serves requests (the API, not the worker) */
  serving = false;
  inFlight = 0;
  /** Per second: [count, slow, refused as busy, limited (429), errors (5xx)] for the last 60 seconds */
  private buckets = new Map<number, number[]>();
  private durations: number[] = [];   // the last 2000 request times (ms)
  sockets = 0;
  /** Phones' own outboxes: what each says is waiting to send (from the X-Outbox-Waiting header), with when */
  private outboxes = new Map<string, { n: number; at: number }>();

  private bucket(): number[] {
    const s = Math.floor(Date.now() / 1000);
    let b = this.buckets.get(s);
    if (!b) {
      b = [0, 0, 0, 0, 0]; this.buckets.set(s, b);
      for (const k of this.buckets.keys()) if (k < s - 60) this.buckets.delete(k);
    }
    return b;
  }
  done(ms: number, status: number) {
    const b = this.bucket();
    b[0]++;
    if (ms > 2000) b[1]++;
    if (status === 503) b[2]++;
    if (status === 429) b[3]++;
    if (status >= 500 && status !== 503) b[4]++;
    this.durations.push(ms);
    if (this.durations.length > 2000) this.durations.splice(0, this.durations.length - 2000);
  }
  outbox(who: string, n: number) {
    this.outboxes.set(who, { n, at: Date.now() });
    if (this.outboxes.size > 50_000) for (const [k, v] of this.outboxes) if (Date.now() - v.at > 10 * 60_000) this.outboxes.delete(k);
  }
  snapshot(dbPool?: { total: number; idle: number; waiting: number }) {
    const now = Math.floor(Date.now() / 1000);
    const sum = [0, 0, 0, 0, 0];
    for (const [s, b] of this.buckets) if (s > now - 60 && s < now) b.forEach((v, i) => (sum[i] += v));
    const sorted = [...this.durations].sort((a, b) => a - b);
    const pct = (p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : 0);
    let phones = 0, waiting = 0;
    for (const v of this.outboxes.values()) if (Date.now() - v.at < 10 * 60_000) { phones++; waiting += v.n; }
    return {
      instance: this.instance, at: new Date().toISOString(), inFlight: this.inFlight, sockets: this.sockets,
      perSecond: Math.round((sum[0] / 59) * 10) / 10, lastMinute: { requests: sum[0], slow: sum[1], busy: sum[2], limited: sum[3], errors: sum[4] },
      ms: { p50: pct(0.5), p95: pct(0.95), max: sorted.at(-1) ?? 0 },
      db: dbPool ?? null, phoneOutboxes: { phones, waiting },
    };
  }
}
export const metrics = new Metrics();

/** Pool numbers from the database driver (pg): connections open, idle, and requests waiting for one */
export type PoolStats = () => { total: number; idle: number; waiting: number } | undefined;

/** Counts and times every request; refuses the non-urgent ones with 503 while this copy is busy */
export function loadGuard(pool: PoolStats) {
  metrics.serving = true;
  return (req: Request, res: Response, next: NextFunction) => {
    const started = Date.now();
    // Phones say how much they still have to send (Rumfa's health screen adds it up)
    const waitingHeader = req.headers['x-outbox-waiting'];
    if (typeof waitingHeader === 'string' && /^\d{1,5}$/.test(waitingHeader)) {
      const who = (req.headers['x-device-id'] as string | undefined)?.slice(0, 64) || req.ip || 'unknown';
      metrics.outbox(who, Number(waitingHeader));
    }
    const r = runtime();
    const p = pool();
    const busy = r.urgentOnly || metrics.inFlight >= r.busyInFlight || (p?.waiting ?? 0) >= r.busyDbWaiting;
    if (busy && req.method !== 'OPTIONS' && !isUrgent(req.method, req.path)) {
      res.setHeader('Retry-After', String(r.busyRetrySeconds));
      res.status(503).json({ statusCode: 503, message: 'Rumfa is very busy right now. It will try again by itself shortly.', retryAfter: r.busyRetrySeconds });
      metrics.done(Date.now() - started, 503);
      return;
    }
    metrics.inFlight++;
    let counted = false;
    const end = () => { if (counted) return; counted = true; metrics.inFlight--; metrics.done(Date.now() - started, res.statusCode); };
    res.on('finish', end);
    res.on('close', end);
    next();
  };
}
