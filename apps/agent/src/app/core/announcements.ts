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

  async audioUrl(id: string) {
    return (await this.api.post<{ url: string }>('/media/view-url', { kind: 'announcement', id })).url;
  }
}
