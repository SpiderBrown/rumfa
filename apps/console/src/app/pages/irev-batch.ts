import { Component, OnDestroy, effect, inject, input, signal } from '@angular/core';
import { DecimalPipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { Api } from '../core/api';
import { Ui, label } from '../core/ui';

interface Cost { model: string; effort: string; sheets: number; ngnPerUsd: number; perSheetNgn: [number, number]; totalNgn: [number, number]; totalUsd: [number, number] }
interface Estimate {
  election: { id: string; name: string; status: string }; area: string; area_name: string | null; purpose: 'accuracy' | 'baseline';
  units: number; available: number; already_read: number; not_fetched: number; sheets: number; with_truth: number;
  estimate: Cost; live_estimate: Cost; staff_limit_ngn: number; in_progress: boolean;
}
interface Run {
  id: string; area_code: string; area_name: string; purpose: 'accuracy' | 'baseline'; model: string; effort: string; status: string; sheets: number;
  estimate: Cost; counts: Record<string, number>; usage: { input_tokens?: number; output_tokens?: number }; cost_usd: string | null; error: string | null;
  created_at: string; finished_at: string | null; requested_by_name: string | null;
}
interface Item { pu_code: string; pu_name: string | null; status: string; reason: string | null; figures: any; truth: any; truth_diff: string[] | null; error: string | null }

const MODELS = [
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5 (recommended)' },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5 (cheapest; untested on EC8A)' },
  { id: 'claude-opus-5-5', label: 'Opus 5.5 (stronger)' },
  { id: 'claude-fable-5-2', label: 'Fable 5.2 (most capable)' },
];
const REASON: Record<string, string> = { not_read: 'figures not read', sums: 'sums don\'t add up', unsure: 'not sure of a figure', other_unit: 'another unit\'s sheet' };
const naira = (n: number) => '₦' + Math.round(n).toLocaleString('en-NG');

/**
 * Reading IReV sheets in bulk at half price (Anthropic's Batch API; answers within 24 hours). Only from Console, and
 * only after the estimate is shown and accepted: an accuracy test on a ward or LGA (nothing changes; a report), or a
 * past election (figures saved, never over ones a person confirmed).
 */
