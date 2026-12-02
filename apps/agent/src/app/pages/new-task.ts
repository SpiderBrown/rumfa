import { Component, effect, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { IonBackButton, IonButtons, IonContent, IonFooter, IonHeader, IonIcon, IonTitle, IonToolbar } from '@ionic/angular';
import { I18n } from '../core/i18n';
import { Ui } from '../core/ui';
import { TASK_TYPES, TYPE_ORDER, Tasks, type TaskPerson, type TaskType } from '../core/tasks';

const ROLE: Record<string, string> = { coordinator: 'Coordinator', agent: 'Agent', volunteer: 'Volunteer' };
const LEVEL: Record<string, string> = { state: 'State', lga: 'LGA', ward: 'Ward', pu: 'Polling unit' };

/**
 * A coordinator gives a task to someone just below them in their area (state → LGA coordinators, LGA → ward
 * coordinators, ward → their agents and volunteers): who, what kind (go there, phone call, check and report,
 * simple), what to do, how urgent. They follow it under Tasks → Sent.
 */
@Component({
  selector: 'page-new-task',
  imports: [FormsModule, IonBackButton, IonButtons, IonContent, IonFooter, IonHeader, IonIcon, IonTitle, IonToolbar],
  template: `
  <ion-header><ion-toolbar><ion-buttons slot="start"><ion-back-button defaultHref="/tabs/tasks" /></ion-buttons>
    <ion-title>{{ t('New task') }}</ion-title></ion-toolbar></ion-header>
  <ion-content class="ion-padding">
    <p class="section-title">{{ t('For who') }}</p>
    @if (who(); as p) {
      <div class="card who"><span class="av">{{ initials(p.full_name) }}</span>
        <span class="grow"><b>{{ p.full_name }}</b><small>{{ t(roleName(p)) }} · {{ p.place ?? p.area_code }}</small></span>
        <button class="link" (click)="who.set(null)">{{ t('Change') }}</button></div>
    } @else {
      <input class="search" type="search" [(ngModel)]="q" (ngModelChange)="search()" [placeholder]="t('Search by name, phone or unit')" />
      <div class="card flat people">
        @for (p of people(); track p.id) {
          <button class="row-item" (click)="who.set(p)"><span class="av sm">{{ initials(p.full_name) }}</span>
            <span class="grow"><b>{{ p.full_name }}</b><small>{{ t(roleName(p)) }} · {{ p.place ?? p.area_code }}</small></span></button>
        } @empty { <p class="hint">{{ loading() ? t('Loading…') : t('Nobody found. You can give tasks to the people just below you in your area.') }}</p> }
      </div>
    }

    <p class="section-title">{{ t('What kind of task') }}</p>
    <div class="types">
      @for (ty of order; track ty) {
        <button [class.on]="type() === ty" (click)="type.set(ty)"><ion-icon [name]="types[ty].icon" />
          <b>{{ t(types[ty].label) }}</b><small>{{ t(types[ty].hint) }}</small></button>
      }
    </div>

    <p class="section-title">{{ t('What to do') }}</p>
    <input class="field" [(ngModel)]="title" maxlength="120" [placeholder]="t(placeholder())" />
    <textarea class="field" rows="3" [(ngModel)]="body" maxlength="1000" [placeholder]="t('More details (optional)')"></textarea>

    <p class="section-title">{{ t('How urgent') }}</p>
    <div class="pris">
      @for (p of pris; track p[0]) { <button [class.on]="priority() === p[0]" [class]="p[0]" (click)="priority.set(p[0])">{{ t(p[1]) }}</button> }
    </div>
  </ion-content>
  <ion-footer class="ion-no-border"><div class="foot">
    <button class="primary" (click)="send()" [disabled]="busy() || !who() || title.trim().length < 2"><ion-icon name="send" />{{ t('Send the task') }}</button>
  </div></ion-footer>`,
  styles: `
    .search, .field { width: 100%; box-sizing: border-box; font: inherit; font-size: 16px; padding: 12px 14px; border: 1.5px solid #d5dae1; border-radius: 14px; background: #fff; margin-bottom: 8px; }
    textarea.field { resize: none; }
    .people { max-height: 320px; overflow: auto; }
    .people .row-item { width: 100%; border: 0; background: none; font: inherit; text-align: left; color: var(--r-ink); display: flex; align-items: center; gap: 10px; }
    .who { display: flex; align-items: center; gap: 12px; }
    .grow { flex: 1; min-width: 0; } .grow b { display: block; } .grow small { display: block; color: var(--r-muted); font-size: 13px; }
    .av { width: 42px; height: 42px; border-radius: 12px; background: var(--r-accent); color: #fff; display: grid; place-items: center; font-weight: 800; flex: none; }
    .av.sm { width: 34px; height: 34px; border-radius: 10px; font-size: 13px; }
    .link { border: 0; background: none; font: inherit; font-weight: 700; color: var(--r-accent); }
    .types { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
    .types button { text-align: left; border: 1.5px solid var(--r-line); background: #fff; border-radius: 14px; padding: 12px; font: inherit; color: var(--r-ink); }
    .types button.on { border-color: var(--r-accent); background: var(--r-accent-soft); }
    .types ion-icon { font-size: 22px; color: var(--r-accent); } .types b { display: block; margin-top: 4px; } .types small { color: var(--r-muted); font-size: 12px; }
    .pris { display: flex; gap: 8px; }
    .pris button { flex: 1; border: 1.5px solid var(--r-line); background: #fff; border-radius: 12px; padding: 11px; font: inherit; font-weight: 800; color: var(--r-ink-2); }
    .pris button.on { border-color: var(--r-accent); color: var(--r-accent); background: var(--r-accent-soft); }
    .pris button.on.urgent { border-color: var(--r-urgent); color: var(--r-urgent); background: #fdecea; }
    .pris button.on.high { border-color: var(--r-high); color: var(--r-high); background: #fde7d6; }
    .hint { color: var(--r-muted); padding: 8px 4px; }
    .foot { display: flex; padding: 10px 16px calc(10px + env(safe-area-inset-bottom)); background: var(--r-bg, #f3f4f6); }
    .primary { flex: 1; border: 0; border-radius: 16px; padding: 15px; background: var(--r-accent); color: #fff; font: inherit; font-size: 16px; font-weight: 800;
      display: flex; gap: 8px; align-items: center; justify-content: center; }
    .primary:disabled { opacity: .5; }
  `,
})
export default class NewTaskPage {
  /** Who it is for, when opened from their page */
  to = input<string>();
  private tasks = inject(Tasks);
  private router = inject(Router);
  private ui = inject(Ui);
  t = inject(I18n).t;
  readonly types = TASK_TYPES;
  readonly order = TYPE_ORDER;
  readonly pris = [['normal', 'Normal'], ['high', 'High'], ['urgent', 'Urgent']] as const;
  who = signal<TaskPerson | null>(null);
  people = signal<TaskPerson[]>([]);
  loading = signal(true);
  type = signal<TaskType>('go_there');
  priority = signal<'normal' | 'high' | 'urgent'>('normal');
  busy = signal(false);
  q = '';
  title = '';
  body = '';
  private timer?: ReturnType<typeof setTimeout>;

  constructor() {
    effect(() => { const to = this.to(); void this.load(to); });
  }
  private async load(to?: string) {
    this.loading.set(true);
    const l = await this.tasks.people(this.q.trim()).catch(() => []);
    this.people.set(l);
    this.loading.set(false);
    if (to && !this.who()) this.who.set(l.find((p) => p.id === to) ?? null);
  }
  search() { clearTimeout(this.timer); this.timer = setTimeout(() => void this.load(), 300); }
  placeholder() {
    return ({ go_there: 'e.g. Go to PU 004 and check the crowd', phone_call: 'e.g. Call the agents at your units about turnout',
      check_report: 'e.g. Find out if materials have arrived', simple: 'e.g. Send a photo of the queue' } as Record<TaskType, string>)[this.type()];
  }
  roleName(p: TaskPerson) { return `${LEVEL[p.level] ?? ''} ${(ROLE[p.role] ?? p.role).toLowerCase()}`.trim(); }
  initials(n: string) { return n.replace(/[^\p{L}\s]/gu, '').split(' ').filter(Boolean).slice(0, 2).map((x) => x[0]).join('').toUpperCase(); }

  async send() {
    const p = this.who(); if (!p) return;
    this.busy.set(true);
    try {
      const k = await this.tasks.create({
        to: p.id, type: this.type(), title: this.title.trim(), body: this.body.trim() || undefined, priority: this.priority(),
        pu: p.area_code.length === 12 ? p.area_code : undefined,
      });
      await this.ui.toast('Task sent');
      await this.router.navigate(['/task', k.id], { replaceUrl: true });
    } catch (e) { await this.ui.error(e); }
    this.busy.set(false);
  }
}
