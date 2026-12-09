import { Component, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { IonBackButton, IonButtons, IonContent, IonHeader, IonIcon, IonRefresher, IonRefresherContent, IonSpinner, IonTitle, IonToolbar } from '@ionic/angular';
import { Api } from '../core/api';
import { I18n } from '../core/i18n';

interface Person { id: string; full_name: string; phone: string; pu: string; unit_name: string | null; activated: boolean; status: 'ready' | 'problem' | 'waiting';
  problems: { code: string; title: string; self: boolean; urgent: boolean }[]; unanswered: number; openTasks: { id: string; title: string }[] }

/**
 * Coordinator, before election day: are my agents ready? Each one's answers to the readiness questions (unit right,
 * INEC tag, training, data…), who needs me first, and a call button. Problems not sorted by 6 pm the day before go to
 * the situation room.
 */
@Component({
  selector: 'page-coord-ready',
  imports: [IonBackButton, IonButtons, IonContent, IonHeader, IonIcon, IonRefresher, IonRefresherContent, IonSpinner, IonTitle, IonToolbar],
  template: `
  <ion-header><ion-toolbar><ion-buttons slot="start"><ion-back-button defaultHref="/tabs/area" /></ion-buttons>
    <ion-title>{{ t('Are my agents ready?') }}</ion-title></ion-toolbar></ion-header>
  <ion-content>
    <ion-refresher slot="fixed" (ionRefresh)="reload($event)"><ion-refresher-content /></ion-refresher>
    @if (!d()) { <div class="center"><ion-spinner /></div> }
    @else {
      <div class="kpis">
        <button [class.on]="filter() === 'problem'" class="bad" (click)="filter.set('problem')"><b>{{ d()!.counts.problem }}</b><span>{{ t('Need you') }}</span></button>
        <button [class.on]="filter() === 'waiting'" (click)="filter.set('waiting')"><b>{{ d()!.counts.waiting }}</b><span>{{ t('Not answered') }}</span></button>
        <button [class.on]="filter() === 'ready'" class="ok" (click)="filter.set('ready')"><b>{{ d()!.counts.ready }}</b><span>{{ t('Ready') }}</span></button>
      </div>
      <p class="note">{{ t('Anything not sorted by 6 pm the day before the election goes to the situation room.') }}</p>
      @for (p of shown(); track p.id) {
        <div class="card person" [class.bad]="p.status === 'problem'">
          <div class="top">
            <span class="who"><b>{{ p.full_name }}</b><small>{{ p.unit_name ?? p.pu }} · {{ p.pu }}@if (!p.activated) { · {{ t('not signed in yet') }} }</small></span>
            <a class="call" [href]="'tel:' + p.phone" [attr.aria-label]="t('Call')"><ion-icon name="call" /></a>
          </div>
          @if (p.problems.length) {
            <div class="probs">@for (x of p.problems; track x.code) {
              <span [class.urgent]="x.urgent" [class.self]="x.self"><ion-icon [name]="x.urgent ? 'alert-circle' : x.self ? 'battery-charging' : 'ellipse-outline'" />{{ t(x.title) }}</span> }</div>
          }
          @if (p.unanswered && p.status !== 'ready') { <small class="un">{{ p.unanswered }} {{ t('questions not answered yet') }}</small> }
          @if (p.status === 'ready') { <small class="ok"><ion-icon name="checkmark-circle" />{{ t('Ready') }}</small> }
          <button class="link" (click)="open(p)">{{ t('See their unit') }}</button>
        </div>
      } @empty { <p class="note">{{ t('Nobody here.') }}</p> }
    }
  </ion-content>`,
  styles: `
    .center { display: grid; place-items: center; padding: 40px; }
    .kpis { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin: 12px; }
    .kpis button { display: flex; flex-direction: column; align-items: center; padding: 10px 4px; border-radius: 16px; border: 1.5px solid var(--r-line); background: #fff; font: inherit; color: var(--r-ink); }
    .kpis b { font-size: 24px; } .kpis span { font-size: 12px; font-weight: 700; color: var(--r-muted); }
    .kpis .bad b { color: var(--r-urgent); } .kpis .ok b { color: #15803d; } .kpis button.on { border-color: var(--r-accent); box-shadow: 0 0 0 3px rgba(15,118,110,.12); }
    .note { margin: 4px 16px 10px; font-size: 13px; color: var(--r-muted); }
    .person { margin: 0 12px 10px; } .person.bad { border-color: #fecaca; }
    .top { display: flex; align-items: center; gap: 10px; } .who { flex: 1; min-width: 0; display: flex; flex-direction: column; }
    .who b { font-size: 16px; } .who small { color: var(--r-muted); font-size: 13px; }
    .call { width: 42px; height: 42px; border-radius: 50%; display: grid; place-items: center; background: var(--r-accent-soft); color: var(--r-accent); font-size: 20px; }
    .probs { display: flex; flex-direction: column; gap: 4px; margin-top: 8px; }
    .probs span { display: flex; align-items: center; gap: 6px; font-size: 14px; font-weight: 600; color: #9a3412; }
    .probs span.urgent { color: #b91c1c; } .probs span.self { color: var(--r-muted); font-weight: 500; }
    .un { display: block; margin-top: 6px; color: var(--r-muted); } .ok { display: flex; align-items: center; gap: 4px; margin-top: 6px; color: #15803d; font-weight: 700; }
    .link { margin-top: 8px; padding: 0; border: 0; background: none; font: inherit; font-size: 13.5px; font-weight: 700; color: var(--r-blue); }
  `,
})
export default class CoordReadyPage {
  private api = inject(Api);
  private router = inject(Router);
  t = inject(I18n).t;
  d = signal<{ counts: { problem: number; waiting: number; ready: number; all: number }; people: Person[] } | null>(null);
  filter = signal<'problem' | 'waiting' | 'ready'>('problem');
  shown = computed(() => {
    const l = this.d()?.people ?? [];
    // Urgent first ("not my unit"), then the rest of those who need me
    return l.filter((p) => p.status === this.filter()).sort((a, b) => Number(b.problems.some((x) => x.urgent)) - Number(a.problems.some((x) => x.urgent)));
  });
  constructor() { void this.load(); }
  async load() {
    const r = await this.api.get<any>('/day/readiness').catch(() => null);
    if (r) { this.d.set(r); if (!r.counts.problem) this.filter.set(r.counts.waiting ? 'waiting' : 'ready'); }
  }
  async reload(ev: CustomEvent) { await this.load(); (ev.target as HTMLIonRefresherElement).complete(); }
  open(p: Person) { void this.router.navigate(['/unit-view', p.pu]); }
}
