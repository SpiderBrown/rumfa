import { Component, OnDestroy, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatMenuModule } from '@angular/material/menu';
import { MatTooltipModule } from '@angular/material/tooltip';
import { Api } from '../../core/api';
import { Calls } from '../../core/calls';
import { AgoPipe, Ui, label } from '../../core/ui';
import { MediaItem, MediaThumb, mediaType } from '../../core/media';
import { TASK_TYPES, TASK_TYPE_ORDER, defaultTaskType } from '../../core/tasks';

interface Person { id: string; full_name: string; role: string; level: string; area_code: string; deputy_of?: string | null }
interface Contact { id: string; agency: string; title: string; status: string; area_code: string }

/** One line of a case's activity, shown between the messages of its chat (room only: agents never see it) */
export interface CaseActivity { at: string; key: string; icon: string; text: string; body?: string | null; note?: boolean; alert?: boolean }

const SEV: Record<string, string> = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low' };
const STATUS: Record<string, string> = { queued: 'Waiting', assigned: 'Given, not taken yet', in_progress: 'In progress', escalated: 'Escalated',
  resolved: 'Resolved', closed: 'Closed', merged: 'Merged' };
const EVENT_ICON: Record<string, string> = { assigned: 'assignment_ind', acknowledged: 'pan_tool', note: 'edit_note', resolved: 'task_alt', closed: 'lock',
  reopened: 'lock_open', escalated: 'trending_up', moved: 'trending_up', overdue: 'timer_off', severity_changed: 'priority_high', task_sent: 'assignment',
  call: 'call', live_view: 'videocam', suggestion: 'link', merged: 'call_merge' };
const HIDDEN_EVENTS = ['report_merged', 'created'];

/**
 * A case's chat in Messages, with the case around it: what and where, how serious, who is on it, and the actions
 * the room uses most (take it or resolve it, call the reporter, ask for live video), the rarer ones under "⋯".
 * Its activity (reports, checks, what the room did, room notes) is offered to the thread to show between the
 * messages. Everything comes from the room's own case view: the field never sees it.
 */