@Component({
  selector: 'irev-batch',
  imports: [DecimalPipe, FormsModule, MatButtonModule, MatIconModule],
  template: `
  <div class="batch">
    <div class="bh"><mat-icon>savings</mat-icon><div><b>Read sheets in bulk · half price</b>
      <div class="hint">For an accuracy test or a past election. Anthropic reads them within 24 hours (usually within the hour), so it is never for election day.
        Nothing is spent until you accept the estimate.</div></div></div>

    @if (api.canEdit) {
      <div class="form">
        <label class="f">Area <input [(ngModel)]="area" (ngModelChange)="est.set(null)" size="10" placeholder="e.g. 19-28" /></label>
        <button mat-stroked-button (click)="random('ward')"><mat-icon>casino</mat-icon> Random ward</button>
        <button mat-stroked-button (click)="random('lga')"><mat-icon>casino</mat-icon> Random LGA</button>
        <label class="f">For <select [(ngModel)]="purpose" (ngModelChange)="onPurpose()">
          <option value="accuracy">Accuracy test (report only)</option><option value="baseline">Past election (save figures)</option></select></label>
        <label class="f">Model <select [(ngModel)]="model" (ngModelChange)="est.set(null)">@for (m of models; track m.id) { <option [value]="m.id">{{ m.label }}</option> }</select></label>
        <label class="f">Care <select [(ngModel)]="effort" (ngModelChange)="est.set(null)"><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option></select></label>
        <label class="f">At most <input type="number" min="1" [(ngModel)]="max" (ngModelChange)="est.set(null)" style="width: 80px" /> sheets</label>
        <button mat-flat-button (click)="estimate()" [disabled]="busy()"><mat-icon>calculate</mat-icon> Estimate cost</button>
      </div>
    }

    @if (est(); as e) {
      <div class="warn" [class.stop]="blocked(e)">
        <div class="wh"><mat-icon>{{ blocked(e) ? 'block' : 'warning' }}</mat-icon>
          <b>{{ e.sheets | number }} sheets · about {{ naira(e.estimate.totalNgn[0]) }}–{{ naira(e.estimate.totalNgn[1]) }}</b></div>
        <ul>
          <li>{{ e.area_name ?? e.area }} ({{ e.area }}): {{ e.units | number }} units, {{ e.available | number }} with a sheet from IReV
            @if (e.not_fetched) { · <b>{{ e.not_fetched | number }} not fetched yet</b> (fetch them first to include them) }
            @if (e.already_read) { · {{ e.already_read | number }} already read (skipped) }</li>
          <li>{{ naira(e.estimate.perSheetNgn[0]) }}–{{ naira(e.estimate.perSheetNgn[1]) }} a sheet with {{ e.estimate.model }} at half price
            (read one at a time, the {{ e.sheets | number }} would cost {{ naira(e.live_estimate.totalNgn[0]) }}–{{ naira(e.live_estimate.totalNgn[1]) }}).
            About \${{ e.estimate.totalUsd[0] }}–\${{ e.estimate.totalUsd[1] }} at ₦{{ e.estimate.ngnPerUsd | number }} to the dollar; an estimate, the real cost shows when it's done.</li>
          @if (e.purpose === 'accuracy') {
            <li>Nothing in the results changes. The report says how many sheets would be accepted without a person and why the rest wouldn't.
              @if (e.with_truth) { {{ e.with_truth | number }} of them have figures a person confirmed: those readings are checked against them. }
              @else { None here has figures a person confirmed, so the report can't say how many readings are <i>right</i>, only how many pass the checks. }</li>
          } @else {
            <li>The figures are saved as IReV readings for this election. Figures a person confirmed are never replaced. Unsure ones go to Sheet review.</li>
          }
          @if (e.in_progress) { <li class="bad">This election is in progress: bulk reads are not for an election in progress.</li> }
          @if (e.estimate.totalNgn[1] > e.staff_limit_ngn && !api.isOwner) { <li class="bad">Over {{ naira(e.staff_limit_ngn) }}: only the owner can start this. Choose a smaller area or fewer sheets.</li> }
          @if (!e.sheets) { <li class="bad">Nothing to read here.</li> }
        </ul>
        @if (!blocked(e)) {
          <label class="ok"><input type="checkbox" [(ngModel)]="accepted" /> I understand this costs about {{ naira(e.estimate.totalNgn[0]) }}–{{ naira(e.estimate.totalNgn[1]) }} and is billed once Anthropic has read the sheets.</label>
          <button mat-flat-button color="warn" (click)="start(e)" [disabled]="!accepted || busy()"><mat-icon>play_arrow</mat-icon> Start reading {{ e.sheets | number }} sheets</button>
        }
      </div>
    }

    <table class="grid">
      <thead><tr><th>Started</th><th>Area</th><th>For</th><th>Status</th><th>Accepted · review · failed</th><th>Against confirmed figures</th><th>Cost</th><th></th></tr></thead>
      <tbody>
        @for (r of runs(); track r.id) {
          <tr>
            <td class="hint">{{ r.created_at.slice(0, 16).replace('T', ' ') }}<br>{{ r.requested_by_name ?? '' }}</td>
            <td>{{ r.area_name }} <span class="hint">{{ r.area_code }}</span></td>
            <td>{{ r.purpose === 'accuracy' ? 'Accuracy test' : 'Past election' }}<div class="hint">{{ short(r.model) }} · {{ r.effort }}</div></td>
            <td>{{ label(r.status) }}@if (r.status === 'submitted' && r.counts['done'] != null) { <div class="hint">{{ r.counts['done'] }} of {{ r.sheets }} read so far</div> }
              @if (r.error) { <div class="hint bad">{{ r.error }}</div> }</td>
            <td>@if (r.status === 'done') { <b>{{ pct(r.counts['read'], r.sheets) }}%</b> · {{ r.counts['needs_review'] }} · {{ r.counts['failed'] }}
                <div class="hint">{{ reasons(r) }}</div> } @else { <span class="hint">{{ r.sheets | number }} sheets</span> }</td>
            <td>@if (r.status === 'done' && r.counts['with_truth']) { {{ r.counts['truth_match'] }} of {{ r.counts['with_truth'] }} match
                  @if (r.counts['accepted_wrong']) { <div class="bad">{{ r.counts['accepted_wrong'] }} accepted but wrong</div> } }
                @else { <span class="hint">—</span> }</td>
            <td>@if (r.cost_usd != null) { {{ naira(+r.cost_usd * r.estimate.ngnPerUsd) }} <div class="hint">estimate {{ naira(r.estimate.totalNgn[0]) }}–{{ naira(r.estimate.totalNgn[1]) }}</div> }
                @else { <span class="hint">~{{ naira(r.estimate.totalNgn[0]) }}–{{ naira(r.estimate.totalNgn[1]) }}</span> }</td>
            <td class="acts">
              @if (r.status === 'done') { <button mat-button (click)="toggle(r)">{{ open() === r.id ? 'Hide' : 'Report' }}</button> }
              @if (api.canEdit && ['queued', 'preparing', 'submitted'].includes(r.status)) { <button mat-button (click)="cancel(r)">Cancel</button> }
            </td>
          </tr>
          @if (open() === r.id) {
            <tr class="report"><td colspan="8">
              <table class="grid inner">
                <thead><tr><th>Unit</th><th>Result</th><th>Why</th><th>Total valid · read</th><th>Differs from confirmed</th></tr></thead>
                <tbody>
                  @for (i of items(); track i.pu_code) {
                    <tr [class.badrow]="i.status === 'read' && i.truth_diff?.length">
                      <td>{{ i.pu_code }} <span class="hint">{{ i.pu_name }}</span></td>
                      <td>{{ i.status === 'read' ? 'Accepted' : i.status === 'needs_review' ? 'To a person' : 'Failed' }}</td>
                      <td class="hint">{{ i.error ?? (i.reason ? reasonText(i.reason) : '') }}</td>
                      <td>{{ i.figures?.totalValid ?? '—' }}</td>
                      <td>@if (i.truth) { {{ i.truth_diff?.length ? i.truth_diff!.join(', ') : 'matches' }} } @else { <span class="hint">no confirmed figures</span> }</td>
                    </tr>
                  }
                </tbody>
              </table>
            </td></tr>
          }
        } @empty { <tr><td colspan="8" class="hint">No bulk reads for this election yet.</td></tr> }
      </tbody>
    </table>
  </div>`,
  styles: `
    .batch { margin-top: 18px; padding: 14px; border-radius: 10px; background: var(--mat-sys-surface); }
    .bh { display: flex; gap: 10px; align-items: flex-start; margin-bottom: 10px; } .bh mat-icon { color: #146c3a; }
    .form { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin-bottom: 10px; }
    .f { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; }
    .f input, .f select { padding: 6px 8px; border: 1px solid var(--mat-sys-outline-variant); border-radius: 6px; font: inherit; }
    .warn { border: 1px solid #f0c36d; background: #fff8e6; border-radius: 10px; padding: 12px 14px; margin-bottom: 12px; }
    .warn.stop { border-color: #f1b0ab; background: #fdeeed; }
    .wh { display: flex; gap: 8px; align-items: center; font-size: 15px; } .wh mat-icon { color: #b26a00; } .warn.stop .wh mat-icon { color: #b3261e; }
    .warn ul { margin: 8px 0; padding-left: 20px; } .warn li { margin: 4px 0; font-size: 13px; }
    .ok { display: flex; gap: 8px; align-items: center; margin: 8px 0; font-size: 13px; }
    .bad { color: #b3261e; font-weight: 600; } .acts { white-space: nowrap; text-align: right; }
    tr.report > td { background: var(--mat-sys-surface-container-low); } .inner { margin: 4px 0; }
    tr.badrow td { background: #fdeeed; }
  `,
})
export class IrevBatch implements OnDestroy {
  api = inject(Api);
  private ui = inject(Ui);
  label = label;
  naira = naira;
  models = MODELS;
  /** The election, and the area the IReV page is showing (the form starts there) */
  electionId = input.required<string>();
  areaHint = input<string>('NG');

