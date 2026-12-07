import { Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatMenuModule } from '@angular/material/menu';
import { MatTooltipModule } from '@angular/material/tooltip';
import { normaliseNgPhone } from '@rumfa/shared';
import { Api } from '../core/api';
import { Calls } from '../core/calls';
import { AgoPipe, Ui, label } from '../core/ui';

interface Contact {
  id: string; tenant_id: string | null; agency: string; title: string; person_name: string | null; phone: string | null; level: string; area_code: string;
  status: string; source_type: string; source_url: string | null; address: string | null; added_by: string | null;
  last_call_ok_at: string | null; last_call_failed_at: string | null; where: { name: string; parents: string[] } | null;
}
type State = 'all' | 'todo' | 'verified';

const STATUS: Record<string, { text: string; cls: string; hint: string }> = {
  verified: { text: 'Verified', cls: 'ok', hint: 'Answered a test call and approved' },
  call_tested: { text: 'Answered, needs approval', cls: 'wait', hint: 'A second person approves it' },
  pending: { text: 'Not called yet', cls: 'wait', hint: 'Make a test call' },
  stale: { text: 'Check again', cls: 'wait', hint: 'Not reached for a while' },
  draft: { text: 'Draft', cls: 'off', hint: '' }, rejected: { text: 'Rejected', cls: 'off', hint: '' },
};

/**
 * Authority contacts: police, INEC, security and emergency numbers for your areas, each test-called and approved.
 * Official ones are kept by Rumfa for every organisation; coordinators and the room add local ones.
 * Call from here; from a case, the call is logged on the case.
 */
