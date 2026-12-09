import { Component, effect, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { IonBackButton, IonButtons, IonContent, IonFooter, IonHeader, IonIcon, IonTitle, IonToolbar } from '@ionic/angular';
import { Api } from '../core/api';
import { Calls } from '../core/calls';
import { I18n } from '../core/i18n';
import { Ui } from '../core/ui';
import { OUTCOMES, SUGGEST_VISIT_AFTER, TASK_TYPES, TYPE_ORDER, Tasks, taskSteps, type FieldTask, type Outcome, type TaskType } from '../core/tasks';
import { currentFix } from '../core/geo';
import { Ticks } from '../core/ticks';
import { TASK_KIND } from './tasks';
import { CASE_STATUS, SEVERITY, type CaseDetail } from './issue';

const QUICK: Record<TaskType, string[]> = {
  go_there: ["I'm going to the PU", 'Agent not reachable', 'Police are there', 'Spoke to the agent, all fine'],
  phone_call: ['Agent not reachable', 'Called the agent, they are on their way', 'Spoke to the agent, all fine', 'Number is wrong'],
  check_report: ['Asked around, nothing found', 'Spoke to the agent, all fine', 'It is true, still going on', 'Sent someone to look'],
  simple: ['Working on it', 'Will finish soon'],
};
const TRIES = [{ r: 'answered', label: 'Answered', icon: 'checkmark-circle' }, { r: 'no_answer', label: 'No answer', icon: 'close-circle' },
  { r: 'busy', label: 'Line busy', icon: 'remove-circle' }, { r: 'off', label: 'Phone off', icon: 'power' }] as const;

/**
 * One task: what to do and where, with steps by its type (go there, phone call, check and report, simple) that the
 * room and whoever gave it see; call tries for phone tasks (after 3 with no answer, going there is suggested);
 * a report back with how it ended; notes; a way to reach the person it is about. The type can be changed.
 * Clears by itself when the right thing happens. Whoever gave the task follows it here and can take it back.
 */
@Component({
  selector: 'page-task',
  imports: [FormsModule, Ticks, IonBackButton, IonButtons, IonContent, IonFooter, IonHeader, IonIcon, IonTitle, IonToolbar],
  template: `
  <ion-header><ion-toolbar><ion-buttons slot="start"><ion-back-button defaultHref="/tabs/tasks" /></ion-buttons>
    <ion-title>{{ k() ? t(!mine(k()!) && isGiver(k()!) ? 'Task you gave' : kind(k()!).label) : t('Task') }}</ion-title></ion-toolbar></ion-header>
  <ion-content class="ion-padding">
    @if (k(); as k) {
      <div class="card head">
        <div class="top"><span class="pri" [class]="k.priority">{{ t(k.priority === 'urgent' ? 'Urgent' : k.priority === 'high' ? 'High' : 'Normal') }}</span>
          <small>{{ t('Sent') }} {{ time(k.created_at) }}@if (k.created_by_name) { {{ t('by') }} {{ k.created_by_name }} } @else { · {{ t('by Rumfa') }} }</small>
          <!-- whoever gave it: ✓ sent, blue ✓✓ once they have opened it (tap for when) -->
          @if (!mine(k)) { <button class="seen" (click)="seenTime.set(!seenTime())"><app-ticks [state]="k.seen_at ? 'read' : 'sent'" [seen]="true" />
            @if (seenTime()) { <small>{{ k.seen_at ? t('Seen') + ' ' + time(k.seen_at) : t('Not seen yet') }}</small> }</button> }</div>
        <h2>{{ k.title }}</h2>
        @if (k.body) { <p>{{ k.body }}</p> }
        <div class="type"><span class="tchip"><ion-icon [name]="type(k).icon" />{{ t(type(k).label) }}</span>
          @if (canChange(k)) { <button class="link" (click)="changing.set(!changing())">{{ t(changing() ? 'Keep it' : 'Change') }}</button> }</div>
        @if (changing()) {
          <div class="types">
            @for (ty of typeOrder; track ty) {
              <button [class.on]="ty === k.task_type" (click)="setType(ty)" [disabled]="busy()">
                <ion-icon [name]="types[ty].icon" /><b>{{ t(types[ty].label) }}</b><small>{{ t(types[ty].hint) }}</small></button>
            }
          </div>
        }
        @if (!mine(k) && k.assignee; as a) { <p class="given">{{ t('Given to') }} <b>{{ a.full_name }}</b></p> }
        @if (k.status === 'cleared') { <p class="cleared"><ion-icon name="checkmark-circle" /> {{ k.cleared_reason }}</p> }
      </div>

      <!-- The issue this task is about: what was reported, the photo, and a way to open it -->
      @if (issue(); as d) {
        <button class="card issue" (click)="openIssue(d.case.id)">
          <div class="itop"><span class="sev" [class]="sev(d.case.severity).tone">{{ t(sev(d.case.severity).label) }}</span>
            <small>{{ t('The issue') }} · {{ t(caseStatus(d.case.status)) }}@if (d.case.report_count > 1) { · {{ d.case.report_count }} {{ t('reports') }} }</small></div>
          <div class="irow">
            @if (thumb(); as url) { <img [src]="url" alt="" /> }
            <span class="grow"><b>{{ d.case.what ?? d.case.title }}</b>
              <small>{{ d.case.where?.name ?? d.case.area_code }}</small>
              @if (d.incidents[0]; as i) { <small class="desc">{{ i.volunteer?.full_name ?? '' }}@if (i.description) { : {{ i.description }} }</small> }</span>
          </div>
          <span class="openi">{{ t('Open the issue') }} <ion-icon name="chevron-forward" /></span>
        </button>
      }

      @if (target(k)) {
        <!-- Directions only to a place we know: where the issue was reported from, else the unit's pinned location -->
        <a class="card place" [href]="mapLink(k)" target="_blank">
          <span class="ico teal"><ion-icon name="walk" /></span>
          <span class="grow"><b>@if (k.pu_code) { PU {{ k.pu_code.slice(-3) }} {{ k.pu_name ?? '' }} } @else { {{ t('Where it was reported') }} }</b>
            <small>{{ distance(k) }} · {{ t(sure(k)) }}</small>
            @if (k.pu_landmark) { <small class="lm"><ion-icon name="flag" /> {{ k.pu_landmark }}</small> }</span>
          <ion-icon name="navigate" class="go" />
        </a>
      } @else if (k.pu_code) {
        <!-- Nobody has pinned the unit: no directions that could send them to the wrong school -->
        <div class="card place unknown">
          <span class="ico orange"><ion-icon name="help-circle" /></span>
          <span class="grow"><b>PU {{ k.pu_code.slice(-3) }} {{ k.pu_name ?? '' }}</b>
            @if (k.pu_landmark) { <small class="lm"><ion-icon name="flag" /> {{ k.pu_landmark }}</small> }
            @else { <small>{{ t('Exact location not known yet') }}</small> }
            <span class="ways">
              @if (k.pu_agent; as pa) { @if (pa.id !== api.me()?.id) {
                <button class="callfor" (click)="call(pa)"><ion-icon name="call" />{{ t('Call') }} {{ pa.full_name.split(' ')[0] }} {{ t('for directions') }}</button> } }
              <a class="search" [href]="mapLink(k)" target="_blank">{{ t('Search on the map (may be wrong)') }}</a>
            </span></span>
        </div>
      }
      @if (k.about; as a) {
        <div class="card who">
          <span class="av">{{ initials(a.full_name) }}</span>
          <span class="grow"><b>{{ a.full_name }}</b><small>{{ a.area_code }}</small></span>
          <button class="round" (click)="person(a.id)" [attr.aria-label]="t('Their work today')"><ion-icon name="person-circle" /></button>
          <button class="round green" (click)="call(a)" [attr.aria-label]="t('Call')"><ion-icon name="call" /></button>
        </div>
      }

      @if (k.task_type === 'phone_call' && mine(k) && open(k)) {
        <p class="section-title">{{ t('Calls') }}@if (k.tries) { · {{ k.tries }} {{ t(k.tries === 1 ? 'try' : 'tries') }} }</p>
        <div class="card calls">
          @if (k.about; as a) {
            <button class="callbtn" (click)="call(a)"><ion-icon name="call" />{{ t('Call') }} {{ a.full_name }}</button>
          }
          <small>{{ t('After each call, say how it went') }}</small>
          <div class="tries">
            @for (x of triesList; track x.r) { <button (click)="tried(x.r)" [disabled]="busy()"><ion-icon [name]="x.icon" />{{ t(x.label) }}</button> }
          </div>
        </div>
        @if (suggestVisit(k)) {
          <div class="card suggest"><ion-icon name="walk" />
            <span class="grow"><b>{{ t('No answer after') }} {{ k.missed }} {{ t('calls') }}</b><small>{{ t('Going there may be the quickest way to sort it.') }}</small></span>
            <button (click)="setType('go_there')" [disabled]="busy()">{{ t('Go there') }}</button></div>
        }
      }

      @if (finishing()) {
        <p class="section-title">{{ t('Report back') }}</p>
        <div class="card finish">
          <small>{{ t('How did it end?') }}</small>
          <div class="outs">
            @for (o of outcomeList; track o[0]) { <button [class.on]="outcome() === o[0]" (click)="outcome.set(o[0])">{{ t(o[1]) }}</button> }
          </div>
          <textarea rows="3" [(ngModel)]="report" [placeholder]="t('What did you find? What was done?')"></textarea>
          <div class="frow"><button class="ghost" (click)="finishing.set(false)">{{ t('Cancel') }}</button>
            <button class="primary" (click)="finish()" [disabled]="busy() || !outcome()"><ion-icon name="send" />{{ t('Send report') }}</button></div>
        </div>
      }

      <p class="section-title">{{ t('Progress') }} · {{ t(mine(k) ? 'the room sees this' : 'what they have done') }}</p>
      <div class="card flat steps">
        @for (s of steps(k); track s.label) {
          <div class="row-item" [class.done]="s.at"><ion-icon [name]="s.at ? 'checkmark-circle' : 'radio-button-off'" />
            <span class="grow">{{ t(s.label) }}@if (s.label === 'Arrived' && k.arrived_distance_m != null) { <small class="dist" [class.far]="k.arrived_distance_m > 300">{{ far(k.arrived_distance_m) }}</small> }</span>@if (s.at) { <small>{{ time(s.at) }}</small> }</div>
        }
      </div>

      <p class="section-title">{{ t('Notes') }}</p>
      @if (k.outcome) { <p class="outcome" [class]="k.outcome"><ion-icon name="flag" /> {{ t(outcomes[k.outcome]) }}</p> }
      <div class="chips">@for (q of mine(k) ? quick[k.task_type] ?? [] : []; track q) { <button (click)="note(q)" [disabled]="busy()">{{ t(q) }}</button> }</div>
      <div class="add"><textarea rows="2" [(ngModel)]="draft" [placeholder]="t(mine(k) ? 'Add a note for the room' : 'Add a note for them')"></textarea>
        <button (click)="note(draft)" [disabled]="!draft.trim() || busy()"><ion-icon name="send" /></button></div>
      <div class="notes">
        @for (n of (k.notes ?? []).slice().reverse(); track n.id) {
          <div class="n" [class.auto]="n.kind === 'auto'"><b>{{ n.author ?? 'Rumfa' }}</b> · <small>{{ time(n.at) }}</small><p>{{ n.body }}</p></div>
        }
      </div>
    } @else { <p class="hint">{{ t('Loading…') }}</p> }
  </ion-content>
  @if (k(); as k) {
    @if (mine(k)) {
      @if (open(k) && !finishing()) {
        <ion-footer class="ion-no-border"><div class="foot">
          <button class="ghost" (click)="cant(k)" [disabled]="busy()">{{ t(k.task_type === 'go_there' ? "Can't go" : "Can't do it") }}</button>
          <button class="primary" (click)="advance(k)" [disabled]="busy()"><ion-icon [name]="next(k).icon" />{{ t(next(k).label) }}</button>
        </div></ion-footer>
      } @else if (k.status === 'done') {
        <ion-footer class="ion-no-border"><div class="foot"><button class="ghost wide" (click)="set('open')" [disabled]="busy()">{{ t('Reopen') }}</button></div></ion-footer>
      }
    } @else if (open(k) && isGiver(k)) {
      <ion-footer class="ion-no-border"><div class="foot">
        @if (k.assignee; as a) { <button class="ghost" (click)="call(a)"><ion-icon name="call" />{{ t('Call') }}</button> }
        <button class="ghost wide" (click)="takeBack()" [disabled]="busy()">{{ t('Take the task back') }}</button></div></ion-footer>
    }
  }`,
  styles: `
    .head h2 { margin: 6px 0 4px; font-size: 21px; } .head p { margin: 4px 0 0; color: var(--r-ink-2); }
    .top { display: flex; align-items: center; gap: 8px; } .top small { color: var(--r-muted); }
    .seen { margin-left: auto; display: inline-flex; align-items: center; gap: 4px; border: 0; background: none; padding: 2px 0; font: inherit; }
    .top { flex-wrap: wrap; } .seen small { white-space: nowrap; }
    .pri { font-size: 11px; font-weight: 800; padding: 2px 8px; border-radius: 999px; background: #eef1f4; color: var(--r-ink-2); }
    .pri.urgent { background: #fdecea; color: var(--r-urgent); } .pri.high { background: #fde7d6; color: var(--r-high); }
    .cleared { display: flex; gap: 6px; align-items: center; color: #16a34a !important; font-weight: 700; }
    .place, .who { display: flex; align-items: center; gap: 12px; text-decoration: none; color: var(--r-ink); }
    .place.unknown { align-items: flex-start; } .lm { color: var(--r-ink-2) !important; } .lm ion-icon { vertical-align: -2px; color: var(--r-accent); }
    .ways { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; margin-top: 10px; }
    .callfor { display: inline-flex; align-items: center; gap: 6px; border: 0; border-radius: 12px; padding: 9px 12px; background: #16a34a; color: #fff; font: inherit; font-weight: 700; font-size: 14px; }
    .search { font-size: 13px; color: var(--r-muted); text-decoration: underline; }
    .grow { flex: 1; min-width: 0; } .grow b { display: block; } .grow small { display: block; color: var(--r-muted); font-size: 13px; }
    .go { font-size: 22px; color: var(--r-accent); }
    .round { width: 40px; height: 40px; border-radius: 50%; border: 0; background: var(--r-accent-soft); color: var(--r-accent); display: grid; place-items: center; font-size: 20px; }
    .round.green { background: #16a34a; color: #fff; }
    .steps .row-item { color: var(--r-muted); } .steps ion-icon { font-size: 22px; } .steps .done { color: var(--r-ink); } .steps .done ion-icon { color: #16a34a; }
    .steps small { color: var(--r-muted); }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; }
    .chips button { border: 1px solid var(--r-line); background: #fff; border-radius: 999px; padding: 8px 12px; font: inherit; font-size: 13px; font-weight: 600; color: var(--r-ink); }
    .add { display: flex; gap: 8px; margin-top: 10px; align-items: flex-end; }
    .add textarea { flex: 1; font: inherit; font-size: 15px; padding: 10px 12px; border: 1.5px solid #d5dae1; border-radius: 14px; resize: none; background: #fff; }
    .add button { width: 46px; height: 46px; border-radius: 14px; border: 0; background: var(--r-accent); color: #fff; font-size: 20px; display: grid; place-items: center; }
    .notes { margin: 12px 0 20px; } .n { padding: 8px 0; border-bottom: 1px solid var(--r-line-soft); font-size: 14px; } .n p { margin: 2px 0 0; }
    .n small { color: var(--r-muted); } .n.auto p { color: #16a34a; }
    .foot { display: flex; gap: 10px; padding: 10px 16px calc(10px + env(safe-area-inset-bottom)); background: var(--r-bg, #f3f4f6); }
    .foot button { border-radius: 16px; padding: 15px; font: inherit; font-size: 16px; font-weight: 800; display: flex; align-items: center; justify-content: center; gap: 8px; }
    .ghost { flex: 0 0 34%; border: 1.5px solid #d5dae1; background: #fff; color: var(--r-ink); } .ghost.wide { flex: 1; }
    .primary { flex: 1; border: 0; background: var(--r-accent); color: #fff; }
    .hint { color: var(--r-muted); }
    .type { display: flex; align-items: center; gap: 8px; margin-top: 10px; }
    .tchip { display: inline-flex; align-items: center; gap: 5px; font-size: 13px; font-weight: 800; padding: 4px 10px; border-radius: 999px; background: var(--r-accent-soft); color: var(--r-accent); }
    .link { border: 0; background: none; font: inherit; font-size: 13px; font-weight: 700; color: var(--r-accent); text-decoration: underline; padding: 4px; }
    .types { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 10px; }
    .types button { text-align: left; border: 1.5px solid var(--r-line); background: #fff; border-radius: 14px; padding: 10px; font: inherit; color: var(--r-ink); }
    .types button.on { border-color: var(--r-accent); background: var(--r-accent-soft); }
    .types ion-icon { font-size: 20px; color: var(--r-accent); } .types b { display: block; font-size: 14px; margin-top: 4px; } .types small { color: var(--r-muted); font-size: 12px; }
    .given { margin: 8px 0 0 !important; font-size: 14px; }
    .calls small { color: var(--r-muted); display: block; margin: 8px 0 6px; }
    .callbtn { width: 100%; border: 0; border-radius: 14px; padding: 13px; background: #16a34a; color: #fff; font: inherit; font-weight: 800; font-size: 16px; display: flex; gap: 8px; justify-content: center; align-items: center; }
    .tries { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
    .tries button { border: 1px solid var(--r-line); background: #fff; border-radius: 12px; padding: 10px; font: inherit; font-size: 14px; font-weight: 700; color: var(--r-ink); display: flex; gap: 6px; align-items: center; justify-content: center; }
    .suggest { display: flex; align-items: center; gap: 10px; background: #fff7ed; border-color: #fed7aa; }
    .suggest > ion-icon { font-size: 26px; color: var(--r-high); }
    .suggest button { border: 0; border-radius: 12px; padding: 10px 14px; background: var(--r-high); color: #fff; font: inherit; font-weight: 800; white-space: nowrap; }
    .finish small { color: var(--r-muted); }
    .outs { display: flex; flex-direction: column; gap: 6px; margin: 8px 0 10px; }
    .outs button { text-align: left; border: 1.5px solid var(--r-line); background: #fff; border-radius: 12px; padding: 11px 12px; font: inherit; font-weight: 700; color: var(--r-ink); }
    .outs button.on { border-color: var(--r-accent); background: var(--r-accent-soft); color: var(--r-accent); }
    .finish textarea { width: 100%; box-sizing: border-box; font: inherit; font-size: 15px; padding: 10px 12px; border: 1.5px solid #d5dae1; border-radius: 14px; resize: none; }
    .frow { display: flex; gap: 8px; margin-top: 10px; }
    .frow button { border-radius: 14px; padding: 13px; font: inherit; font-weight: 800; display: flex; gap: 6px; align-items: center; justify-content: center; }
    .frow .ghost { flex: 0 0 34%; }
    .dist { display: inline !important; margin-left: 6px; color: #16a34a !important; font-weight: 700; } .dist.far { color: var(--r-high) !important; }
    .outcome { display: flex; gap: 6px; align-items: center; font-weight: 800; margin: 0 0 10px; color: #16a34a; }
    .outcome.not_sorted { color: var(--r-high); } .outcome.false_alarm { color: var(--r-muted); }
    .issue { width: 100%; text-align: left; font: inherit; color: var(--r-ink); border-color: #f5c9a8; background: #fffaf5; }
    .itop { display: flex; align-items: center; gap: 6px; } .itop small { color: var(--r-muted); font-size: 12px; }
    .sev { font-size: 11px; font-weight: 800; padding: 1px 7px; border-radius: 999px; background: #eef1f4; }
    .sev.red { background: #fdecea; color: var(--r-urgent); } .sev.orange { background: #fde7d6; color: var(--r-high); } .sev.amber { background: #fef3c7; color: #92400e; }
    .irow { display: flex; gap: 10px; margin-top: 8px; } .irow img { width: 64px; height: 64px; object-fit: cover; border-radius: 10px; flex: none; }
    .irow .grow { flex: 1; min-width: 0; } .irow b { display: block; } .irow small { display: block; color: var(--r-muted); font-size: 13px; }
    .irow .desc { color: var(--r-ink-2); }
    .openi { display: flex; justify-content: flex-end; align-items: center; gap: 2px; margin-top: 6px; font-size: 13px; font-weight: 700; color: var(--r-accent); }
  `,
})
export default class TaskPage {
  id = input.required<string>();
  api = inject(Api);
  private tasks = inject(Tasks);
  private calls = inject(Calls);
  private router = inject(Router);
  private ui = inject(Ui);
  t = inject(I18n).t;
  readonly quick = QUICK;
  k = signal<FieldTask | null>(null);
  busy = signal(false);
  draft = '';
  private here = signal<{ lat: number; lng: number } | null>(null);
  private stop = this.api.onChange((c) => { if (c.id === this.id()) void this.load(this.id()); }, ['field_tasks']);

  constructor() {
    effect(() => void this.load(this.id()));
    navigator.geolocation?.getCurrentPosition((p) => this.here.set({ lat: p.coords.latitude, lng: p.coords.longitude }), () => {}, { timeout: 10000, maximumAge: 120000 });
  }
  ngOnDestroy() { this.stop(); }

  async load(id: string) {
    const k = await this.tasks.get(id).catch(async (e) => { await this.ui.error(e); return null; });
    if (k) { this.k.set(k); if (k.case_id) void this.loadIssue(k.case_id); }
    void this.tasks.load();
  }
  /** A task sent from an issue: show the issue with it */
  issue = signal<CaseDetail | null>(null);
  thumb = signal<string | null>(null);
  private async loadIssue(caseId: string) {
    const d = await this.api.get<CaseDetail>(`/cases/${caseId}`).catch(() => null);
    if (!d) return;
    this.issue.set(d);
    const withPhoto = d.incidents.find((i) => i.media_paths.length);
    if (withPhoto && !this.thumb()) {
      const r = await this.api.post<{ url: string }>('/media/view-url', { kind: 'incident', id: withPhoto.id, index: 0 }).catch(() => null);
      if (r) this.thumb.set(r.url);
    }
  }
  openIssue(id: string) { void this.router.navigate(['/issue', id]); }
  sev(s: string) { return SEVERITY[s] ?? SEVERITY['medium']; }
  caseStatus(s: string) { return CASE_STATUS[s] ?? s; }

  kind(k: FieldTask) { return TASK_KIND[k.kind] ?? TASK_KIND['room']; }
  type(k: FieldTask) { return TASK_TYPES[k.task_type] ?? TASK_TYPES.go_there; }
  readonly types = TASK_TYPES;
  readonly typeOrder = TYPE_ORDER;
  readonly outcomes = OUTCOMES;
  readonly outcomeList = Object.entries(OUTCOMES) as [Outcome, string][];
  readonly triesList = TRIES;
  changing = signal(false);
  /** the ticks tapped: when they saw it */
  seenTime = signal(false);
  finishing = signal(false);
  outcome = signal<Outcome | null>(null);
  report = '';

  mine(k: FieldTask) { return k.assignee_id === this.api.me()?.id; }
  isGiver(k: FieldTask) { return !!k.created_by && k.created_by === this.api.me()?.id; }
  open(k: FieldTask) { return k.status !== 'done' && k.status !== 'cleared'; }
  /** Only whoever gave the task changes what it is; the person doing it updates its progress */
  canChange(k: FieldTask) { return this.open(k) && this.isGiver(k); }
  /** Calls not answered several times, none answered: going there may be better (a suggestion only) */
  suggestVisit(k: FieldTask) { return k.task_type === 'phone_call' && k.missed >= SUGGEST_VISIT_AFTER && k.tries === k.missed; }
  steps(k: FieldTask) { return taskSteps(k); }
  far(m: number) { return m <= 300 ? this.t('at the place') : `${m < 1000 ? m + ' m' : (m / 1000).toFixed(1) + ' km'} ${this.t('from the place')}`; }

  /** The main button, by type and where it is */
  next(k: FieldTask): { label: string; icon: string; to: FieldTask['status'] | 'finish' } {
    switch (k.task_type) {
      case 'simple': return { label: 'Mark done', icon: 'checkmark-done', to: 'done' };
      case 'phone_call':
        return k.status === 'open' ? { label: k.about ? 'Call now' : 'Start calling', icon: 'call', to: 'started' } : { label: 'Report back', icon: 'checkmark-done', to: 'finish' };
      case 'check_report':
        return k.status === 'open' ? { label: 'Start checking', icon: 'search', to: 'started' } : { label: 'Report back', icon: 'checkmark-done', to: 'finish' };
      default:
        return k.status === 'open' || k.status === 'started' ? { label: "I'm on my way", icon: 'walk', to: 'on_way' }
          : k.status === 'on_way' ? { label: "I've arrived", icon: 'location', to: 'arrived' } : { label: 'Report back', icon: 'checkmark-done', to: 'finish' };
    }
  }

  async advance(k: FieldTask) {
    const n = this.next(k);
    if (n.to === 'finish') { this.outcome.set(null); this.report = ''; this.finishing.set(true); return; }
    if (n.to === 'arrived') {
      // Where I am when I say I've arrived: the room sees how far that is from the place
      this.busy.set(true);
      const fix = await currentFix();
      this.busy.set(false);
      return this.set('arrived', fix ? { lat: fix.lat, lng: fix.lng } : {});
    }
    await this.set(n.to);
    if (k.task_type === 'phone_call' && n.to === 'started' && k.about) await this.call(k.about);
  }
  async finish() {
    const o = this.outcome(); if (!o) return;
    await this.set('done', { outcome: o, note: this.report.trim() || undefined });
    this.finishing.set(false);
  }
  async set(status: FieldTask['status'], more: { note?: string; outcome?: Outcome; lat?: number; lng?: number } = {}) {
    this.busy.set(true);
    try { this.k.set(await this.tasks.setStatus(this.id(), status, more)); } catch (e) { await this.ui.error(e); }
    this.busy.set(false);
  }
  async setType(type: TaskType) {
    this.busy.set(true);
    try { this.k.set(await this.tasks.setType(this.id(), type)); this.changing.set(false); } catch (e) { await this.ui.error(e); }
    this.busy.set(false);
  }
  async tried(result: (typeof TRIES)[number]['r']) {
    this.busy.set(true);
    try { this.k.set(await this.tasks.tried(this.id(), result)); } catch (e) { await this.ui.error(e); }
    this.busy.set(false);
  }
  async takeBack() {
    if (!(await this.ui.confirm('Take the task back?', 'It is cleared for them, with your name.'))) return;
    this.busy.set(true);
    try { this.k.set({ ...(await this.tasks.cancel(this.id())), notes: this.k()?.notes }); void this.load(this.id()); } catch (e) { await this.ui.error(e); }
    this.busy.set(false);
  }
  async cant(k: FieldTask) {
    const what = k.task_type === 'go_there' ? "Can't go" : "Can't do it";
    const r = await this.ui.prompt(what, 'Say why (the room or whoever gave it can send someone else)', { ok: 'Send', required: true });
    if (r) await this.note(`${what}: ${r}`);
  }
  async note(body: string) {
    const b = body.trim(); if (!b) return;
    this.busy.set(true);
    try { this.k.set(await this.tasks.addNote(this.id(), b)); this.draft = ''; } catch (e) { await this.ui.error(e); }
    this.busy.set(false);
  }

  /** Where to go: the exact place the issue was reported from, else the unit's known location */
  target(k: FieldTask): { lat: number; lng: number } | null {
    if (k.geo) return { lat: k.geo.lat, lng: k.geo.lng };
    return k.pu_lat != null && k.pu_lng != null && k.pu_loc !== 'none' ? { lat: k.pu_lat, lng: k.pu_lng } : null;
  }
  /** How far to trust the directions */
  sure(k: FieldTask) {
    if (k.geo) return 'pinned where it was reported';
    return ({ confirmed: 'confirmed location', agent: "pinned by the unit's agent", official: "INEC's location, may not be exact" } as Record<string, string>)[k.pu_loc ?? 'official'] ?? '';
  }
  distance(k: FieldTask) {
    const h = this.here(), p = this.target(k);
    if (!h || !p) return this.t('Tap for directions');
    const R = 6371, toR = (d: number) => (d * Math.PI) / 180;
    const dLat = toR(p.lat - h.lat), dLng = toR(p.lng - h.lng);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toR(h.lat)) * Math.cos(toR(p.lat)) * Math.sin(dLng / 2) ** 2;
    const km = 2 * R * Math.asin(Math.sqrt(a));
    const walk = Math.round((km / 5) * 60);
    return `${km < 1 ? Math.round(km * 1000) + ' m' : km.toFixed(1) + ' km'} · ${this.t('about')} ${walk < 60 ? walk + ' min' : Math.round(walk / 60) + ' h'} ${this.t('walk')}`;
  }
  mapLink(k: FieldTask) {
    const p = this.target(k);
    return p ? `https://www.google.com/maps/dir/?api=1&destination=${p.lat},${p.lng}` : `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent((k.pu_name ?? '') + ' polling unit')}`;
  }
  initials(n: string) { return n.replace(/[^\p{L}\s]/gu, '').split(' ').filter(Boolean).slice(0, 2).map((x) => x[0]).join('').toUpperCase(); }
  time(iso: string) { return new Date(iso).toLocaleTimeString('en-GB', { hour: 'numeric', minute: '2-digit', hour12: true }); }
  person(id: string) { void this.router.navigate(['/person', id]); }
  async call(a: NonNullable<FieldTask['about']>) {
    try {
      const r = await this.api.post<{ channelId: string }>('/channels/direct', { otherId: a.id });
      await this.calls.fromChat(r.channelId, [{ id: a.id, full_name: a.full_name, role: a.role }]);
    } catch { window.location.href = `tel:${a.phone}`; }
  }
}
