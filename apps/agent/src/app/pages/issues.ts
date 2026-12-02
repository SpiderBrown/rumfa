import { Component, OnDestroy, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { IonContent, IonIcon, IonRefresher, IonRefresherContent } from '@ionic/angular';
import { AppBar } from '../core/app-bar';
import { Api } from '../core/api';
import { AgoPipe } from '../core/clock';
import { categoryColour, categoryIcon } from '../core/categories';
import { I18n } from '../core/i18n';
import { CASE_STATUS, SEVERITY } from './issue';

export interface IssueRow {
  id: string; title: string; category: string; severity: string; status: string; pu_code: string | null; area_code: string; report_count: number;
  created_at: string; updated_at: string; photos: number; what: string | null; where: { name: string; parents: string[] } | null;
  reporter: { name: string; role: string } | null;
}
export const OPEN_STATUSES = 'queued,assigned,in_progress,escalated';
export function bySeverity(a: IssueRow, b: IssueRow) {
  return (SEVERITY[a.severity]?.rank ?? 9) - (SEVERITY[b.severity]?.rank ?? 9) || b.created_at.localeCompare(a.created_at);
}

/**
 * Coordinators: every open issue in my area as it comes in, without drilling down the map. Most serious first, or newest.
 * Tap one to see the reports and photos, answer the room, or send it up.
 */
@Component({
  selector: 'page-issues',
  imports: [AppBar, AgoPipe, IonContent, IonIcon, IonRefresher, IonRefresherContent],
  template: `
  <app-bar [title]="t('Issues')" [sub]="sub()" [sos]="false" />
  <ion-content class="ion-padding">
    <ion-refresher slot="fixed" (ionRefresh)="refresh($event)"><ion-refresher-content /></ion-refresher>
    <div class="sev">
      @for (s of counts(); track s.key) {
        <button [class]="s.tone" [class.on]="only() === s.key" (click)="only.set(only() === s.key ? null : s.key)"><b>{{ s.n }}</b><span>{{ t(s.label) }}</span></button>
      }
    </div>
    <div class="seg">
      <button [class.on]="sort() === 'severity'" (click)="sort.set('severity')">{{ t('Most serious') }}</button>
      <button [class.on]="sort() === 'new'" (click)="sort.set('new')">{{ t('Newest') }}</button>
    </div>
    @for (i of shown(); track i.id) {
      <button class="card row" (click)="open(i.id)">
        <span class="cat" [style.background]="colour(i.category)"><ion-icon [name]="icon(i.category)" /></span>
        <span class="body">
          <span class="top"><span class="pill" [class]="sevOf(i).tone">{{ t(sevOf(i).label) }}</span>
            @if (i.status === 'escalated') { <span class="pill blue">{{ t('Sent up') }}</span> }
            <small>{{ i.created_at | ago }}</small></span>
          <b>{{ i.what ?? i.title }}</b>
          <small>{{ i.where?.name ?? i.area_code }}@if (i.where?.parents?.length) { · {{ i.where!.parents[0] }} }</small>
          <small>@if (i.reporter) { {{ i.reporter.name }} · } {{ t(status(i.status)) }}@if (i.report_count > 1) { · {{ i.report_count }} {{ t('reports') }} }
            @if (i.photos) { · <ion-icon name="image" /> {{ i.photos }} }</small>
        </span>
        <ion-icon name="chevron-forward" class="chev" />
      </button>
    } @empty {
      <div class="empty"><ion-icon name="shield-checkmark" /><b>{{ t('No open issues') }}</b>
        <p>{{ t('Problems your team reports show here as they come in.') }}</p></div>
    }
  </ion-content>`,
  styles: `
    .sev { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; margin-bottom: 10px; }
    .sev button { border: 1.5px solid transparent; border-radius: 14px; padding: 8px 4px; font: inherit; background: #fff; display: flex; flex-direction: column; align-items: center; }
    .sev b { font-size: 20px; } .sev span { font-size: 11px; font-weight: 700; color: var(--r-muted); }
    .sev .red b { color: var(--r-urgent); } .sev .orange b { color: var(--r-high); } .sev .amber b { color: #b45309; }
    .sev button.on { border-color: var(--r-ink); }
    .seg { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; background: #e5e7eb; border-radius: 14px; padding: 4px; margin-bottom: 12px; }
    .seg button { border: 0; border-radius: 11px; padding: 9px; background: none; font: inherit; font-weight: 700; color: var(--r-muted); }
    .seg button.on { background: #fff; color: var(--r-ink); box-shadow: 0 1px 3px rgba(0,0,0,.08); }
    .row { width: 100%; display: flex; gap: 12px; align-items: center; text-align: left; font: inherit; color: var(--r-ink); }
    .cat { width: 44px; height: 44px; border-radius: 13px; display: grid; place-items: center; color: #fff; font-size: 22px; flex: none; align-self: flex-start; }
    .body { flex: 1; min-width: 0; } .body b { display: block; margin: 3px 0 1px; font-size: 16px; }
    .body small { display: block; color: var(--r-muted); font-size: 13px; } .body small ion-icon { vertical-align: -2px; }
    .top { display: flex; align-items: center; gap: 6px; } .top small { display: inline; margin-left: auto; }
    .pill { font-size: 11px; font-weight: 800; padding: 1px 7px; border-radius: 999px; background: #eef1f4; color: var(--r-ink-2); }
    .pill.red { background: #fdecea; color: var(--r-urgent); } .pill.orange { background: #fde7d6; color: var(--r-high); }
    .pill.amber { background: #fef3c7; color: #92400e; } .pill.blue { background: #e3ecf7; color: var(--r-blue); }
    .chev { color: var(--r-muted); }
    .empty { display: flex; flex-direction: column; align-items: center; text-align: center; gap: 6px; padding: 48px 24px; color: var(--r-muted); }
    .empty ion-icon { font-size: 46px; color: #16a34a; } .empty b { color: var(--r-ink); font-size: 17px; }
  `,
})
export default class IssuesPage implements OnDestroy {
  private api = inject(Api);
  private router = inject(Router);
  t = inject(I18n).t;
  list = signal<IssueRow[]>([]);
  sort = signal<'severity' | 'new'>('severity');
  only = signal<string | null>(null);
  private stop: () => void;
  private timer: any;

  sub = computed(() => `${this.list().length} ${this.t('open in your area')}`);
  counts = computed(() => Object.entries(SEVERITY).map(([key, s]) => ({ key, ...s, n: this.list().filter((i) => i.severity === key).length })));
  shown = computed(() => {
    const l = this.list().filter((i) => !this.only() || i.severity === this.only());
    return [...l].sort(this.sort() === 'severity' ? bySeverity : (a, b) => b.created_at.localeCompare(a.created_at));
  });

  constructor() {
    void this.load();
    this.stop = this.api.onChange(() => { clearTimeout(this.timer); this.timer = setTimeout(() => void this.load(), 1500); }, ['cases']);
    // Also look every minute, in case a live update is missed
    const poll = setInterval(() => void this.load(), 60_000);
    const stop = this.stop;
    this.stop = () => { stop(); clearInterval(poll); };
  }
  ngOnDestroy() { this.stop(); clearTimeout(this.timer); }

  async load() {
    const l = await this.api.get<IssueRow[]>('/cases', { status: OPEN_STATUSES }).catch(() => null);
    if (l) this.list.set(l);
  }
  async refresh(ev: CustomEvent) { await this.load(); (ev.target as any).complete(); }
  open(id: string) { void this.router.navigate(['/issue', id]); }
  sevOf(i: IssueRow) { return SEVERITY[i.severity] ?? SEVERITY['medium']; }
  status(s: string) { return CASE_STATUS[s] ?? s; }
  icon(c: string) { return categoryIcon(c); }
  colour(c: string) { return categoryColour(c); }
}
