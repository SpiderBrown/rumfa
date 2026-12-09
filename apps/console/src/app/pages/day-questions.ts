import { Component, computed, inject, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { DEFAULT_DAY_TEMPLATE, UNIT_STAGE_TITLES, checkDayTemplate, type DayCustomEvent, type DayEventDef, type DayQuestion, type DayTemplate, type UnitStage } from '@rumfa/shared';
import { Api } from '../core/api';
import { Ui } from '../core/ui';

interface Tpl { key: string; name: string; version: number; published_at: string | null; has_draft: boolean; published_by: string | null; elections: { name: string; date: string }[]; frozenBy: string[] }
interface Category { code: string; label: string; severity: string; queue_kind: string }
interface Group { phase: 'before' | 'day' | 'after'; stage: string; title: string; hint: string }

/** The fixed stages, in the order they happen; questions sit under them. Stages themselves cannot be moved or renamed. */
const GROUPS: Group[] = [
  { phase: 'before', stage: 'ready', title: 'Get ready', hint: 'Days before. A "no" goes to the coordinator.' },
  { phase: 'before', stage: 'eve', title: 'The night before', hint: 'A "no" goes to the coordinator, unless only the agent can fix it.' },
  ...(['setup', 'voting', 'closed', 'counting', 'announced', 'done'] as UnitStage[]).map((s): Group => ({ phase: 'day', stage: s, title: UNIT_STAGE_TITLES[s],
    hint: ({ setup: 'Opening card: all of these together, before the first voter', voting: 'Asked once the agent says voting has started',
      closed: 'Once voting has closed', counting: 'Once counting has started', announced: 'Once the result is announced', done: 'Before the agent leaves' } as Record<string, string>)[s] })),
  { phase: 'after', stage: 'sheet', title: 'Your result sheet', hint: 'After election day' },
  { phase: 'after', stage: 'stipend', title: 'Your stipend', hint: 'After election day' },
];
const BUILT_IN = new Set(DEFAULT_DAY_TEMPLATE.questions.map((q) => q.code));
const MAIN_STAGES: UnitStage[] = ['setup', 'voting', 'closed', 'counting', 'announced', 'done'];

/**
 * Rumfa Console: what agents are asked at each stage of election day, and what they can report. The stages are fixed
 * (each one switches the app's behaviour); questions under them and extra events are edited here, dragged into order,
 * saved as a draft and published. Phones pick up the published version; a template locks 24 hours before polls open.
 */
@Component({
  selector: 'page-day-questions',
  imports: [DatePipe, FormsModule, MatButtonModule, MatIconModule],
  template: `
  <div class="page">
    <div class="page-head">
      <p class="eyebrow">Shared by every client</p>
      <h1>Election day questions</h1>
      <span class="spacer"></span>
      <p class="lede">What agents are asked at each stage, what a "no" opens in the situation room, and what they can report.
        Stages are fixed; questions and events under them can be added, switched off and dragged into order.</p>
    </div>

    <div class="tabs">
      @for (x of list(); track x.key) {
        <button [class.on]="key() === x.key" (click)="pick(x.key)">{{ x.name }}<small>v{{ x.version }}@if (x.has_draft) { · draft }@if (x.frozenBy.length) { · locked }</small></button>
      }
    </div>

    @if (t(); as tp) {
      @if (cur(); as c) {
        <div class="bar">
          <span>@if (c.version) { Version {{ c.version }}, published {{ c.published_at | date: 'd MMM, HH:mm' }}@if (c.published_by) { by {{ c.published_by }} } } @else { Not published yet: phones use the built-in questions }
            @if (c.elections.length) { · used by {{ names(c) }} }</span>
          <span class="spacer"></span>
          @if (dirty()) { <span class="unsaved">Unsaved changes</span> }
          @if (api.canEdit) {
            <button mat-stroked-button (click)="save()" [disabled]="!dirty() || busy()">Save draft</button>
            @if (c.has_draft || dirty()) { <button mat-button (click)="discard()" [disabled]="busy()">Discard draft</button> }
            <button mat-flat-button (click)="publish()" [disabled]="busy() || !!c.frozenBy.length || (!c.has_draft && !dirty())"><mat-icon>publish</mat-icon> Publish</button>
          }
        </div>
        @if (c.frozenBy.length) { <div class="lock"><mat-icon>lock</mat-icon> Locked: {{ c.frozenBy.join(', ') }} opens within 24 hours. Every agent must have the same questions on the day.</div> }
        @if (errors().length) { <div class="errs">@for (e of errors(); track e) { <div>{{ e }}</div> }</div> }
      }

      <h2>Questions, by stage</h2>
      @for (g of groups; track g.stage) {
        <section class="grp" [class.dayg]="g.phase === 'day'">
          <div class="gh"><mat-icon class="lk">lock</mat-icon><b>{{ g.title }}</b><span class="ph">{{ g.phase === 'before' ? 'Before' : g.phase === 'day' ? 'Election day' : 'After' }}</span>
            <small>{{ g.hint }}</small><span class="spacer"></span>
            @if (api.canEdit) { <button mat-button (click)="addQuestion(g)"><mat-icon>add</mat-icon> Question</button> }</div>
          @for (q of questionsOf(g); track q.code; let i = $index) {
            <div class="qrow" [class.off]="q.off" [class.dragging]="drag() === q.code" [attr.draggable]="api.canEdit" (dragstart)="drag.set(q.code)" (dragend)="drag.set(null)"
              (dragover)="$event.preventDefault()" (drop)="dropOn(g, q.code)">
              <mat-icon class="grip">drag_indicator</mat-icon>
              <div class="qmain">
                <div class="qt"><b>{{ q.text }}</b>@if (q.off) { <span class="tag">off</span> }@if (!builtIn(q.code)) { <span class="tag new">added</span> }</div>
                <small>{{ q.yes ?? 'Yes' }} / {{ q.no ?? 'No' }}@if (q.problem) { · No opens: <b>{{ catLabel(q.problem) }}</b> ({{ q.raise === 'auto' ? 'at once' : 'agent is asked first' }}) }
                  @if (q.readiness) { · No goes to: <b>{{ readinessLabel(q.readiness) }}</b> }@if (q.options?.length) { · {{ q.options!.length }} items to tap }</small>
              </div>
              <button mat-icon-button (click)="move(g, q.code, -1)" [disabled]="i === 0 || !api.canEdit" aria-label="Move up"><mat-icon>arrow_upward</mat-icon></button>
              <button mat-icon-button (click)="move(g, q.code, 1)" [disabled]="i === questionsOf(g).length - 1 || !api.canEdit" aria-label="Move down"><mat-icon>arrow_downward</mat-icon></button>
              <button mat-icon-button (click)="open.set(open() === q.code ? null : q.code)" aria-label="Edit"><mat-icon>{{ open() === q.code ? 'expand_less' : 'edit' }}</mat-icon></button>
            </div>
            @if (open() === q.code) {
              <div class="edit">
                <label class="wide">Question <input [ngModel]="q.text" (ngModelChange)="setQ(q.code, { text: $event })" [disabled]="!api.canEdit" /></label>
                <label class="wide">Help line under it <input [ngModel]="q.hint ?? ''" (ngModelChange)="setQ(q.code, { hint: $event || undefined })" [disabled]="!api.canEdit" /></label>
                <label>Kind <select [ngModel]="q.kind" (ngModelChange)="setQ(q.code, { kind: $event })" [disabled]="!api.canEdit || builtIn(q.code)">
                  <option value="yesno">Two answers</option><option value="time">A time</option><option value="number">A number</option></select></label>
                @if (q.kind === 'yesno') {
                  <label>Good answer says <input [ngModel]="q.yes ?? ''" (ngModelChange)="setQ(q.code, { yes: $event || undefined })" [disabled]="!api.canEdit" placeholder="Yes" /></label>
                  <label>Problem answer says <input [ngModel]="q.no ?? ''" (ngModelChange)="setQ(q.code, { no: $event || undefined })" [disabled]="!api.canEdit" placeholder="No" /></label>
                }
                @if (g.phase === 'before') {
                  <label>A "no" goes to <select [ngModel]="q.readiness ?? ''" (ngModelChange)="setQ(q.code, { readiness: $event || undefined })" [disabled]="!api.canEdit">
                    <option value="">Nobody (noted only)</option><option value="coordinator">Their coordinator</option>
                    <option value="urgent">Coordinator and help desk, with a call</option><option value="self">Only the agent can fix it</option></select></label>
                  <label>Coordinator sees <input [ngModel]="q.problemTitle ?? ''" (ngModelChange)="setQ(q.code, { problemTitle: $event || undefined })" [disabled]="!api.canEdit" placeholder="e.g. No INEC agent tag" /></label>
                } @else {
                  <label>A "no" opens a case <select [ngModel]="q.problem ?? ''" (ngModelChange)="setQ(q.code, { problem: $event || undefined })" [disabled]="!api.canEdit">
                    <option value="">No case</option>@for (k of cats(); track k.code) { <option [value]="k.code">{{ k.label }} · {{ k.queue_kind }}</option> }</select></label>
                  @if (q.problem) {
                    <label>How <select [ngModel]="q.raise ?? 'offer'" (ngModelChange)="setQ(q.code, { raise: $event })" [disabled]="!api.canEdit">
                      <option value="auto">At once</option><option value="offer">Ask the agent first</option></select></label>
                  }
                }
                <label class="check"><input type="checkbox" [ngModel]="!q.off" (ngModelChange)="setQ(q.code, { off: !$event || undefined })" [disabled]="!api.canEdit" /> Asked</label>
                @if (!builtIn(q.code) && api.canEdit) { <button mat-button class="del" (click)="removeQ(q.code)"><mat-icon>delete</mat-icon> Remove</button> }
                <small class="code">Code {{ q.code }}@if (builtIn(q.code)) { · built in: it can be switched off, not removed }</small>
              </div>
            }
          } @empty { <p class="none">No questions here.</p> }
        </section>
      }

      <h2>Events agents can report</h2>
      <p class="lede">Built-in events move the unit between stages and cannot be removed; their order and wording can change. Added events open a case only.</p>
      <section class="grp">
        @for (code of tp.events.order; track code; let i = $index) {
          @if (eventDef(code); as e) {
            <div class="qrow" [class.dragging]="dragE() === code" [attr.draggable]="api.canEdit" (dragstart)="dragE.set(code)" (dragend)="dragE.set(null)"
              (dragover)="$event.preventDefault()" (drop)="dropEvent(code)">
              <mat-icon class="grip">drag_indicator</mat-icon>
              <div class="qmain">
                <input class="inline" [ngModel]="tp.events.labels[code] ?? e.label" (ngModelChange)="setLabel(code, $event, e.label)" [disabled]="!api.canEdit" />
                <small>From: {{ stageNames(e.from) }}@if (e.to) { · moves to {{ e.to === 'back' ? 'where it was before the stop' : stageName(e.to) }} }
                  @if (e.category || e.reasons) { · opens a case }@if (e.resolves) { · closes the stop's case with the agent's words }</small>
              </div>
              <button mat-icon-button (click)="moveEvent(code, -1)" [disabled]="i === 0 || !api.canEdit"><mat-icon>arrow_upward</mat-icon></button>
              <button mat-icon-button (click)="moveEvent(code, 1)" [disabled]="i === tp.events.order.length - 1 || !api.canEdit"><mat-icon>arrow_downward</mat-icon></button>
            </div>
          }
        }
      </section>
      <section class="grp">
        <div class="gh"><b>Added events</b><small>Shown under "If something happens" in the chosen stages</small><span class="spacer"></span>
          @if (api.canEdit) { <button mat-button (click)="addEvent()"><mat-icon>add</mat-icon> Event</button> }</div>
        @for (c of tp.custom; track c.code) {
          <div class="edit evedit" [class.off]="c.off">
            <label class="wide">Button says <input [ngModel]="c.label" (ngModelChange)="setC(c.code, { label: $event })" [disabled]="!api.canEdit" /></label>
            <label>Opens a case <select [ngModel]="c.category ?? ''" (ngModelChange)="setC(c.code, { category: $event || undefined })" [disabled]="!api.canEdit">
              <option value="">No case</option>@for (k of cats(); track k.code) { <option [value]="k.code">{{ k.label }} · {{ k.queue_kind }}</option> }</select></label>
            <label>Agent says what happened <select [ngModel]="c.note ?? ''" (ngModelChange)="setC(c.code, { note: $event || undefined })" [disabled]="!api.canEdit">
              <option value="">Not asked</option><option value="optional">If they can</option><option value="required">Required</option></select></label>
            <div class="stages">In stages:
              @for (s of mainStages; track s) { <button class="chip" [class.on]="c.stages.includes(s)" (click)="toggleStage(c, s)" [disabled]="!api.canEdit">{{ stageName(s) }}</button> }</div>
            <label class="check"><input type="checkbox" [ngModel]="!c.off" (ngModelChange)="setC(c.code, { off: !$event || undefined })" [disabled]="!api.canEdit" /> Shown</label>
            @if (api.canEdit) { <button mat-button class="del" (click)="removeC(c.code)"><mat-icon>delete</mat-icon> Remove</button> }
          </div>
        } @empty { <p class="none">None.</p> }
      </section>
    }
  </div>`,
  styles: `
    .tabs { display: flex; gap: 8px; margin: 8px 0 12px; flex-wrap: wrap; }
    .tabs button { display: flex; flex-direction: column; align-items: flex-start; padding: 8px 14px; border-radius: 12px; border: 1px solid #dfe3e8; background: #fff; font: inherit; font-weight: 700; cursor: pointer; }
    .tabs button small { font-weight: 500; color: #64748b; } .tabs button.on { border-color: #0f766e; box-shadow: 0 0 0 3px rgba(15,118,110,.12); }
    .bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 10px 12px; border-radius: 12px; background: #f8fafc; border: 1px solid #e2e8f0; font-size: 14px; color: #334155; }
    .spacer { flex: 1; } .unsaved { color: #b45309; font-weight: 700; }
    .lock { display: flex; align-items: center; gap: 8px; margin-top: 10px; padding: 10px 12px; border-radius: 12px; background: #fff7ed; color: #9a3412; font-weight: 600; }
    .errs { margin-top: 10px; padding: 10px 12px; border-radius: 12px; background: #fef2f2; color: #991b1b; font-size: 14px; }
    h2 { margin: 24px 0 8px; font-size: 18px; }
    .grp { background: #fff; border: 1px solid #e2e8f0; border-radius: 14px; padding: 6px 12px 10px; margin-bottom: 12px; }
    .grp.dayg { border-left: 4px solid #0f766e; }
    .gh { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 6px 0; } .gh b { font-size: 15px; } .gh small { color: #64748b; }
    .lk { font-size: 16px; width: 16px; height: 16px; color: #94a3b8; }
    .ph { font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: .05em; color: #0f766e; background: #e0f2f1; padding: 2px 6px; border-radius: 6px; }
    .qrow { display: flex; align-items: center; gap: 6px; padding: 6px 4px; border-top: 1px solid #f1f5f9; background: #fff; }
    .qrow.dragging { opacity: .4; } .qrow.off .qmain { opacity: .5; } .grip { color: #94a3b8; cursor: grab; }
    .qmain { flex: 1; min-width: 0; display: flex; flex-direction: column; } .qmain small { color: #64748b; font-size: 12.5px; }
    .qt { display: flex; gap: 6px; align-items: center; } .tag { font-size: 11px; font-weight: 700; padding: 1px 6px; border-radius: 6px; background: #f1f5f9; color: #475569; }
    .tag.new { background: #e0f2fe; color: #075985; }
    .inline { font: inherit; font-weight: 700; border: 1px solid transparent; border-radius: 8px; padding: 2px 6px; } .inline:hover, .inline:focus { border-color: #cbd5e1; }
    .edit { display: flex; flex-wrap: wrap; gap: 10px 14px; align-items: flex-end; padding: 10px 12px 12px 34px; background: #f8fafc; border-top: 1px solid #f1f5f9; }
    .edit label { display: flex; flex-direction: column; gap: 3px; font-size: 12.5px; font-weight: 600; color: #475569; min-width: 180px; }
    .edit label.wide { flex-basis: 100%; } .edit label.check { flex-direction: row; align-items: center; min-width: 0; }
    .edit input:not([type=checkbox]), .edit select { font: inherit; font-size: 14px; padding: 6px 8px; border: 1px solid #cbd5e1; border-radius: 8px; background: #fff; }
    .edit .code { flex-basis: 100%; color: #94a3b8; } .del { color: #b91c1c; }
    .evedit { padding-left: 12px; margin-top: 8px; border-radius: 10px; } .evedit.off { opacity: .6; }
    .stages { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; font-size: 12.5px; font-weight: 600; color: #475569; }
    .chip { padding: 4px 10px; border-radius: 999px; border: 1px solid #cbd5e1; background: #fff; font: inherit; font-size: 12.5px; cursor: pointer; }
    .chip.on { background: #0f766e; border-color: #0f766e; color: #fff; }
    .none { color: #94a3b8; font-size: 13px; margin: 6px 0; }
  `,
})
export class DayQuestionsPage {
  api = inject(Api);
  private ui = inject(Ui);
  groups = GROUPS;
  mainStages = MAIN_STAGES;
  list = signal<Tpl[]>([]);
  key = signal('general');
  cur = computed(() => this.list().find((x) => x.key === this.key()) ?? null);
  /** The template being edited (the draft, else the published one) */
  t = signal<DayTemplate | null>(null);
  private saved = signal<string>('');
  dirty = computed(() => !!this.t() && JSON.stringify(this.t()) !== this.saved());
  errors = computed(() => (this.t() ? checkDayTemplate(this.t()!) : []));
  private events = signal<DayEventDef[]>([]);
  cats = signal<Category[]>([]);
  open = signal<string | null>(null);
  drag = signal<string | null>(null);
  dragE = signal<string | null>(null);
  busy = signal(false);

  constructor() { void this.loadList().then(() => this.pick('general')); }
  private async loadList() {
    const r = await this.api.get<{ templates: Tpl[]; events: DayEventDef[]; categories: Category[] }>('/platform/day-templates');
    this.list.set(r.templates); this.events.set(r.events); this.cats.set(r.categories);
  }
  async pick(key: string) {
    if (this.dirty() && !(await this.ui.confirm('Leave without saving?', 'Your changes to this template are not saved.', 'Leave'))) return;
    this.key.set(key); this.open.set(null);
    const r = await this.api.get<{ draft: DayTemplate }>(`/platform/day-templates/${key}`);
    this.t.set(structuredClone(r.draft)); this.saved.set(JSON.stringify(r.draft));
  }

  // ---- questions ----
  builtIn(code: string) { return BUILT_IN.has(code); }
  questionsOf(g: Group) { return (this.t()?.questions ?? []).filter((q) => q.phase === g.phase && q.stage === g.stage); }
  private edit(fn: (t: DayTemplate) => void) { const t = structuredClone(this.t()!); fn(t); this.t.set(t); }
  setQ(code: string, patch: Partial<DayQuestion>) { this.edit((t) => { const q = t.questions.find((x) => x.code === code)!; Object.assign(q, patch); for (const k of Object.keys(patch)) if ((q as any)[k] === undefined) delete (q as any)[k]; }); }
  /** Within its stage: one place up or down (the order in the list is the order agents see) */
  move(g: Group, code: string, dir: -1 | 1) {
    const same = this.questionsOf(g); const i = same.findIndex((q) => q.code === code); const other = same[i + dir]; if (!other) return;
    this.edit((t) => { const a = t.questions.findIndex((q) => q.code === code), b = t.questions.findIndex((q) => q.code === other.code); [t.questions[a], t.questions[b]] = [t.questions[b], t.questions[a]]; });
  }
  dropOn(g: Group, target: string) {
    const code = this.drag(); this.drag.set(null);
    if (!code || code === target) return;
    const q = this.t()!.questions.find((x) => x.code === code)!;
    if (q.phase !== g.phase || q.stage !== g.stage) { this.ui.toast('Questions can be moved within their stage'); return; }
    this.edit((t) => { const from = t.questions.findIndex((x) => x.code === code); const [item] = t.questions.splice(from, 1); t.questions.splice(t.questions.findIndex((x) => x.code === target), 0, item); });
  }
  async addQuestion(g: Group) {
    const text = await this.ui.prompt(`New question: ${g.title}`, 'The question, as agents will read it');
    if (!text) return;
    const base = text.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 30) || 'question';
    let code = /^[a-z]/.test(base) ? base : `q_${base}`, n = 2;
    while (this.t()!.questions.some((q) => q.code === code) || this.events().some((e) => e.code === code)) code = `${base}_${n++}`;
    this.edit((t) => {
      const last = t.questions.map((q, i) => [q, i] as const).filter(([q]) => q.phase === g.phase && q.stage === g.stage).at(-1)?.[1] ?? t.questions.length - 1;
      t.questions.splice(last + 1, 0, { code, phase: g.phase, stage: g.stage, kind: 'yesno', text, ...(g.phase === 'before' ? { readiness: 'coordinator' as const } : {}) });
    });
    this.open.set(code);
  }
  async removeQ(code: string) {
    if (!(await this.ui.confirm('Remove this question?', 'Answers already given stay on record. Agents stop seeing it once this is published.', 'Remove'))) return;
    this.edit((t) => { t.questions = t.questions.filter((q) => q.code !== code); });
  }
  catLabel(code: string) { return this.cats().find((c) => c.code === code)?.label ?? code; }
  readinessLabel(r: string) { return ({ coordinator: 'their coordinator', urgent: 'coordinator and help desk', self: 'only the agent' } as Record<string, string>)[r] ?? r; }

  // ---- events ----
  eventDef(code: string) { return this.events().find((e) => e.code === code); }
  stageName(s: string) { return UNIT_STAGE_TITLES[s as UnitStage] ?? s; }
  stageNames(l: string[]) { return l.map((s) => this.stageName(s)).join(', '); }
  setLabel(code: string, v: string, original: string) { this.edit((t) => { if (!v.trim() || v === original) delete t.events.labels[code]; else t.events.labels[code] = v; }); }
  moveEvent(code: string, dir: -1 | 1) { this.edit((t) => { const i = t.events.order.indexOf(code), j = i + dir; if (j < 0 || j >= t.events.order.length) return; [t.events.order[i], t.events.order[j]] = [t.events.order[j], t.events.order[i]]; }); }
  dropEvent(target: string) {
    const code = this.dragE(); this.dragE.set(null);
    if (!code || code === target) return;
    this.edit((t) => { const o = t.events.order.filter((c) => c !== code); o.splice(o.indexOf(target), 0, code); t.events.order = o; });
  }
  setC(code: string, patch: Partial<DayCustomEvent>) { this.edit((t) => { const c = t.custom.find((x) => x.code === code)!; Object.assign(c, patch); for (const k of Object.keys(patch)) if ((c as any)[k] === undefined) delete (c as any)[k]; }); }
  toggleStage(c: DayCustomEvent, s: UnitStage) { this.setC(c.code, { stages: c.stages.includes(s) ? c.stages.filter((x) => x !== s) : [...c.stages, s] }); }
  async addEvent() {
    const label = await this.ui.prompt('New event', 'What the button says, e.g. "Agents sent out"');
    if (!label) return;
    const base = label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 30) || 'event';
    let code = /^[a-z]/.test(base) ? base : `e_${base}`, n = 2;
    while (this.t()!.custom.some((c) => c.code === code) || this.events().some((e) => e.code === code) || this.t()!.questions.some((q) => q.code === code)) code = `${base}_${n++}`;
    this.edit((t) => t.custom.push({ code, label, stages: ['voting'] }));
  }
  async removeC(code: string) {
    if (!(await this.ui.confirm('Remove this event?', 'Reports already made stay on record.', 'Remove'))) return;
    this.edit((t) => { t.custom = t.custom.filter((c) => c.code !== code); });
  }

  // ---- saving ----
  names(c: Tpl) { return c.elections.map((e) => e.name).join(', '); }
  async save() {
    if (this.errors().length) { this.ui.error(this.errors()[0]); return; }
    this.busy.set(true);
    const ok = await this.ui.run(() => this.api.put(`/platform/day-templates/${this.key()}/draft`, { template: this.t() }), 'Draft saved');
    if (ok) { this.saved.set(JSON.stringify(this.t())); await this.loadList(); }
    this.busy.set(false);
  }
  async discard() {
    if (!(await this.ui.confirm('Discard the draft?', 'The template goes back to the published version.', 'Discard'))) return;
    this.busy.set(true);
    await this.ui.run(() => this.api.post(`/platform/day-templates/${this.key()}/discard`));
    this.saved.set(''); await this.loadList(); this.t.set(null); await this.pick(this.key());
    this.busy.set(false);
  }
  async publish() {
    if (this.dirty()) { await this.save(); if (this.dirty()) return; }
    const c = this.cur()!;
    if (!(await this.ui.confirm(`Publish ${c.name}?`, `Agents' phones pick it up the next time they open the app with signal${c.elections.length ? ` (${this.names(c)})` : ''}. It locks 24 hours before polls open.`, 'Publish'))) return;
    this.busy.set(true);
    const r = await this.ui.run(() => this.api.post<{ version: number }>(`/platform/day-templates/${this.key()}/publish`));
    if (r) { this.ui.toast(`Published version ${r.version}`); await this.loadList(); await this.pick(this.key()); }
    this.busy.set(false);
  }
}
