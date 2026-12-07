import { Component, OnDestroy, effect, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { IonContent, IonIcon, IonRefresher, IonRefresherContent } from '@ionic/angular';
import { AppBar } from '../core/app-bar';
import { Api } from '../core/api';
import { AgoPipe } from '../core/clock';
import { Announcement, Announcements } from '../core/announcements';
import { I18n } from '../core/i18n';
import { Ui } from '../core/ui';

const ROLE: Record<string, string> = { coordinator: 'coordinator', supervisor: 'Situation room', admin: 'Situation room', operator: 'Situation room',
  analyst: 'Situation room', legal: 'Situation room', security: 'Situation room' };
const LEVEL: Record<string, string> = { national: 'National', state: 'State', lga: 'LGA', ward: 'Ward' };

/**
 * Announcements from coordinators and the situation room, newest first: who sent it (name, role, place), when, the
 * text or the recording. One way: to answer, "Message" opens a private chat with the sender. Seen once shown here.
 */
@Component({
  selector: 'page-announcements',
  imports: [AppBar, AgoPipe, IonContent, IonIcon, IonRefresher, IonRefresherContent],
  template: `
  <app-bar [title]="t('Announcements')" [back]="true" [sos]="false" />
  <ion-content class="ion-padding">
    <ion-refresher slot="fixed" (ionRefresh)="refresh($event)"><ion-refresher-content /></ion-refresher>
    @for (a of box.items(); track a.id) {
      <article class="ann" [class.new]="!a.seen_at || fresh().includes(a.id)">
        <header>
          <span class="who"><ion-icon name="megaphone" /> <b>{{ a.sender ?? t('Situation room') }}</b></span>
          <span class="when">{{ a.created_at | ago }}</span>
        </header>
        <div class="role">{{ roleOf(a) }}</div>
        @if (a.kind === 'voice') {
          <button class="play" (click)="play(a)" [attr.aria-label]="t('Play')">
            <ion-icon [name]="playing() === a.id ? 'stop-circle' : 'play-circle'" />
            <span>{{ a.body }}@if (a.duration_s) { · {{ a.duration_s }}s }</span>
          </button>
        } @else {
          <p class="body">{{ a.body }}</p>
        }
        @if (a.sender_id && a.sender_id !== api.me()?.id) {
          <button class="reply" (click)="message(a)"><ion-icon name="chatbubble" /> {{ t('Message') }} {{ firstName(a.sender) }}</button>
        }
      </article>
    } @empty {
      @if (box.loaded()) { <p class="empty"><ion-icon name="megaphone" /> {{ t('No announcements yet. Messages from your coordinators and the situation room arrive here.') }}</p> }
    }
  </ion-content>`,
  styles: `
    .ann { background: #fff; border: 1px solid var(--r-line); border-radius: 16px; padding: 12px 14px; margin-bottom: 10px; }
    .ann.new { border-color: var(--ion-color-primary); box-shadow: inset 4px 0 0 var(--ion-color-primary); }
    header { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
    .who { display: flex; align-items: center; gap: 6px; font-size: 15px; min-width: 0; } .who ion-icon { color: var(--ion-color-primary); flex: none; }
    .when { font-size: 12px; color: var(--ion-color-medium); flex: none; }
    .role { font-size: 12.5px; color: var(--ion-color-medium); margin: 1px 0 8px 22px; }
    .body { margin: 0; font-size: 16px; line-height: 1.45; white-space: pre-wrap; }
    .play { display: flex; align-items: center; gap: 8px; width: 100%; border: 0; background: #eef4ff; color: #1f4e8c; border-radius: 12px;
      padding: 10px 12px; font: inherit; font-weight: 700; text-align: left; } .play ion-icon { font-size: 30px; flex: none; }
    .reply { margin-top: 10px; display: inline-flex; align-items: center; gap: 6px; border: 0; background: none; padding: 4px 0; color: var(--ion-color-primary);
      font: inherit; font-weight: 700; font-size: 14px; }
    .empty { display: flex; flex-direction: column; align-items: center; gap: 8px; text-align: center; color: var(--ion-color-medium); margin-top: 40px; }
    .empty ion-icon { font-size: 40px; }
  `,
})
export default class AnnouncementsPage implements OnDestroy {
  api = inject(Api);
  box = inject(Announcements);
  private router = inject(Router);
  private ui = inject(Ui);
  t = inject(I18n).t;
  /** Unread when the page opened: they stay marked new while it is open */
  fresh = signal<string[]>([]);
  playing = signal<string | null>(null);
  private audio: HTMLAudioElement | null = null;

  constructor() {
    this.box.start();
    void this.box.load();
  }
  // Whatever is shown counts as seen (new ones that arrive while open too)
  private seen = effect(() => {
    const unseen = this.box.items().filter((a) => !a.seen_at).map((a) => a.id);
    if (!unseen.length) return;
    this.fresh.update((f) => [...new Set([...f, ...unseen])]);
    void this.box.markSeen(unseen);
  });
  ngOnDestroy() { this.audio?.pause(); }

  async refresh(ev: CustomEvent) { await this.box.load(); (ev.target as HTMLIonRefresherElement).complete(); }

  roleOf(a: Announcement) {
    if (a.sender_role === 'coordinator') return [a.sender_place, LEVEL[a.sender_level ?? ''] ?? '', this.t('coordinator')].filter(Boolean).join(' ');
    return this.t(ROLE[a.sender_role ?? ''] ?? 'Situation room');
  }
  firstName(n: string | null) { return (n ?? '').split(' ')[0]; }

  async play(a: Announcement) {
    if (this.playing() === a.id) { this.audio?.pause(); this.playing.set(null); return; }
    this.audio?.pause();
    try {
      const el = new Audio(await this.box.audioUrl(a.id));
      this.audio = el; this.playing.set(a.id);
      el.onended = () => this.playing.set(null);
      await el.play();
    } catch (e) {
      this.playing.set(null);
      // The player's own words ("no supported source") don't help anyone: say what to do
      const msg = e instanceof Error && /supported source|NotSupported|decode/i.test(`${e.name} ${e.message}`)
        ? 'This phone could not play the recording. Update the app, or ask the sender to record it again.' : e;
      await this.ui.error(msg instanceof Error ? msg : new Error(String(msg)));
    }
  }

  async message(a: Announcement) {
    try {
      const r = await this.api.post<{ channelId: string }>('/channels/direct', { otherId: a.sender_id });
      await this.router.navigate(['/chat', r.channelId]);
    } catch (e) { await this.ui.error(e); }
  }
}
