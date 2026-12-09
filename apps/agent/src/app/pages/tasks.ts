import { Component, computed, inject, signal } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { Router } from '@angular/router';
import { IonContent, IonIcon, IonRefresher, IonRefresherContent } from '@ionic/angular';
import { AppBar } from '../core/app-bar';
import { Api } from '../core/api';
import { I18n } from '../core/i18n';
import { AgoPipe } from '../core/clock';
import { TASK_TYPES, Tasks, taskStatus, type FieldTask } from '../core/tasks';
import { NeedsCall } from '../core/needs-call';
import { Ticks } from '../core/ticks';

export const TASK_KIND: Record<string, { label: string; icon: string; tone: string }> = {
  room: { label: 'From the room', icon: 'headset', tone: 'blue' },
  not_checked_in: { label: 'Not checked in', icon: 'person-remove', tone: 'orange' },
  team_report: { label: 'Reported by the team', icon: 'warning', tone: 'red' },
  direct: { label: 'From your coordinator', icon: 'person', tone: 'blue' },
  group: { label: 'For the whole team', icon: 'people', tone: 'blue' },
};

/**
 * A coordinator's tasks: from the room and the coordinators above, and the ones Rumfa made from what the team
 * reports (open first); those finished; and the tasks they gave the people below them (Sent), with a New task button.
 */
