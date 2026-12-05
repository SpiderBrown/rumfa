import { Injectable, computed, inject, signal } from '@angular/core';
import { encodeLiveCountSms } from '@rumfa/shared';
import { Api, ApiError, spread } from './api';

/**
 * Live count during ballot sorting. Each tap adds one to a party (or invalid) on the phone at once;
 * the running totals go to the API in the background, as one small message with a sequence number,
 * so a lost, repeated or late message can never count twice. Only totals travel, never single taps:
 * every couple of seconds (Rumfa Console → Load and health; 2 s by default, longer by itself when the server
 * is busy), all taps since the last send in one small message over the app's open live connection (HTTP when
 * it isn't connected). On a slow network the phone waits longer between sends (3× the last one's time), and
 * further still while there is no signal. The count is kept on the phone (per person and unit), so closing
 * the app or losing signal loses nothing. With no internet for a while (or at Finish), the app offers to
 * send the totals by SMS; the newest count wins whichever way it arrives.
 */
export interface CountState {
  pu: string;
  counts: Record<string, number>;
  invalid: number;
  /** Increases on every change; the server keeps only the newest */
  seq: number;
  /** Newest seq the server has confirmed */
  sentSeq: number;
  done: boolean;
  /** Recent taps, newest last, for undo */
  history: string[];
  startedAt: number;
  /** Since when changes have been waiting to reach the server (none waiting: null) */
  unsentSince?: number | null;
  /** The count number last sent by SMS, and when */
  smsSeq?: number;
  smsAt?: number | null;
}

export const INVALID = 'INVALID';
/** Each tap goes at once; taps made while one is on its way go together right after it */
const SEND_DELAY_MS = 0;
/** Least gap between sends while counting, until the server says (Rumfa Console → Load and health; wider when it is busy) */
const EVERY_MS = 2000;
/** On a slow network: wait at least this many times as long as the last send took (all taps since go in the next one) */
const SLOW_FACTOR = 3;
const SLOW_MAX_MS = 30_000;
const RETRY_MS = 4000;
const MAX_RETRY_MS = 60_000;
/** No internet this long with changes waiting: offer the totals by SMS (then again after SMS_AGAIN_MS if it changed) */
export const LIVE_SMS_AFTER_MS = 10 * 60_000;
const SMS_AGAIN_MS = 15 * 60_000;

@Injectable({ providedIn: 'root' })
export class LiveCount {
  private api = inject(Api);
  readonly state = signal<CountState | null>(null);
  /** sent: server has the latest; sending; waiting: saved on the phone, no signal yet */
  readonly link = signal<'sent' | 'sending' | 'waiting'>('sent');
  readonly lastSentAt = signal<number | null>(null);
  /** The server refused the count (not a connection problem); shown to the agent */
  readonly error = signal<string | null>(null);
  readonly total = computed(() => { const s = this.state(); return s ? Object.values(s.counts).reduce((a, b) => a + b, 0) + s.invalid : 0; });
  private timer: any = null;
  private sending = false;
  private everyMs = EVERY_MS;
  private lastTry = 0;
  /** How long the last send took to be answered (a slow network makes the phone wait longer between sends) */
  private lastRtt = 0;
  private failures = 0;
  /** Until then counts go by HTTP (the live connection didn't answer) */
  private wsOffUntil = 0;
  /** Ticks so the SMS offer appears on time */
  private readonly now = signal(Date.now());
  private clock = setInterval(() => this.now.set(Date.now()), 15_000);
  /** Signal back: send the waiting totals now, not at the next (backed-off) try */
  private onOnline = window.addEventListener('online', () => {
    this.failures = 0;
    if ((this.state()?.seq ?? 0) > (this.state()?.sentSeq ?? 0)) { clearTimeout(this.timer); this.timer = null; this.schedule(0, true); }
  });

  /** Time to offer the totals by SMS: no internet for a while with changes waiting, or finished without internet */
  readonly smsDue = computed(() => {
    const s = this.state(), now = this.now();
    if (!s || s.seq <= Math.max(s.sentSeq, s.smsSeq ?? 0) || this.link() === 'sent') return false;
    if (s.done) return true;
    const waited = s.unsentSince != null && now - s.unsentSince >= LIVE_SMS_AFTER_MS;
    return waited && (!s.smsAt || now - s.smsAt >= SMS_AGAIN_MS);
  });
  smsText(agentCode: string): string {
    const s = this.state()!;
    return encodeLiveCountSms({ puCode: s.pu, seq: s.seq, counts: s.counts, invalid: s.invalid, done: s.done, agentCode });
  }
  /** The agent said the SMS went: no offer again until the count changes and more time passes */
  markSmsSent() {
    const s = this.state();
    if (!s) return;
    this.state.set({ ...s, smsSeq: s.seq, smsAt: Date.now() });
    this.save();
  }

  private key(): string | null {
    const me = this.api.me();
    return me ? `rumfa.livecount.${me.id}.${me.area_code}` : null;
  }

  /** Load this person's count for their unit: from the phone, else from the server (e.g. after reinstalling). */
  async open() {
    const me = this.api.me();
    const k = this.key();
    if (!me || !k) return;
    let s: CountState | null = null;
    try { s = JSON.parse(localStorage.getItem(k) ?? 'null'); } catch { s = null; }
    if (!s) {
      const srv = await this.api.get<any>('/live-counts/mine').catch(() => null);
      s = srv
        ? { pu: me.area_code, counts: srv.counts ?? {}, invalid: srv.invalid ?? 0, seq: srv.seq, sentSeq: srv.seq, done: srv.status === 'done', history: [], startedAt: Date.parse(srv.started_at) || Date.now() }
        : { pu: me.area_code, counts: {}, invalid: 0, seq: 0, sentSeq: 0, done: false, history: [], startedAt: Date.now() };
    }
    this.state.set(s);
    this.save();
    if (s.seq > s.sentSeq) this.schedule(0, true);
  }

