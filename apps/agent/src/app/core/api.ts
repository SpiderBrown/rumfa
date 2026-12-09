import { Injectable, computed, signal } from '@angular/core';
import { Capacitor } from '@capacitor/core';
import { io, type Socket } from 'socket.io-client';

declare global {
  interface Window { RUMFA_CONFIG: { apiUrl: string; smsNumber: string; helpline?: string; brand?: string; atWebrtcScript?: string; partyLogos?: string; mapTiles?: { url: string; attribution?: string } } }
}

export interface Me {
  id: string; tenant_id: string; full_name: string; phone: string; email?: string | null; role: string; level: string; area_code: string; area_name?: string | null;
  agent_code: string | null; languages: string[]; network: string | null; onboarded_at: string | null; deputy_of: string | null; brand: string;
}
/** Ways the organisation lets people call from the app (its admins switch these on or off). */
export interface CallOptions { phone: boolean; bridged: boolean; webrtc: boolean; inapp: boolean }
export interface Membership { mid: string; tid: string; brand: string; name: string; role: string; level: string; area: string }
export interface Change { t: string; op: string; id?: string; rang?: boolean; case_id?: string; channel_id?: string; status?: string; volunteer_id?: string }
interface Session { accessToken: string; refreshToken: string; expiresIn: number; membership: Membership }
interface Device { phone: string; deviceId: string; deviceSecret: string }
export type SignIn = { done: true } | { done: false; selectToken: string; memberships: Membership[] };

export class ApiError extends Error {
  /** The server is busy (503) or this person sent too much (429): wait this long (seconds) before trying again */
  retryAfter: number | null = null;
  constructor(public status: number, message: string) { super(message); }
  /** Worth trying again later: no connection, the server busy or failing, or too many requests */
  get network() { return this.status === 0 || this.status >= 500 || this.status === 429; }
}

/** Wait the server's time plus a random spread (75–150 %), so phones told "busy" don't all come back in the same second */
export function spread(seconds: number): number { return Math.round(seconds * 1000 * (0.75 + Math.random() * 0.75)); }

const K = { device: 'rumfa.device', session: 'rumfa.session', context: 'rumfa.context' };
const read = <T>(k: string): T | null => { try { return JSON.parse(localStorage.getItem(k) ?? 'null'); } catch { return null; } };

/**
 * The agent app's only way to the backend: the Rumfa API. One app for every client: after activation the
 * person picks which organisation they work for (when they have several) and the session carries that one.
 * The profile is cached so the app keeps working offline.
 */
@Injectable({ providedIn: 'root' })
export class Api {
  readonly config = window.RUMFA_CONFIG;
  private readonly base = this.config.apiUrl.replace(/\/+$/, '');
  private device: Device | null = read<Device>(K.device);
  private sess: Session | null = read<Session>(K.session);
  private refreshing: Promise<boolean> | null = null;
  private socket: Socket | null = null;
  /** Live updates connected (the apps only poll when they aren't) */
  readonly live = signal(false);
  private listeners = new Set<(c: Change) => void>();
  private follows = new Set<string>();

  readonly session = signal<Session | null>(this.sess);
  readonly me = signal<Me | null>(read<any>(K.context)?.me ?? null);
  readonly parties = signal<string[]>(read<any>(K.context)?.parties ?? []);
  /** Party colours from Rumfa Console's Parties page */
  readonly partyColours = signal<Record<string, string>>(read<any>(K.context)?.partyColours ?? {});
  /** The organisation's own party on this ballot, if set (shown first and largest on the live count) */
  readonly ownParty = signal<string | null>(read<any>(K.context)?.ownParty ?? null);
  readonly otherMemberships = signal<Membership[]>(read<any>(K.context)?.otherMemberships ?? []);
  readonly callOptions = signal<CallOptions>(read<any>(K.context)?.calls ?? { phone: true, bridged: false, webrtc: false, inapp: false });
  readonly brand = signal<string>(this.me()?.brand ?? this.config.brand ?? 'Rumfa');
  readonly isAgent = computed(() => this.me()?.role === 'agent');
  readonly isCoordinator = computed(() => this.me()?.role === 'coordinator');
  readonly atUnit = computed(() => this.me()?.level === 'pu');

  /** Logo picture for a party, from the app's config (files you place in public/parties by default); '' for none */
  partyLogo(party: string): string {
    const pattern = this.config.partyLogos ?? 'parties/{party}.png';
    return pattern ? pattern.replace('{party}', party.toLowerCase()) : '';
  }

  hasDevice() { return !!this.device; }
  devicePhone() { return this.device?.phone ?? ''; }

  async init(): Promise<void> {
    if (this.sess) await this.refreshMe().catch(() => undefined); // offline: keep the cached profile
  }

