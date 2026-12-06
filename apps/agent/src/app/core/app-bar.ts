import { Component, OnDestroy, computed, inject, input, signal } from '@angular/core';
import { Router } from '@angular/router';
import { IonBackButton, IonButtons, IonHeader, IonIcon, IonTitle, IonToolbar } from '@ionic/angular';
import { Api } from './api';
import { Announcements } from './announcements';
import { Badges } from './badges';
import { I18n } from './i18n';
import { Outbox } from './outbox';
import { OutboxSheet } from './outbox-sheet';
import { Ui } from './ui';

const HOLD_MS = 1500;

/**
 * The top bar on every main screen: title, sync state (items waiting to send, offline), and SOS.
 * SOS is sent by holding the button (a ring fills for 1.5 s, then the phone vibrates): one gesture under stress,
 * but never sent by a brush in a pocket. A short tap explains how.
 */
@Component({
  selector: 'app-bar',
  imports: [IonBackButton, IonButtons, IonHeader, IonIcon, IonTitle, IonToolbar],
  template: `
  <ion-header>
    <ion-toolbar>
      @if (back()) { <ion-buttons slot="start"><ion-back-button defaultHref="/" /></ion-buttons> }
      <ion-title><div class="t">{{ title() }}</div>@if (sub()) { <div class="st">{{ sub() }}</div> }</ion-title>
      <ion-buttons slot="end">
        @if (!outbox.online() || badges.waiting()) {
          <button class="sync" [class.off]="!outbox.online()" (click)="openOutbox()" [attr.aria-label]="syncLabel()">
            <ion-icon [name]="outbox.online() ? 'cloud-upload-outline' : 'cloud-offline'" />
            {{ outbox.online() ? badges.waiting() + ' ' + t('waiting') : t('Offline') }}
          </button>
        } @else if (!back()) {
          <span class="online"><ion-icon name="wifi" /> {{ t('Online') }}</span>
        }
        @if (!back()) {
          <!-- Announcements from coordinators and the situation room: one way, with an unread count -->
          <button class="ann" (click)="openAnnouncements()" [attr.aria-label]="t('Announcements') + (ann.unread() ? ', ' + ann.unread() + ' ' + t('new') : '')">
            <ion-icon name="megaphone" />@if (ann.unread()) { <span class="dot">{{ ann.unread() > 9 ? '9+' : ann.unread() }}</span> }
          </button>
        }
        @if (sos()) {
          <button class="sos" [class.holding]="holding()" (pointerdown)="start($event)" (pointerup)="cancel(true)" (pointerleave)="cancel(false)"
            (pointercancel)="cancel(false)" (contextmenu)="$event.preventDefault()" [attr.aria-label]="t('Hold for SOS')">
            <svg viewBox="0 0 36 36" class="ring" aria-hidden="true"><circle cx="18" cy="18" r="16" [style.stroke-dashoffset]="dash()" /></svg>
            <span>SOS</span>
          </button>
        }
      </ion-buttons>
    </ion-toolbar>
    <ng-content />
  </ion-header>`,
  styles: `
    :host { display: block; position: relative; z-index: 10; }
    ion-toolbar { --background: #f3f4f6; --color: var(--r-ink); --min-height: 64px; padding-top: 4px; }
    .t { font-size: 26px; font-weight: 800; line-height: 1.15; letter-spacing: -.01em; overflow: hidden; text-overflow: ellipsis; }
    .st { font-size: 13px; font-weight: 500; color: var(--r-muted); margin-top: 1px; }
    .sync, .online { display: flex; align-items: center; gap: 5px; margin-right: 8px; padding: 6px 12px; border: 0; border-radius: 999px; font: inherit; font-size: 14px;
      font-weight: 700; background: #e3f4ea; color: #146c3a; }
    .sync { background: #fdf3d8; color: #6b4a00; } .sync.off { background: #fde7d6; color: #7a2e0b; } .sync ion-icon, .online ion-icon { font-size: 17px; }
    .sos { position: relative; width: 62px; height: 38px; margin-right: 10px; border: 0; border-radius: 19px; background: var(--r-urgent); color: #fff;
      font: inherit; font-weight: 800; letter-spacing: .5px; touch-action: none; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none;
      box-shadow: 0 2px 8px rgba(179,38,30,.35); }
    .sos.holding { background: #b71c1c; transform: scale(1.06); }
    .ring { position: absolute; inset: -5px -2px; width: calc(100% + 4px); height: calc(100% + 10px); pointer-events: none; }
    .ring circle { fill: none; stroke: var(--r-urgent); stroke-width: 3; stroke-dasharray: 101; transform: rotate(-90deg); transform-origin: center; transition: stroke-dashoffset .05s linear; }
    .sos span { position: relative; }
    .ann { position: relative; width: 40px; height: 40px; margin-right: 6px; border: 0; border-radius: 50%; background: #e8eefb; color: #1f4e8c;
      display: grid; place-items: center; } .ann ion-icon { font-size: 22px; }
    .ann .dot { position: absolute; top: -3px; right: -3px; min-width: 18px; height: 18px; padding: 0 4px; border-radius: 9px; background: var(--r-urgent);
      color: #fff; font-size: 11px; font-weight: 800; display: grid; place-items: center; box-shadow: 0 0 0 2px #f3f4f6; }
  `,
})
export class AppBar implements OnDestroy {
  title = input('');
  sub = input('');
  back = input(false);
  /** SOS shows for people at a polling unit (agents and volunteers) */
  sos = input(true);
  outbox = inject(Outbox);
  badges = inject(Badges);
  ann = inject(Announcements);
  private api = inject(Api);
  private router = inject(Router);
  private ui = inject(Ui);
  private sheet = inject(OutboxSheet);
  t = inject(I18n).t;

