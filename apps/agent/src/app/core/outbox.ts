import { Injectable, computed, inject, signal } from '@angular/core';
import { Network } from '@capacitor/network';
import { encodeCallbackSms, encodeIncidentSms, encodeResultSms, type Severity } from '@rumfa/shared';
import { Api, ApiError, spread } from './api';
import { Ui } from './ui';
import { Originals } from './originals';
import { PhotoAlbum, type PhotoKind } from './photo-album';
import { currentFix, type GeoFix } from './geo';
import { photoMeta, type PhotoMeta } from './photo-meta';

/**
 * Offline-first queue. Every report is saved on the phone first (IndexedDB),
 * then sent when there is signal. Results, incidents and callback requests can
 * also go by SMS: the app builds the coded message from the saved form, so the
 * agent never types it.
 */
export type ItemKind = 'incident' | 'incident_details' | 'result' | 'callback' | 'checkin' | 'checklist' | 'quick' | 'message' | 'figures' | 'pu_location' | 'day_event';
export interface OutItem {
  id: string;                 // client_id, makes server writes idempotent
  kind: ItemKind;
  payload: Record<string, any>;
  photo?: Blob | null;        // EC8A photo or incident photo
  photos?: Blob[];            // more photos for an incident (the first one is in photo)
  createdAt: number;
  status: 'waiting' | 'sending' | 'sent' | 'failed';
  error?: string;
  smsSentAt?: number;
  label: string;              // shown in the "Waiting to send" list
  tenantId?: string;          // the organisation it was made for (people may work for several)
  memberId?: string;          // who made it: the person's membership in that organisation
  agentCode?: string | null;  // that organisation's agent code, used in the SMS fallback
  geo?: GeoFix | null;        // where the phone was when it was made (sent to Rumfa after the report itself)
  photoMeta?: (PhotoMeta | null)[];   // EXIF of photo, then photos, in the same order
}

/** Reports that carry where they were made (a check-in carries its own location; chat messages don't) */
const GEOTAGGED: ItemKind[] = ['incident', 'incident_details', 'result', 'figures', 'quick', 'callback', 'checklist'];

const DB = 'rumfa-outbox';
const STORE = 'items';
/**
 * How long something waits to upload before the app offers SMS (offered at once when the phone has no internet):
 * an SOS or danger report 20 s, a result 3 min, anything else 2 min. Live counts have their own (see LiveCount).
 */
export const SMS_AFTER_MS = { urgent: 20_000, result: 3 * 60_000, other: 2 * 60_000 };

