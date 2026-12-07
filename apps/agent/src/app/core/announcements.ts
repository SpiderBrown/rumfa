import { Injectable, inject, signal } from '@angular/core';
import { Api } from './api';

export interface Announcement {
  id: string; kind: 'text' | 'voice'; body: string; duration_s: number | null; area_code: string; created_at: string; seen_at: string | null;
  sender_id: string | null; sender: string | null; sender_role: string | null; sender_level: string | null; sender_area: string | null; sender_place: string | null;
}

/**
 * Announcements from coordinators and the situation room: their own inbox (the megaphone in the top bar), one way,
 * with an unread count. It updates at once when one arrives (live), else when the app comes back to the front, and
 * every two minutes.
 */
@Injectable({ providedIn: 'root' })
export class Announcements {
  private api = inject(Api);
  readonly unread = signal(0);
  readonly items = signal<Announcement[]>([]);
  readonly loaded = signal(false);
  private started = false;

  start() {
    if (this.started || !this.api.me()) return;
    this.started = true;
    void this.load();
    this.api.onChange(() => void this.load(), ['announcements']);
    setInterval(() => void this.load(), 120_000);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void this.load(); });
  }

  async load() {
    const r = await this.api.get<{ unread: number; items: Announcement[] }>('/announcements/inbox').catch(() => null);
    if (!r) return;
    this.unread.set(r.unread);
    this.items.set(r.items);
    this.loaded.set(true);
  }

  /** What's on screen has been seen (the server keeps when, for the sender's "seen by") */
  async markSeen(ids: string[]) {
    const fresh = ids.filter((id) => this.items().find((x) => x.id === id && !x.seen_at));
    if (!fresh.length) return;
    const now = new Date().toISOString();
    this.items.update((xs) => xs.map((x) => (fresh.includes(x.id) ? { ...x, seen_at: now } : x)));
    const r = await this.api.post<{ unread: number }>(`/announcements/inbox/seen?ids=${fresh.join(',')}`, {}).catch(() => null);
    if (r) this.unread.set(r.unread); else this.unread.update((n) => Math.max(0, n - fresh.length));
  }

  /**
   * The recording, ready to play: downloaded first and given its real type (a voice message is a phone-quality WAV),
   * so a storage that sends it without an audio type still plays, and a link that fails says why instead of the
   * player's "no supported source". Kept for this session: playing it again needs no download.
   */
  private played = new Map<string, string>();
  async audioUrl(id: string): Promise<string> {
    const kept = this.played.get(id);
    if (kept) return kept;
    const { url } = await this.api.post<{ url: string }>('/media/view-url', { kind: 'announcement', id });
    let res: Response;
    try { res = await fetch(url); } catch { throw new Error('Could not download the recording. Check your connection and try again.'); }
    if (!res.ok) throw new Error(res.status === 404 || res.status === 400 ? 'The recording is not there any more. Ask the sender to send it again.'
      : `Could not download the recording (error ${res.status}). Try again.`);
    const bytes = await res.blob();
    const head = new Uint8Array(await bytes.slice(0, 12).arrayBuffer());
    const isWav = String.fromCharCode(...head.slice(0, 4)) === 'RIFF' && String.fromCharCode(...head.slice(8, 12)) === 'WAVE';
    const type = isWav ? 'audio/wav' : bytes.type && bytes.type !== 'application/octet-stream' ? bytes.type : 'audio/mpeg';
    const local = URL.createObjectURL(new Blob([bytes], { type }));
    this.played.set(id, local);
    return local;
  }
}
