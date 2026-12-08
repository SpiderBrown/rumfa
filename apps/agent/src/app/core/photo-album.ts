import { Injectable, inject, signal } from '@angular/core';
import { Api } from './api';

/**
 * Every photo taken in the app (chat, report, SOS, result sheet) keeps a copy on this phone, inside the app, not in
 * the phone's gallery: these are polling-unit evidence and private messages, so they shouldn't sit among family
 * photos, get edited, or leave the phone through another app by accident. Each can be saved to the phone's own
 * photos on purpose ("Save to phone"). Kept for whoever took them (a shared phone shows each person only theirs);
 * the oldest go once there are more than MAX_PHOTOS or MAX_BYTES.
 */
const DB = 'rumfa-photos';
const STORE = 'photos';
export const MAX_PHOTOS = 1500;
export const MAX_BYTES = 600 * 1024 * 1024;

export type PhotoKind = 'chat' | 'report' | 'sos' | 'sheet' | 'other';
export interface KeptPhoto { id: string; owner: string; kind: PhotoKind; label: string; blob: Blob; at: number; size: number }

let opening: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  return (opening ??= new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'id' }).createIndex('owner', ['owner', 'at']);
    r.onsuccess = () => res(r.result);
    r.onerror = () => { opening = null; rej(r.error); };
  }));
}
function req<T>(q: IDBRequest<T>) { return new Promise<T>((res, rej) => { q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); }); }

@Injectable({ providedIn: 'root' })
export class PhotoAlbum {
  private api = inject(Api);
  /** bumped when a photo is added (the Photos page redraws) */
  readonly changed = signal(0);

  private owner() { const me = this.api.me(); return me ? `${me.tenant_id}:${me.id}` : null; }

  /** Keeps a copy (`id`: the outbox item's id, which is also the sent message's client id). */
  async keep(id: string, kind: PhotoKind, label: string, blob: Blob) {
    const o = this.owner(); if (!o || !blob?.size) return;
    try {
      const d = await db();
      await req(d.transaction(STORE, 'readwrite').objectStore(STORE).put({ id, owner: o, kind, label, blob, at: Date.now(), size: blob.size } satisfies KeptPhoto));
      this.changed.update((n) => n + 1);
      void this.trim();
      // ask the browser not to clear the app's storage when the phone runs low (installed apps usually get it)
      void navigator.storage?.persist?.().catch(() => undefined);
    } catch { /* storage full: the photo still goes to the server */ }
  }

  async get(id: string): Promise<KeptPhoto | null> {
    try { const d = await db(); return (await req(d.transaction(STORE, 'readonly').objectStore(STORE).get(id))) ?? null; } catch { return null; }
  }

  /** Mine, newest first. */
  async mine(): Promise<KeptPhoto[]> {
    const o = this.owner(); if (!o) return [];
    try {
      const d = await db();
      const all = await req(d.transaction(STORE, 'readonly').objectStore(STORE).index('owner').getAll(IDBKeyRange.bound([o, 0], [o, Infinity])));
      return (all as KeptPhoto[]).reverse();
    } catch { return []; }
  }

  async remove(id: string) {
    try { const d = await db(); await req(d.transaction(STORE, 'readwrite').objectStore(STORE).delete(id)); this.changed.update((n) => n + 1); } catch { /* gone */ }
  }

  /** The oldest go (anyone's) once the phone holds too many, or too much. */
  private async trim() {
    const d = await db();
    const all = (await req(d.transaction(STORE, 'readonly').objectStore(STORE).getAll())) as KeptPhoto[];
    all.sort((a, b) => a.at - b.at);
    let bytes = all.reduce((n, p) => n + p.size, 0), count = all.length;
    const t = d.transaction(STORE, 'readwrite'), s = t.objectStore(STORE);
    for (const p of all) {
      if (count <= MAX_PHOTOS && bytes <= MAX_BYTES) break;
      s.delete(p.id); count--; bytes -= p.size;
    }
  }
}

/**
 * Puts a photo in the phone's own photos: the share sheet (iPhone: "Save Image"; Android: Photos, Files, WhatsApp…),
 * or a download where sharing files isn't possible.
 */
export async function saveToPhone(blob: Blob, name: string): Promise<'shared' | 'downloaded' | 'cancelled'> {
  const file = new File([blob], name, { type: blob.type || 'image/jpeg' });
  const nav = navigator as Navigator & { canShare?: (d: unknown) => boolean };
  if (nav.canShare?.({ files: [file] })) {
    try { await nav.share({ files: [file] } as ShareData); return 'shared'; }
    catch (e) { if ((e as Error)?.name === 'AbortError') return 'cancelled'; }
  }
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return 'downloaded';
}