function idb(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'id' });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await idb();
  return new Promise((res, rej) => {
    const req = fn(db.transaction(STORE, mode).objectStore(STORE));
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
}

@Injectable({ providedIn: 'root' })
export class Outbox {
  private api = inject(Api);
  private ui = inject(Ui);
  private originals = inject(Originals);
  private album = inject(PhotoAlbum);
  /** Everything stored on this phone, for every person and organisation that has signed in here. */
  private readonly all = signal<OutItem[]>([]);
  /** Only the signed-in person's items, for the organisation they are signed in to now. Others stay stored until that person signs back in. */
  readonly items = computed(() => {
    const me = this.api.me();
    return me ? this.all().filter((i) => i.memberId === me.id && i.tenantId === me.tenant_id) : [];
  });
  readonly online = signal(true);
  readonly pending = computed(() => this.items().filter((i) => i.status !== 'sent'));
  private syncing = false;

  async init() {
    await this.reload();
    const st = await Network.getStatus().catch(() => ({ connected: navigator.onLine }));
    this.online.set(st.connected);
    this.api.outboxWaiting = () => this.pending().length;
    // Signal back: urgent things go at once; the rest after a random few seconds, so the phones of a whole area
    // that got their network back at the same moment don't all send in the same second
    void Network.addListener('networkStatusChange', (s) => {
      this.online.set(s.connected);
      if (!s.connected) return;
      const urgent = this.pending().some((i) => this.priority(i) === 0);
      setTimeout(() => void this.sync(), urgent ? 0 : Math.random() * 8000);
    });
    setInterval(() => void this.sync(), 30_000);
    void this.sync();
    // Full-resolution sheet photos the room asked for: when the app opens, on the push, and every 30 minutes
    void this.originals.sendRequested();
    setInterval(() => void this.originals.sendRequested(), 30 * 60_000);   // a push says when; this is the slow fallback
  }

  private async reload() {
    const all = (await tx<OutItem[]>('readonly', (s) => s.getAll() as IDBRequest<OutItem[]>)) ?? [];
    // keep sent items for 24 h so people can see what went
    const keep = all.filter((i) => i.status !== 'sent' || Date.now() - i.createdAt < 86400_000);
    this.all.set(keep.sort((a, b) => b.createdAt - a.createdAt));
  }

  private async put(i: OutItem) { await tx('readwrite', (s) => s.put(i)); await this.reload(); }

  async add(kind: ItemKind, payload: Record<string, any>, label: string, photo?: Blob | Blob[] | null): Promise<OutItem> {
    const me = this.api.me();
    const list = Array.isArray(photo) ? photo : photo ? [photo] : [];
    const item: OutItem = { id: crypto.randomUUID(), kind, payload, photo: list[0] ?? null, photos: list.slice(1), createdAt: Date.now(), status: 'waiting', label,
      tenantId: me?.tenant_id, memberId: me?.id, agentCode: me?.agent_code ?? null, photoMeta: list.length ? list.map((b) => photoMeta(b)) : undefined };
    await this.put(item);
    // every photo taken in the app keeps a copy on the phone, also once sent (the first under the item's own id: a chat
    // photo is then shown from the phone, not downloaded again)
    const pk: PhotoKind = kind === 'message' ? 'chat' : kind === 'result' ? 'sheet' : kind === 'incident_details' || payload['sos'] ? 'sos' : kind === 'incident' ? 'report' : 'other';
    list.forEach((b, n) => { if (!b.type.startsWith('audio/')) void this.album.keep(n ? `${item.id}-${n}` : item.id, pk, label, b); });
    // A chat message (text) goes at once, not behind a photo or report that is uploading; it stays in the queue,
    // so with no signal it goes later like the rest (sent twice is harmless: the server keeps one per id)
    if (kind === 'message' && !list.length) void this.sendNow(item); else void this.sync();
    // Where it was made: read without holding it up (an SOS goes at once); added before it sends, or sent after it
    if (GEOTAGGED.includes(kind)) void this.attachGeo(item.id);
    return item;
  }

  private async attachGeo(id: string) {
    const fix = await currentFix();
    if (!fix) return;
    const cur = this.all().find((x) => x.id === id);
    if (!cur) return;
    if (cur.status === 'sent') { await this.sendGeo(cur, fix); return; }
    cur.geo = fix;
    await this.put(cur);
  }

  /** The geotag of a sent report. Best effort: a report is never held back for it. */
  private async sendGeo(i: OutItem, g: GeoFix) {
    const pu = typeof i.payload['pu'] === 'string' && /^\d{2}-\d{2}-\d{2}-\d{3}$/.test(i.payload['pu']) ? i.payload['pu'] : undefined;
    await this.api.post('/geotags', { kind: i.kind, clientId: i.id, pu, lat: g.lat, lng: g.lng, accuracy: g.accuracy, at: g.at }).catch(() => undefined);
  }

  /** Uploads a photo, then its EXIF next to it (best effort) */
  private async uploadPhoto(i: OutItem, kind: string, blob: Blob, index: number, pu?: string): Promise<string> {
    const path = await this.api.upload(kind, blob, 'jpg', pu);
    const m = i.photoMeta?.[index] ?? null;
    const geo = m?.lat == null && i.geo ? { lat: i.geo.lat, lng: i.geo.lng, locationSource: 'phone' } : {};
    if (m || i.geo) {
      await this.api.post('/media/meta', { path, kind, clientId: i.id, source: m?.source, takenAt: m?.takenAt, lat: m?.lat, lng: m?.lng,
        locationSource: m?.locationSource, make: m?.make, model: m?.model, width: m?.width, height: m?.height, exif: m?.exif ?? {}, ...geo }).catch(() => undefined);
    }
    return path;
  }

  /** Demo reset only: drops everything on this phone's outbox, sent or not (messages too) */
  async clearAll() {
    await tx('readwrite', (s) => s.clear());
    await this.reload();
  }

  /** Takes back something not sent yet (e.g. an SOS sent by mistake while there was no signal). False if it already went. */
  async remove(id: string): Promise<boolean> {
    const i = this.all().find((x) => x.id === id);
    if (!i || i.status === 'sent' || i.status === 'sending' || i.smsSentAt) return false;
    await tx('readwrite', (s) => s.delete(id));
    await this.reload();
    return true;
  }

  /** Can this item go by SMS, and is it time to offer it? */
  /** The organisation's SMS number is set (config.js); a placeholder means SMS sending isn't set up */
  readonly smsReady = /^\+?\d{4,15}$/.test(window.RUMFA_CONFIG.smsNumber ?? '') && !/^\+?2340+$/.test(window.RUMFA_CONFIG.smsNumber ?? '');

  smsOffer(i: OutItem): boolean {
    // (a sheet photo following its figures can't go by SMS: the figures already went)
    return this.smsReady && ['result', 'incident', 'callback'].includes(i.kind) && !i.payload['photoOnly'] && i.status !== 'sent' && !i.smsSentAt
      && (!this.online() || Date.now() - i.createdAt > this.smsAfter(i));
  }
  smsAfter(i: OutItem): number {
    if (i.kind === 'incident' && (i.payload['sos'] || i.payload['severity'] === 'critical')) return SMS_AFTER_MS.urgent;
    return i.kind === 'result' ? SMS_AFTER_MS.result : SMS_AFTER_MS.other;
  }

  smsText(i: OutItem): string {
    const code = i.agentCode ?? this.api.me()?.agent_code ?? 'X';
    if (i.kind === 'result') {
      const p = i.payload;
      return encodeResultSms({ puCode: p['pu'], version: p['version'] ?? 1, agentCode: code, registered: p['registered'], accredited: p['accredited'],
        rejected: p['rejected'], totalValid: p['total_valid'], votes: p['votes'] });
    }
    if (i.kind === 'incident') {
      return encodeIncidentSms({ puCode: i.payload['pu'], category: i.payload['category'], severity: i.payload['severity'] as Severity, agentCode: code });
    }
    return encodeCallbackSms({ reason: i.payload['reason'], agentCode: code });
  }

  /**
   * Opens the phone's SMS app with the coded message ready; the agent taps Send there. The app cannot see whether
   * the SMS was sent (the agent may cancel), so when they come back it asks, and only a "yes" marks it as sent.
   */
  async sendBySms(i: OutItem) {
    if (!(await this.openSms(this.smsText(i)))) return;
    i.smsSentAt = Date.now();
    // Results stay queued so the photo still uploads later (the server merges them);
    // incidents and callbacks without photos are done once the SMS is sent.
    if (i.kind === 'callback' || (i.kind === 'incident' && !i.photo && !i.photos?.length)) i.status = 'sent';
    await this.put(i);
  }

  /**
   * Opens the phone's messages app with this text to the organisation's SMS number; true only when the person says
   * they pressed Send (the app can't see it). Also used for live count totals.
   */
  async openSms(text: string): Promise<boolean> {
    const sep = /iPhone|iPad/.test(navigator.userAgent) ? '&' : '?';
    const back = this.returnedToApp();
    window.location.href = `sms:${window.RUMFA_CONFIG.smsNumber}${sep}body=${encodeURIComponent(text)}`;
    await back;
    return this.ui.confirm('Did the SMS go?', 'Only say yes if you pressed Send in your messages app.', 'Yes, sent', 'Not sent');
  }

  /** Resolves when the person comes back from the SMS app (or after a moment, if the app never left the screen). */
  private returnedToApp(): Promise<void> {
    return new Promise((resolve) => {
      let left = false;
      const onVis = () => {
        if (document.hidden) { left = true; return; }
        if (left) { document.removeEventListener('visibilitychange', onVis); setTimeout(resolve, 300); }
      };
      document.addEventListener('visibilitychange', onVis);
      // Some phones open the SMS app in a way that never hides this page; ask after a short pause then
      setTimeout(() => { if (!left) { document.removeEventListener('visibilitychange', onVis); resolve(); } }, 2500);
    });
  }

  /** Sends a refused item again (e.g. after the server's problem was fixed). */
  async retry(i: OutItem) {
    i.status = 'waiting'; i.error = undefined;
    await this.put(i);
    await this.sync();
  }

  /** Items the signed-in person still has to send for this organisation. */
  waitingHere() { return this.pending(); }

  /** A result reached the server (the Today card then shows what the check found) */
  readonly resultSentAt = signal(0);
  /** The server said "busy": nothing more is sent before this time */
  private pausedUntil = 0;

  /** What goes first when there is a queue: SOS and danger, then results and problem reports, then the rest */
  priority(i: OutItem): number {
    if (i.kind === 'incident' && (i.payload['sos'] || i.payload['severity'] === 'critical')) return 0;
    // A sheet photo is big and its figures are already in: after everything else
    if (i.kind === 'result' && i.payload['photoOnly']) return 3;
    if (i.kind === 'result' || i.kind === 'incident' || i.kind === 'incident_details' || i.kind === 'day_event') return 1;
    if (i.kind === 'figures' || i.kind === 'checkin' || i.kind === 'callback' || i.kind === 'quick') return 2;
    return 3;
  }

  /** One item straight away, without waiting for the queue (chat messages) */
  private async sendNow(i: OutItem) {
    if (!this.api.session() || !this.api.me() || Date.now() < this.pausedUntil) { void this.sync(); return; }
    try {
      i.status = 'sending'; await this.put(i);
      await this.send(i);
      i.status = 'sent'; i.error = undefined;
      this.online.set(true);
    } catch (e: any) {
      const retry = !(e instanceof ApiError) || e.network || e.status === 401;
      i.status = retry ? 'waiting' : 'failed';
      i.error = retry ? undefined : e.message;
      if (retry && e instanceof ApiError && e.status === 0) this.online.set(false);
    }
    await this.put(i);
    if (i.status === 'waiting') void this.sync();
  }

  async sync() {
    if (this.syncing || !this.api.session() || !this.api.me() || Date.now() < this.pausedUntil) return;
    this.syncing = true;
    try {
      // Only the signed-in person's items for this organisation; other people's wait until they sign in again.
      // The most urgent first, oldest first within each.
      const queue = this.items().filter((x) => x.status === 'waiting' || x.status === 'sending')
        .sort((a, b) => this.priority(a) - this.priority(b) || a.createdAt - b.createdAt);
      for (const i of queue) {
        try {
          i.status = 'sending'; await this.put(i);
          const stored = this.all().find((x) => x.id === i.id);
          if (stored?.geo && !i.geo) i.geo = stored.geo;
          await this.send(i);
          const after = this.all().find((x) => x.id === i.id);
          if (after?.geo && !i.geo) i.geo = after.geo;
          if (i.geo && GEOTAGGED.includes(i.kind)) await this.sendGeo(i, i.geo);
          i.status = 'sent'; i.error = undefined; i.photo = null; i.photos = [];
          if (i.kind === 'result') this.resultSentAt.set(Date.now());
          this.online.set(true);
        } catch (e: any) {
          // Business errors (e.g. wrong unit) will not fix themselves; connection and server errors retry
          const retry = !(e instanceof ApiError) || e.network || e.status === 401;
          i.status = retry ? 'waiting' : 'failed';
          i.error = retry ? undefined : e.message;
          if (retry) {
            if (e instanceof ApiError && e.status === 0) this.online.set(false);
            // Busy: wait what the server asked (with a random spread), then carry on from here
            if (e instanceof ApiError && e.retryAfter) {
              this.pausedUntil = Date.now() + spread(e.retryAfter);
              setTimeout(() => void this.sync(), this.pausedUntil - Date.now() + 50);
            }
            await this.put(i); break;
          }
        }
        await this.put(i);
      }
    } finally { this.syncing = false; }
  }

  private async send(i: OutItem) {
    const p = i.payload;
    const clientId = i.id;
    switch (i.kind) {
      case 'incident': {
        const mediaPaths: string[] = [];
        for (const [n, b] of [i.photo, ...(i.photos ?? [])].entries()) if (b) mediaPaths.push(await this.uploadPhoto(i, 'incident', b, n, p['pu']));
        await this.api.post('/incidents', { pu: p['pu'], category: p['category'], severity: p['severity'] ?? undefined,
          description: p['description'] ?? undefined, mediaPaths, sos: !!p['sos'], clientId });
        return;
      }
      case 'incident_details': {
        // Follows its report (the outbox sends oldest first), found on the server by that report's id
        const mediaPaths: string[] = [];
        for (const [n, b] of [i.photo, ...(i.photos ?? [])].entries()) if (b) mediaPaths.push(await this.uploadPhoto(i, 'incident', b, n, p['pu']));
        await this.api.post('/incidents/details', { clientId: p['reportId'], category: p['category'] ?? undefined, note: p['note'] ?? undefined,
          mediaPaths, mistake: p['mistake'] ?? undefined });
        return;
      }
      case 'result': {
        // Figures first (no photo); the sheet photo follows as its own item with the same figures and version, and
        // the server adds it to that result. Older items may carry both.
        const photoPath = i.photo ? await this.uploadPhoto(i, 'ec8a', i.photo, 0, p['pu']) : undefined;
        const body = { pu: p['pu'], registered: p['registered'], accredited: p['accredited'], rejected: p['rejected'],
          totalValid: p['total_valid'], votes: p['votes'], photoPath, clientId, version: p['version'] ?? undefined };
        try { await this.api.post('/results', body); }
        catch (e) {
          // A server from before result versions refuses the field: send without it rather than lose the result
          if (!(e instanceof ApiError && e.status === 400 && /property version should not exist/.test(e.message))) throw e;
          await this.api.post('/results', { ...body, version: undefined });
        }
        return;
      }
      case 'callback':
        await this.api.post('/callbacks', { reason: p['reason'], note: p['note'] || undefined });
        return;
      case 'checkin':
        await this.api.post('/checkins', { pu: p['pu'], lat: p['lat'], lng: p['lng'], accuracy: p['accuracy'], at: p['at'] ?? new Date(i.createdAt).toISOString(), note: p['note'] ?? undefined, clientId });
        return;
      case 'pu_location':
        await this.api.put(`/units/${p['pu']}/location`, { lat: p['lat'], lng: p['lng'], accuracy: p['accuracy'], landmark: p['landmark'] });
        return;
      case 'day_event':
        // In the order they happened; the server keeps a late one that no longer fits without moving the stage
        await this.api.post('/day/events', { pu: p['pu'], code: p['code'], at: p['at'], note: p['note'], reason: p['reason'], clientId });
        return;
      case 'checklist':
        await this.api.put('/checklist', { pu: p['pu'], item: p['item'], answer: p['answer'], clientId });
        return;
      case 'figures':
        await this.api.post('/unit-figures', { pu: p['pu'], stage: p['stage'], figures: p['figures'], at: p['at'] ?? new Date(i.createdAt).toISOString(), clientId });
        return;
      case 'quick':
        await this.api.post('/quick-tallies', { pu: p['pu'], votes: p['votes'], clientId });
        return;
      case 'message': {
        // a voice note (WAV) goes up as it is; a photo with its EXIF
        const mediaPath = !i.photo ? undefined : p['kind'] === 'voice' ? await this.api.upload('chat', i.photo, 'wav') : await this.uploadPhoto(i, 'chat', i.photo, 0);
        await this.api.post(`/channels/${p['channel']}/messages`, { kind: p['kind'] ?? undefined, body: p['body'] ?? undefined, mediaPath, clientId });
        return;
      }
    }
  }
}