@Component({
  selector: 'app-contacts',
  imports: [FormsModule, MatButtonModule, MatIconModule, MatMenuModule, MatTooltipModule, AgoPipe],
  template: `
  <div class="page">
    <header class="head">
      <div>
        <p class="eyebrow">Official ones kept by Rumfa · local ones added by your team</p>
        <h1>Authority contacts</h1>
        <p class="lede">Police, INEC, security and emergency numbers for your areas. Each is test-called before it's trusted. Call from a case to log the call on it.</p>
      </div>
      @if (canAdd()) { <button mat-flat-button (click)="adding() ? adding.set(false) : startAdd(area())"><mat-icon>add</mat-icon> Add contact</button> }
    </header>

    @if (adding()) {
      <section class="r-card panel" aria-label="Add a contact">
        <div class="p-head"><h2>Add a contact @if (placeLabel()) { <span class="muted">for {{ placeLabel() }}</span> }</h2><button mat-icon-button (click)="adding.set(false)" aria-label="Close"><mat-icon>close</mat-icon></button></div>
        <div class="form">
          <!-- Where: by name (the INEC code is kept underneath); whole state, whole LGA, or one ward -->
          <label><span>State</span>
            <select [ngModel]="pk().state" (ngModelChange)="setPk('state', $event)" [disabled]="rootLen() >= 2">
              @if (rootLen() < 2) { <option value="">Choose a state</option> }
              @for (o of stateOpts(); track o.code) { <option [value]="o.code">{{ o.name }}</option> }
            </select></label>
          <label><span>LGA</span>
            <select [ngModel]="pk().lga" (ngModelChange)="setPk('lga', $event)" [disabled]="!pk().state || rootLen() >= 5">
              @if (rootLen() < 5) { <option value="">The whole state</option> }
              @for (o of lgaOpts(); track o.code) { <option [value]="o.code">{{ o.name }}</option> }
            </select></label>
          <label><span>Ward</span>
            <select [ngModel]="pk().ward" (ngModelChange)="setPk('ward', $event)" [disabled]="!pk().lga || rootLen() >= 8">
              @if (rootLen() < 8) { <option value="">The whole LGA</option> }
              @for (o of wardOpts(); track o.code) { <option [value]="o.code">{{ o.name }}</option> }
            </select></label>
          <label><span>Agency</span><select [ngModel]="n.agency" (ngModelChange)="setAgency($event)">@for (a of agencies; track a) { <option [value]="a">{{ a }}</option> }</select></label>
          <label><span>Office or title</span><input [(ngModel)]="n.title" (ngModelChange)="titleAuto = false" [placeholder]="titleFor(n.agency, placeLevel()) || 'Office or title'" /></label>
          <label><span>Name (optional)</span><input [(ngModel)]="n.person" placeholder="e.g. CSP Musa Ibrahim" /></label>
          <label><span>Phone</span><input [(ngModel)]="n.phone" type="tel" placeholder="0803 000 0000" #ph /></label>
        </div>
        <div class="p-foot"><span class="muted sm">After saving, make a test call. Someone else approves it before it shows as verified.</span>
          <button mat-flat-button (click)="add()">Save</button></div>
      </section>
    }

    <!-- Where: drill down from your area (state → LGA → ward); the list and the coverage follow it -->
    <div class="where">
      <nav class="crumbs" aria-label="Area">
        @for (a of path(); track a.code; let last = $last) {
          @if (!last) { <button class="crumb r-focus" (click)="goTo(a.code)">{{ a.name }}</button><mat-icon aria-hidden="true">chevron_right</mat-icon> }
          @else { <b>{{ a.name }}</b> }
        }
      </nav>
      <div class="r-seg" role="tablist" aria-label="View">
        <button role="tab" [class.on]="view() === 'list'" (click)="setView('list')"><mat-icon class="i">view_list</mat-icon>List</button>
        <button role="tab" [class.on]="view() === 'places'" (click)="setView('places')"><mat-icon class="i">grid_on</mat-icon>By place</button>
      </div>
    </div>

    @if (view() === 'places') {
      <!-- Coverage: each place under this one, and how many contacts each key agency has there; gaps in red -->
      <section class="r-card tbl" aria-label="Contacts by place">
        @if (cov(); as c) {
          <p class="here muted sm">For {{ path().at(-1)?.name }} itself:
            @for (g of groups; track g.id) {
              @if (!sumOf(c.here, g) && canAdd() && area() !== 'NG') {
                <button type="button" class="pill none addpill r-focus" (click)="startAdd(area(), g.agencies[0])" [matTooltip]="'Add ' + g.agencies[0] + ' for ' + path().at(-1)?.name">{{ g.label }} 0 <mat-icon>add</mat-icon></button>
              } @else { <span class="pill" [class.none]="!sumOf(c.here, g)">{{ g.label }} {{ sumOf(c.here, g) }}</span> }
            }</p>
          @if (c.children.length) {
            <table>
              <thead><tr><th>{{ childName(c.childLevel) }}</th>@for (g of groups; track g.id) { <th class="r">{{ g.label }}</th> }<th class="r">All</th><th></th></tr></thead>
              <tbody>
                @for (k of c.children; track k.code) {
                  <tr class="click" (click)="drill(k.code, k.name)">
                    <td><b>{{ k.name }}</b> <span class="muted xs">{{ k.code }}</span></td>
                    @for (g of groups; track g.id) {
                      <td class="r">@if (sumOf(k.by_agency, g)) { <span class="n">{{ sumOf(k.by_agency, g) }}</span> }
                        @else if (canAdd()) { <button type="button" class="addgap r-focus" (click)="$event.stopPropagation(); startAdd(k.code, g.agencies[0], k.name)"
                          [attr.aria-label]="'Add ' + g.agencies[0] + ' for ' + k.name" [matTooltip]="'Add ' + g.agencies[0] + ' for ' + k.name"><mat-icon>add</mat-icon>Add</button> }
                        @else { <span class="n none">None</span> }</td>
                    }
                    <td class="r"><b>{{ k.total }}</b></td>
                    <td class="r"><mat-icon class="go" aria-hidden="true">chevron_right</mat-icon></td>
                  </tr>
                }
              </tbody>
            </table>
            <p class="foot muted xs">{{ gaps() }} · Counts include contacts for the place and the places inside it. Click a place to go down a level.</p>
          } @else { <p class="empty muted">No smaller places under this one.</p> }
        } @else { <p class="empty muted">Loading…</p> }
      </section>
    } @else {
    <div class="tools">
      <div class="chips" role="tablist" aria-label="Agency">
        @for (a of agencyTabs(); track a.name) {
          <button role="tab" class="chip r-focus" [class.on]="agency() === a.name" (click)="agency.set(a.name)">{{ a.name === '' ? 'All' : a.name }} <b>{{ a.count }}</b></button>
        }
      </div>
      <div class="right">
        <div class="r-seg" role="tablist" aria-label="Whose contacts">
          @for (o of sources; track o.id) {
            <button role="tab" [class.on]="source() === o.id" (click)="source.set(o.id)" [matTooltip]="o.hint">{{ o.label }} <b class="sn">{{ sourceCount()[o.id] }}</b></button>
          }
        </div>
        <div class="r-seg" role="tablist" aria-label="State">
          @for (s of states; track s.id) {
            <button role="tab" [class.on]="state() === s.id" (click)="setState(s.id)">{{ s.label }}</button>
          }
        </div>
        <label class="search"><mat-icon aria-hidden="true">search</mat-icon><input placeholder="Place, office or name" aria-label="Search contacts" [ngModel]="q()" (ngModelChange)="q.set($event)" /></label>
      </div>
    </div>

    <section class="r-card tbl" aria-label="Contacts">
      @if (picked().size) {
        <!-- Contacts ticked: delete them together -->
        <div class="bulk" role="status">
          <b>{{ picked().size }} selected</b>
          <button mat-button (click)="pickAll(false)">Clear</button>
          <span class="grow"></span>
          <button mat-flat-button class="danger" (click)="removePicked()" [disabled]="deleting()"><mat-icon>delete</mat-icon> Delete {{ picked().size }}</button>
        </div>
      }
      <table>
        <thead><tr>
          <th class="ck">@if (deletable().length) {
            <input type="checkbox" [checked]="allPicked()" [indeterminate]="picked().size > 0 && !allPicked()" (change)="pickAll($any($event.target).checked)"
              [attr.aria-label]="'Select all ' + deletable().length + ' contacts you can delete'" [title]="'Select all you can delete (' + deletable().length + ')'" /> }</th>
          <th>Name</th><th>Office</th><th>Area</th><th>Phone</th><th>State</th><th>Source</th><th>Last checked</th><th class="r"><span class="visually-hidden">Actions</span></th></tr></thead>
        <tbody>
          @for (k of rows(); track k.id) {
            <tr [class.picked]="picked().has(k.id)">
              <td class="ck">@if (canDelete(k)) { <input type="checkbox" [checked]="picked().has(k.id)" (change)="pick(k.id, $any($event.target).checked)" [attr.aria-label]="'Select ' + (k.person_name || k.title)" /> }</td>
              <td><b>{{ k.person_name || k.title }}</b></td>
              <td [matTooltip]="k.address ?? ''">{{ k.person_name ? k.title + ' · ' : '' }}{{ k.agency }}@if (k.address) { <mat-icon class="addr" aria-hidden="true">location_on</mat-icon> }</td>
              <td>{{ k.where?.name ?? k.area_code }}<div class="muted xs">{{ label(k.level) }}{{ k.where?.parents?.length ? ' · ' + k.where!.parents[0] : '' }}</div></td>
              <td class="mono">{{ masked(k.phone) }}</td>
              <td><span class="st" [class]="'st ' + st(k).cls" [matTooltip]="st(k).hint">{{ st(k).text }}</span></td>
              <td><span class="src" [class]="'src ' + k.source_type" [matTooltip]="k.tenant_id ? '' : 'Added by Rumfa for every organisation'">{{ k.tenant_id ? label(k.source_type) : 'Official (Rumfa)' }}</span>
                @if (k.source_url) { <a [href]="k.source_url" target="_blank" rel="noopener" class="xs">source</a> }</td>
              <td class="muted">@if (k.last_call_ok_at) { {{ k.last_call_ok_at | ago }} } @else if (k.last_call_failed_at) { <span class="bad">failed {{ k.last_call_failed_at | ago }}</span> } @else { never }</td>
              <td class="r acts">
                @if (k.phone) { <button mat-stroked-button (click)="call(k)"><mat-icon>call</mat-icon> Call</button> }
                @if (needsAction(k)) {
                  <button mat-icon-button [matMenuTriggerFor]="m" [attr.aria-label]="'More for ' + k.title"><mat-icon>more_horiz</mat-icon></button>
                  <mat-menu #m>
                    @if (k.phone && ['pending','stale','call_tested'].includes(k.status)) {
                      <button mat-menu-item (click)="markCall(k, true)"><mat-icon>check_circle</mat-icon> They answered</button>
                      <button mat-menu-item (click)="markCall(k, false)"><mat-icon>phone_missed</mat-icon> No answer</button>
                    }
                    @if (k.status === 'call_tested' && k.added_by !== api.me()?.id) {
                      <button mat-menu-item (click)="approve(k, true)"><mat-icon>verified</mat-icon> Approve</button>
                      <button mat-menu-item (click)="approve(k, false)"><mat-icon>block</mat-icon> Reject</button>
                    }
                  </mat-menu>
                }
                <!-- Delete, in sight, for the organisation's own contacts (Rumfa's official ones are kept by Rumfa) -->
                @if (k.tenant_id) {
                  <span [matTooltip]="deleteHint(k)">
                    <button mat-icon-button class="del" (click)="remove(k)" [disabled]="!canDelete(k)" [attr.aria-label]="'Delete ' + (k.person_name || k.title)"><mat-icon>delete</mat-icon></button>
                  </span>
                } @else { <span class="delgap" aria-hidden="true"></span> }
              </td>
            </tr>
          } @empty { <tr><td colspan="9"><p class="empty muted">{{ loaded() ? 'No contacts here.' : 'Loading…' }}</p></td></tr> }
        </tbody>
      </table>
    </section>
    }
  </div>`,
  styles: `
    th.ck, td.ck { width: 34px; padding-right: 0; } .ck input { width: 16px; height: 16px; cursor: pointer; accent-color: var(--r-accent); }
    tr.picked td { background: #f0f7f5; }
    .bulk { display: flex; align-items: center; gap: 8px; padding: 8px 14px; background: #fff4f2; border-bottom: 1px solid #f5d0cb; } .bulk .grow { flex: 1; }
    .bulk button.danger { --mat-button-filled-container-color: #b42318; --mdc-filled-button-container-color: #b42318; --mat-button-filled-label-text-color: #fff; background-color: #b42318; color: #fff; }
    td.acts { white-space: nowrap; } .delgap { display: inline-block; width: 40px; } .sn { font-weight: 700; opacity: .65; margin-left: 2px; } .del { color: #b42318; } .del:disabled { color: #c3c9d1; }
    .page { display: flex; flex-direction: column; gap: 16px; max-width: 1400px; }
    .head { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
    .eyebrow { margin: 0 0 4px; font-size: 13px; font-weight: 600; color: var(--r-muted); }
    h1 { margin: 0; font-size: 26px; font-weight: 800; letter-spacing: -.01em; }
    .lede { margin: 6px 0 0; color: var(--r-ink-2); max-width: 760px; }
    h2 { margin: 0; font-size: 16px; font-weight: 700; }
    .muted { color: var(--r-muted); } .sm { font-size: 13px; } .xs { font-size: 12px; } .bad { color: var(--r-urgent); }
    .addgap { display: inline-flex; align-items: center; gap: 2px; border: 1px dashed #e4a29b; background: #fff7f6; color: #b42318; border-radius: 999px;
      padding: 1px 9px 1px 5px; font: inherit; font-size: 12px; font-weight: 700; cursor: pointer; } .addgap:hover { background: #fdecea; border-style: solid; }
    .addgap mat-icon, .addpill mat-icon { font-size: 15px; width: 15px; height: 15px; }
    .addpill { display: inline-flex; align-items: center; gap: 2px; cursor: pointer; border: 1px dashed #e4a29b; font: inherit; }
    .p-head h2 .muted { font-weight: 600; font-size: 14px; }
    .panel { padding: 14px 16px; display: flex; flex-direction: column; gap: 12px; }
    .p-head, .p-foot { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
    .form { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 10px; }
    .form label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; font-weight: 600; color: var(--r-ink-2); }
    input, select { border: 1px solid var(--r-line); border-radius: 9px; padding: 8px 10px; font: inherit; font-size: 13.5px; background: #fff; color: var(--r-ink); }
    .tools { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
    .right { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    .chips { display: flex; gap: 8px; flex-wrap: wrap; }
    .chip { border: 1px solid var(--r-line); background: #fff; border-radius: 999px; padding: 6px 12px; font: inherit; font-size: 13px; font-weight: 600; color: var(--r-ink-2); cursor: pointer; }
    .chip b { margin-left: 3px; } .chip.on { background: var(--r-ink); border-color: var(--r-ink); color: #fff; }
    .search { display: flex; align-items: center; gap: 6px; border: 1px solid var(--r-line); border-radius: 10px; background: #fff; padding: 0 10px; width: 240px; }
    .search mat-icon { color: var(--r-muted); font-size: 20px; width: 20px; height: 20px; }
    .search input { border: 0; padding: 9px 0; flex: 1; outline: none; }
    .tbl { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
    th { text-align: left; font-size: 12px; font-weight: 600; color: var(--r-muted); padding: 10px 14px; background: #fafbfc; border-bottom: 1px solid var(--r-line); white-space: nowrap; }
    td { padding: 10px 14px; border-bottom: 1px solid var(--r-line-soft); vertical-align: middle; }
    tbody tr:last-child td { border-bottom: 0; }
    .addr { font-size: 15px; width: 15px; height: 15px; vertical-align: -3px; color: var(--r-muted); margin-left: 3px; }
    .r { text-align: right; } .acts { white-space: nowrap; } .mono { font-variant-numeric: tabular-nums; white-space: nowrap; }
    .st { font-size: 11.5px; font-weight: 700; border-radius: 999px; padding: 2px 8px; white-space: nowrap; }
    .st.ok { background: #e3f4ea; color: #146c3a; } .st.wait { background: var(--r-high-bg); color: #7a2e0b; } .st.off { background: var(--r-low-bg); color: var(--r-ink-2); }
    .src { padding: 2px 8px; border-radius: 8px; font-size: 12px; white-space: nowrap; }
    .src.official { background: #e3f2e1; } .src.liaison { background: #e7f1fb; } .src.coordinator { background: #f9eeda; }
    .empty { margin: 0; padding: 24px; text-align: center; }
    .where { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
    .crumbs { display: flex; align-items: center; gap: 2px; flex-wrap: wrap; font-size: 14px; }
    .crumbs mat-icon { font-size: 18px; width: 18px; height: 18px; color: var(--r-muted); }
    .crumb { border: 0; background: none; font: inherit; color: var(--r-accent); cursor: pointer; padding: 2px 4px; border-radius: 6px; }
    .crumb:hover { text-decoration: underline; }
    .r-seg .i { font-size: 18px; width: 18px; height: 18px; vertical-align: -4px; margin-right: 4px; }
    tr.click { cursor: pointer; } tr.click:hover td { background: #fafbfc; }
    .n { font-variant-numeric: tabular-nums; font-weight: 600; } .n.none { color: #b42318; font-weight: 700; font-size: 12px; }
    .here { margin: 0; padding: 12px 14px; display: flex; gap: 6px; flex-wrap: wrap; align-items: center; border-bottom: 1px solid var(--r-line); }
    .pill { background: #e3f4ea; color: #146c3a; border-radius: 999px; padding: 1px 9px; font-size: 12px; font-weight: 700; }
    .pill.none { background: #fdecea; color: #b42318; }
    .go { color: var(--r-muted); font-size: 20px; width: 20px; height: 20px; vertical-align: middle; }
    .foot { margin: 0; padding: 10px 14px; border-top: 1px solid var(--r-line); }
    .visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  `,
})
export class ContactsPage {
  api = inject(Api);
  private ui = inject(Ui);
  private calls = inject(Calls);
  label = label;
  readonly agencies = ['INEC', 'Police', 'Army', 'NSCDC', 'DSS', 'Media', 'Fire service', 'Ambulance', 'Hospital', 'Party legal team', 'Traditional ruler', 'Local government', 'Other'];
  /** The agencies every place should have, as coverage columns (security services counted together) */
  readonly groups = [
    { id: 'inec', label: 'INEC', agencies: ['INEC'] }, { id: 'police', label: 'Police', agencies: ['Police'] },
    { id: 'security', label: 'Army · NSCDC · DSS', agencies: ['Army', 'NSCDC', 'DSS'] }, { id: 'media', label: 'Media', agencies: ['Media'] },
    { id: 'emergency', label: 'Fire · Ambulance · Hospital', agencies: ['Fire service', 'Ambulance', 'Hospital'] },
  ];
  view = signal<'list' | 'places'>('list');
  /** From my own area down to the place shown */
  path = signal<{ code: string; name: string }[]>([]);
  area = computed(() => this.path().at(-1)?.code ?? null);
  cov = signal<{ area: string; childLevel: string | null; here: Record<string, number>; children: { code: string; name: string; total: number; by_agency: Record<string, number> }[] } | null>(null);
  sumOf(by: Record<string, number>, g: { agencies: string[] }) { return g.agencies.reduce((a, x) => a + (by[x] ?? 0), 0); }
  childName(l: string | null) { return ({ state: 'State', lga: 'LGA', ward: 'Ward' } as Record<string, string>)[l ?? ''] ?? 'Place'; }
  gaps = computed(() => {
    const c = this.cov(); if (!c) return '';
    const miss = this.groups.map((g) => [g.label, c.children.filter((k) => !this.sumOf(k.by_agency, g)).length] as const).filter(([, n]) => n);
    return miss.length ? 'Missing: ' + miss.map(([l, n]) => `${l} in ${n}`).join(', ') : 'Every place has each key agency';
  });
  readonly states: { id: State; label: string }[] = [{ id: 'all', label: 'All' }, { id: 'todo', label: 'Needs checking' }, { id: 'verified', label: 'Verified' }];
  all = signal<Contact[]>([]);
  loaded = signal(false);
  q = signal('');
  agency = signal('');
  /** Whose contacts: everyone's, the organisation's own, or Rumfa's official ones */
  readonly sources = [{ id: 'all' as const, label: 'All', hint: 'Your team\'s contacts and Rumfa\'s official ones' },
    { id: 'ours' as const, label: 'Ours', hint: 'Contacts your team added' },
    { id: 'rumfa' as const, label: 'Rumfa', hint: 'Official contacts Rumfa keeps for every organisation' }];
  source = signal<'all' | 'ours' | 'rumfa'>('all');
  private fromSource = computed(() => { const s = this.source(); return this.all().filter((k) => s === 'all' || (s === 'ours') === !!k.tenant_id); });
  sourceCount = computed(() => ({ all: this.all().length, ours: this.all().filter((k) => k.tenant_id).length, rumfa: this.all().filter((k) => !k.tenant_id).length }));
  state = signal<State>('all');
  adding = signal(false);
  n = { agency: 'Police', title: '', person: '', phone: '' };
  /** The title was filled in for them (it follows the agency and place until they type their own) */
  titleAuto = true;
  /** Where the contact is: picked by name; the deepest choice is its place */
  pk = signal({ state: '', lga: '', ward: '' });
  stateOpts = signal<{ code: string; name: string }[]>([]);
  lgaOpts = signal<{ code: string; name: string }[]>([]);
  wardOpts = signal<{ code: string; name: string }[]>([]);
  /** How deep this person's own area goes (2 a state, 5 an LGA, 8 a ward): the levels above are fixed */
  rootLen = computed(() => { const r = this.path()[0]?.code ?? 'NG'; return r === 'NG' ? 0 : r.length; });
  placeCode = computed(() => { const p = this.pk(); return p.ward || p.lga || p.state; });
  placeLevel = computed(() => ({ 2: 'state', 5: 'lga', 8: 'ward' } as Record<number, string>)[this.placeCode().length] ?? '');
  placeLabel = computed(() => {
    const p = this.pk(), nm = (xs: { code: string; name: string }[], c: string) => xs.find((x) => x.code === c)?.name ?? c;
    if (p.ward) return `${nm(this.wardOpts(), p.ward)} ward, ${nm(this.lgaOpts(), p.lga)}`;
    if (p.lga) return `${nm(this.lgaOpts(), p.lga)} LGA, ${nm(this.stateOpts(), p.state)}`;
    return p.state ? `${nm(this.stateOpts(), p.state)} State` : '';
  });
  private async kids(area: string) {
    return ((await this.api.get<any>('/contacts/coverage', { area }).catch(() => null))?.children ?? []).map((k: any) => ({ code: k.code, name: k.name }));
  }
  /** One level of the place picker changed: the levels under it start again */
  async setPk(level: 'state' | 'lga' | 'ward', code: string) {
    const p = { ...this.pk() };
    if (level === 'state') { p.state = code; p.lga = ''; p.ward = ''; this.lgaOpts.set([]); this.wardOpts.set([]); }
    if (level === 'lga') { p.lga = code; p.ward = ''; this.wardOpts.set([]); }
    if (level === 'ward') p.ward = code;
    this.pk.set(p);
    if (level === 'state' && code) this.lgaOpts.set(await this.kids(code));
    if (level === 'lga' && code) this.wardOpts.set(await this.kids(code));
    this.autoTitle();
  }
  setAgency(a: string) { this.n.agency = a; this.autoTitle(); }
  private autoTitle() { if (this.titleAuto || !this.n.title) { this.n.title = this.titleFor(this.n.agency, this.placeLevel()); this.titleAuto = true; } }
  /** The usual office for an agency at a level, as a starting title */
  titleFor(agency: string, level: string) {
    const t: Record<string, Record<string, string>> = {
      Police: { state: 'Commissioner of Police', lga: 'Divisional Police Officer (DPO)', ward: 'Police outpost' },
      INEC: { state: 'Resident Electoral Commissioner', lga: 'Electoral Officer', ward: 'Registration Area Officer' },
      NSCDC: { state: 'State Commandant', lga: 'Divisional Officer', ward: 'NSCDC officer' },
      DSS: { state: 'State Director', lga: 'DSS area office', ward: 'DSS officer' },
      Army: { state: 'Army formation', lga: 'Army unit', ward: 'Army unit' },
      'Fire service': { state: 'State Fire Service', lga: 'Fire station', ward: 'Fire station' },
      Ambulance: { state: 'Ambulance service', lga: 'Ambulance service', ward: 'Ambulance service' },
      Hospital: { state: 'Teaching or specialist hospital', lga: 'General hospital', ward: 'Primary health centre' },
      Media: { state: 'News desk', lga: 'News desk', ward: 'News desk' },
      'Local government': { state: 'State government', lga: 'LGA Chairman', ward: 'Ward councillor' },
      'Traditional ruler': { state: 'Emir', lga: 'District Head', ward: 'Village Head' },
    };
    return t[agency]?.[level] ?? '';
  }
  /** Add a contact: for a place (the one shown, or a gap clicked in By place) and, from a gap, its agency */
  async startAdd(code: string | null, agency?: string, name?: string) {
    this.n = { agency: agency ?? this.n.agency ?? 'Police', title: '', person: '', phone: '' };
    this.titleAuto = true;
    const root = this.path()[0]?.code ?? 'NG';
    const c = code && code !== 'NG' ? code : root !== 'NG' ? root : '';
    this.pk.set({ state: c.slice(0, 2), lga: c.length >= 5 ? c.slice(0, 5) : '', ward: c.length >= 8 ? c.slice(0, 8) : '' });
    this.adding.set(true);
    window.scrollTo?.({ top: 0 }); document.querySelector('mat-sidenav-content')?.scrollTo({ top: 0, behavior: 'smooth' });
    const [st, lg, wd] = await Promise.all([this.rootLen() === 0 ? this.kids('NG') : Promise.resolve([]),
      c.length >= 2 ? this.kids(c.slice(0, 2)) : Promise.resolve([]), c.length >= 5 ? this.kids(c.slice(0, 5)) : Promise.resolve([])]);
    // a person whose area is a state or below can't list every state: their own is the only choice
    this.stateOpts.set(st.length ? st : c ? [{ code: c.slice(0, 2), name: name && c.length === 2 ? name : this.path().find((x) => x.code === c.slice(0, 2))?.name ?? c.slice(0, 2) }] : []);
    this.lgaOpts.set(lg); this.wardOpts.set(wd);
    this.autoTitle();
    setTimeout(() => (document.querySelector('.form input[type=tel]') as HTMLInputElement | null)?.focus(), 50);
  }
  canAdd = computed(() => ['coordinator', 'supervisor', 'admin'].includes(this.api.me()?.role ?? ''));