@Component({
  selector: 'page-tasks',
  imports: [AppBar, AgoPipe, Ticks, IonContent, IonIcon, IonRefresher, IonRefresherContent, NeedsCall, NgTemplateOutlet],
  template: `
  <app-bar [title]="t('Tasks')" [sos]="false" />
  <ion-content class="ion-padding">
    <ion-refresher slot="fixed" (ionRefresh)="refresh($event)"><ion-refresher-content /></ion-refresher>
    <div class="seg" [class.three]="canGive">
      <button [class.on]="tab() === 'open'" (click)="tab.set('open')">{{ t('Open') }} · {{ tasks.open().length }}</button>
      <button [class.on]="tab() === 'finished'" (click)="tab.set('finished')">{{ t('Finished') }}</button>
      @if (canGive) { <button [class.on]="tab() === 'sent'" (click)="showSent()">{{ t('Sent') }}@if (sentOpen()) { · {{ sentOpen() }} }</button> }
    </div>
    @if (canGive) { <button class="new" (click)="newTask()"><ion-icon name="add-circle" />{{ t('New task') }}</button> }
    <ng-template #row let-k>
        <button class="card task" [class.unseen]="!k.seen_at && tab() === 'open'" (click)="open(k)">
          <span class="ico" [class]="'ico ' + kind(k).tone"><ion-icon [name]="type(k).icon" /></span>
          <span class="body">
            <span class="top"><span class="pri" [class]="k.priority">{{ t(k.priority === 'urgent' ? 'Urgent' : k.priority === 'high' ? 'High' : 'Normal') }}</span>
              <small>{{ t(type(k).label) }} · {{ t(kind(k).label) }} · {{ k.created_at | ago }}</small></span>
            <b>{{ k.title }}</b>
            @if (k.case_id) { <small class="iss"><ion-icon name="warning" /> {{ t('About an issue: tap to see the reports and photos') }}</small> }
            @if (k.status === 'cleared') { <small class="ok"><ion-icon name="checkmark-circle" /> {{ k.cleared_reason }}</small> }
            @else if (k.last_note) { <small>{{ k.last_note }}</small> }
            @else if (k.body) { <small>{{ k.body }}</small> }
          </span>
          <span class="st" [class]="k.status">{{ t(status(k)) }}</span>
        </button>
    </ng-template>
    @if (tab() === 'open') {
      <!-- From the room and the coordinators above me first, then the people who need a call, then what Rumfa made -->
      @if (custom().length) { <p class="section-title">{{ t('From the room and your coordinators') }}</p> }
      @for (k of custom(); track k.id) { <ng-container *ngTemplateOutlet="row; context: { $implicit: k }" /> }
      @if (isCoordinator) { <needs-call /> }
      @if (auto().length) { <p class="section-title">{{ t('From your team') }}</p> }
      @for (k of auto(); track k.id) { <ng-container *ngTemplateOutlet="row; context: { $implicit: k }" /> }
      @if (!tasks.open().length && !isCoordinator) {
        <div class="empty"><ion-icon name="checkmark-done" /><b>{{ t('Nothing to do right now') }}</b>
          <p>{{ t('Tasks come from the situation room, and from your team: an agent not checked in when voting starts, or a problem they report.') }}</p></div>
      }
    } @else if (tab() === 'sent') {
      @for (k of sent(); track k.id) {
        <button class="card task" (click)="open(k)">
          <span class="ico blue"><ion-icon [name]="type(k).icon" /></span>
          <span class="body">
            <span class="top"><small>{{ t('To') }} <b class="to">{{ k.assignee?.full_name }}</b> · {{ k.created_at | ago }}</small>
              <app-ticks class="tk" [state]="k.seen_at ? 'read' : 'sent'" [seen]="true" /></span>
            <b>{{ k.title }}</b>
            @if (k.status === 'cleared') { <small class="ok">{{ k.cleared_reason }}</small> } @else if (k.last_note) { <small>{{ k.last_note }}</small> }
          </span>
          <span class="st" [class]="k.status">{{ t(k.status === 'open' ? 'Not started' : status(k)) }}</span>
        </button>
      } @empty {
        <div class="empty"><ion-icon name="paper-plane" /><b>{{ t('No tasks sent yet') }}</b>
          <p>{{ t('Give a task to the people just below you: tap New task, or open someone and tap Give them a task.') }}</p></div>
      }
    } @else {
      @for (k of shown(); track k.id) { <ng-container *ngTemplateOutlet="row; context: { $implicit: k }" /> }
      @empty { <div class="empty"><ion-icon name="checkmark-done" /><b>{{ t('Nothing finished yet') }}</b></div> }
    }
  </ion-content>`,
  styles: `
    .seg { display: grid; grid-template-columns: 1fr 1fr; gap: 4px; background: #e5e7eb; border-radius: 14px; padding: 4px; margin-bottom: 12px; }
    .seg.three { grid-template-columns: 1fr 1fr 1fr; }
    .new { width: 100%; margin: 0 0 12px; border: 1.5px dashed var(--r-accent); background: var(--r-accent-soft); color: var(--r-accent); border-radius: 14px;
      padding: 12px; font: inherit; font-weight: 800; display: flex; gap: 8px; align-items: center; justify-content: center; }
    .to { display: inline !important; margin: 0 !important; font-size: 13px !important; color: var(--r-ink); }
    .st.started { color: var(--r-blue); }
    .seg button { border: 0; border-radius: 11px; padding: 9px; background: none; font: inherit; font-weight: 700; color: var(--r-muted); }
    .seg button.on { background: #fff; color: var(--r-ink); box-shadow: 0 1px 3px rgba(0,0,0,.08); }
    .task { width: 100%; display: flex; gap: 12px; align-items: flex-start; text-align: left; font: inherit; color: var(--r-ink); }
    .task.unseen { border-color: var(--r-accent); box-shadow: 0 0 0 1px var(--r-accent) inset; }
    .body { flex: 1; min-width: 0; } .body b { display: block; margin: 3px 0 2px; font-size: 16px; }
    .body small { display: block; color: var(--r-muted); font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .body small.ok { color: #16a34a; white-space: normal; display: flex; gap: 4px; align-items: center; }
    .top { display: flex; align-items: center; gap: 6px; } .top small { display: inline; } .top .tk { margin-left: auto; --tick-size: 17px; }
    .pri { font-size: 11px; font-weight: 800; padding: 1px 7px; border-radius: 999px; background: #eef1f4; color: var(--r-ink-2); }
    .pri.urgent { background: #fdecea; color: var(--r-urgent); } .pri.high { background: #fde7d6; color: var(--r-high); }
    .body small.iss { color: var(--r-high); font-weight: 700; display: flex; gap: 4px; align-items: center; white-space: normal; }
    .st { font-size: 12px; font-weight: 800; white-space: nowrap; color: var(--r-muted); }
    .st.on_way, .st.arrived { color: var(--r-blue); } .st.done, .st.cleared { color: #16a34a; } .st.open { color: var(--r-accent); }
    .section-title:first-child { margin-top: 0; }
    .empty { display: flex; flex-direction: column; align-items: center; text-align: center; gap: 6px; padding: 48px 24px; color: var(--r-muted); }
    .empty ion-icon { font-size: 46px; color: var(--r-accent); } .empty b { color: var(--r-ink); font-size: 17px; }
  `,
})
export default class TasksPage {
  api = inject(Api);
  tasks = inject(Tasks);
  private router = inject(Router);
  t = inject(I18n).t;
  tab = signal<'open' | 'finished' | 'sent'>('open');
  isCoordinator = this.api.isCoordinator();
  /** State, LGA and ward coordinators give tasks to the level just below them */
  canGive = this.isCoordinator && ['state', 'lga', 'ward'].includes(this.api.me()?.level ?? '');
  custom = computed(() => this.tasks.open().filter((k) => k.kind === 'room' || k.kind === 'direct' || k.kind === 'group'));
  auto = computed(() => this.tasks.open().filter((k) => k.kind !== 'room' && k.kind !== 'direct' && k.kind !== 'group'));
  sent = signal<FieldTask[]>([]);
  sentOpen = computed(() => this.sent().filter((k) => k.status !== 'done' && k.status !== 'cleared').length);
  private stop = this.api.onChange(() => { if (this.canGive) void this.loadSent(); }, ['field_tasks']);
  shown = computed(() => this.tab() === 'open' ? this.tasks.open() : this.tasks.list().filter((k) => k.status === 'done' || k.status === 'cleared'));

  constructor() { this.tasks.start(); void this.tasks.load(); if (this.canGive) void this.loadSent(); }
  ngOnDestroy() { this.stop(); }
  ionViewWillEnter() { if (this.canGive) void this.loadSent(); }
  kind(k: FieldTask) { return TASK_KIND[k.kind] ?? TASK_KIND['room']; }
  type(k: FieldTask) { return TASK_TYPES[k.task_type] ?? TASK_TYPES.go_there; }
  status(k: FieldTask) { return taskStatus(k); }
  open(k: FieldTask) { void this.router.navigate(['/task', k.id]); }
  newTask() { void this.router.navigate(['/task-new']); }
  showSent() { this.tab.set('sent'); void this.loadSent(); }
  async loadSent() {
    const me = this.api.me()?.id;
    const l = await this.tasks.sent().catch(() => null);
    if (l && this.api.me()?.id === me) this.sent.set(l);
  }
  async refresh(ev: CustomEvent) { await Promise.all([this.tasks.load(), this.canGive ? this.loadSent() : null]); (ev.target as any).complete(); }
}