  area = 'NG';
  purpose: 'accuracy' | 'baseline' = 'accuracy';
  model = 'claude-sonnet-5-5';
  effort = 'medium';
  max: number | null = 200;
  accepted = false;
  est = signal<Estimate | null>(null);
  busy = signal(false);
  runs = signal<Run[]>([]);
  open = signal<string | null>(null);
  items = signal<Item[]>([]);
  private timer = setInterval(() => void this.load(), 30_000);

  constructor() {
    effect(() => { this.electionId(); this.est.set(null); this.open.set(null); void this.load(); });
    effect(() => { this.area = this.areaHint(); this.est.set(null); });
  }
  ngOnDestroy() { clearInterval(this.timer); }

  async load() { this.runs.set(await this.api.get<Run[]>('/platform/irev/batches', { election: this.electionId() }).catch(() => [])); }
  onPurpose() { this.max = this.purpose === 'accuracy' ? 200 : null; this.est.set(null); }

  async random(level: 'ward' | 'lga') {
    const within = this.areaHint() === 'NG' || this.areaHint().length > 5 ? 'NG' : this.areaHint();
    const r = await this.ui.run(() => this.api.get<{ area_code: string; name: string; sheets: number }>('/platform/irev/batch/random-area',
      { election: this.electionId(), level, within }));
    if (!r) return;
    this.area = r.area_code;
    await this.estimate();
  }

