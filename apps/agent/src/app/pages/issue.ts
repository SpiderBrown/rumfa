import { Component, OnDestroy, effect, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { IonBackButton, IonButtons, IonContent, IonHeader, IonIcon, IonRefresher, IonRefresherContent, IonTitle, IonToolbar } from '@ionic/angular';
import { Api } from '../core/api';
import { Calls } from '../core/calls';
import { categoryColour, categoryIcon } from '../core/categories';
import { I18n } from '../core/i18n';
import { Ui } from '../core/ui';

export interface CaseDetail {
  case: {
    id: string; title: string; category: string; severity: string; status: string; pu_code: string | null; area_code: string; report_count: number;
    created_at: string; updated_at: string; escalation_level: number; what: string | null; where: { name: string; parents: string[]; code: string } | null;
  };
  incidents: { id: string; description: string | null; media_paths: string[]; reported_at: string; is_sos: boolean; source: string;
    volunteer: { id: string; full_name: string; phone: string; role: string } | null;
    /** Where the reporter's phone was when they reported it */
    geo?: { lat: number; lng: number; accuracy_m: number | null; outside_lga: boolean | null; distance_m: number | null } | null }[];
  events: { id: number; kind: string; body: string | null; at: string; data: any; actor_name: string | null; actor_role: string | null }[];
}
export const SEVERITY: Record<string, { label: string; tone: string; rank: number }> = {
  critical: { label: 'Critical', tone: 'red', rank: 0 }, high: { label: 'High', tone: 'orange', rank: 1 },
  medium: { label: 'Medium', tone: 'amber', rank: 2 }, low: { label: 'Low', tone: 'grey', rank: 3 },
};
export const CASE_STATUS: Record<string, string> = {
  queued: 'Waiting for the room', assigned: 'With the room', in_progress: 'Being handled', escalated: 'Sent up', resolved: 'Resolved', closed: 'Closed', merged: 'Merged',
};
const EVENT: Record<string, string> = {
  note: 'Note', escalated: 'Sent up', severity_changed: 'Severity changed', task_sent: 'Task sent', resolved: 'Resolved', closed: 'Closed',
  reopened: 'Reopened', acknowledged: 'Picked up by the room', assigned: 'Assigned', created: 'Opened', report_added: 'Another report',
};
const QUICK = ['On my way to the unit', 'Spoke to the agent', 'Security has been informed', 'Calm now'];

/**
 * One issue in a coordinator's area: what was reported (with photos), what the room said or asked, and what the
 * coordinator can do: reach the agent, answer or add a note, send it up to the top room, or flag it as a serious case.
 */
@Component({
  selector: 'page-issue',
  imports: [FormsModule, IonBackButton, IonButtons, IonContent, IonHeader, IonIcon, IonRefresher, IonRefresherContent, IonTitle, IonToolbar],
  template: `
  <ion-header><ion-toolbar><ion-buttons slot="start"><ion-back-button defaultHref="/tabs/issues" /></ion-buttons>
    <ion-title>{{ t('Issue') }}</ion-title></ion-toolbar></ion-header>
  <ion-content class="ion-padding">
    <ion-refresher slot="fixed" (ionRefresh)="refresh($event)"><ion-refresher-content /></ion-refresher>
    @if (d(); as d) {
      <div class="card head">
        <span class="cat" [style.background]="colour(d.case.category)"><ion-icon [name]="icon(d.case.category)" /></span>
        <div class="grow">
          <div class="chips"><span class="sev" [class]="sev(d.case.severity).tone">{{ t(sev(d.case.severity).label) }}</span>
            <span class="st">{{ t(status(d.case.status)) }}</span>
            @if (d.case.report_count > 1) { <span class="st">{{ d.case.report_count }} {{ t('reports') }}</span> }</div>
          <h2>{{ d.case.what ?? d.case.title }}</h2>
          <small>{{ d.case.where?.name ?? d.case.area_code }}@if (d.case.where?.parents?.length) { · {{ d.case.where!.parents.join(', ') }} }</small>
          <small>{{ t('Reported') }} {{ time(d.case.created_at) }}</small>
        </div>
      </div>

      @if (open(d)) {
        <div class="acts">
          @if (reporter(d); as r) {
            <button (click)="message(r.id)"><ion-icon name="chatbubble" />{{ t('Message') }}</button>
            <button class="green" (click)="call(r)"><ion-icon name="call" />{{ t('Call') }}</button>
          }
          <button class="up" (click)="raise(false)" [disabled]="busy()"><ion-icon name="trending-up" />{{ t('Send up') }}</button>
          <button class="red" (click)="raise(true)" [disabled]="busy()"><ion-icon name="flag" />{{ t('Serious case') }}</button>
        </div>
      }

      <p class="section-title">{{ t('What was reported') }}</p>
      @if (!d.incidents.length) {
        <div class="card report"><p class="hint">{{ t("Found by Rumfa's automatic checks on the figures sent from this unit. Call the agent to find out what happened.") }}</p></div>
      }
      @for (i of d.incidents; track i.id) {
        <div class="card report">
          <div class="rtop"><b>{{ i.volunteer?.full_name ?? t('Room') }}</b><small>{{ time(i.reported_at) }}@if (i.is_sos) { · SOS }</small></div>
          @if (i.geo; as g) {
            <a class="pin" [href]="'https://www.google.com/maps/search/?api=1&query=' + g.lat + ',' + g.lng" target="_blank">
              <ion-icon name="location" /><span>{{ t('Reported from here') }}@if (g.accuracy_m) { · ±{{ g.accuracy_m }} m }
                @if (g.distance_m != null && g.distance_m > 1500) { · {{ (g.distance_m / 1000).toFixed(1) }} km {{ t('from the unit') }} }</span>
              @if (g.outside_lga) { <b class="out">{{ t('Outside their LGA') }}</b> }</a>
          }
          @if (i.description) { <p>{{ i.description }}</p> } @else { <p class="hint">{{ t('No description') }}</p> }
          @if (i.media_paths.length) {
            <div class="photos">
              @for (m of i.media_paths; track $index; let n = $index) {
                @if (photos()[i.id + ':' + n]; as url) { <button class="ph" (click)="big.set(url)"><img [src]="url" alt="" /></button> }
                @else { <button class="ph load" (click)="photo(i.id, n)"><ion-icon name="image" /><small>{{ t('Show') }}</small></button> }
              }
            </div>
          }
        </div>
      }

      <p class="section-title">{{ t('Notes and questions from the room') }}</p>
      <div class="chips quick">@for (q of quick; track q) { <button (click)="note(q)" [disabled]="busy()">{{ t(q) }}</button> }</div>
      <div class="add"><textarea rows="2" [(ngModel)]="draft" [placeholder]="t('Answer the room, or add what you know')"></textarea>
        <button (click)="note(draft)" [disabled]="!draft.trim() || busy()" [attr.aria-label]="t('Send')"><ion-icon name="send" /></button></div>
      <div class="events">
        @for (e of d.events; track e.id) {
          <div class="ev" [class.room]="isRoom(e)" [class.sys]="e.kind !== 'note'">
            <div class="eh"><b>{{ e.actor_name ?? 'Rumfa' }}</b>@if (isRoom(e)) { <span class="tag">{{ t('Room') }}</span> }
              <small>{{ t(eventName(e.kind)) }} · {{ time(e.at) }}</small></div>
            @if (e.body) { <p>{{ e.body }}</p> }
          </div>
        } @empty { <p class="hint">{{ t('Nothing yet.') }}</p> }
      </div>
    } @else { <p class="hint">{{ t('Loading…') }}</p> }
  </ion-content>
  @if (big(); as url) { <button class="viewer" (click)="big.set(null)"><img [src]="url" alt="" /></button> }`,
  styles: `
    .head { display: flex; gap: 12px; align-items: flex-start; }
    .cat { width: 48px; height: 48px; border-radius: 14px; display: grid; place-items: center; color: #fff; font-size: 24px; flex: none; }
    .grow { flex: 1; min-width: 0; } .grow h2 { margin: 6px 0 2px; font-size: 20px; } .grow small { display: block; color: var(--r-muted); font-size: 13px; }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; }
    .sev, .st { font-size: 11px; font-weight: 800; padding: 2px 8px; border-radius: 999px; background: #eef1f4; color: var(--r-ink-2); }
    .sev.red { background: #fdecea; color: var(--r-urgent); } .sev.orange { background: #fde7d6; color: var(--r-high); } .sev.amber { background: #fef3c7; color: #92400e; }
    .acts { display: grid; grid-template-columns: repeat(auto-fit, minmax(70px, 1fr)); gap: 6px; margin: 2px 0 6px; }
    .acts button { display: flex; flex-direction: column; align-items: center; gap: 3px; padding: 9px 2px; border: 0; border-radius: 14px; font: inherit;
      font-size: 12px; font-weight: 700; background: var(--r-accent-soft); color: var(--r-accent); }
    .acts ion-icon { font-size: 21px; } .acts .green { background: #16a34a; color: #fff; } .acts .up { background: #e3ecf7; color: var(--r-blue); }
    .acts .red { background: #fdecea; color: var(--r-urgent); } .acts button:disabled { opacity: .5; }
    .report p { margin: 6px 0 0; } .rtop { display: flex; justify-content: space-between; gap: 8px; } .rtop small { color: var(--r-muted); }
    .pin { display: flex; align-items: center; gap: 6px; margin: 6px 0 2px; font-size: 13px; color: var(--r-blue); text-decoration: none; flex-wrap: wrap; }
    .pin ion-icon { font-size: 16px; } .pin .out { background: #fdecea; color: var(--r-urgent); border-radius: 999px; padding: 1px 8px; font-size: 11px; }
    .photos { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; margin-top: 8px; }
    .ph { aspect-ratio: 1; border: 0; padding: 0; border-radius: 10px; overflow: hidden; background: #eef1f4; display: flex; flex-direction: column;
      align-items: center; justify-content: center; color: var(--r-muted); font: inherit; }
    .ph img { width: 100%; height: 100%; object-fit: cover; } .ph ion-icon { font-size: 22px; }
    .quick button { font: inherit; font-size: 13px; font-weight: 600; border: 1px solid var(--r-line); background: #fff; border-radius: 999px; padding: 6px 12px; }
    .add { display: flex; gap: 8px; margin: 8px 0; } .add textarea { flex: 1; font: inherit; border: 1px solid var(--r-line); border-radius: 14px; padding: 10px; }
    .add button { width: 48px; border: 0; border-radius: 14px; background: var(--r-accent); color: #fff; font-size: 20px; } .add button:disabled { opacity: .45; }
    .ev { background: #fff; border: 1px solid var(--r-line); border-radius: 14px; padding: 9px 12px; margin-bottom: 6px; }
    .ev.room { border-color: #bcd3ee; background: #f3f8fe; } .ev.sys { background: #f8fafc; }
    .eh { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; } .eh small { color: var(--r-muted); font-size: 12px; margin-left: auto; }
    .tag { font-size: 10px; font-weight: 800; padding: 1px 6px; border-radius: 999px; background: var(--r-blue); color: #fff; }
    .ev p { margin: 4px 0 0; }
    .hint { color: var(--r-muted); }
    .viewer { position: fixed; inset: 0; z-index: 1000; background: rgba(0,0,0,.92); border: 0; padding: 0; display: grid; place-items: center; }
    .viewer img { max-width: 100%; max-height: 100%; }
  `,
})
export default class IssuePage implements OnDestroy {
  id = input.required<string>();
  private api = inject(Api);
  private calls = inject(Calls);
  private router = inject(Router);
  private ui = inject(Ui);
  t = inject(I18n).t;
  d = signal<CaseDetail | null>(null);
  photos = signal<Record<string, string>>({});
  big = signal<string | null>(null);
  busy = signal(false);
  quick = QUICK;
  draft = '';
  private stop: () => void = () => undefined;

  constructor() {
    effect(() => {
      const id = this.id();
      void this.load(id);
      this.stop();
      this.stop = this.api.onChange((c) => { if (c.id === id || c.case_id === id) void this.load(id); }, ['cases', 'case_events']);
    });
  }
  ngOnDestroy() { this.stop(); }

  async load(id: string) {
    const d = await this.api.get<CaseDetail>(`/cases/${id}`).catch(async (e) => { await this.ui.error(e); return null; });
    if (!d) return;
    this.d.set(d);
    // The first photo of each report shows straight away; the rest on tap (saves data)
    for (const i of d.incidents) if (i.media_paths.length && !this.photos()[i.id + ':0']) void this.photo(i.id, 0);
  }
  async refresh(ev: CustomEvent) { await this.load(this.id()); (ev.target as any).complete(); }

  async photo(incident: string, index: number) {
    try {
      const r = await this.api.post<{ url: string }>('/media/view-url', { kind: 'incident', id: incident, index });
      this.photos.update((m) => ({ ...m, [incident + ':' + index]: r.url }));
    } catch { /* stays as "Show" */ }
  }

  open(d: CaseDetail) { return !['resolved', 'closed', 'merged'].includes(d.case.status); }
  reporter(d: CaseDetail) { return d.incidents.find((i) => i.volunteer)?.volunteer ?? null; }
  sev(s: string) { return SEVERITY[s] ?? SEVERITY['medium']; }
  status(s: string) { return CASE_STATUS[s] ?? s; }
  eventName(k: string) { return EVENT[k] ?? k.replace(/_/g, ' '); }
  isRoom(e: CaseDetail['events'][number]) { return !!e.actor_role && !['agent', 'volunteer', 'coordinator'].includes(e.actor_role); }
  icon(c: string) { return categoryIcon(c); }
  colour(c: string) { return categoryColour(c); }
  time(iso: string) {
    const d = new Date(iso), t = d.toLocaleTimeString('en-GB', { hour: 'numeric', minute: '2-digit', hour12: true });
    return d.toDateString() === new Date().toDateString() ? t : `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}, ${t}`;
  }

  async note(text: string) {
    const body = text.trim();
    if (!body) return;
    this.busy.set(true);
    try { await this.api.post(`/cases/${this.id()}/field-note`, { text: body }); this.draft = ''; await this.load(this.id()); }
    catch (e) { await this.ui.error(e); }
    this.busy.set(false);
  }

  /** Send it up to the top room; "serious" also makes it critical (enough evidence to act on) */
  async raise(serious: boolean) {
    const why = await this.ui.prompt(serious ? 'Serious case' : 'Send up to the state room',
      serious ? 'What makes it serious? (evidence, who is involved)' : 'Why does the state room need to handle it?', { ok: serious ? 'Flag as serious' : 'Send up' });
    if (!why) return;
    this.busy.set(true);
    try {
      await this.api.post(`/cases/${this.id()}/raise`, { text: why, serious });
      await this.ui.toast(serious ? 'Flagged as a serious case' : 'Sent up to the state room');
      await this.load(this.id());
    } catch (e) { await this.ui.error(e); }
    this.busy.set(false);
  }

  async message(id: string) {
    try { const r = await this.api.post<{ channelId: string }>('/channels/direct', { otherId: id }); await this.router.navigate(['/chat', r.channelId]); }
    catch (e) { await this.ui.error(e); }
  }
  async call(p: { id: string; full_name: string; role: string; phone: string }) {
    try {
      const r = await this.api.post<{ channelId: string }>('/channels/direct', { otherId: p.id });
      await this.calls.fromChat(r.channelId, [{ id: p.id, full_name: p.full_name, role: p.role }]);
    } catch { window.location.href = `tel:${p.phone}`; }
  }
}