@Component({
  selector: 'app-case-strip',
  imports: [RouterLink, MatButtonModule, MatIconModule, MatMenuModule, MatTooltipModule, AgoPipe, MediaThumb],
  template: `
  @if (c(); as c) {
    <section class="strip" [class.compact]="compact()" aria-label="The case">
      @if (compact()) {
        <!-- a phone: one line (back, severity, what), a tap opens the rest -->
        <div class="line">
          <button mat-icon-button class="back" (click)="back.emit()" aria-label="Back to the list"><mat-icon>arrow_back</mat-icon></button>
          <button type="button" class="lhit r-focus" (click)="expanded.set(!expanded())" [attr.aria-expanded]="expanded()" aria-label="Show the case">
            <span class="r-pill" [class]="'r-pill ' + c.severity">{{ sevName(c.severity) }}</span>
            <span class="ltitle">{{ c.what ?? c.title }}@if (c.where?.level === 'pu') { · {{ c.where.name }} }</span>
            <mat-icon class="chev" aria-hidden="true">{{ expanded() ? 'expand_less' : 'expand_more' }}</mat-icon>
          </button>
        </div>
      }
      @if (!compact() || expanded()) {
      <div class="sum">
        @if (photo().length) { <app-media-thumb class="ph" [items]="photo()" [size]="54" [height]="54" /> }
        <div class="grow">
          <div class="row1">
            <span class="r-pill" [class]="'r-pill ' + c.severity">{{ sevName(c.severity) }}</span>
            <span class="st" [class]="'st ' + c.status">{{ statusName(c.status) }}</span>
            @if (c.queue_name) { <span class="muted">· {{ c.queue_name }}</span> }
          </div>
          <div class="what"><b>{{ c.what ?? c.title }}</b>@if (c.where?.level === 'pu') { <span> at {{ c.where.name }}</span> }</div>
          <div class="muted sm">
            {{ c.report_count }} {{ c.report_count === 1 ? 'report' : 'reports' }} · opened {{ c.created_at | ago }} ·
            @if (c.assigned_to) { {{ c.assigned_to === me() ? 'you are on it' : staffName(c.assigned_to) + ' is on it' }} } @else { nobody on it yet }
          </div>
        </div>
      </div>

      <div class="acts">
        <!-- the one status step that fits now -->
        @if (c.status === 'assigned' && c.assigned_to === me()) { <button mat-flat-button (click)="act('acknowledge', {}, 'Acknowledged')"><mat-icon>check</mat-icon> Acknowledge</button> }
        @else if (['queued','escalated'].includes(c.status) || (c.status === 'assigned' && c.assigned_to !== me())) { <button mat-flat-button (click)="takeOver()"><mat-icon>pan_tool</mat-icon> Take it</button> }
        @else if (['in_progress'].includes(c.status)) { <button mat-flat-button class="ok" (click)="resolve()"><mat-icon>task_alt</mat-icon> Resolve</button> }
        @else if (c.status === 'resolved' && api.isSupervisor()) { <button mat-flat-button (click)="act('close', {}, 'Case closed')"><mat-icon>lock</mat-icon> Confirm close</button> }
        @else if (['resolved','closed'].includes(c.status)) { <button mat-stroked-button (click)="reopen()"><mat-icon>lock_open</mat-icon> Reopen</button> }
        @if (reporter(); as r) {
          <button mat-stroked-button (click)="call(r)" [matTooltip]="'Call ' + r.full_name"><mat-icon>call</mat-icon> Call {{ first(r.full_name) }}</button>
          @if ((r.role === 'agent' || r.role === 'volunteer') && api.addons().liveVideo && open(c)) {
            <button mat-stroked-button (click)="liveView(r)" matTooltip="Ask them to show you live from their phone"><mat-icon>videocam</mat-icon> Live video</button>
          }
        }
        <span class="grow"></span>
        <a mat-icon-button [routerLink]="['/room/case', c.id]" matTooltip="Open the full case" aria-label="Open the full case"><mat-icon>open_in_new</mat-icon></a>
        <button mat-icon-button class="toggle" [class.on]="showActivity()" (click)="toggleActivity()"
          [matTooltip]="showActivity() ? 'Hide case activity in the chat' : 'Show case activity in the chat'" [attr.aria-pressed]="showActivity()" aria-label="Case activity in the chat">
          <mat-icon>{{ showActivity() ? 'history' : 'history_toggle_off' }}</mat-icon></button>
        @if (open(c) || contacts().length) { <button mat-icon-button [matMenuTriggerFor]="more" aria-label="More case actions" matTooltip="More"><mat-icon>more_horiz</mat-icon></button> }
        <mat-menu #more="matMenu">
          @if (open(c)) {
            @if (reporter(); as r) { <button mat-menu-item (click)="askMore(r)"><mat-icon>add_a_photo</mat-icon> Ask {{ first(r.full_name) }} for more</button> }
            @if (nearest().length) { <button mat-menu-item [matMenuTriggerFor]="sendTo"><mat-icon>person_pin_circle</mat-icon> Send someone</button> }
            @if (!c.at_top) { <button mat-menu-item (click)="escalate()"><mat-icon>trending_up</mat-icon> Escalate</button> }
            @if (['assigned','escalated'].includes(c.status) && c.assigned_to === me()) {
              <button mat-menu-item (click)="resolve()"><mat-icon>task_alt</mat-icon> Resolve</button> }
            @if (api.isSupervisor()) { <button mat-menu-item [matMenuTriggerFor]="sev"><mat-icon>priority_high</mat-icon> Change severity</button> }
          }
          @for (k of contacts().slice(0, 2); track k.id) {
            <button mat-menu-item (click)="callContact(k)"><mat-icon>shield</mat-icon> Call {{ k.agency }} {{ k.title }}</button>
          }
        </mat-menu>
        <mat-menu #sendTo="matMenu">
          @for (p of nearest(); track p.id) { <button mat-menu-item (click)="task(p)">{{ p.full_name }} · {{ coordWord(p) }}</button> }
        </mat-menu>
        <mat-menu #sev="matMenu">
          @for (s of sevs; track s) { <button mat-menu-item [disabled]="s === c.severity" (click)="changeSeverity(s)">{{ sevName(s) }}</button> }
        </mat-menu>
      </div>
      }
    </section>
  }`,
  styles: `
    :host { display: block; }
    .strip { border-bottom: 1px solid var(--r-line); background: #fff; padding: 10px 18px 8px; }
    .sum { display: flex; gap: 12px; align-items: flex-start; }
    .ph { flex: none; border-radius: 8px; overflow: hidden; }
    .grow { flex: 1; min-width: 0; }
    .row1 { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12.5px; }
    .st { font-weight: 700; font-size: 12px; color: var(--r-ink-2); }
    .st.queued, .st.escalated { color: #b42318; } .st.in_progress { color: #1f6f43; } .st.resolved, .st.closed, .st.merged { color: var(--r-muted); }
    .what { margin-top: 3px; font-size: 15px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .muted { color: var(--r-muted); } .sm { font-size: 12.5px; margin-top: 2px; }
    .acts { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
    .acts button[mat-flat-button], .acts button[mat-stroked-button] { height: 32px; font-size: 13px; padding: 0 12px; }
    .acts .ok { background: #1f6f43; color: #fff; }
    .toggle { color: var(--r-muted); } .toggle.on { color: var(--r-accent); }
    .strip.compact { padding: 4px 8px 6px 4px; }
    .line { display: flex; align-items: center; gap: 2px; }
    .lhit { flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px; border: 0; background: none; padding: 6px 4px; font: inherit; cursor: pointer; text-align: left; color: var(--r-ink); border-radius: 8px; }
    .ltitle { flex: 1; min-width: 0; font-weight: 700; font-size: 14.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .chev { flex: none; color: var(--r-muted); }
    .strip.compact .sum { padding: 4px 8px 0 12px; } .strip.compact .row1 .r-pill, .strip.compact .what { display: none; } .strip.compact .acts { padding: 0 4px 0 12px; }
  `,
})
export class CaseStrip implements OnDestroy {
  caseId = input.required<string>();
  /** A phone: one line until tapped open, with a back arrow */
  compact = input(false);
  back = output<void>();
  expanded = signal(false);
  api = inject(Api);
  private ui = inject(Ui);
  private callsSvc = inject(Calls);
  readonly sevs = ['critical', 'high', 'medium', 'low'];
  me = computed(() => this.api.me()?.id);

