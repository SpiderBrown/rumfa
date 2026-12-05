import { Component, OnDestroy, computed, inject, signal } from '@angular/core';
import { DatePipe, DecimalPipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { Api } from '../core/api';
import { Ui } from '../core/ui';

type Settings = Record<string, number | boolean>;
interface RuntimeView { settings: Settings; defaults: Settings; ranges: Record<string, [number, number]>; updatedAt: string | null; updatedBy: string | null }

/** Each control: what it does, in words staff use on the day */
const NUMBERS: { key: string; label: string; unit: string; help: string; group: 'refresh' | 'busy' | 'limits' }[] = [
  { key: 'liveCountEverySeconds', label: 'Phones send live counts every', unit: 's', group: 'refresh',
    help: 'Agents see every tap at once; their phone sends the running totals this often (all taps since the last send in one small message). 0: every tap at once. 2–3: half or a third of the load, the room sees counts a second or two later. Finish always goes at once. Phones on a slow network wait longer by themselves.' },
  { key: 'liveCountBusySeconds', label: 'When the server is busy, phones send every', unit: 's', group: 'refresh',
    help: 'Used by itself while the server is slow writing live counts (a batch took over 0.8 s, or 3,000 are waiting), back to the normal gap 15 s after the last slow one. Nobody has to watch for it.' },
  { key: 'summaryPushSeconds', label: 'Summaries pushed to screens every', unit: 's', group: 'refresh',
    help: 'How often the server works out live count and results summaries for the screens watching them (only when something changed).' },
  { key: 'summaryCacheSeconds', label: 'Summaries shared between viewers for', unit: 's', group: 'refresh',
    help: 'Everyone opening the same map or results within this time gets one shared answer. 0 turns sharing off.' },
  { key: 'screenSafetyRefreshSeconds', label: 'Screens fully reload every', unit: 's', group: 'refresh',
    help: 'A slow full reload in case a pushed update was missed.' },
  { key: 'roomFullReloadMinutes', label: 'Situation room reloads its whole list every', unit: 'min', group: 'refresh',
    help: 'Changed cases arrive one by one as they happen; this reloads the full list now and then.' },
  { key: 'busyInFlight', label: 'Busy at requests in progress (per API copy)', unit: '', group: 'busy',
    help: 'Above this, only urgent requests (results, reports, SOS, live counts, sign-in) are served; the rest are asked to wait.' },
  { key: 'busyDbWaiting', label: 'Busy at requests waiting for the database', unit: '', group: 'busy',
    help: 'Requests queued for a database connection on one API copy.' },
  { key: 'busyRetrySeconds', label: 'When busy, apps try again after', unit: 's', group: 'busy',
    help: 'Each phone adds a random spread, so they don’t all come back in the same second.' },
  { key: 'personPerMinute', label: 'Requests per person per minute', unit: '', group: 'limits',
    help: 'Counted per signed-in person, not per internet address (many phones share one address).' },
  { key: 'addressPerMinute', label: 'Requests per internet address per minute', unit: '', group: 'limits',
    help: 'A high ceiling: Nigerian networks put thousands of phones behind one address.' },
];
const SWITCHES: { key: string; label: string; help: string; danger?: boolean }[] = [
  { key: 'urgentOnly', label: 'Urgent only', danger: true,
    help: 'Serve only results, problem reports, SOS, live counts and sign-in, whatever the load. For an emergency.' },
  { key: 'chatMedia', label: 'Photos and voice notes in chats', help: 'Off: text messages still go.' },
  { key: 'appCalls', label: 'Calls in the app', help: 'Off: people use ordinary phone calls.' },
];

/**
 * Rumfa Console → Load and health: what the system is doing now (refreshed every 5 s) and the election-day
 * controls, with sliders, switches and a way back to the defaults.
 */
@Component({
  selector: 'page-load',
  imports: [DatePipe, DecimalPipe, FormsModule, MatButtonModule, MatIconModule],
  template: `
  <div class="page">
    <div class="page-head">
      <h1>Load and health</h1>
      <span class="hint">What the system is doing now, and the controls for election day</span>
      <span class="spacer"></span>
      @if (h(); as x) { <span class="badge" [class.bad]="x.api.busyNow" [class.ok]="!x.api.busyNow">{{ x.api.busyNow ? (x.urgentOnly ? 'Urgent only' : 'Busy: urgent requests only') : 'Normal' }}</span> }
    </div>

    @if (h(); as x) {
      <div class="tiles">
        <div class="tile"><span>Requests</span><b>{{ x.api.perSecond | number: '1.0-1' }}<small>/s</small></b><em>{{ x.api.copies }} API {{ x.api.copies === 1 ? 'copy' : 'copies' }}</em></div>
        <div class="tile" [class.warn]="x.api.p95ms > 2000"><span>Slowest 5 %</span><b>{{ x.api.p95ms | number }}<small>ms</small></b><em>{{ x.api.lastMinute.slow }} over 2 s last minute</em></div>
        <div class="tile"><span>In progress</span><b>{{ x.api.inFlight }}</b><em>{{ x.api.dbWaiting }} waiting for the database</em></div>
        <div class="tile" [class.warn]="x.api.lastMinute.busy"><span>Asked to wait</span><b>{{ x.api.lastMinute.busy }}</b><em>last minute · {{ x.api.lastMinute.limited }} over a limit</em></div>
        <div class="tile" [class.bad]="x.api.lastMinute.errors"><span>Errors</span><b>{{ x.api.lastMinute.errors }}</b><em>last minute</em></div>
        <div class="tile"><span>Live connections</span><b>{{ x.api.sockets | number }}</b><em>screens and phones</em></div>
        <div class="tile" [class.warn]="x.phones.waitingToSend > 0"><span>Waiting on phones</span><b>{{ x.phones.waitingToSend | number }}</b><em>{{ x.phones.reporting | number }} phones reporting</em></div>
        <div class="tile" [class.warn]="dbUse() > 0.8"><span>Database connections</span><b>{{ x.database.connections }}<small>/{{ x.database.max_connections }}</small></b><em>{{ x.database.active }} active · longest query {{ dur(x.database.longest_query_s) }}</em></div>
        <div class="tile" [class.warn]="x.queues.results_oldest_s > 60"><span>Results to check</span><b>{{ x.queues.results }}</b><em>oldest {{ dur(x.queues.results_oldest_s) }}@if (x.queues.results_failed) { · {{ x.queues.results_failed }} failed }</em></div>
        <div class="tile" [class.warn]="x.queues.notifications_oldest_s > 120"><span>Notifications to send</span><b>{{ x.queues.notifications | number }}</b><em>oldest {{ dur(x.queues.notifications_oldest_s) }}</em></div>
        <div class="tile"><span>Coming in</span><b>{{ x.flow.live_counts_last_minute | number }}</b><em>live counts last minute · {{ x.flow.results_last_10_minutes }} results, {{ x.flow.reports_last_10_minutes }} reports in 10 min</em></div>
      </div>
      @if (x.api.instances.length > 1) {
        <div class="card"><h2>API copies</h2>
          <table class="grid"><tr><th>Copy</th><th class="r">Requests/s</th><th class="r">In progress</th><th class="r">Slowest 5 %</th><th class="r">DB waiting</th><th class="r">Connections</th></tr>
            @for (i of x.api.instances; track i.instance) {
              <tr><td>{{ i.instance }}</td><td class="r">{{ i.perSecond }}</td><td class="r">{{ i.inFlight }}</td><td class="r">{{ i.ms.p95 }} ms</td><td class="r">{{ i.db?.waiting ?? '—' }}</td><td class="r">{{ i.sockets }}</td></tr>
            }
          </table></div>
      }
      <div class="card"><h2>Background worker</h2>
        <table class="grid"><tr><th>Task</th><th>Every</th><th>Last done</th><th>Last error</th></tr>
          @for (w of x.workers; track w.task) {
            <tr [class.off]="stale(w)"><td>{{ w.task }}</td><td>{{ w.every_s }} s</td><td>{{ w.last_ok_at ? (w.last_ok_at | date: 'HH:mm:ss') : '—' }}@if (stale(w)) { <span class="bad"> · late</span> }</td>
              <td class="hint">@if (w.last_error) { {{ w.last_error_at | date: 'HH:mm' }}: {{ w.last_error }} } @else { — }</td></tr>
          } @empty { <tr><td colspan="4" class="hint">The worker hasn't reported yet.</td></tr> }
        </table>
      </div>
    } @else { <p class="hint">Loading…</p> }

    @if (rt(); as r) {
      <div class="card">
        <div class="row"><h2>Election-day controls</h2><span class="spacer"></span>
          @if (r.updatedAt) { <span class="hint">Changed {{ r.updatedAt | date: 'd MMM, HH:mm' }}{{ r.updatedBy ? ' by ' + r.updatedBy : '' }}</span> }
        </div>
        <p class="hint">Apply to every API copy within 10 seconds and to open screens at once; phones pick up the live count timing with their next send. No restart, no app update.</p>
        @for (g of groups; track g.id) {
          <h3>{{ g.title }}</h3>
          @for (n of numbersIn(g.id); track n.key) {
            <div class="ctl">
              <label [for]="'c-' + n.key"><b>{{ n.label }}</b><span class="hint">{{ n.help }}</span></label>
              <div class="slide">
                <input type="range" [id]="'c-' + n.key" [min]="r.ranges[n.key][0]" [max]="r.ranges[n.key][1]" [step]="step(r.ranges[n.key])"
                  [ngModel]="draft()[n.key]" (ngModelChange)="set(n.key, +$event)" [disabled]="!api.canEdit" />
                <input class="num" type="number" [min]="r.ranges[n.key][0]" [max]="r.ranges[n.key][1]" [ngModel]="draft()[n.key]" (ngModelChange)="set(n.key, +$event)"
                  [disabled]="!api.canEdit" [attr.aria-label]="n.label" /><span class="unit">{{ n.unit }}</span>
                <span class="def" [class.changed]="draft()[n.key] !== r.defaults[n.key]">default {{ +r.defaults[n.key] | number }}</span>
              </div>
            </div>
          }
        }
        <h3>Switches</h3>
        @for (sw of switches; track sw.key) {
          <label class="sw" [class.danger]="sw.danger && draft()[sw.key]">
            <input type="checkbox" [ngModel]="draft()[sw.key]" (ngModelChange)="set(sw.key, $event)" [disabled]="!api.canEdit" />
            <span><b>{{ sw.label }}</b><span class="hint">{{ sw.help }}</span></span>
          </label>
        }
        @if (api.canEdit) {
          <div class="row actions">
            <button mat-stroked-button (click)="reset()" [disabled]="saving() || isDefault()"><mat-icon>restart_alt</mat-icon> Reset to defaults</button>
            <span class="spacer"></span>
            @if (dirty()) { <span class="hint">Not saved</span> <button mat-button (click)="undo()">Undo</button> }
            <button mat-flat-button (click)="save()" [disabled]="!dirty() || saving()">Save</button>
          </div>
        }
      </div>
    }
  </div>`,
  styles: `
    .spacer { flex: 1; } .row { display: flex; align-items: center; gap: 8px; }
    .badge { font-size: 13px; font-weight: 700; padding: 4px 12px; border-radius: 99px; }
    .badge.ok { background: #e3f4ea; color: #146c3a; } .badge.bad { background: #fde7d6; color: #7a2e0b; }
    .tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); gap: 10px; margin-bottom: 16px; }
    .tile { background: #fff; border: 1px solid var(--r-line); border-radius: 12px; padding: 10px 12px; display: flex; flex-direction: column; gap: 2px; }
    .tile span { font-size: 12px; color: var(--r-muted); font-weight: 600; } .tile b { font-size: 24px; } .tile b small { font-size: 13px; color: var(--r-muted); margin-left: 2px; }
    .tile em { font-style: normal; font-size: 12px; color: var(--r-muted); }
    .tile.warn { border-color: #f5c26b; background: #fffaf0; } .tile.bad { border-color: #f5b5b0; background: #fff6f5; }
    .card { margin-bottom: 16px; } h2 { margin: 0 0 6px; font-size: 16px; } h3 { margin: 18px 0 6px; font-size: 14px; color: var(--r-muted); text-transform: uppercase; letter-spacing: .03em; }
    .r { text-align: right; } tr.off td { opacity: .7; } .bad { color: #7a1d16; font-weight: 600; }
    .ctl { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.2fr); gap: 14px; padding: 8px 0; border-bottom: 1px solid var(--r-line); align-items: center; }
    .ctl label { display: flex; flex-direction: column; gap: 2px; font-size: 13.5px; }
    .slide { display: flex; align-items: center; gap: 8px; } .slide input[type=range] { flex: 1; min-width: 80px; }
    .num { width: 86px; padding: 5px 7px; border: 1px solid var(--r-line); border-radius: 8px; font: inherit; text-align: right; }
    .unit { font-size: 12px; color: var(--r-muted); width: 24px; }
    .def { font-size: 12px; color: var(--r-muted); white-space: nowrap; min-width: 96px; } .def.changed { color: #8a4b00; font-weight: 700; }
    .sw { display: flex; gap: 10px; align-items: flex-start; padding: 8px 0; font-size: 13.5px; } .sw > span { display: flex; flex-direction: column; gap: 2px; }
    .sw.danger { background: #fff6f5; border-radius: 10px; padding: 8px; }
    .actions { margin-top: 16px; }
    @media (max-width: 800px) { .ctl { grid-template-columns: 1fr; } }
  `,
})
export class LoadPage implements OnDestroy {
  api = inject(Api);
  private ui = inject(Ui);
  readonly switches = SWITCHES;
  readonly groups = [{ id: 'refresh', title: 'How often things refresh' }, { id: 'busy', title: 'When the system is busy' }, { id: 'limits', title: 'Limits' }] as const;
  h = signal<any | null>(null);
  rt = signal<RuntimeView | null>(null);
  draft = signal<Settings>({});
  saving = signal(false);
  private timer = setInterval(() => void this.loadHealth(), 5000);

  dirty = computed(() => { const r = this.rt(); return !!r && Object.keys(r.settings).some((k) => this.draft()[k] !== r.settings[k]); });
  isDefault = computed(() => { const r = this.rt(); return !!r && Object.keys(r.defaults).every((k) => r.settings[k] === r.defaults[k]); });
  dbUse = computed(() => { const d = this.h()?.database; return d?.max_connections ? d.connections / d.max_connections : 0; });

  constructor() { void this.loadHealth(); void this.loadRuntime(); }
  ngOnDestroy() { clearInterval(this.timer); }

  numbersIn(g: string) { return NUMBERS.filter((n) => n.group === g); }
  step(r: [number, number]) { return r[1] - r[0] > 2000 ? 100 : r[1] - r[0] > 200 ? 10 : 1; }
  /** 45 s, 3 min, 2 h, 18 days */
  dur(s: number) { s = Math.max(0, Math.round(s || 0)); return s < 60 ? `${s} s` : s < 3600 ? `${Math.round(s / 60)} min` : s < 86400 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} days`; }
  set(k: string, v: number | boolean) { this.draft.update((d) => ({ ...d, [k]: v })); }
  undo() { const r = this.rt(); if (r) this.draft.set({ ...r.settings }); }
  /** A worker task is late when it hasn't run for three of its intervals */
  stale(w: { every_s: number; last_ok_at: string | null }) { return !w.last_ok_at || Date.now() - Date.parse(w.last_ok_at) > Math.max(180, w.every_s * 3) * 1000; }

  async loadHealth() { try { this.h.set(await this.api.get('/platform/health')); } catch { /* shown as stale numbers */ } }
  async loadRuntime() {
    const r = await this.ui.run(() => this.api.get<RuntimeView>('/platform/runtime'));
    if (r) { this.rt.set(r); this.draft.set({ ...r.settings }); }
  }
  async save() {
    const r = this.rt(); if (!r) return;
    const changes = Object.fromEntries(Object.entries(this.draft()).filter(([k, v]) => r.settings[k] !== v));
    if (changes['urgentOnly'] === true && !(await this.ui.confirm('Urgent only?', 'Only results, problem reports, SOS, live counts and sign-in will be served. Everything else waits until you switch it off.', 'Switch on'))) return;
    this.saving.set(true);
    const out = await this.ui.run(() => this.api.put<RuntimeView>('/platform/runtime', changes), 'Saved. Applies within 10 seconds.');
    this.saving.set(false);
    if (out) { this.rt.set(out); this.draft.set({ ...out.settings }); }
  }
  async reset() {
    if (!(await this.ui.confirm('Back to the defaults?', 'Every control goes back to its default value.', 'Reset'))) return;
    this.saving.set(true);
    const out = await this.ui.run(() => this.api.post<RuntimeView>('/platform/runtime/reset', {}), 'Back to the defaults');
    this.saving.set(false);
    if (out) { this.rt.set(out); this.draft.set({ ...out.settings }); }
  }
}