  /** The unread count starts with the first top bar shown */
  private startAnn = this.ann.start();
  openAnnouncements() { void this.router.navigateByUrl('/announcements'); }

  holding = signal(false);
  private progress = signal(0);
  private startedAt = 0;
  private raf = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  dash = computed(() => 101 * (1 - this.progress()));
  syncLabel = computed(() => this.outbox.online() ? `${this.badges.waiting()} ${this.t('waiting to send')}` : this.t('Offline'));

  ngOnDestroy() { cancelAnimationFrame(this.raf); clearTimeout(this.timer); }

  start(ev: PointerEvent) {
    ev.preventDefault();
    this.holding.set(true);
    this.startedAt = performance.now();
    navigator.vibrate?.(10);
    // A timer decides (animation frames pause when the page is not visible); frames only draw the ring
    this.timer = setTimeout(() => this.fire(), HOLD_MS);
    const tick = () => {
      if (!this.holding()) return;
      this.progress.set(Math.min(1, (performance.now() - this.startedAt) / HOLD_MS));
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  /** Released or slid away: a quick tap explains how to send */
  cancel(released: boolean) {
    if (!this.holding()) return;
    cancelAnimationFrame(this.raf);
    clearTimeout(this.timer);
    const short = performance.now() - this.startedAt < 400;
    this.holding.set(false);
    this.progress.set(0);
    if (released && short) void this.ui.toast('Hold the SOS button for a moment to send an emergency', 'medium');
  }

  private fire() {
    cancelAnimationFrame(this.raf);
    this.holding.set(false);
    this.progress.set(0);
    navigator.vibrate?.([40, 60, 40]);
    void this.sendSos();
  }

  /** SOS goes at once, with no question first; what is happening can be added on the next screen. */
  private async sendSos() {
    const me = this.api.me();
    if (!me) return;
    const item = await this.outbox.add('incident', { pu: me.area_code, category: 'sos', severity: 'critical', description: null, sos: true }, 'SOS');
    await this.router.navigate(['/sos', item.id]);
  }

  openOutbox() { void this.sheet.open(); }
}