  c = signal<any | null>(null);
  private incidents = signal<any[]>([]);
  private alerts = signal<any[]>([]);
  private events = signal<any[]>([]);
  private people = signal<Person[]>([]);
  contacts = signal<Contact[]>([]);
  private staff = signal<any[]>([]);
  private categories = computed(() => Object.fromEntries(this.api.categories().map((x) => [x.code, x.label])) as Record<string, string>);

  /** Show the case's activity between the messages (kept for next time) */
  showActivity = signal(readShow());
  toggleActivity() { this.showActivity.update((v) => !v); try { localStorage.setItem('rumfa.case-activity', this.showActivity() ? '1' : '0'); } catch { /* private mode */ } }

  reporter = computed(() => [...this.incidents()].sort((a, b) => a.reported_at.localeCompare(b.reported_at)).map((i) => i.volunteer).find((v) => v?.id) as Person | undefined);
  nearest = computed(() => this.people().filter((p) => p.role === 'coordinator' && !p.deputy_of).sort((a, b) => b.area_code.length - a.area_code.length).slice(0, 3));
  /** The latest photo or video sent with a report */
  photo = computed<MediaItem[]>(() => {
    const i = [...this.incidents()].filter((x) => x.media_paths?.length).sort((a, b) => b.reported_at.localeCompare(a.reported_at))[0];
    if (!i) return [];
    const n = i.media_paths.length - 1;
    return [{ ref: { kind: 'incident', id: i.id, index: n }, type: mediaType(i.media_paths[n]), caption: `${i.volunteer?.full_name ?? 'Agent'} · ${this.catLabel(i.category)}` }];
  });