  /** The agencies present, most contacts first */
  agencyTabs = computed(() => {
    const by = new Map<string, number>();
    for (const k of this.fromSource()) by.set(k.agency, (by.get(k.agency) ?? 0) + 1);
    return [{ name: '', count: this.fromSource().length }, ...[...by.entries()].sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count }))];
  });
  rows = computed(() => {
    const f = this.q().trim().toLowerCase(), a = this.agency();
    return this.fromSource().filter((k) => (!a || k.agency === a) && (!f || k.area_code.startsWith(f)
      || `${k.agency} ${k.title} ${k.person_name ?? ''} ${k.where?.name ?? ''} ${(k.where?.parents ?? []).join(' ')}`.toLowerCase().includes(f)));
  });

  constructor() {
    const me = this.api.me();
    const root = !me?.area_code || me.level === 'national' ? 'NG' : me.area_code;
    this.path.set([{ code: root, name: root === 'NG' ? 'All areas' : 'My area' }]);
    void this.load();
    void this.loadCoverage();   // also gives the area's name for the path
  }

  async load() {
    const s = this.state();
    const status = s === 'todo' ? 'pending,call_tested,stale' : s === 'verified' ? 'verified' : undefined;
    const area = this.area() === 'NG' ? undefined : this.area() ?? undefined;
    this.loaded.set(false);
    try { this.all.set(await this.api.get<Contact[]>('/contacts', { status, area })); } catch (e) { this.ui.error(e); }
    this.loaded.set(true);
    if (this.view() === 'places') await this.loadCoverage();
  }
  async loadCoverage() {
    this.cov.set(null);
    try {
      const c = await this.api.get<any>('/contacts/coverage', { area: this.area() ?? undefined });
      this.cov.set(c);
      // The place's real name in the path (the first step starts as "My area")
      if (c?.name) this.path.update((p) => p.map((a) => (a.code === c.area ? { ...a, name: c.name } : a)));
    } catch (e) { this.ui.error(e); }
  }
  setView(v: 'list' | 'places') { this.view.set(v); if (v === 'places') void this.loadCoverage(); }
  /** Down a level; a ward has no smaller places, so its contacts are listed */
  drill(code: string, name: string) {
    this.path.update((p) => [...p, { code, name }]);
    if (code.length >= 8) this.view.set('list');
    void this.load();
  }
  goTo(code: string) { this.path.update((p) => p.slice(0, p.findIndex((a) => a.code === code) + 1)); void this.load(); }

  /** The organisation's own contacts: the room deletes any; a coordinator deletes the ones they added */
  canDelete(k: Contact) {
    const me = this.api.me();
    return !!k.tenant_id && (['admin', 'supervisor'].includes(me?.role ?? '') || k.added_by === me?.id);
  }
  /** Ticked contacts (only ones this person may delete), cleared when the list changes */
  picked = signal(new Set<string>());
  deleting = signal(false);
  deletable = computed(() => this.rows().filter((k) => this.canDelete(k)));
  allPicked = computed(() => this.deletable().length > 0 && this.deletable().every((k) => this.picked().has(k.id)));
  private clearPicks = effect(() => { this.rows(); untracked(() => this.picked.update((p) => {
    const keep = new Set(this.deletable().map((k) => k.id)); return new Set([...p].filter((id) => keep.has(id))); })); });
  pick(id: string, on: boolean) { this.picked.update((p) => { const n = new Set(p); if (on) n.add(id); else n.delete(id); return n; }); }
  pickAll(on: boolean) { this.picked.set(on ? new Set(this.deletable().map((k) => k.id)) : new Set()); }
  async removePicked() {
    const ids = [...this.picked()];
    if (!ids.length) return;
    const one = ids.length === 1 ? this.rows().find((k) => k.id === ids[0]) : null;
    if (!(await this.ui.confirm(one ? `Delete ${one.person_name || one.title}?` : `Delete ${ids.length} contacts?`,
      'They leave the contact list and cases; calls already made to them keep their names.', `Delete ${ids.length}`))) return;
    this.deleting.set(true);
    let failed = 0;
    // a few at a time
    for (let i = 0; i < ids.length; i += 5) {
      const r = await Promise.allSettled(ids.slice(i, i + 5).map((id) => this.api.del(`/contacts/${id}`)));
      failed += r.filter((x) => x.status === 'rejected').length;
    }
    this.deleting.set(false);
    this.picked.set(new Set());
    this.ui.toast(failed ? `Deleted ${ids.length - failed}; ${failed} could not be deleted` : `Deleted ${ids.length}`);
    await this.load();
  }
  deleteHint(k: Contact) {
    return this.canDelete(k) ? 'Delete' : 'Only the room, or the person who added it, can delete this contact';
  }
  async remove(k: Contact) {
    if (!this.canDelete(k)) return;
    if (!(await this.ui.confirm(`Delete ${k.person_name || k.title}?`, `${k.agency} · ${k.where?.name ?? k.area_code}. It leaves the contact list and cases; calls already made to it keep its name.`, 'Delete'))) return;
    await this.ui.run(() => this.api.del(`/contacts/${k.id}`), 'Deleted');
    await this.load();
  }
  setState(s: State) { this.state.set(s); void this.load(); }

  st(k: Contact) { return STATUS[k.status] ?? { text: label(k.status), cls: 'off', hint: '' }; }
  needsAction(k: Contact) { return (!!k.phone && ['pending', 'stale', 'call_tested'].includes(k.status)) || (k.status === 'call_tested' && k.added_by !== this.api.me()?.id); }
  /** 0803 *** 1120: enough to recognise, not to copy (calls go through Rumfa) */
  masked(p: string | null) {
    if (!p) return '—';
    const local = p.replace(/^\+234/, '0');
    return local.length >= 10 ? `${local.slice(0, 4)} *** ${local.slice(-4)}` : local;
  }

  async add() {
    const phone = normaliseNgPhone(this.n.phone), code = this.placeCode();
    if (!code) { this.ui.error('Choose the state (and LGA or ward) this contact covers'); return; }
    if (!this.n.title.trim()) { this.ui.error('Give the office or title'); return; }
    if (!phone) { this.ui.error('Check the phone number'); return; }
    const ok = await this.ui.run(() => this.api.post('/contacts', { agency: this.n.agency, title: this.n.title.trim(), person: this.n.person || undefined,
      phone, level: this.placeLevel(), areaCode: code }), 'Saved. Now make a test call.');
    if (ok) { this.adding.set(false); this.state.set('todo'); await this.load(); }
  }

  call(k: Contact) {
    const test = k.status !== 'verified';
    void this.calls.call('contact', k.id, `${k.agency} ${k.title}`, undefined, test ? 'Test call' : undefined);
  }
  async markCall(k: Contact, ok: boolean) { await this.ui.run(() => this.api.post(`/contacts/${k.id}/call-result`, { ok }), ok ? 'Marked as reached' : 'Marked unreachable'); await this.load(); }
  async approve(k: Contact, ok: boolean) { await this.ui.run(() => this.api.post(`/contacts/${k.id}/approve`, { approve: ok }), ok ? 'Approved' : 'Rejected'); await this.load(); }
}
