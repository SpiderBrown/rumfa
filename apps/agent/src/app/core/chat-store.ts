import { Injectable, inject } from '@angular/core';
import { Api } from './api';

/**
 * Chats saved on this phone (IndexedDB), so the chat list and every chat open at once and still show on a bad network.
 * The server stays the source of truth: whatever it sends replaces the saved copy. Each person's chats are kept apart
 * (a shared phone), and removed when they sign out. Up to MAX_PER_CHAT messages per chat, the newest; reading a page
 * goes through an index, so a long chat costs no more to open than a short one.
 */
const DB = 'rumfa-chats';
const MSGS = 'msgs';
const META = 'meta';
export const MAX_PER_CHAT = 2000;

/** a saved message: the server's fields, plus where it belongs */
interface Row { k: string; ck: string; at: string; m: any }
/** what a chat's screen shows besides its messages (title, the call log, cards, ticks) */
export interface ChatHeader { channel: any; person?: any; calls?: any[]; requests?: any[]; lead?: boolean; polls?: Record<string, any>;
  tasks?: Record<string, any>; receipts?: any; has_more?: boolean }

let opening: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  return (opening ??= new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => {
      const m = r.result.createObjectStore(MSGS, { keyPath: 'k' });
      m.createIndex('chat', ['ck', 'at']);
      r.result.createObjectStore(META, { keyPath: 'k' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => { opening = null; rej(r.error); };
  }));
}
function done(t: IDBTransaction) { return new Promise<void>((res, rej) => { t.oncomplete = () => res(); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); }); }
function req<T>(q: IDBRequest<T>) { return new Promise<T>((res, rej) => { q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); }
/** a message's place in its chat: time, then id (two in the same instant keep one order) */
const atOf = (m: { created_at: string; id: string }) => `${new Date(m.created_at).toISOString()}|${m.id}`;

@Injectable({ providedIn: 'root' })
export class ChatStore {
  private api = inject(Api);

  /** whose chats: the person, in the organisation they're signed in to now */
  private owner() { const me = this.api.me(); return me ? `${me.tenant_id}:${me.id}` : null; }
  private ck(o: string, channel: string) { return `${o}|${channel}`; }

  // ---- the chat list ----------------------------------------------------------------------------------
  async saveList(area: any[] | null, all: any[] | null) {
    const o = this.owner(); if (!o) return;
    const prev = await this.list();
    await this.putMeta(`${o}|list`, { area: area ?? prev?.area ?? [], all: all ?? prev?.all ?? [] });
  }
  async list(): Promise<{ area: any[]; all: any[] } | null> {
    const o = this.owner(); return o ? this.getMeta(`${o}|list`) : null;
  }

  // ---- one chat ---------------------------------------------------------------------------------------
  async saveHeader(channel: string, h: ChatHeader) { const o = this.owner(); if (o) await this.putMeta(`${o}|chat|${channel}`, h); }
  async header(channel: string): Promise<ChatHeader | null> { const o = this.owner(); return o ? this.getMeta(`${o}|chat|${channel}`) : null; }

  /** Saves messages from the server (new ones added, changed ones replaced), then keeps the newest MAX_PER_CHAT. */
  async put(channel: string, list: any[]) {
    const o = this.owner(); if (!o || !list.length) return;
    try {
      const d = await db(), ck = this.ck(o, channel);
      const t = d.transaction(MSGS, 'readwrite'), s = t.objectStore(MSGS);
      for (const m of list) if (m?.id && m.created_at) s.put({ k: `${o}|${m.id}`, ck, at: atOf(m), m } satisfies Row);
      await done(t);
      await this.trim(ck);
    } catch { /* storage full or blocked: the chat still works from the server */ }
  }

  /** The newest `n`, oldest first. */
  async latest(channel: string, n: number): Promise<any[]> { return this.page(channel, null, n); }
  /** The `n` before this message, oldest first. */
  async older(channel: string, before: { created_at: string; id: string }, n: number): Promise<any[]> { return this.page(channel, before, n); }

  private async page(channel: string, before: { created_at: string; id: string } | null, n: number): Promise<any[]> {
    const o = this.owner(); if (!o) return [];
    try {
      const d = await db(), ck = this.ck(o, channel);
      const range = before ? IDBKeyRange.bound([ck, ''], [ck, atOf(before)], false, true) : IDBKeyRange.bound([ck, ''], [ck, '￿']);
      const idx = d.transaction(MSGS, 'readonly').objectStore(MSGS).index('chat');
      const out: any[] = [];
      await new Promise<void>((res, rej) => {
        const c = idx.openCursor(range, 'prev');
        c.onsuccess = () => { const cur = c.result; if (!cur || out.length >= n) return res(); out.push((cur.value as Row).m); cur.continue(); };
        c.onerror = () => rej(c.error);
      });
      return out.reverse();
    } catch { return []; }
  }

  private async trim(ck: string) {
    const d = await db();
    const idx = d.transaction(MSGS, 'readonly').objectStore(MSGS).index('chat');
    const range = IDBKeyRange.bound([ck, ''], [ck, '￿']);
    const extra = (await req(idx.count(range))) - MAX_PER_CHAT;
    if (extra <= 0) return;
    const t = d.transaction(MSGS, 'readwrite');
    let left = extra;
    const c = t.objectStore(MSGS).index('chat').openCursor(range, 'next');
    c.onsuccess = () => { const cur = c.result; if (!cur || left-- <= 0) return; cur.delete(); cur.continue(); };
    await done(t);
  }

  // ---- removing ---------------------------------------------------------------------------------------
  /** Signing out: this person's saved chats leave the phone (their unsent messages stay in the outbox). */
  async clearMine() {
    const o = this.owner(); if (!o) return;
    try {
      const d = await db(), t = d.transaction([MSGS, META], 'readwrite');
      const range = IDBKeyRange.bound(`${o}|`, `${o}|￿`);
      t.objectStore(MSGS).delete(range);
      t.objectStore(META).delete(range);
      await done(t);
    } catch { /* nothing saved */ }
  }
  /** The phone is activated again (perhaps for someone else): every saved chat goes. */
  async clearAll() {
    try { const d = await db(), t = d.transaction([MSGS, META], 'readwrite'); t.objectStore(MSGS).clear(); t.objectStore(META).clear(); await done(t); }
    catch { /* nothing saved */ }
  }

  private async putMeta(k: string, v: unknown) {
    try { const d = await db(), t = d.transaction(META, 'readwrite'); t.objectStore(META).put({ k, v }); await done(t); } catch { /* not saved: fine */ }
  }
  private async getMeta<T>(k: string): Promise<T | null> {
    try { const d = await db(); const r = await req(d.transaction(META, 'readonly').objectStore(META).get(k)); return (r?.v as T) ?? null; }
    catch { return null; }
  }
}
