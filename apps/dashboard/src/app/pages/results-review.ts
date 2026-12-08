import { DatePipe, DecimalPipe } from '@angular/common';
import { Component, OnDestroy, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { Api } from '../core/api';
import { Ui } from '../core/ui';

interface Figs { registered: number | null; accredited: number | null; rejected: number | null; totalValid: number | null; votes: Record<string, number> }
interface Item {
  pu_code: string; pu_name: string; ward_name: string; lga_name: string; diff: string[]; review_since: string | null;
  agent: (Figs & { id: string; version: number; by: string | null; phone: string | null; submitted_at: string }) | null;
  sheet: { figures: Figs; confidence: number; photo: string | null; read_at: string } | null;
}
const FIELDS: { key: keyof Omit<Figs, 'votes'>; label: string }[] = [
  { key: 'registered', label: 'Registered' }, { key: 'accredited', label: 'Accredited' },
  { key: 'rejected', label: 'Rejected' }, { key: 'totalValid', label: 'Total valid' },
];

/**
 * Results to review: the sheet reading (OCR/AI of the agent's EC8A photo) says something else than the agent typed.
 * Look at the photo, then say which figures are right: the agent's, the reading's, or the right ones typed here.
 * That becomes our final result for the unit; the agent's input and the reading are kept as they were.
 */
@Component({
  selector: 'app-results-review',
  imports: [DatePipe, DecimalPipe, FormsModule, MatButtonModule, MatIconModule],
  template: `
  <section class="page">
    <div class="head">
      <div><p class="eyebrow">The sheet reading differs from what the agent typed</p><h1>Results to review</h1></div>
      <span class="muted sm">{{ items().length }} waiting · oldest first</span>
    </div>
    @if (loading()) { <p class="muted">Loading…</p> }
    @for (it of items(); track it.pu_code) {
      <div class="r-card item">
        <div class="top">
          <div><b>{{ it.pu_name }}</b> <span class="code">{{ it.pu_code }}</span>
            <div class="muted sm">{{ it.ward_name }}, {{ it.lga_name }} · agent {{ it.agent?.by ?? 'unknown' }}@if (it.agent?.phone) { · {{ it.agent!.phone }} }
              · waiting since {{ it.review_since | date: 'HH:mm' }}</div></div>
          @if (it.sheet?.photo) { <button mat-stroked-button (click)="photo(it)"><mat-icon>image</mat-icon> EC8A photo</button> }
        </div>
        <table>
          <thead><tr><th></th><th>Agent typed</th><th>Sheet reading</th></tr></thead>
          <tbody>
            @for (f of fields; track f.key) {
              <tr [class.diff]="it.diff.includes(f.key)"><td>{{ f.label }}</td><td>{{ it.agent?.[f.key] ?? '–' }}</td><td>{{ it.sheet?.figures?.[f.key] ?? '–' }}</td></tr>
            }
            @for (p of parties(it); track p) {
              <tr [class.diff]="it.diff.includes('votes.' + p)"><td><b>{{ p }}</b></td><td>{{ it.agent?.votes?.[p] ?? 0 | number }}</td><td>{{ it.sheet?.figures?.votes?.[p] ?? 0 | number }}</td></tr>
            }
          </tbody>
        </table>
        <p class="muted xs">Reading confidence {{ (it.sheet?.confidence ?? 0) * 100 | number: '1.0-0' }}% · highlighted rows differ</p>
        @if (editing() === it.pu_code) {
          <div class="custom">
            @for (f of fields; track f.key) { <label>{{ f.label }} <input type="number" min="0" [(ngModel)]="draft[f.key]" /></label> }
            @for (p of parties(it); track p) { <label>{{ p }} <input type="number" min="0" [(ngModel)]="draft.votes[p]" /></label> }
          </div>
        }
        <div class="acts">
          <input class="note" placeholder="Note (optional): what you checked" [(ngModel)]="notes[it.pu_code]" />
          <button mat-flat-button (click)="resolve(it, 'agent')">Agent is right</button>
          <button mat-flat-button (click)="resolve(it, 'sheet')">Sheet reading is right</button>
          @if (editing() === it.pu_code) { <button mat-flat-button color="primary" (click)="resolve(it, 'custom')">Save these figures</button> }
          @else { <button mat-button (click)="edit(it)">Neither: type the right figures</button> }
        </div>
      </div>
    } @empty { @if (!loading()) { <p class="muted calm"><mat-icon>task_alt</mat-icon> Nothing to review: every sheet reading matches what the agent typed.</p> } }
  </section>`,
  styles: `
    .page { max-width: 980px; margin: 0 auto; padding: 20px 16px 48px; display: flex; flex-direction: column; gap: 14px; }
    .head { display: flex; align-items: flex-end; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
    .eyebrow { margin: 0; color: var(--r-muted); font-size: 13px; } h1 { margin: 2px 0 0; }
    .item { padding: 16px; display: flex; flex-direction: column; gap: 10px; }
    .top { display: flex; justify-content: space-between; gap: 12px; align-items: flex-start; flex-wrap: wrap; }
    .code { font-size: 12px; color: var(--r-muted); margin-left: 6px; }
    table { border-collapse: collapse; width: 100%; max-width: 520px; font-size: 14px; }
    th, td { text-align: left; padding: 5px 10px; border-bottom: 1px solid var(--r-line); } th { font-size: 12px; color: var(--r-muted); font-weight: 600; }
    tr.diff td { background: #fff4e5; font-weight: 700; } tr.diff td:first-child { box-shadow: inset 3px 0 0 #c2410c; }
    .custom { display: flex; flex-wrap: wrap; gap: 8px 14px; } .custom label { display: flex; flex-direction: column; font-size: 12px; color: var(--r-muted); }
    .custom input { width: 100px; padding: 6px 8px; border: 1px solid var(--r-line); border-radius: 8px; font: inherit; color: var(--r-ink); }
    .acts { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .note { flex: 1 1 220px; min-width: 0; padding: 8px 10px; border: 1px solid var(--r-line); border-radius: 8px; font: inherit; }
    .calm { display: flex; align-items: center; gap: 8px; }
  `,
})
export class ResultsReviewPage implements OnDestroy {
  private api = inject(Api);
  private ui = inject(Ui);
  readonly fields = FIELDS;
  items = signal<Item[]>([]);
  loading = signal(true);
  editing = signal<string | null>(null);
  notes: Record<string, string> = {};
  draft: Figs = { registered: null, accredited: null, rejected: null, totalValid: null, votes: {} };
  /** New flags come in as sheets are read: live (a unit's check changed), and every 30 s in case a live update was missed */
  private timer = setInterval(() => void this.load(), 30_000);
  private stopLive: () => void;

  constructor() {
    void this.load();
    let pending: ReturnType<typeof setTimeout> | null = null;
    // (not while someone is typing figures for a unit: the list would move under them)
    this.stopLive = this.api.onChange(() => {
      if (this.editing()) return;
      pending ??= setTimeout(() => { pending = null; void this.load(); }, 1500);
    }, ['verifications']);
  }
  ngOnDestroy() { clearInterval(this.timer); this.stopLive(); }

  async load() {
    const e = this.api.liveElectionId();
    if (!e) { this.loading.set(false); return; }
    try { this.items.set(await this.api.get<Item[]>('/results/review', { election: e })); }
    catch (err) { this.ui.error(err); }
    finally { this.loading.set(false); }
  }

  parties(it: Item) { return [...new Set([...Object.keys(it.agent?.votes ?? {}), ...Object.keys(it.sheet?.figures?.votes ?? {})])]; }

  edit(it: Item) {
    const base = it.sheet?.figures ?? it.agent;
    this.draft = { registered: base?.registered ?? null, accredited: base?.accredited ?? null, rejected: base?.rejected ?? null,
      totalValid: base?.totalValid ?? null, votes: Object.fromEntries(this.parties(it).map((p) => [p, base?.votes?.[p] ?? 0])) };
    this.editing.set(it.pu_code);
  }

  async photo(it: Item) {
    const w = window.open('', '_blank');
    try { const url = await this.api.viewUrl({ kind: 'ec8a', id: it.sheet!.photo }); if (w) w.location.href = url; }
    catch (e) { w?.close(); this.ui.error(e); }
  }

  async resolve(it: Item, choice: 'agent' | 'sheet' | 'custom') {
    const e = this.api.liveElectionId();
    if (!e) return;
    const figures = choice === 'custom' ? {
      registered: Number(this.draft.registered), accredited: Number(this.draft.accredited), rejected: Number(this.draft.rejected),
      totalValid: Number(this.draft.totalValid), votes: Object.fromEntries(Object.entries(this.draft.votes).map(([p, n]) => [p, Number(n) || 0])) } : undefined;
    try {
      await this.api.post('/results/review/resolve', { electionId: e, pu: it.pu_code, choice, figures, note: this.notes[it.pu_code] || undefined });
      this.items.update((xs) => xs.filter((x) => x.pu_code !== it.pu_code));
      this.editing.set(null);
      this.ui.toast(`${it.pu_name}: saved as our final result`);
    } catch (err) { this.ui.error(err); }
  }
}