  /** The case's story for the thread: reports (a run of them folded into one line), checks, what the room did, notes */
  activity = computed<CaseActivity[]>(() => {
    const out: CaseActivity[] = [];
    const reports = [...this.incidents()].sort((a, b) => a.reported_at.localeCompare(b.reported_at));
    reports.forEach((i, n) => {
      const who = i.volunteer?.full_name ?? (i.source !== 'app' ? label(i.source) : 'Agent');
      const what = `${this.catLabel(i.category).toLowerCase()}${i.is_sos ? ' (SOS)' : ''}`;
      out.push({ at: i.reported_at, key: 'i' + i.id, icon: n === 0 ? 'flag' : 'add_comment', text: n === 0 ? `${who} reported ${what}` : `${who} also reported it`, body: i.description });
    });
    for (const a of this.alerts()) out.push({ at: a.created_at, key: 'a' + a.id, icon: 'rule', alert: true, text: `Automatic check: ${this.catLabel(a.rule).toLowerCase()}` });
    for (const e of this.events()) {
      if (HIDDEN_EVENTS.includes(e.kind)) continue;
      const who = e.actor_id ? (e.actor_id === this.me() ? 'You' : this.staffName(e.actor_id)) : 'Rumfa';
      out.push({ at: e.at, key: 'e' + (e.id ?? e.at + e.kind), icon: EVENT_ICON[e.kind] ?? 'history', note: e.kind === 'note',
        text: e.kind === 'note' ? `${who} · room note` : `${who} ${this.eventWords(e)}`, body: e.body });
    }
    out.sort((a, b) => a.at.localeCompare(b.at));
    // a run of "also reported it" lines becomes one: "4 more reports"
    const folded: CaseActivity[] = [];
    for (const x of out) {
      const prev = folded.at(-1);
      if (prev && x.icon === 'add_comment' && prev.icon === 'add_comment') {
        const n = (prev as any).n ?? 1;
        Object.assign(prev, { n: n + 1, text: `${n + 1} more reports`, body: null, at: x.at });
      } else folded.push({ ...x });
    }
    return folded;
  });

  constructor() {
    void this.api.get<any[]>('/people/room-staff').then((s) => this.staff.set(s)).catch(() => undefined);
    effect(() => { const id = this.caseId(); untracked(() => { this.c.set(null); this.expanded.set(false); void this.load(id); this.subscribe(id); }); });
  }
  ngOnDestroy() { this.stop(); }

  private stop: () => void = () => undefined;
  private subscribe(id: string) {
    this.stop();
    let pending: ReturnType<typeof setTimeout> | null = null;
    const reload = () => { pending ??= setTimeout(() => { pending = null; void this.load(id); }, 300); };
    const unCase = this.api.follow({ case: id });
    const unLive = this.api.onChange((ch: any) => {
      if ((ch.t === 'cases' && ch.id === id) || (ch.t !== 'cases' && ch.case_id === id)) reload();
    }, ['cases', 'case_events', 'incidents', 'alerts']);
    this.stop = () => { unCase(); unLive(); if (pending) clearTimeout(pending); };
  }

  async load(id: string) {
    const d = await this.api.get<any>(`/cases/${id}`).catch(() => null);
    if (!d || this.caseId() !== id) return;
    this.c.set(d.case); this.incidents.set(d.incidents ?? []); this.alerts.set(d.alerts ?? []); this.events.set(d.events ?? []);
    this.people.set(d.people ?? []);
    const rank: Record<string, number> = { verified: 0, call_tested: 1, stale: 2, pending: 3 };
    this.contacts.set(((d.contacts ?? []) as Contact[]).filter((k) => k.status !== 'draft')
      .sort((a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9) || b.area_code.length - a.area_code.length));
  }

  /** A note for the room only (from the chat's composer) */
  async addNote(text: string) {
    try { await this.api.post(`/cases/${this.caseId()}/notes`, { text }); } catch (e) { this.ui.error(e); return false; }
    await this.load(this.caseId());
    return true;
  }