  tap(party: string) { this.change((s) => { this.bump(s, party, +1); s.history = [...s.history.slice(-199), party]; }); }

  undo(): string | null {
    const last = this.state()?.history.at(-1) ?? null;
    if (last) this.change((s) => { this.bump(s, last, -1); s.history = s.history.slice(0, -1); });
    return last;
  }

  /** Correct a number by hand (missed calls, or joining after sorting started). */
  setCount(party: string, n: number) {
    const v = Math.max(0, Math.min(5000, Math.floor(n || 0)));
    this.change((s) => { if (party === INVALID) s.invalid = v; else if (v) s.counts[party] = v; else delete s.counts[party]; });
  }

  finish() { this.change((s) => { s.done = true; }, true); }
  reopen() { this.change((s) => { s.done = false; }, true); }

  private bump(s: CountState, party: string, by: number) {
    if (party === INVALID) s.invalid = Math.max(0, s.invalid + by);
    else { const n = Math.max(0, (s.counts[party] ?? 0) + by); if (n) s.counts[party] = n; else delete s.counts[party]; }
  }

  private change(fn: (s: CountState) => void, urgent = false) {
    const cur = this.state();
    if (!cur) return;
    const s: CountState = { ...cur, counts: { ...cur.counts }, history: [...cur.history] };
    fn(s);
    s.seq++;
    s.unsentSince ??= Date.now();
    this.state.set(s);
    this.save();
    this.schedule(SEND_DELAY_MS, urgent);
  }

  private save() {
    const k = this.key(), s = this.state();
    if (!k || !s) return;
    try { localStorage.setItem(k, JSON.stringify(s)); } catch { /* storage full or blocked: still sent */ }
  }

  /** The server's gap, or longer on a slow network (a send that took 3 s: the next one after 9 s at least) */
  private gap() { return Math.max(this.everyMs, Math.min(SLOW_MAX_MS, this.lastRtt * SLOW_FACTOR)); }

  /** urgent (Finish, reopening, signal back, opening the page): at once, whatever the server's spacing */
  private schedule(delay: number, urgent = false) {
    if (this.timer && !urgent) return; // a send is already due; it will carry this change
    clearTimeout(this.timer);
    // Not more often than the server asks (0, the default: every tap at once)
    if (!urgent) delay = Math.max(delay, this.gap() - (Date.now() - this.lastTry));
    this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, delay);
  }

  /** Send the newest totals; on failure keep them and try again shortly. */
  private async flush() {
    const s = this.state();
    if (!s || s.seq <= s.sentSeq) { this.link.set('sent'); return; }
    if (this.sending) return; // the send on its way sends the newer totals right after it (end of flush)
    this.sending = true;
    this.link.set('sending');
    const seq = s.seq;
    this.lastTry = Date.now();
    let busyFor = 0;
    try {
      const body = { pu: s.pu, seq, counts: s.counts, invalid: s.invalid, done: s.done };
      // Over the open live connection first (instant, no new request per tap); HTTP when it isn't connected, or
      // for a while when the server didn't answer there (an older API, before the update), without waiting each time
      const tryWs = this.api.live() && Date.now() >= this.wsOffUntil;
      const viaSocket = tryWs ? await this.api.emitLive<{ ok: boolean; seq: number; everyMs?: number; status?: number; error?: string }>('live-count', body, 3000) : null;
      if (tryWs && !viaSocket) this.wsOffUntil = Date.now() + 2 * 60_000;
      if (viaSocket && !viaSocket.ok) throw new ApiError(viaSocket.status ?? 400, viaSocket.error ?? 'Not accepted');
      const r = viaSocket ?? await this.api.post<{ seq: number; everyMs?: number }>('/live-counts', body);
      this.lastRtt = Date.now() - this.lastTry;
      if (typeof r.everyMs === 'number' && r.everyMs >= 0) this.everyMs = Math.min(r.everyMs, 120_000);
      const now = this.state();
      if (now) {
        const sentSeq = Math.max(now.sentSeq, seq, r.seq ?? 0);
        this.state.set({ ...now, sentSeq, unsentSince: now.seq > sentSeq ? now.unsentSince : null });
        this.save();
      }
      this.failures = 0;
      this.lastSentAt.set(Date.now());
      this.link.set(this.state()!.seq > this.state()!.sentSeq ? 'sending' : 'sent');
      this.error.set(null);
    } catch (e) {
      this.link.set('waiting');
      // A refused count (e.g. not this person's unit) will not fix itself: show it and stop; connection problems retry
      if (e instanceof ApiError && !e.network && e.status !== 401) { this.error.set(e.message); return; }
      this.failures++;
      busyFor = e instanceof ApiError && e.retryAfter ? spread(e.retryAfter) : 0;
    } finally { this.sending = false; }
    // No signal: try again further apart each time (4 s, 8 s … up to a minute), so the phone's battery lasts; the
    // server busy: wait what it asked. Always with a random spread, so phones don't all come back together.
    const retry = busyFor || Math.round(Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** Math.max(0, this.failures - 1)) * (0.75 + Math.random() * 0.5));
    if ((this.state()?.seq ?? 0) > (this.state()?.sentSeq ?? 0)) this.schedule(this.link() === 'waiting' ? retry : SEND_DELAY_MS);
  }
}
