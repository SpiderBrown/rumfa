import { Component, OnDestroy, computed, effect, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { IonBackButton, IonButton, IonButtons, IonContent, IonFooter, IonHeader, IonIcon, IonInput, IonTitle, IonToolbar } from '@ionic/angular';
import { Api } from '../core/api';
import { channelSubtitle, channelTitle } from '../core/channel-label';
import { I18n } from '../core/i18n';
import { Outbox } from '../core/outbox';
import { takePhoto } from '../core/photo';
import { Ui } from '../core/ui';
import { Calls, type Callee } from '../core/calls';

interface LogEntry { icon: string; tone: string; text: string; sub: string | null; link: string[] | null }
const REQ: Record<string, string> = { waiting: 'waiting', calling: 'being called', no_answer: 'no answer', escalated: 'passed up', done: 'done', cancelled: 'cancelled' };

/** A chat thread. Messages typed offline are queued and sent when there is signal. */
@Component({
  selector: 'page-chat',
  imports: [FormsModule, IonBackButton, IonButton, IonButtons, IonContent, IonFooter, IonHeader, IonIcon, IonInput, IonTitle, IonToolbar],
  template: `
  <ion-header><ion-toolbar><ion-buttons slot="start"><ion-back-button defaultHref="/messages" /></ion-buttons>
    <ion-title><div class="t">{{ name() }}</div>@if (sub()) { <div class="st">{{ sub() }}</div> }</ion-title>
    <ion-buttons slot="end">
      <!-- Coordinators: the other person's work so far (stage, reports, timeline) -->
      @if (other(); as o) { <ion-button (click)="openPerson(o)" [attr.aria-label]="t('Their work today')"><ion-icon slot="icon-only" name="person-circle" /></ion-button> }
      @if (calls.modes().length) { <ion-button (click)="call()" aria-label="Call"><ion-icon slot="icon-only" name="call" /></ion-button> }
    </ion-buttons>
  </ion-toolbar>
  </ion-header>
  <ion-content class="ion-padding">
    <!-- Messages, and in a direct chat the calls, call requests and reports (coordinators) in the same timeline -->
    @for (r of rows(); track r.key) {
      @if (r.m; as m) {
        <div class="msg" [class.mine]="m.sender_id === me">
          @if (m.sender_id !== me) { <div class="who">{{ names()[m.sender_id] ?? '' }}</div> }
          @if (m.media_path && m.kind === 'voice') {
            <!-- A voice note (e.g. a voice message from the coordinator or the room): tap to play -->
            <button class="media voice" (click)="play(m)" [attr.aria-label]="t('Play voice message')">
              <ion-icon [name]="playing() === m.id ? 'stop-circle' : 'play-circle'" /><span>{{ m.body || t('Voice message') }}</span></button>
          } @else {
            @if (m.body) { {{ m.body }} }
            @if (m.media_path) { <button class="media" (click)="view(m)"><ion-icon [name]="m.kind === 'video' ? 'videocam' : 'image'" /><span>{{ t(m.kind === 'video' ? 'Open the video' : 'Open the photo') }}</span></button> }
          }
          <div class="when">{{ time(m.created_at) }}</div>
        </div>
      } @else if (r.e; as e) {
        <button class="log" [class]="'log ' + e.tone" [class.link]="!!e.link" (click)="openLog(e.link)">
          <ion-icon [name]="e.icon" /><span><b>{{ t(e.text) }}</b>@if (e.sub) { <small>{{ e.sub }}</small> }</span><small class="lt">{{ time(r.at) }}</small>
          @if (e.link) { <ion-icon name="chevron-forward" class="go" /> }
        </button>
      }
    }
    @for (q of queued(); track q.id) {
      <div class="msg mine queued">{{ q.payload['body'] }}<div class="when">{{ q.status === 'sending' ? t('sending…') : q.status === 'sent' ? t('sent') : t('waiting to send') }}</div></div>
    }
  </ion-content>
  <ion-footer><ion-toolbar>
    <ion-buttons slot="start"><ion-button (click)="photo()"><ion-icon slot="icon-only" name="camera" /></ion-button></ion-buttons>
    <ion-input [(ngModel)]="draft" placeholder="Message" (keyup.enter)="send()" aria-label="Message" />
    <ion-buttons slot="end"><ion-button (click)="send()" [disabled]="!draft.trim()"><ion-icon slot="icon-only" name="send" /></ion-button></ion-buttons>
  </ion-toolbar></ion-footer>`,
  styles: `.t { font-size: 17px; line-height: 1.2; overflow: hidden; text-overflow: ellipsis; }
    .st { font-size: 12px; font-weight: 400; opacity: .85; overflow: hidden; text-overflow: ellipsis; }
    .msg { background: #fff; border: 1px solid var(--r-line); border-radius: 18px 18px 18px 6px; padding: 9px 13px; margin: 6px 0; max-width: 82%; font-size: 15px; }
    .msg.mine { margin-left: auto; background: var(--r-accent); color: #fff; border-color: var(--r-accent); border-radius: 18px 18px 6px 18px; }
    .msg.mine .when { color: rgba(255,255,255,.8); } .queued { opacity: .6; } .who { font-size: 12px; font-weight: 600; }
    .when { font-size: 11px; color: var(--ion-color-medium); text-align: right; }
    .media { display: flex; align-items: center; gap: 8px; border: 0; background: rgba(0,0,0,.06); color: inherit; font: inherit; font-weight: 600;
      border-radius: 12px; padding: 8px 12px; margin: 2px 0; min-width: 170px; text-align: left; }
    .msg.mine .media { background: rgba(255,255,255,.18); } .media ion-icon { font-size: 26px; flex: none; }
    .log { display: flex; align-items: center; gap: 10px; width: 100%; margin: 8px 0; padding: 8px 12px; border: 1px dashed #cbd5e1; border-radius: 14px;
      background: #f8fafc; font: inherit; text-align: left; color: var(--r-ink); }
    .log > ion-icon { font-size: 20px; flex: none; } .log span { flex: 1; min-width: 0; } .log b { display: block; font-size: 14px; }
    .log small { display: block; color: var(--r-muted); font-size: 12px; } .log .lt { flex: none; } .log .go { font-size: 16px; color: var(--r-muted); }
    .log.green > ion-icon { color: #16a34a; } .log.red > ion-icon { color: var(--r-urgent); } .log.blue > ion-icon { color: var(--r-blue); }
    .log.orange > ion-icon { color: var(--r-high); } .log.red { border-color: #f5b5b0; background: #fff7f6; }`,
})
export default class ChatPage implements OnDestroy {
  id = input.required<string>();
  private api = inject(Api);
  private outbox = inject(Outbox);
  private ui = inject(Ui);
  calls = inject(Calls);
  me = this.api.me()!.id;
  name = signal('');
  sub = signal('');
  t = inject(I18n).t;
  private router = inject(Router);
  /** In a direct chat, the other person (coordinators can open their work page) */
  other = signal<string | null>(null);
  messages = signal<any[]>([]);
  names = signal<Record<string, string>>({});
  /** Calls, call requests and (for coordinators) reports with the other person, shown between the messages */
  logs = signal<{ at: string; e: LogEntry }[]>([]);
  /**
   * Mine not on the list yet: waiting, sending, or sent but the list not reloaded yet (so a message never
   * disappears between sending and the reload; it goes once the list has it).
   */
  queued = computed(() => {
    const have = new Set(this.messages().map((m) => m.client_id).filter(Boolean));
    return this.outbox.items().filter((i) => i.kind === 'message' && i.payload['channel'] === this.id() && i.status !== 'failed' && !have.has(i.id)
      && (i.status !== 'sent' || Date.now() - i.createdAt < 10 * 60_000));
  });
  rows = computed(() => [
    ...this.messages().map((m) => ({ key: 'm' + m.id, at: m.created_at as string, m, e: null as LogEntry | null })),
    ...this.logs().map((l, i) => ({ key: 'l' + i, at: l.at, m: null, e: l.e })),
  ].sort((a, b) => a.at.localeCompare(b.at)));
  draft = '';
  private stopLive: () => void = () => undefined;
  private sentTimer: any;
  private unfollow: () => void = () => undefined;

  constructor() {
    // Sent from here but not on the list yet: reload once it has gone
    effect(() => {
      const missing = this.queued().some((i) => i.status === 'sent');
      if (missing) { clearTimeout(this.sentTimer); this.sentTimer = setTimeout(() => void this.load(this.id()), 400); }
    });
    effect(() => {
      const id = this.id();
      void this.load(id);
      this.stopLive(); this.unfollow();
      this.unfollow = this.api.follow({ channel: id });
      this.stopLive = this.api.onChange((c) => { if (c.channel_id === id || c.t === 'calls' || c.t === 'callback_requests') void this.load(id); },
        ['messages', 'calls', 'callback_requests']);
    });
  }
  ngOnDestroy() { this.stopLive(); this.unfollow(); clearTimeout(this.sentTimer); this.audio?.pause(); }

  /** The voice note playing now (one at a time) */
  playing = signal<string | null>(null);
  private audio: HTMLAudioElement | null = null;
  private async mediaUrl(m: { id: string }) {
    return (await this.api.post<{ url: string }>('/media/view-url', { kind: 'message', id: m.id })).url;
  }
  async play(m: { id: string }) {
    if (this.playing() === m.id) { this.audio?.pause(); this.playing.set(null); return; }
    this.audio?.pause();
    try {
      const a = new Audio(await this.mediaUrl(m));
      this.audio = a; this.playing.set(m.id);
      a.onended = a.onerror = () => { if (this.playing() === m.id) this.playing.set(null); };
      await a.play();
    } catch (e) { this.playing.set(null); await this.ui.error(e); }
  }
  async view(m: { id: string }) {
    try { window.open(await this.mediaUrl(m), '_blank'); } catch (e) { await this.ui.error(e); }
  }

  async load(id: string) {
    const d = await this.api.get<{ channel: any; messages: any[]; person: any; calls: any[]; requests: any[] }>(`/channels/${id}`).catch(() => null);
    if (!d) return;
    // Same naming as the conversation list: the place, problem or person first, code last
    this.name.set(channelTitle(d.channel, this.t));
    this.sub.set(channelSubtitle(d.channel, this.t));
    this.messages.set(d.messages);
    if (d.channel.kind === 'direct') {
      const other: string | null = d.person?.id ?? null;
      if (other && this.api.isCoordinator()) this.other.set(other);
      void this.loadLogs(other, d.calls ?? [], d.requests ?? []);
    }
    this.names.set(Object.fromEntries(d.messages.filter((m) => m.sender_id).map((m) => [m.sender_id, m.sender_name ?? ''])));
  }

  /** The calls between us, their call requests, and (coordinators) what they reported today */
  private async loadLogs(other: string | null, calls: any[], requests: any[]) {
    const out: { at: string; e: LogEntry }[] = [];
    for (const c of calls) {
      const between = (c.caller_id === this.me && c.callee_id === other) || (c.caller_id === other && c.callee_id === this.me);
      if (!between) continue;
      const mine = c.caller_id === this.me;
      const ok = c.status === 'completed' || c.status === 'answered';
      const missed = ['no_answer', 'busy', 'failed'].includes(c.status);
      out.push({ at: c.started_at, e: {
        icon: ok ? 'call' : 'call-outline', tone: missed ? 'red' : 'green',
        text: missed ? (mine ? 'Call not answered' : 'Missed call') : mine ? 'You called' : 'They called',
        sub: [c.route === 'inapp' ? this.t('app call') : c.route === 'phone' ? this.t('phone') : c.route, c.duration_s ? this.duration(c.duration_s) : '']
          .filter(Boolean).join(' · '), link: null } });
    }
    for (const r of requests) {
      out.push({ at: r.created_at, e: { icon: 'call', tone: 'blue', text: 'Asked to be called', sub: [r.reason, this.t(REQ[r.status] ?? r.status)].filter(Boolean).join(' · '), link: null } });
    }
    // Coordinators: their reports, SOS and IReV differences today, each opening the issue
    if (other && this.api.isCoordinator()) {
      const w = await this.api.get<{ timeline: { at: string; kind: string; text: string; detail: string | null; ref: string | null }[] }>(`/team/person/${other}`).catch(() => null);
      for (const e of w?.timeline ?? []) {
        if (!['report', 'sos', 'irev'].includes(e.kind) || (e.kind === 'irev' && !e.ref)) continue;
        out.push({ at: e.at, e: { icon: e.kind === 'sos' ? 'alert-circle' : 'warning', tone: e.kind === 'sos' ? 'red' : 'orange',
          text: e.kind === 'sos' ? 'SOS' : e.text, sub: e.detail, link: e.ref ? ['/issue', e.ref] : null } });
      }
    }
    this.logs.set(out);
  }
  openLog(link: string[] | null) { if (link) void this.router.navigate(link); }
  duration(s: number) { return s < 60 ? `${s}s` : `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60}s` : ''}`; }

  openPerson(id: string) { void this.router.navigate(['/person', id]); }
  time(t: string) { return new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }

  async send() {
    const body = this.draft.trim();
    if (!body) return;
    this.draft = '';
    await this.outbox.add('message', { channel: this.id(), body }, 'Message');
  }

  /** Phone someone in this chat: the other person in a direct chat, or pick from the people who wrote here. */
  async call() {
    if (!this.outbox.online()) { await this.ui.error('No internet. Call them from your contacts.'); return; }
    const people = await this.api.get<Callee[]>(`/channels/${this.id()}/people`).catch(async (e) => { await this.ui.error(e); return null; });
    if (people) await this.calls.fromChat(this.id(), people);
  }

  async photo() {
    const p = await takePhoto();
    if (p) await this.outbox.add('message', { channel: this.id(), kind: 'photo', body: null }, 'Photo message', p.blob);
  }
}