  open(c: any) { return !['resolved', 'closed', 'merged'].includes(c.status); }
  sevName(s: string) { return SEV[s] ?? label(s); }
  statusName(s: string) { return STATUS[s] ?? label(s); }
  first(n: string) { return n.split(' ')[0]; }
  catLabel(code: string) { return this.categories()[code] ?? label(code); }
  staffName(id: string) { return this.staff().find((s) => s.id === id)?.full_name ?? this.people().find((p) => p.id === id)?.full_name ?? 'Someone'; }
  coordWord(p: Person) { return `${({ ward: 'ward', lga: 'LGA', state: 'state' } as Record<string, string>)[p.level] ?? ''} coordinator`; }
  eventWords(e: any) {
    const to = e.data?.to ? (e.data.to === this.me() ? 'you' : this.staffName(e.data.to)) : null;
    return ({ assigned: to ? `assigned it to ${to}` : 'assigned it', acknowledged: 'took the case', resolved: 'resolved it', closed: 'closed it',
      reopened: 'reopened it', escalated: 'escalated it', moved: 'moved it up', overdue: 'ran out of time', severity_changed: 'changed the severity',
      task_sent: 'sent a task', call: 'called', live_view: 'asked for live video', suggestion: 'found a possibly related case', merged: 'merged a case into this one' } as Record<string, string>)[e.kind]
      ?? label(e.kind).toLowerCase();
  }

  private async act(action: string, body: Record<string, unknown>, ok: string) {
    await this.ui.run(() => this.api.post(`/cases/${this.caseId()}/${action}`, body), ok);
    await this.load(this.caseId());
  }
  async takeOver() {
    if (this.api.isSupervisor()) { await this.act('reassign', { to: this.me() }, 'Assigned to you'); return; }
    const c = this.c()!;
    const r = await this.ui.run(() => this.api.post<{ caseId: string | null }>('/cases/next', { queueId: c.queue_id ?? undefined }));
    if (r?.caseId && r.caseId !== c.id) this.ui.toast('You were given the next case in the queue instead; it has higher priority.');
    await this.load(this.caseId());
  }
  async resolve() { const b = await this.ui.prompt('Resolve case', 'What was done', { multiline: true, okLabel: 'Resolve' }); if (b) await this.act('resolve', { text: b }, 'Resolved'); }
  async reopen() { const b = await this.ui.prompt('Reopen case', 'Reason'); if (b) await this.act('reopen', { text: b }, 'Reopened'); }
  async escalate() {
    const to = this.c()?.top_room ?? 'the next level up';
    const b = await this.ui.prompt(`Escalate to ${to}`, 'Reason', { okLabel: 'Escalate' });
    if (b) await this.act('escalate', { text: b }, `Escalated to ${to}`);
  }
  async changeSeverity(s: string) { const b = await this.ui.prompt(`Change severity to ${this.sevName(s)}`, 'Reason'); if (b) await this.act('severity', { severity: s, reason: b }, 'Severity changed'); }
  async askMore(p: Person) {
    const b = await this.ui.prompt(`Ask ${p.full_name} for more`, 'Message (app and SMS)', { multiline: true, okLabel: 'Send',
      value: 'Please send more photos or a short video of this from the app, if it is safe to do so.' });
    if (b) await this.ui.run(() => this.api.post(`/cases/${this.caseId()}/tasks`, { to: p.id, text: b, type: 'simple' }), `Asked ${this.first(p.full_name)}`);
  }
  async task(p: Person) {
    const suggested = defaultTaskType(this.c()?.category ?? '');
    const order = [suggested, ...TASK_TYPE_ORDER.filter((x) => x !== suggested)];
    const type = await this.ui.choose(`Task for ${p.full_name}`, 'What kind of task?',
      order.map((v) => ({ value: v, label: TASK_TYPES[v].label + (v === suggested ? ' (suggested)' : ''), hint: TASK_TYPES[v].hint })));
    if (!type) return;
    const b = await this.ui.prompt(`${TASK_TYPES[type].label}: ${p.full_name}`, 'What should they do?', { multiline: true, okLabel: 'Send' });
    if (b) await this.act('tasks', { to: p.id, text: b, type }, 'Task sent by app and SMS');
  }
  async liveView(p: Person) {
    const r = await this.ui.run(() => this.api.post<{ requestId: string }>(`/cases/${this.caseId()}/live-view`, { agentId: p.id }), `Live video requested from ${p.full_name}`);
    if (r) this.ui.toast('Open the full case to watch when they go live.');
  }
  call(p: Person) { void this.callsSvc.call('volunteer', p.id, p.full_name, this.caseId()); }
  callContact(k: Contact) { void this.callsSvc.call('contact', k.id, `${k.agency} ${k.title}`, this.caseId()); }
}

function readShow() { try { return localStorage.getItem('rumfa.case-activity') !== '0'; } catch { return true; } }