  // ---- Activation and sign-in -----------------------------------------------------------------------
  requestCode(phone: string, channel: 'sms' | 'whatsapp') {
    return this.call<{ sent: boolean; expiresInMinutes: number }>('POST', '/auth/activate/request', { phone, channel }, false);
  }

  /** Activates this phone (code from SMS/WhatsApp, or a coordinator's activation code) and sets the PIN. */
  async activate(phone: string, pin: string, proof: { code?: string; activationCode?: string }): Promise<SignIn> {
    const r = await this.call<any>('POST', '/auth/activate/verify', { phone, pin, platform: Capacitor.getPlatform(), deviceName: navigator.userAgent.slice(0, 80), ...proof }, false);
    this.device = { phone, deviceId: r.deviceId, deviceSecret: r.deviceSecret };
    localStorage.setItem(K.device, JSON.stringify(this.device));
    return this.after(r);
  }

  /** Daily sign-in on an activated phone. */
  async pinSignIn(pin: string, tenantId?: string): Promise<SignIn> {
    if (!this.device) throw new ApiError(401, 'Activate this phone first');
    try {
      return this.after(await this.call<any>('POST', '/auth/pin', { phone: this.device.phone, pin, ...this.deviceProof(), tenantId }, false));
    } catch (e) {
      // A revoked or locked phone must be activated again
      if (e instanceof ApiError && /Activate/.test(e.message)) this.forgetDevice();
      throw e;
    }
  }

  async selectTenant(selectToken: string, tenantId: string): Promise<void> {
    await this.after(await this.call<any>('POST', '/auth/select-tenant', { selectToken, tenantId }, false));
  }

  /** Same phone, another organisation (people recruited by more than one client). */
  async switchTenant(tenantId: string): Promise<void> {
    await this.after(await this.call<any>('POST', '/auth/switch-tenant', { tenantId }));
  }

  private deviceProof() { return { deviceId: this.device!.deviceId, deviceSecret: this.device!.deviceSecret }; }

  private async after(r: any): Promise<SignIn> {
    if (r.chooseTenant) return { done: false, selectToken: r.selectToken, memberships: r.memberships };
    this.saveSession(r.session);
    await this.refreshMe();
    return { done: true };
  }

  private saveSession(s: Session | null) {
    this.sess = s;
    this.session.set(s);
    if (s) localStorage.setItem(K.session, JSON.stringify(s)); else localStorage.removeItem(K.session);
  }

  async refreshMe(): Promise<void> {
    const [ctx, me] = await Promise.all([this.call<any>('GET', '/me/context'), this.call<any>('GET', '/auth/me')]);
    const cache = { me: ctx.me, parties: ctx.parties, partyColours: ctx.partyColours ?? {}, categories: ctx.categories, otherMemberships: me.otherMemberships, calls: ctx.calls, ownParty: ctx.ownParty ?? null };
    localStorage.setItem(K.context, JSON.stringify(cache));
    this.me.set(ctx.me);
    this.parties.set(ctx.parties);
    this.partyColours.set(ctx.partyColours ?? {});
    this.ownParty.set(ctx.ownParty ?? null);
    if (ctx.calls) this.callOptions.set(ctx.calls);
    this.otherMemberships.set(me.otherMemberships);
    this.brand.set(ctx.me.brand);
    this.connectLive();
  }

  /** This phone's push token, once registered: unlinked on sign-out so the next person doesn't get this person's notifications */
  pushToken: string | null = null;

  /**
   * Starts the app afresh after the account changes (sign-out, another organisation), so no screen or list kept in
   * memory shows the previous person's tasks, chats or calls. Nothing stored on the phone is lost: unsent reports
   * stay in the outbox, tagged with who made them, and send when that person signs in again.
   */
  restart(path = '/') {
    // The app routes by #/… (works from files on the phone and any web host): change the route, then reload the page
    window.location.replace(`${window.location.pathname}${window.location.search}#${path}`);
    window.location.reload();
  }

  /** Ends the session; the phone stays activated, so the PIN signs in again. */
  async signOut() {
    if (this.sess && this.pushToken) await this.call('POST', '/me/device-tokens/remove', { token: this.pushToken }).catch(() => undefined);
    if (this.sess) await this.call('POST', '/auth/logout', { refreshToken: this.sess.refreshToken }, false).catch(() => undefined);
    this.saveSession(null);
    this.me.set(null);
    localStorage.removeItem(K.context);
    this.socket?.disconnect();
    this.socket = null;
  }

  forgetDevice() {
    this.device = null;
    localStorage.removeItem(K.device);
  }

  /** Set by the outbox: how many things wait to be sent */
  outboxWaiting: () => number = () => 0;

