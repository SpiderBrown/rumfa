import { Component, computed, inject, signal } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { IonBackButton, IonButtons, IonContent, IonHeader, IonIcon, IonRefresher, IonRefresherContent, IonTitle, IonToolbar } from '@ionic/angular';
import { dayEvent } from '@rumfa/shared';
import { Api } from '../core/api';
import { Checklist, CHECKLIST } from '../core/checklist';
import { I18n } from '../core/i18n';
import { UnitDay } from '../core/unit-day';

interface Line { at: string; title: string; detail?: string; icon: string; tone: 'ok' | 'bad' | 'plain' | 'wait'; pending?: boolean }

/**
 * My unit's day in order, each thing with its time: check-in, answers, every event (a stop shows how long it lasted
 * and how it ended), figures, the result and what the sheet reading and IReV found, and the cases the room opened.
 * With no signal, what the phone knows.
 */
@Component({
  selector: 'page-timeline',
  imports: [IonBackButton, IonButtons, IonContent, IonHeader, IonIcon, IonRefresher, IonRefresherContent, IonTitle, IonToolbar],
  template: `
  <ion-header><ion-toolbar>
    <ion-buttons slot="start"><ion-back-button defaultHref="/tabs/today" /></ion-buttons>
    <ion-title>{{ t('Timeline') }}</ion-title></ion-toolbar></ion-header>
  <ion-content>
    <ion-refresher slot="fixed" (ionRefresh)="reload($event)"><ion-refresher-content /></ion-refresher>
    <div class="top"><b>{{ mine ? (api.me()?.area_name ?? pu) : pu }}</b><span>{{ t('Now') }}: {{ t(stageTitle()) }}</span></div>
    @if (offline()) { <p class="note">{{ t('No signal: showing what this phone knows.') }}</p> }
    @if (!lines().length) { <p class="note">{{ t('Nothing yet. Each thing you report shows here with its time.') }}</p> }
    <ol class="tl">
      @for (l of lines(); track $index; let i = $index) {
        @if (newDay(i); as d) { <li class="day"><span></span><span></span><b>{{ d }}</b></li> }
        <li [class]="l.tone">
          <span class="t">{{ time(l.at) }}</span>
          <span class="dot"><ion-icon [name]="l.icon" /></span>
          <span class="x"><b>{{ l.title }}</b>@if (l.detail) { <small>{{ l.detail }}</small> }@if (l.pending) { <small class="p">{{ t('on phone, not sent yet') }}</small> }</span>
        </li>
      }
    </ol>
  </ion-content>`,
  styles: `
    .top { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; padding: 14px 16px 4px; }
    .top b { font-size: 17px; } .top span { color: var(--r-muted); font-size: 13.5px; font-weight: 700; }
    .note { margin: 8px 16px; color: var(--r-muted); font-size: 14px; }
    .tl { list-style: none; margin: 8px 0 40px; padding: 0 12px; }
    li { display: grid; grid-template-columns: 62px 30px 1fr; gap: 8px; align-items: start; padding: 8px 0; position: relative; }
    li::before { content: ''; position: absolute; left: 76px; top: 34px; bottom: -8px; width: 2px; background: #e5e7eb; }
    li:last-child::before { display: none; }
    li.day { padding: 14px 0 2px; } li.day::before { display: none; } li.day b { font-size: 12px; font-weight: 800; letter-spacing: .05em; text-transform: uppercase; color: var(--r-muted); }
    .t { font-size: 13px; font-weight: 700; color: var(--r-muted); padding-top: 5px; text-align: right; }
    .dot { width: 30px; height: 30px; border-radius: 50%; display: grid; place-items: center; background: #eef1f4; color: var(--r-ink-2); z-index: 1; }
    .dot ion-icon { font-size: 16px; }
    li.ok .dot { background: #dcfce7; color: #15803d; } li.bad .dot { background: #fee2e2; color: #b91c1c; } li.wait .dot { background: #fef3c7; color: #b45309; }
    .x { display: flex; flex-direction: column; gap: 2px; padding-top: 4px; } .x b { font-size: 15px; line-height: 1.3; }
    .x small { font-size: 13px; color: var(--r-muted); line-height: 1.35; } .x small.p { color: #b45309; }
  `,
})
export default class TimelinePage {
  api = inject(Api);
  private unit = inject(UnitDay);
  private cl = inject(Checklist);
  t = inject(I18n).t;
  private server = signal<any | null>(null);
  offline = signal(false);

