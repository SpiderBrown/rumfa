import { Component, effect, inject, input, signal } from '@angular/core';
import { PercentPipe } from '@angular/common';
import { Router, RouterLink } from '@angular/router';
import type { UnitLocation } from '../core/unit-location';
import { IonBackButton, IonButtons, IonContent, IonHeader, IonIcon, IonRefresher, IonRefresherContent, IonTitle, IonToolbar } from '@ionic/angular';
import { partyColour } from '@rumfa/shared';
import { Api } from '../core/api';
import { Calls } from '../core/calls';
import { I18n } from '../core/i18n';
import { Ui } from '../core/ui';
import { SEVERITY } from './issue';

interface UnitView {
  unit: { code: string; name: string; registered_voters: number | null; ward_name: string; lga_name: string };
  people: { id: string; full_name: string; phone: string; role: string; status: string; activated: boolean; checked_in_at: string | null }[];
  location?: UnitLocation;
  election: string | null;
  liveCount: { counts: Record<string, number>; invalid: number; total: number; status: string; updated_at: string } | null;
  result: null | {
    id: string; version: number; source: string; registered: number; accredited: number; rejected: number; total_valid: number; votes: Record<string, number>;
    check_issues: string[]; has_photo: boolean; submitted_at: string; sent_by: string; sent_by_role: string; confirmed_at: string | null; confirmed_by: string | null;
  };
  irev: { sheet: string; compare: string | null; diff: string[] } | null;
  issues: { id: string; title: string; category: string; severity: string; status: string; created_at: string }[];
}
const COMPARE: Record<string, { text: string; tone: string }> = {
  verified: { text: 'Matches IReV', tone: 'ok' }, mismatch: { text: 'Different from IReV', tone: 'bad' },
  agent_only: { text: 'Not on IReV yet', tone: 'wait' }, irev_only: { text: 'On IReV, no result from us', tone: 'wait' }, pending: { text: 'Being compared', tone: 'wait' },
};

/**
 * A polling unit, for the coordinator above it: who is there (or "No agent: add now"), the live count while it runs
 * (an estimate before the announcement), the result the agent sent with the sheet photo and its checks (confirm it
 * after looking), how it compares with IReV, and open issues. With no agent or no result, the coordinator can enter the figures.
 */