  async estimate() {
    this.busy.set(true); this.accepted = false;
    const params: Record<string, string> = { election: this.electionId(), area: this.area.trim(), purpose: this.purpose, model: this.model, effort: this.effort };
    if (this.max) params['max'] = String(this.max);
    const e = await this.ui.run(() => this.api.get<Estimate>('/platform/irev/batch/estimate', params));
    this.busy.set(false);
    if (e) this.est.set(e);
  }

  blocked(e: Estimate) { return e.in_progress || !e.sheets || (e.estimate.totalNgn[1] > e.staff_limit_ngn && !this.api.isOwner); }

  async start(e: Estimate) {
    this.busy.set(true);
    const ok = await this.ui.run(() => this.api.post('/platform/irev/batches', {
      electionId: this.electionId(), areaCode: e.area, purpose: e.purpose, model: e.estimate.model, effort: e.estimate.effort,
      maxSheets: this.max || undefined, acceptNgn: e.estimate.totalNgn[1],
    }), `Reading ${e.sheets} sheets at half price. The report shows here when Anthropic is done.`);
    this.busy.set(false);
    if (ok) { this.est.set(null); this.accepted = false; await this.load(); }
  }

  async cancel(r: Run) {
    const sent = r.status === 'submitted';
    if (!(await this.ui.confirm('Cancel this bulk read?', sent ? 'Sheets Anthropic has already read are still billed; the rest are not.' : 'Nothing has been sent yet, so nothing is billed.', 'Cancel it'))) return;
    await this.ui.run(() => this.api.post(`/platform/irev/batches/${r.id}/cancel`, {}), 'Cancelled');
    await this.load();
  }

  async toggle(r: Run) {
    if (this.open() === r.id) { this.open.set(null); return; }
    this.items.set(await this.api.get<Item[]>(`/platform/irev/batches/${r.id}/items`).catch(() => []));
    this.open.set(r.id);
  }

  pct(a: number | undefined, b: number) { return b ? Math.round(((a ?? 0) / b) * 100) : 0; }
  short(m: string) { return m.replace('claude-', '').replace(/-(\d)-(\d)$/, ' $1.$2'); }
  reasonText(r: string) { return REASON[r] ?? r; }
  reasons(r: Run) {
    return Object.entries(REASON).map(([k, v]) => [r.counts['reason_' + k] ?? 0, v] as const).filter(([n]) => n).map(([n, v]) => `${n} ${v}`).join(' · ');
  }
}