  /** My own unit, or (coordinators) one in my area */
  pu = inject(ActivatedRoute).snapshot.queryParamMap.get('pu') || this.api.me()?.area_code || '';
  mine = this.pu === this.api.me()?.area_code;
  constructor() { void this.load(); }
  async load() {
    const pu = this.pu;
    if (!pu) return;
    try { this.server.set(await this.api.get(`/day/timeline/${pu}`)); this.offline.set(false); if (this.mine) void this.unit.load(); }
    catch { this.offline.set(true); }
  }
  async reload(ev: CustomEvent) { await this.load(); (ev.target as HTMLIonRefresherElement).complete(); }

  stageTitle() {
    const st = this.mine ? this.unit.stage() : this.server()?.stage ?? 'setup';
    return ({ setup: 'Setting up', voting: 'Accreditation and voting', stopped: 'Stopped', closed: 'Voting closed', counting: 'Counting',
      announced: 'Result announced', done: 'After the result', postponed: 'Postponed', not_held: 'Not held', cancelled: 'Cancelled' } as Record<string, string>)[st];
  }

  lines = computed<Line[]>(() => {
    const out: Line[] = [];
    const srv = this.server();
    // Events: the server's, plus any still on the phone
    const events = [...(srv?.events ?? []).map((e: any) => ({ ...e, pending: false })),
      ...(this.mine ? this.unit.events() : []).filter((e) => e.pending && !(srv?.events ?? []).some((x: any) => x.at === e.at && x.code === e.code))];
    let stopAt: string | null = null;
    for (const e of [...events].sort((a, b) => a.at.localeCompare(b.at))) {
      const def = dayEvent(e.code);
      const reason = def?.reasons?.find((r) => r.code === e.reason)?.label;
      let detail = [reason, e.note].filter(Boolean).join(' · ');
      if (def?.to === 'stopped') stopAt = e.at;
      if (def?.resolves && stopAt) { detail = [`${this.t('Stopped for')} ${this.mins(Date.parse(e.at) - Date.parse(stopAt))}`, detail].filter(Boolean).join(' · '); stopAt = null; }
      out.push({ at: e.at, title: this.t(this.unit.label(e.code)), detail: [detail, e.late ? this.t('reported late') : ''].filter(Boolean).join(' · ') || undefined,
        icon: def?.tone === 'go' ? 'checkmark-circle' : def?.tone === 'bad' ? 'warning' : def?.to === 'stopped' ? 'pause-circle' : 'flag',
        tone: def?.tone === 'go' ? 'ok' : def?.tone === 'bad' || def?.to === 'stopped' ? 'bad' : 'plain', pending: e.pending });
    }
    if (stopAt) out.push({ at: new Date().toISOString(), title: this.t('Still stopped'), detail: `${this.mins(Date.now() - Date.parse(stopAt))}`, icon: 'hourglass-outline', tone: 'wait' });
    if (!srv) return out.sort((a, b) => a.at.localeCompare(b.at));

    for (const c of srv.checkins ?? []) out.push({ at: c.at, title: this.t(c.inside === false ? 'Checked in, outside the unit\'s area' : 'Checked in'), detail: c.by, icon: 'location', tone: c.inside === false ? 'wait' : 'ok' });
    const mine = this.cl.answers();
    for (const a of srv.answers ?? []) {
      const q = CHECKLIST.find((x) => x.code === a.item_code) ?? srv.questions?.find((x: any) => x.code === a.item_code);
      const v = a.answer?.value ?? mine[a.item_code];
      if (!q || q.kind === 'time' || a.item_code === 'arrived') continue;
      if (a.item_code === 'materials_missing') { out.push({ at: a.at, title: this.t('Materials missing'), detail: String(v), icon: 'cube', tone: 'bad' }); continue; }
      out.push({ at: a.at, title: this.t(q.text), detail: this.t(v === 'yes' ? q.yes ?? 'Yes' : v === 'no' ? q.no ?? 'No' : String(v)),
        icon: v === 'no' ? 'alert-circle' : 'checkmark', tone: v === 'no' ? (q.problem ? 'bad' : 'wait') : 'ok' });
    }
    for (const f of srv.figures ?? []) {
      const x = f.figures ?? {};
      const title = f.stage === 'accreditation' ? `${this.t('Accredited so far')}: ${x.accredited}` : f.stage === 'setup' ? this.t('Opening figures')
        : f.stage === 'close' ? this.t('Figures at the close of poll') : this.t('Figures');
      const detail = f.stage === 'accreditation' ? undefined : Object.entries(x).map(([k, v]) => `${k.replace(/_/g, ' ')} ${v}`).join(' · ');
      out.push({ at: f.at, title, detail, icon: 'people', tone: 'plain' });
    }
    for (const r of srv.results ?? []) {
      out.push({ at: r.at, title: `${this.t('Result sent')}${r.version > 1 ? ` (${this.t('correction')} ${r.version - 1})` : ''}`,
        detail: `${this.t('Valid votes')} ${r.total_valid}${r.has_photo ? ' · ' + this.t('with sheet photo') : ''}`, icon: 'document-text', tone: 'ok' });
      if (r.sheet_read_at && r.sheet_status) {
        const s = r.sheet_status as string;
        out.push({ at: r.sheet_read_at, title: this.t(s === 'matches' ? 'Sheet read: it matches your figures' : s === 'differs' ? 'Sheet read: a figure is different'
          : s === 'unreadable' ? 'Sheet photo could not be read' : s === 'wrong_unit' ? 'Sheet photo is another unit\'s' : 'Sheet read'),
          detail: r.sheet_note ?? undefined, icon: 'scan-outline', tone: s === 'matches' ? 'ok' : 'wait' });
      }
    }
    if (srv.irev?.first_seen_at) {
      const c = srv.irev.compare as string | null;   // verified, mismatch, pending…
      out.push({ at: srv.irev.first_seen_at, title: this.t('Your sheet is on IReV'),
        detail: c === 'verified' ? this.t('Same as your sheet') : c === 'mismatch' ? this.t('Different from your sheet') : undefined,
        icon: 'cloud-done', tone: c === 'mismatch' ? 'bad' : 'ok' });
    }
    for (const c of srv.cases ?? []) {
      out.push({ at: c.created_at, title: `${this.t('Situation room case')}: ${c.title}`, icon: 'shield-checkmark', tone: 'wait' });
      if (c.closed_at || c.resolved_at) out.push({ at: c.closed_at ?? c.resolved_at, title: this.t(c.at_unit ? 'Case closed from your report' : 'Case closed by the room'),
        detail: [c.outcome, c.closed_by].filter(Boolean).join(' · ') || undefined, icon: 'checkmark-done', tone: 'ok' });
    }
    return out.sort((a, b) => a.at.localeCompare(b.at));
  });

  /** The date above the first thing of each day (a postponed vote, or days before) */
  newDay(i: number) {
    const l = this.lines(), d = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { timeZone: 'Africa/Lagos', weekday: 'short', day: 'numeric', month: 'short' });
    return i === 0 || d(l[i].at) !== d(l[i - 1].at) ? d(l[i].at) : null;
  }
  mins(ms: number) { const n = Math.max(0, Math.round(ms / 60_000)); return n < 60 ? `${n} ${this.t('min')}` : `${Math.floor(n / 60)} h ${n % 60} ${this.t('min')}`; }
  time(iso: string) { return new Date(iso).toLocaleTimeString('en-GB', { hour: 'numeric', minute: '2-digit', hour12: true }); }
}