@Component({
  selector: 'page-unit-view',
  imports: [PercentPipe, RouterLink, IonBackButton, IonButtons, IonContent, IonHeader, IonIcon, IonRefresher, IonRefresherContent, IonTitle, IonToolbar],
  template: `
  <ion-header><ion-toolbar><ion-buttons slot="start"><ion-back-button defaultHref="/tabs/area" /></ion-buttons>
    <ion-title>{{ v()?.unit?.name ?? t('Polling unit') }}</ion-title></ion-toolbar></ion-header>
  <ion-content class="ion-padding">
    <ion-refresher slot="fixed" (ionRefresh)="refresh($event)"><ion-refresher-content /></ion-refresher>
    @if (v(); as v) {
      <p class="place">PU {{ v.unit.code }} · {{ v.unit.ward_name }} · {{ v.unit.lga_name }}@if (v.unit.registered_voters) { · {{ v.unit.registered_voters.toLocaleString() }} {{ t('registered') }} }</p>

      <p class="section-title">{{ t('People here') }}</p>
      <div class="card flat">
        @for (p of v.people; track p.id) {
          <div class="row-item">
            <span class="av sm">{{ initials(p.full_name) }}</span>
            <button class="grow plain" (click)="person(p.id)"><b>{{ p.full_name }}</b>
              <small>{{ t(p.role === 'agent' ? 'Polling unit agent' : 'Volunteer') }} ·
                @if (p.checked_in_at) { <span class="ok">{{ t('checked in') }}</span> } @else { <span class="warn">{{ t('not checked in') }}</span> }
                @if (!p.activated) { · {{ t('not signed in yet') }} }</small></button>
            <button class="round" (click)="message(p.id)" [attr.aria-label]="t('Message')"><ion-icon name="chatbubble" /></button>
            <button class="round green" (click)="call(p)" [attr.aria-label]="t('Call')"><ion-icon name="call" /></button>
          </div>
        }
        @if (!agent()) {
          <button class="row-item add" (click)="addPerson()"><span class="ico orange"><ion-icon name="person-add" /></span>
            <span class="grow"><b>{{ t('No agent') }}</b><small>{{ t('Add one now') }}</small></span><ion-icon name="chevron-forward" /></button>
        }
      </div>

      <!-- The unit's day in order: stops, cases, result, IReV -->
      <div class="card"><button class="row-item plain" routerLink="/timeline" [queryParams]="{ pu: v.unit.code }">
        <span class="ico blue"><ion-icon name="time-outline" /></span><span class="grow"><b>{{ t('Timeline') }}</b><small>{{ t('What happened at this unit, with times') }}</small></span>
        <ion-icon name="chevron-forward" /></button></div>

      <!-- Where it is: the agent's pin to confirm, or nothing yet (then directions can't be trusted) -->
      @if (v.location; as l) {
        <p class="section-title">{{ t('Where it is') }}</p>
        <div class="card loc">
          <button class="row-item plain" [routerLink]="['/pin-unit', v.unit.code]">
            <span class="ico" [class]="'ico ' + (l.status === 'confirmed' ? 'teal' : l.status === 'none' ? 'orange' : 'blue')">
              <ion-icon [name]="l.status === 'confirmed' ? 'checkmark-circle' : l.status === 'none' ? 'help-circle' : 'location'" /></span>
            <span class="grow"><b>{{ t(locTitle[l.status]) }}</b>
              <small>@if (l.landmark) { {{ l.landmark }} } @else { {{ t(l.status === 'none' ? 'Directions to this unit are not known' : 'No landmark yet') }} }</small>
              @if (l.differs_m) { <small class="warn">{{ t("Your pin and the agent's are") }} {{ l.differs_m >= 1000 ? (l.differs_m / 1000).toFixed(1) + ' km' : l.differs_m + ' m' }} {{ t('apart') }}</small> }</span>
            <ion-icon name="chevron-forward" />
          </button>
          @if (l.status === 'agent') {
            <div class="locact">
              <button class="confirm" (click)="confirmLoc(v.unit.code)" [disabled]="busy()"><ion-icon name="checkmark-circle" />{{ t('Confirm') }}</button>
              <a class="seemap" [href]="'https://www.google.com/maps/search/?api=1&query=' + l.lat + ',' + l.lng" target="_blank">{{ t('See it on the map') }}</a>
            </div>
          }
        </div>
      }

      @if (v.election) {
        <!-- Live count: an estimate while counting, before the result is announced -->
        @if (v.liveCount; as c) {
          <p class="section-title">{{ t(c.status === 'done' ? 'Live count (finished)' : 'Live count · estimate so far') }}</p>
          <div class="card">
            @for (b of bars(c.counts); track b.party) {
              <div class="bar"><span class="bl"><i [style.background]="colour(b.party)"></i>{{ b.party }}</span>
                <span class="bt"><span [style.width.%]="b.width" [style.background]="colour(b.party)"></span></span><b>{{ b.votes }}</b><small>{{ b.share | percent }}</small></div>
            }
            <p class="hint">{{ c.total }} {{ t('ballots counted') }}@if (c.invalid) { · {{ c.invalid }} {{ t('invalid') }} } · {{ time(c.updated_at) }}</p>
          </div>
        }

        <p class="section-title">{{ t('Result (EC8A)') }}</p>
        @if (v.result; as r) {
          <div class="card">
            <div class="rtop"><span><b>{{ r.sent_by }}</b>@if (r.sent_by_role === 'coordinator') { · {{ t('entered by a coordinator') }} }</span>
              <small>{{ time(r.submitted_at) }}@if (r.version > 1) { · v{{ r.version }} }@if (r.source === 'sms') { · SMS }</small></div>
            <div class="figs">
              <div><small>{{ t('Registered') }}</small><b>{{ r.registered }}</b></div><div><small>{{ t('Accredited') }}</small><b>{{ r.accredited }}</b></div>
              <div><small>{{ t('Rejected') }}</small><b>{{ r.rejected }}</b></div><div><small>{{ t('Valid') }}</small><b>{{ r.total_valid }}</b></div>
            </div>
            @for (b of bars(r.votes); track b.party) {
              <div class="bar"><span class="bl"><i [style.background]="colour(b.party)"></i>{{ b.party }}</span>
                <span class="bt"><span [style.width.%]="b.width" [style.background]="colour(b.party)"></span></span><b>{{ b.votes }}</b><small>{{ b.share | percent }}</small></div>
            }
            @if (r.check_issues.length) { <p class="warnbox"><ion-icon name="alert-circle" /> {{ t('The figures do not add up on the sheet') }}</p> }
            @if (r.has_photo) {
              @if (sheet(); as url) { <button class="sheet" (click)="big.set(url)"><img [src]="url" alt="" /><span>{{ t('Tap to make bigger') }}</span></button> }
              @else { <button class="ghostbtn" (click)="showSheet(r.id)"><ion-icon name="document-text" /> {{ t('Show the sheet photo') }}</button> }
            } @else { <p class="hint">{{ t('No photo of the sheet') }}</p> }
            @if (v.irev?.compare; as cmp) { <p class="cmp" [class]="compare(cmp).tone">{{ t(compare(cmp).text) }}@if (v.irev!.diff.length) { · {{ v.irev!.diff.join(', ') }} }</p> }
            @if (r.confirmed_at) { <p class="confirmed"><ion-icon name="checkmark-circle" /> {{ t('Confirmed by') }} {{ r.confirmed_by }} · {{ time(r.confirmed_at) }}</p> }
            @else { <button class="primary" (click)="confirm(r.id)" [disabled]="busy()"><ion-icon name="checkmark-done" /> {{ t('Figures and photo are right: confirm') }}</button> }
          </div>
          <button class="ghostbtn wide" (click)="enter()"><ion-icon name="create-outline" /> {{ t('Send a correction') }}</button>
        } @else {
          <div class="card empty"><p>{{ t('No result yet.') }}@if (agent()) { {{ t('Call the agent, or enter it yourself if they cannot.') }} }</p>
            <button class="primary" (click)="enter()"><ion-icon name="create-outline" /> {{ t('Enter the result') }}</button>
            <small>{{ t('The figures are enough; add the sheet photo if you have it.') }}</small></div>
        }
      }

      @if (v.issues.length) {
        <p class="section-title">{{ t('Open issues here') }}</p>
        <div class="card flat">
          @for (i of v.issues; track i.id) {
            <button class="row-item plainrow" (click)="issue(i.id)"><span class="pill" [class]="sev(i.severity).tone">{{ t(sev(i.severity).label) }}</span>
              <span class="grow"><b>{{ i.title }}</b><small>{{ time(i.created_at) }}</small></span><ion-icon name="chevron-forward" /></button>
          }
        </div>
      }
    } @else { <p class="hint">{{ t('Loading…') }}</p> }
  </ion-content>
  @if (big(); as url) { <button class="viewer" (click)="big.set(null)"><img [src]="url" alt="" /></button> }`,
  styles: `
    .place { color: var(--r-muted); margin: 0 0 6px; font-size: 14px; }
    .grow { flex: 1; min-width: 0; } .grow b { display: block; } .grow small { display: block; color: var(--r-muted); font-size: 13px; }
    .plain { border: 0; background: none; padding: 0; text-align: left; font: inherit; color: var(--r-ink); }
    .ok { color: #16a34a; font-weight: 700; } .warn { color: var(--r-high); font-weight: 700; }
    .av.sm { width: 40px; height: 40px; font-size: 14px; }
    .loc .row-item { width: 100%; } .loc .warn { color: #b45309 !important; }
    .locact { display: flex; align-items: center; gap: 14px; margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--r-line); }
    .confirm { display: inline-flex; align-items: center; gap: 6px; border: 0; border-radius: 12px; padding: 10px 14px; background: var(--r-accent); color: #fff; font: inherit; font-weight: 700; }
    .seemap { color: var(--r-accent); font-weight: 700; font-size: 14px; text-decoration: none; }
    .round { width: 38px; height: 38px; border-radius: 50%; border: 0; background: var(--r-accent-soft); color: var(--r-accent); display: grid; place-items: center; font-size: 18px; flex: none; }
    .round.green { background: #16a34a; color: #fff; }
    .add, .plainrow { width: 100%; background: #fff; border-left: 0; border-right: 0; border-top: 0; font: inherit; text-align: left; color: var(--r-ink); }
    .bar { display: grid; grid-template-columns: 64px 1fr auto 40px; align-items: center; gap: 8px; padding: 5px 0; font-size: 14px; }
    .bl { display: flex; align-items: center; gap: 5px; font-weight: 700; } .bl i { width: 10px; height: 10px; border-radius: 50%; }
    .bt { height: 10px; border-radius: 5px; background: #eef1f4; overflow: hidden; } .bt span { display: block; height: 100%; border-radius: 5px; }
    .bar small { color: var(--r-muted); text-align: right; }
    .hint { color: var(--r-muted); font-size: 13px; margin: 6px 0 0; }
    .rtop { display: flex; justify-content: space-between; gap: 8px; margin-bottom: 8px; } .rtop small { color: var(--r-muted); white-space: nowrap; }
    .figs { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; margin-bottom: 8px; }
    .figs div { background: #f3f4f6; border-radius: 10px; padding: 6px; text-align: center; } .figs small { display: block; font-size: 11px; color: var(--r-muted); }
    .figs b { font-size: 17px; }
    .warnbox { display: flex; gap: 6px; align-items: center; background: #fde7d6; color: #7a2e0b; border-radius: 10px; padding: 8px; font-size: 13px; }
    .sheet { width: 100%; border: 0; padding: 0; margin-top: 8px; border-radius: 12px; overflow: hidden; background: #000; position: relative; }
    .sheet img { width: 100%; max-height: 260px; object-fit: contain; display: block; }
    .sheet span { position: absolute; left: 0; right: 0; bottom: 0; background: rgba(0,0,0,.55); color: #fff; font-size: 12px; padding: 4px; }
    .cmp { font-weight: 700; font-size: 14px; margin: 8px 0 0; } .cmp.ok { color: #16a34a; } .cmp.bad { color: var(--r-urgent); } .cmp.wait { color: var(--r-muted); }
    .confirmed { display: flex; gap: 6px; align-items: center; color: #16a34a; font-weight: 700; margin: 10px 0 0; }
    .primary { width: 100%; margin-top: 10px; border: 0; border-radius: 14px; padding: 13px; background: #16a34a; color: #fff; font: inherit; font-weight: 800;
      display: flex; align-items: center; justify-content: center; gap: 6px; } .primary:disabled { opacity: .5; }
    .ghostbtn { margin-top: 8px; border: 1.5px solid var(--r-line); background: #fff; border-radius: 12px; padding: 10px 14px; font: inherit; font-weight: 700;
      color: var(--r-accent); display: inline-flex; align-items: center; gap: 6px; } .ghostbtn.wide { width: 100%; justify-content: center; }
    .empty p { margin: 0 0 4px; } .empty small { display: block; color: var(--r-muted); margin-top: 6px; text-align: center; }
    .pill { font-size: 11px; font-weight: 800; padding: 1px 7px; border-radius: 999px; background: #eef1f4; flex: none; }
    .pill.red { background: #fdecea; color: var(--r-urgent); } .pill.orange { background: #fde7d6; color: var(--r-high); } .pill.amber { background: #fef3c7; color: #92400e; }
    .viewer { position: fixed; inset: 0; z-index: 1000; background: rgba(0,0,0,.92); border: 0; padding: 0; display: grid; place-items: center; }
    .viewer img { max-width: 100%; max-height: 100%; }
  `,
})
export default class UnitViewPage {
  code = input.required<string>();
  private api = inject(Api);
  private calls = inject(Calls);
  private router = inject(Router);
  private ui = inject(Ui);
  t = inject(I18n).t;
  v = signal<UnitView | null>(null);
  sheet = signal<string | null>(null);
  big = signal<string | null>(null);
  busy = signal(false);
  readonly locTitle: Record<string, string> = { none: 'Not pinned yet', official: "From INEC's list", agent: 'Pinned by the agent: confirm it', confirmed: 'Location confirmed' };