  // ---- HTTP -------------------------------------------------------------------------------------
  get<T = any>(path: string, query?: Record<string, unknown>) { return this.call<T>('GET', path + qs(query)); }
  post<T = any>(path: string, body?: unknown) { return this.call<T>('POST', path, body); }
  put<T = any>(path: string, body?: unknown) { return this.call<T>('PUT', path, body); }
  patch<T = any>(path: string, body?: unknown) { return this.call<T>('PATCH', path, body); }

  private async call<T>(method: string, path: string, body?: unknown, auth = true, retried = false): Promise<T> {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (auth && this.sess) headers['Authorization'] = `Bearer ${this.sess.accessToken}`;
    // What this phone still has to send (the room's health screen adds them up)
    if (auth && this.sess) { headers['X-Outbox-Waiting'] = String(this.outboxWaiting()); if (this.device) headers['X-Device-Id'] = this.device.deviceId; }
    let res: Response;
    try {
      res = await fetch(`${this.base}/api/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch {
      throw new ApiError(0, 'No connection');
    }
    if (res.status === 401 && auth && this.sess && !retried) {
      if (await this.refresh()) return this.call<T>(method, path, body, auth, true);
      this.saveSession(null); // the app asks for the PIN again
    }
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    // (a proxy in front of the API may answer with a page, not JSON, when it is overloaded)
    let data: any = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok) {
      const err = new ApiError(res.status, Array.isArray(data?.message) ? data.message.join('; ') : data?.message ?? `Request failed (${res.status})`);
      if (res.status === 503 || res.status === 429) err.retryAfter = Number(res.headers.get('Retry-After')) || Number(data?.retryAfter) || 30;
      throw err;
    }
    return data as T;
  }

  private refresh(): Promise<boolean> {
    this.refreshing ??= (async () => {
      try { this.saveSession(await this.call<Session>('POST', '/auth/refresh', { refreshToken: this.sess!.refreshToken }, false, true)); return true; }
      catch (e) { return e instanceof ApiError && e.network ? true : false; } // offline: keep the session for later
      finally { setTimeout(() => (this.refreshing = null)); }
    })();
    return this.refreshing;
  }

  // ---- Files ------------------------------------------------------------------------------------
  async upload(kind: string, blob: Blob, ext: string, pu?: string): Promise<string> {
    const u = await this.post<{ path: string; url: string; method: string; headers: Record<string, string> }>('/media/upload-url', { kind, ext, pu });
    let res: Response;
    try {
      res = await fetch(u.url, { method: u.method, headers: { 'Content-Type': blob.type || 'application/octet-stream', ...u.headers }, body: blob });
    } catch { throw new ApiError(0, 'No connection'); }
    if (!res.ok) throw new ApiError(res.status >= 500 ? res.status : 0, 'Upload failed');
    return u.path;
  }

  // ---- Live updates -----------------------------------------------------------------------------
  private connectLive() {
    if (this.socket || !this.sess) return;
    this.socket = io(this.base, { path: '/live', transports: ['websocket'], auth: (cb) => cb({ token: this.sess?.accessToken ?? '' }) });
    this.socket.on('change', (c: Change) => this.listeners.forEach((l) => l(c)));
    this.socket.on('connect', () => this.live.set(true));
    this.socket.on('disconnect', () => this.live.set(false));
    this.socket.on('connect', () => this.follows.forEach((f) => this.socket!.emit('subscribe', JSON.parse(f))));
    this.socket.on('disconnect', async (reason) => {
      if (this.sess && reason === 'io server disconnect') { await this.refresh(); this.socket?.connect(); }
    });
  }
  onChange(fn: (c: Change) => void, tables?: string[]): () => void {
    const l = (c: Change) => { if (!tables || tables.includes(c.t)) fn(c); };
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  /**
   * Sends on the open live connection and waits for the server's answer (null when not connected or no answer in
   * time, so the caller can use HTTP instead). Used for live count taps: no new request per tap.
   */
  async emitLive<T>(event: string, body: unknown, timeoutMs = 5000): Promise<T | null> {
    const s = this.socket;
    if (!s?.connected) return null;
    try { return (await s.timeout(timeoutMs).emitWithAck(event, body)) as T; } catch { return null; }
  }
  follow(target: { case?: string; channel?: string }): () => void {
    const key = JSON.stringify(target);
    this.follows.add(key);
    this.socket?.emit('subscribe', target);
    return () => { this.follows.delete(key); this.socket?.emit('unsubscribe', target); };
  }
}

function qs(q?: Record<string, unknown>): string {
  if (!q) return '';
  const p = Object.entries(q).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  return p.length ? `?${p.join('&')}` : '';
}