  async confirmLoc(code: string) {
    this.busy.set(true);
    try {
      const l = await this.api.post<UnitLocation>(`/units/${code}/location/confirm`, {});
      this.v.update((v) => (v ? { ...v, location: l } : v));
      await this.ui.toast('Confirmed');
    } catch (e) { await this.ui.error(e); } finally { this.busy.set(false); }
  }

  constructor() { effect(() => void this.load(this.code())); }
  /** Back from entering a result or adding a person: show the latest */
  ionViewWillEnter() { if (this.v()) void this.load(this.code()); }

  async load(code: string) {
    const v = await this.api.get<UnitView>(`/team/unit/${code}`).catch(async (e) => { await this.ui.error(e); return null; });
    if (v) this.v.set(v);
  }
  async refresh(ev: CustomEvent) { await this.load(this.code()); (ev.target as any).complete(); }

  agent() { return this.v()?.people.find((p) => p.role === 'agent') ?? null; }
  bars(votes: Record<string, number>) {
    const rows = Object.entries(votes ?? {}).map(([party, n]) => [party, Number(n)] as const).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
    const total = rows.reduce((a, [, n]) => a + n, 0), top = rows[0]?.[1] ?? 1;
    return rows.map(([party, votes]) => ({ party, votes, share: total ? votes / total : 0, width: (votes / top) * 100 }));
  }
  colour(p: string) { return partyColour(p, this.api.parties(), this.api.partyColours()); }
  compare(c: string) { return COMPARE[c] ?? { text: c, tone: 'wait' }; }
  sev(s: string) { return SEVERITY[s] ?? SEVERITY['medium']; }
  initials(n: string) { return n.replace(/[^\p{L}\s]/gu, '').split(' ').filter(Boolean).slice(0, 2).map((x) => x[0]).join('').toUpperCase(); }
  time(iso: string) {
    const d = new Date(iso), t = d.toLocaleTimeString('en-GB', { hour: 'numeric', minute: '2-digit', hour12: true });
    return d.toDateString() === new Date().toDateString() ? t : `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}, ${t}`;
  }

  async showSheet(id: string) {
    try { const r = await this.api.post<{ url: string }>('/media/view-url', { kind: 'ec8a', id }); this.sheet.set(r.url); }
    catch (e) { await this.ui.error(e); }
  }
  async confirm(id: string) {
    if (!(await this.ui.confirm('Confirm this result?', 'Only if you have looked at the sheet photo (or the sheet) and the figures match it.', 'Confirm', 'Not yet'))) return;
    this.busy.set(true);
    try { await this.api.post(`/team/results/${id}/confirm`); await this.ui.toast('Result confirmed'); await this.load(this.code()); }
    catch (e) { await this.ui.error(e); }
    this.busy.set(false);
  }
  enter() { void this.router.navigate(['/result'], { queryParams: { pu: this.code() } }); }
  addPerson() { void this.router.navigate(['/coord/team'], { queryParams: { pu: this.code() } }); }
  person(id: string) { void this.router.navigate(['/person', id]); }
  issue(id: string) { void this.router.navigate(['/issue', id]); }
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
