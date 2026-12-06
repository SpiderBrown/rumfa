import { AfterViewInit, Component, ElementRef, OnDestroy, computed, effect, inject, signal, viewChild } from '@angular/core';
import { DecimalPipe } from '@angular/common';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatTooltipModule } from '@angular/material/tooltip';
import { ISSUE_BANDS, REPORTING_BANDS, partyColour, type MapLayer } from '@rumfa/shared';
import { Api } from '../core/api';
import { AgoPipe, Ui, placeLine } from '../core/ui';
import { AreaMap, type MapArea, type MapData } from '../core/area-map';
import { RefImg } from '../core/media';
import type { CaseRow } from './room/queue';

type Votes = Record<string, number>;
interface DayArea extends MapArea {
  /** our final (agent input or the room's decision), the live sorting count where the final isn't in yet, IReV */
  final: Votes; ahead: Votes; irev_votes: Votes; live_votes: Votes; live_units: number; estimate: Votes; review: number;
  checked_in: number; turnout_units: number; accredited: number; turnout_registered: number;
}
interface Totals {
  units: number; reported: number; ec8a: number; irev: number; quick: number; live: number; mismatch: number; open: number; critical: number;
  agents: number; checked_in: number; turnout_units: number; accredited: number; turnout_registered: number; review: number;
  final: Votes; ahead: Votes; irev_votes: Votes; estimate: Votes;
  /** every live count, also where the final is in (to see how close the live count came) */
  live_votes: Votes; live_units: number;
}
interface DayData extends MapData { children: DayArea[]; totals: Totals }
type StageId = 'checkin' | 'accreditation' | 'count' | 'ec8a' | 'irev';

/** The stages of the day, in order; each says how far it has got for the area shown */
const STAGES: { id: StageId; name: string; when: string; layer: MapLayer }[] = [
  { id: 'checkin', name: 'Check-in', when: 'from 6:00', layer: 'reporting' },
  { id: 'accreditation', name: 'Accreditation', when: 'from 8:30', layer: 'reporting' },
  { id: 'count', name: 'Sorting count', when: 'after voting', layer: 'votes' },
  { id: 'ec8a', name: 'EC8A results', when: 'after counting', layer: 'votes' },
  { id: 'irev', name: 'IReV', when: 'as INEC uploads', layer: 'votes' },
];
const SEV_ORDER: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };

/**
 * Election day: one page for what comes from the field through the day. The stage strip says where the day is;
 * the map, the votes and the table follow the area picked (click to go down, the path to go back up).
 */
@Component({
  selector: 'app-election-day',
  imports: [DecimalPipe, RouterLink, MatButtonModule, MatIconModule, MatTooltipModule, AgoPipe, RefImg],
  template: `
  <div class="page">
    <header class="head">
      <div class="title">
        <h1>Election day</h1>
        <nav class="crumbs" aria-label="Area">
          @for (b of data()?.breadcrumb ?? []; track b.code; let last = $last) {
            @if (!last) { <button class="crumb" (click)="open(b.code)">{{ b.name }}</button><span class="sep" aria-hidden="true">›</span> }
            @else { <b>{{ b.name }}</b> }
          }
        </nav>
      </div>
      <div class="live" [class.stale]="stale()" [matTooltip]="'Refreshes by itself as reports come in'">
        <span class="dot" aria-hidden="true"></span>{{ loadedAt() ? 'Updated ' + (loadedAt()! | ago) : 'Loading…' }}
      </div>
    </header>

    <!-- Where the day is: each stage's progress for this area; picking one sets what the map shows -->
    <div class="stages" role="tablist" aria-label="Stage of the day">
      @for (s of stageCards(); track s.id) {
        <button class="stage r-focus" role="tab" [class.on]="stage() === s.id" [attr.aria-selected]="stage() === s.id" (click)="pickStage(s.id)">
          <span class="s-top"><b>{{ s.name }}</b><span class="muted">{{ s.when }}</span></span>
          <span class="s-pct">{{ s.label }}</span>
          <span class="bar" aria-hidden="true"><span [style.width.%]="s.pct"></span></span>
          <span class="muted sm">{{ s.caption }}</span>
        </button>
      }
    </div>

    <div class="body">
      <section class="main">
        <!-- The map: one picture, three layers; the layer follows the stage unless someone picks one -->
        <div class="r-card card">
          <div class="card-head">
            <div>
              <h2>Map of {{ areaName() }}</h2>
              <p class="muted sm">{{ layerNote() }}</p>
            </div>
            <div class="map-tools">
            @if (data()?.scope === 'NG' && (data()?.level === 'national' || data()?.level === 'zone')) {
              <!-- The country by state or by geopolitical zone -->
              <div class="r-seg" role="tablist" aria-label="Show Nigeria as">
                <button role="tab" [class.on]="!zones()" [attr.aria-selected]="!zones()" (click)="setZones(false)">States</button>
                <button role="tab" [class.on]="zones()" [attr.aria-selected]="zones()" (click)="setZones(true)">Zones</button>
              </div>
            }
            @if (data()?.level === 'state' || data()?.level === 'senatorial') {
              <!-- A state by LGA or by senatorial district (how Senate seats are won) -->
              <div class="r-seg" role="tablist" aria-label="Show the state as">
                <button role="tab" [class.on]="group() === 'lga'" [attr.aria-selected]="group() === 'lga'" (click)="setGroup('lga')">LGAs</button>
                <button role="tab" [class.on]="group() === 'senatorial'" [attr.aria-selected]="group() === 'senatorial'" (click)="setGroup('senatorial')">Senatorial districts</button>
              </div>
            }
            <div class="r-seg" role="tablist" aria-label="Map layer">
              @for (l of layers; track l.id) {
                <button role="tab" [class.on]="layer() === l.id" [attr.aria-selected]="layer() === l.id" (click)="pickLayer(l.id)">{{ l.name }}</button>
              }
            </div>
            </div>
          </div>
          <div #map class="map" role="img" [attr.aria-label]="'Map of ' + areaName() + ' by ' + layer()"></div>
          <div class="legend">
            @for (g of legend(); track g.label) { <span><i [style.background]="g.colour" aria-hidden="true"></i>{{ g.label }}</span> }
            <span class="muted hint">Click an area to go into it</span>
          </div>
        </div>

        <!-- By area: the same numbers as the map; a row goes into that area -->
        <div class="r-card card table-card">
          <div class="card-head pad">
            <h2>{{ kidsTitle() }}</h2>
            <span class="muted sm">Sorted by {{ sortNote() }}</span>
          </div>
          <div class="scroll">
            <table>
              <thead><tr><th>Area</th><th>{{ cols()[0] }}</th><th>{{ cols()[1] }}</th>@if (layer() !== 'issues') { <th>Open cases</th> }<th><span class="visually-hidden">Open</span></th></tr></thead>
              <tbody>
                @for (r of rows(); track r.code) {
                  <tr>
                    <td class="aname">{{ r.name }}@if (inecCode(r.code); as c) { <small class="code">{{ c }}</small> }</td>
                    <td class="metric"><div class="minner"><span class="mbar" aria-hidden="true"><span [style.width.%]="r.pct"></span></span><span class="num">{{ r.a }}</span></div></td>
                    <td>@if (r.leadColour) { <span class="lead" [style.background]="r.leadColour">{{ r.b }}</span> } @else { {{ r.b }} }</td>
                    @if (layer() !== 'issues') { <td>@if (r.open) { <span class="r-pill" [class.critical]="r.critical" [class.medium]="!r.critical">{{ r.open }}</span> }</td> }
                    <td class="go">@if (canDrill()) { <button mat-button (click)="open(r.code)" [attr.aria-label]="'Open ' + r.name">Open <mat-icon iconPositionEnd>chevron_right</mat-icon></button> }</td>
                  </tr>
                } @empty { <tr><td colspan="5" class="muted empty">Nothing to show here yet.</td></tr> }
              </tbody>
            </table>
          </div>
        </div>
        <p class="more muted sm">More detail:
          <a routerLink="/checkins">Check-ins</a> · <a routerLink="/polling-day">Polling day figures</a> · <a routerLink="/live-count">Live count</a>
          · <a routerLink="/results">Results</a> · <a routerLink="/map">Full map</a></p>
      </section>

      <div class="side">
        <!-- Votes: our result, with the live sorting count running ahead of our final (like a stream buffered ahead of
             where you are watching); IReV under it, apart, to see if anything was changed -->
          <div class="r-card card votes">
            <div class="card-head">
              <h2>Votes so far</h2>
              <span class="muted sm">{{ t().ec8a | number }} final · {{ t().live | number }} still on the live count · of {{ t().units | number }} units
                @if (t().live_units) { · live count from {{ t().live_units | number }} units }</span>
              <div class="key sm">
                <span><i class="solid" aria-hidden="true"></i>Our final (agent's EC8A, or decided after a review)</span>
                <span><i class="hatch" aria-hidden="true"></i>Live sorting count, final not in yet</span>
                <span><i class="thin" aria-hidden="true"></i>IReV</span>
                @if (t().live_units) { <span><i class="tick" aria-hidden="true"></i>Live count, all units that tapped</span> }
              </div>
            </div>
            @if (parties().length) {
              <div class="bars">
                @for (p of parties(); track p.party) {
                  <div class="bar-row">
                    <span class="pname"><i [style.background]="p.colour" aria-hidden="true"></i>{{ p.party }}</span>
                    <div>
                      <div class="track" role="img" [attr.aria-label]="p.party + ': ' + p.final + ' final, ' + p.ahead + ' more on the live count'">
                        <div class="est" [style.width.%]="p.oursW" [style.--c]="p.colour"></div>
                        <div class="conf" [style.width.%]="p.finalW" [style.background]="p.colour"></div>
                        @if (p.live) { <div class="tick" [style.left.%]="p.liveW" [attr.title]="'Live count: ' + p.live"></div> }
                      </div>
                      @if (t().irev) {
                        <div class="track irev" role="img" [attr.aria-label]="p.party + ' on IReV: ' + p.irev">
                          <div class="conf" [style.width.%]="p.irevW" [style.background]="p.colour"></div>
                        </div>
                      }
                      <div class="xs"><b>{{ p.share }}%</b> · {{ p.ours | number }} votes ({{ p.final | number }} final@if (p.ahead) { + {{ p.ahead | number }} live })
                        @if (p.live) { · live count {{ p.live | number }} }
                        @if (t().irev) { · IReV {{ p.irev | number }} }</div>
                    </div>
                  </div>
                }
              </div>
              <p class="muted sm note">The live count is what agents tap while ballots are sorted: it shows where the result is heading before
                the official count. Each unit's final replaces its live count when the agent sends the EC8A figures.
                @if (t().irev) { IReV has {{ t().irev | number }} units so far@if (t().mismatch) {; <b>{{ t().mismatch | number }}</b> differ from our final}. }
                @if (t().review) { <a routerLink="/results/review"><b>{{ t().review | number }}</b> results to review</a>: the sheet reading differs from what the agent typed. }</p>
            } @else {
              <p class="muted empty">No votes yet. They appear as agents tap the live count while ballots are sorted.</p>
            }
          </div>
        


      <!-- Flags and open cases in this area: always beside the numbers; each opens in the situation room -->
      <aside class="r-card flags" aria-label="Flags and open cases">
        <div class="f-head">
          <h2>Flags and cases</h2>
          <span class="muted sm">{{ caseScope() === 'area' ? 'in ' + areaName() : 'everywhere' }}</span>
        </div>
        <div class="f-tools">
          <div class="r-seg" role="tablist" aria-label="Which area">
            <button role="tab" [class.on]="caseScope() === 'area'" [attr.aria-selected]="caseScope() === 'area'" (click)="caseScope.set('area')">This area</button>
            <button role="tab" [class.on]="caseScope() === 'all'" [attr.aria-selected]="caseScope() === 'all'" (click)="caseScope.set('all')">Everywhere</button>
          </div>
          <div class="r-seg" role="tablist" aria-label="Which cases">
            @for (f of caseFilters; track f.id) {
              <button role="tab" [class.on]="caseFilter() === f.id" [attr.aria-selected]="caseFilter() === f.id" (click)="caseFilter.set(f.id)"
                [matTooltip]="f.hint">{{ f.label }} <span class="cnt">{{ caseCounts()[f.id] }}</span></button>
            }
          </div>
        </div>
        @for (c of areaCases().slice(0, 12); track c.id) {
          <a class="flag r-focus" [routerLink]="['/room/case', c.id]">
            <span class="f-main">
              <span class="f-top"><span class="r-pill" [class]="c.severity">{{ sevName(c.severity) }}</span><span class="muted sm">{{ c.created_at | ago }}</span></span>
              <span class="f-title">{{ c.what ?? c.title }}</span>
              <span class="muted sm">{{ place(c) }}</span>
            </span>
            @if (c.thumb) { <app-ref-img class="f-thumb" [ref]="c.thumb" /> }
          </a>
        } @empty {
          @if (data()) { <div class="calm"><mat-icon>verified</mat-icon><span>{{ emptyCases() }}</span></div> }
        }
        @if (areaCases().length > 12) { <a routerLink="/room" class="sm">All {{ areaCases().length }} in the situation room</a> }
        @if (caseScope() === 'area' && hiddenElsewhere()) {
          <button class="else sm" (click)="caseScope.set('all')">{{ hiddenElsewhere() }} more outside {{ areaName() }}: show everywhere</button>
        }
      </aside>
      </div>
    </div>
  </div>`,
  styles: `
    .page { display: flex; flex-direction: column; gap: 16px; max-width: 1600px; }
    .head { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 12px; }
    h1 { margin: 0; font-size: 26px; font-weight: 800; letter-spacing: -.01em; }
    h2 { margin: 0; font-size: 17px; font-weight: 700; }
    .crumbs { display: flex; flex-wrap: wrap; align-items: center; gap: 2px; font-size: 14px; margin-top: 4px; }
    .crumb { border: 0; background: none; color: #0f5e8c; font: inherit; font-weight: 600; padding: 2px 4px; border-radius: 4px; cursor: pointer; }
    .crumb:hover { background: #eaf2f8; } .sep { color: #9aa6b6; padding: 0 2px; }
    .live { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; color: var(--r-ink-2); background: #fff; border: 1px solid var(--r-line); border-radius: 999px; padding: 6px 12px; }
    .live .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--r-accent); } .live.stale .dot { background: var(--r-high); }
    .muted { color: var(--r-muted); } .sm { font-size: 13px; } p { margin: 0; }

    .stages { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 10px; }
    .stage { display: flex; flex-direction: column; gap: 6px; text-align: left; font: inherit; color: var(--r-ink); cursor: pointer;
      background: #fff; border: 1px solid var(--r-line); border-radius: 12px; padding: 12px 14px; }
    .stage:hover { border-color: #9aa6b6; }
    .stage.on { border: 2px solid var(--r-accent); background: var(--r-accent-soft); padding: 11px 13px; }
    .s-top { display: flex; justify-content: space-between; gap: 8px; font-size: 13px; }
    .s-pct { font-size: 24px; font-weight: 800; }
    .bar { display: block; height: 6px; border-radius: 3px; background: #e7ebf0; overflow: hidden; }
    .bar span { display: block; height: 100%; background: var(--r-accent); }

    .body { display: flex; flex-wrap: wrap; gap: 16px; align-items: flex-start; }
    .main { flex: 999 1 600px; min-width: 0; display: flex; flex-direction: column; gap: 16px; }
    .card { padding: 18px 20px; display: flex; flex-direction: column; gap: 14px; }
    .card-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 10px; }
    .card-head p { margin-top: 2px; }
    .map { height: 420px; border-radius: 10px; }
    .map-tools { display: flex; flex-wrap: wrap; gap: 8px; }
    .legend { display: flex; flex-wrap: wrap; align-items: center; gap: 14px; font-size: 12px; color: var(--r-ink-2); }
    .legend span { display: inline-flex; align-items: center; gap: 6px; }
    .legend i { width: 20px; height: 12px; border-radius: 3px; border: 1px solid rgba(0,0,0,.08); }
    .legend .hint { margin-left: auto; }

    .key { display: flex; flex-wrap: wrap; gap: 16px; color: var(--r-ink-2); }
    .key span { display: inline-flex; align-items: center; gap: 6px; }
    .key i { width: 18px; height: 12px; border-radius: 3px; } .key .solid { background: var(--r-ink-2); }
    .key .hatch { border: 1px solid var(--r-ink-2); background: repeating-linear-gradient(135deg, var(--r-ink-2) 0 2px, transparent 2px 6px); }
    .bars { display: flex; flex-direction: column; gap: 14px; }
    .bar-row { display: grid; grid-template-columns: 64px minmax(0, 1fr); gap: 12px; align-items: center; }
    .pname { display: flex; align-items: center; gap: 6px; font-weight: 800; font-size: 15px; }
    .pname i { width: 10px; height: 10px; border-radius: 3px; box-shadow: inset 0 0 0 1px rgba(20, 23, 31, .25); }
    .track { position: relative; height: 26px; background: #f0f2f5; border-radius: 6px; overflow: hidden; margin-bottom: 5px; }
    .est { position: absolute; inset: 0 auto 0 0; border: 1.5px solid var(--c); border-radius: 6px; box-sizing: border-box; opacity: .55;
      background: repeating-linear-gradient(135deg, var(--c) 0 2px, transparent 2px 7px); }
    .conf { position: absolute; inset: 0 auto 0 0; border-radius: 6px 0 0 6px; box-shadow: inset 0 0 0 1px rgba(20, 23, 31, .18); }
    .track.irev { height: 8px; border-radius: 4px; margin-top: -2px; } .track.irev .conf { border-radius: 4px; opacity: .7; }
    .track .tick { position: absolute; top: -2px; bottom: -2px; width: 3px; margin-left: -1px; background: #14171f; border-radius: 2px;
      box-shadow: 0 0 0 1.5px #fff; }
    .key .tick { width: 3px !important; background: #14171f; }
    .key .thin { height: 4px !important; align-self: center; background: var(--r-ink-2); opacity: .7; }
    .note { line-height: 1.5; } .empty { padding: 16px 0; }

    .table-card { padding: 16px 0 6px; } .pad { padding: 0 20px; }
    .scroll { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 14px; min-width: 560px; }
    th { text-align: left; font-size: 12px; font-weight: 700; letter-spacing: .05em; text-transform: uppercase; color: var(--r-muted); padding: 8px 12px; }
    th:first-child, td:first-child { padding-left: 20px; } td { padding: 8px 12px; border-top: 1px solid var(--r-line-soft); }
    .aname { font-weight: 600; } .aname .code { display: block; font-weight: 500; font-size: 11.5px; color: var(--mat-sys-on-surface-variant); font-variant-numeric: tabular-nums; letter-spacing: .02em; } .metric { width: 34%; }
    .minner { display: flex; align-items: center; gap: 10px; }
    .mbar { flex: 1; height: 8px; border-radius: 4px; background: #e7ebf0; overflow: hidden; }
    .mbar span { display: block; height: 100%; background: var(--r-accent); }
    .num { min-width: 48px; text-align: right; font-variant-numeric: tabular-nums; }
    .lead { color: #fff; font-weight: 700; font-size: 12px; padding: 2px 8px; border-radius: 999px; text-shadow: 0 0 2px rgba(0,0,0,.45); box-shadow: inset 0 0 0 1px rgba(20, 23, 31, .2); }
    .go { text-align: right; padding-right: 12px; }
    .more a { font-weight: 600; }

    .side { flex: 0 0 clamp(380px, 36%, 540px); min-width: 0; display: flex; flex-direction: column; gap: 16px; position: sticky; top: 72px; max-height: calc(100vh - 88px); overflow: auto; }
    .side .votes .card-head { flex-direction: column; align-items: flex-start; gap: 4px; }
    .side .votes .bar-row { grid-template-columns: 60px minmax(0, 1fr); gap: 10px; }
    .side .votes .track { height: 20px; }
    .side .votes .key { gap: 10px; font-size: 12px; }
    .xs { font-size: 12px; }
    .flags { padding: 16px; display: flex; flex-direction: column; gap: 10px; box-sizing: border-box; }
    .flag { display: flex; align-items: center; gap: 10px; padding: 10px 12px; border: 1px solid var(--r-line-soft); border-radius: 10px; color: var(--r-ink); text-decoration: none; }
    .flag:hover { border-color: #9aa6b6; background: #fafbfc; }
    .f-top { display: flex; align-items: center; gap: 8px; }
    .f-main { display: flex; flex-direction: column; gap: 4px; flex: 1; min-width: 0; }
    .f-thumb { --w: 56px; --h: 44px; }
    .f-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
    .f-tools { display: flex; flex-direction: column; gap: 6px; } .f-tools .r-seg { align-self: flex-start; }
    .cnt { font-weight: 700; color: var(--r-muted); margin-left: 2px; } .on .cnt { color: var(--r-ink); }
    .else { border: 0; background: none; color: #0f5e8c; font: inherit; font-weight: 600; text-align: left; padding: 4px 0; cursor: pointer; } .f-title { font-weight: 600; font-size: 14px; line-height: 1.35; }
    .calm { display: flex; align-items: center; gap: 8px; color: var(--r-accent-strong); padding: 12px 4px; font-size: 14px; }
    @media (max-width: 1000px) { .side { position: static; max-height: none; flex: 1 1 100%; } }
  `,
})
export class ElectionDayPage implements AfterViewInit, OnDestroy {
  private api = inject(Api);
  private ui = inject(Ui);
  readonly layers: { id: MapLayer; name: string }[] = [{ id: 'reporting', name: 'Progress' }, { id: 'issues', name: 'Issues' }, { id: 'votes', name: 'Votes' }];

  data = signal<DayData | null>(null);
  cases = signal<CaseRow[]>([]);
  loadedAt = signal<string | null>(null);
  /** The stage picked; null follows the day (the furthest stage with anything in it) */
  private pickedStage = signal<StageId | null>(null);
  /** The map layer picked; null follows the stage */
  private pickedLayer = signal<MapLayer | null>(null);
  private tick = signal(0);
  private parent: string | undefined;
  /** Grouping, shared with the full map: Nigeria by zone, a state by senatorial district */
  zones = signal(read('rumfa.map.zones') === '1');
  group = signal<'lga' | 'senatorial'>(read('rumfa.map.group') === 'senatorial' ? 'senatorial' : 'lga');
  private el = viewChild.required<ElementRef<HTMLElement>>('map');
  private areaMap: AreaMap | null = null;
  private stopLive: () => void = () => undefined;
  private timers: ReturnType<typeof setInterval>[] = [];

  t = computed(() => {
    const t = this.data()?.totals as (Totals & { confirmed?: Votes; counted?: Votes }) | undefined;
    if (!t) return { units: 0, reported: 0, ec8a: 0, irev: 0, quick: 0, live: 0, mismatch: 0, open: 0, critical: 0, agents: 0,
      checked_in: 0, turnout_units: 0, accredited: 0, turnout_registered: 0, review: 0, final: {}, ahead: {}, irev_votes: {}, live_votes: {}, live_units: 0, estimate: {} } as Totals;
    // An API from before our final (while the two are being deployed): its sheets and agents' counts, read the same way
    if (!t.final) return { ...t, final: t.confirmed ?? {}, ahead: t.counted ?? {}, irev_votes: {}, live_votes: {}, live_units: 0, review: 0, live: (t.live ?? 0) + (t.quick ?? 0) };
    if (!t.live_votes) return { ...t, live_votes: {}, live_units: 0 };
    return t;
  });
  areaName = computed(() => this.data()?.breadcrumb.at(-1)?.name ?? '…');
  stale = computed(() => { this.tick(); const at = this.loadedAt(); return !!at && Date.now() - new Date(at).getTime() > 3 * 60_000; });

  /** How far each stage has got, as a share */
  private stageValue(id: StageId, x: { units: number; checked_in: number; accredited: number; turnout_registered: number; quick: number; live: number; ec8a: number; irev: number }) {
    switch (id) {
      case 'checkin': return this.pct(x.checked_in, x.units);
      case 'accreditation': return this.pct(x.accredited, x.turnout_registered);
      case 'count': return this.pct(x.live + x.ec8a, x.units);
      case 'ec8a': return this.pct(x.ec8a, x.units);
      case 'irev': return this.pct(x.irev, x.units);
    }
  }
  /** The exact share (for labels: "<1%" when something has started but rounds to 0) */
  private stageRaw(id: StageId, x: Totals) {
    const r = (a: number, b: number) => (b ? a / b : 0);
    return { checkin: r(x.checked_in, x.units), accreditation: r(x.accredited, x.turnout_registered), count: r(x.live + x.ec8a, x.units),
      ec8a: r(x.ec8a, x.units), irev: r(x.irev, x.units) }[id];
  }
  pctLabel(share: number) { return share > 0 && share < 0.005 ? '<1%' : Math.round(Math.min(1, share) * 100) + '%'; }
  stage = computed<StageId>(() => {
    const p = this.pickedStage();
    if (p) return p;
    const t = this.t();
    // The day so far: the furthest stage with anything in it
    const reached = [...STAGES].reverse().find((s) => this.stageRaw(s.id, t) > 0);
    return reached?.id ?? 'checkin';
  });
  layer = computed<MapLayer>(() => this.pickedLayer() ?? STAGES.find((s) => s.id === this.stage())!.layer);

  stageCards = computed(() => {
    const t = this.t();
    const n = (x: number) => x.toLocaleString();
    const caption: Record<StageId, string> = {
      checkin: `${n(t.checked_in)} of ${n(t.units)} units have an agent in place`,
      accreditation: t.turnout_units ? `turnout so far, from ${n(t.turnout_units)} unit${t.turnout_units === 1 ? '' : 's'}` : 'no accreditation figures yet',
      count: `${n(t.live + t.ec8a)} of ${n(t.units)} units counted`,
      ec8a: `${n(t.ec8a)} of ${n(t.units)} units with our final result` + (t.review ? ` · ${n(t.review)} to review` : ''),
      irev: `${n(t.irev)} units on IReV` + (t.mismatch ? ` · ${n(t.mismatch)} differ from ours` : ''),
    };
    return STAGES.map((s) => ({ ...s, pct: this.stageValue(s.id, t), label: this.pctLabel(this.stageRaw(s.id, t)), caption: caption[s.id] }));
  });

  layerNote = computed(() => {
    const mode = this.pickedLayer() ? 'Picked by you, click it again to follow the stage' : 'Follows the stage of the day';
    const what = { reporting: this.stage() === 'checkin' ? 'agents in place' : this.stage() === 'accreditation' ? 'units sending turnout' : 'units reporting',
      issues: 'open cases', votes: 'leading party, stronger where it leads by more' }[this.layer()];
    return `${mode} · ${what}`;
  });

  legend = computed(() => {
    const d = this.data();
    if (this.layer() === 'issues') return ISSUE_BANDS.map((b) => ({ label: b.label, colour: b.colour }));
    if (this.layer() === 'reporting') return [{ label: 'None', colour: REPORTING_BANDS[0] }, { label: 'Some', colour: REPORTING_BANDS[2] }, { label: 'All', colour: REPORTING_BANDS[4] }];
    return (d?.parties ?? []).slice(0, 8).map((p) => ({ label: p, colour: partyColour(p, d!.parties, d!.partyColours) }));
  });

  /** An estimate means something only once enough units are in: at least 20, and 5% of the area */
  /** Per party: our final, the live count ahead of it, and IReV, on the same scale */
  parties = computed(() => {
    const d = this.data(), t = this.t();
    if (!d) return [];
    const names = [...new Set([...Object.keys(t.final), ...Object.keys(t.ahead), ...Object.keys(t.irev_votes), ...Object.keys(t.live_votes)])];
    const ours = (p: string) => (t.final[p] ?? 0) + (t.ahead[p] ?? 0);
    const max = Math.max(1, ...names.map((p) => Math.max(ours(p), t.irev_votes[p] ?? 0, t.live_votes[p] ?? 0)));
    const total = names.reduce((a, p) => a + ours(p), 0) || 1;
    return names.sort((a, b) => ours(b) - ours(a) || (t.live_votes[b] ?? 0) - (t.live_votes[a] ?? 0) || (t.irev_votes[b] ?? 0) - (t.irev_votes[a] ?? 0)).slice(0, 8).map((p) => ({
      party: p, colour: partyColour(p, d.parties, d.partyColours),
      final: t.final[p] ?? 0, ahead: t.ahead[p] ?? 0, ours: ours(p), irev: t.irev_votes[p] ?? 0, live: t.live_votes[p] ?? 0,
      liveW: Math.min(99.4, ((t.live_votes[p] ?? 0) / max) * 100),
      finalW: ((t.final[p] ?? 0) / max) * 100, oursW: (ours(p) / max) * 100, irevW: ((t.irev_votes[p] ?? 0) / max) * 100,
      share: Math.round((ours(p) / total) * 100),
    }));
  });

  cols = computed(() => ({
    checkin: ['Agents in place', 'Agents'], accreditation: ['Turnout', 'Accredited'], count: ['Units counted', 'Leading (estimate)'],
    ec8a: ['Units with our final', 'Leading'], irev: ['Units on IReV', 'Differ from our final'],
  } as Record<StageId, [string, string]>)[this.layer() === 'issues' ? 'checkin' : this.stage()].map((x, i) =>
    this.layer() === 'issues' ? ['Open cases', 'Urgent'][i] : x));

  rows = computed(() => {
    const d = this.data();
    if (!d) return [];
    const st = this.stage(), issues = this.layer() === 'issues';
    const lead = (a: DayArea) => {
      const v = Object.keys(a.estimate).length ? a.estimate : a.votes;
      const top = Object.entries(v).sort((x, y) => y[1] - x[1])[0];
      return top ? { p: top[0], c: partyColour(top[0], d.parties, d.partyColours) } : null;
    };
    const rows = d.children.map((a) => {
      let pct = 0, aText = '', b = '', leadColour = '';
      if (issues) { pct = Math.min(100, a.open * 20); aText = String(a.open); b = a.critical ? `${a.critical} urgent` : '—'; }
      else if (st === 'checkin') { pct = this.pct(a.checked_in, a.units); aText = this.share(a.checked_in, a.units); b = a.agents.toLocaleString(); }
      else if (st === 'accreditation') { pct = this.pct(a.accredited, a.turnout_registered); aText = a.turnout_units ? this.share(a.accredited, a.turnout_registered) : '—'; b = a.accredited ? a.accredited.toLocaleString() : '—'; }
      else if (st === 'irev') { pct = this.pct(a.irev, a.units); aText = this.share(a.irev, a.units); b = a.mismatch ? `${a.mismatch} units` : '—'; }
      else {
        const done = st === 'count' ? a.live + a.ec8a : a.ec8a;
        pct = this.pct(done, a.units); aText = this.share(done, a.units); const l = lead(a); b = l?.p ?? '—'; leadColour = l?.c ?? '';
      }
      return { code: a.code, name: a.name, pct, a: aText, b, leadColour, open: a.open, critical: a.critical };
    });
    // Worst first where it helps act: least reported, most issues
    return issues ? rows.sort((x, y) => y.open - x.open || x.name.localeCompare(y.name)) : rows.sort((x, y) => x.pct - y.pct || x.name.localeCompare(y.name));
  });
  sortNote = computed(() => this.layer() === 'issues' ? 'most open cases first' : 'least progress first');
  canDrill = computed(() => this.data()?.childLevel !== 'pu');
  kidsTitle = computed(() => {
    const lv = this.data()?.childLevel;
    if (lv === 'zone') return 'By geopolitical zone';
    return 'By ' + ({ zone: 'zone', state: 'state', senatorial: 'senatorial district', lga: 'LGA', ward: 'ward', pu: 'polling unit' }[lv ?? 'state'] ?? 'area');
  });

  /** Open cases in the area shown, most urgent first */
  caseScope = signal<'area' | 'all'>('area');
  caseFilter = signal<'open' | 'urgent' | 'new'>('open');
  readonly caseFilters = [
    { id: 'open' as const, label: 'Open', hint: 'Every open case' },
    { id: 'urgent' as const, label: 'Urgent', hint: 'Urgent and high only' },
    { id: 'new' as const, label: 'New', hint: 'Opened in the last hour' },
  ];
  /** In the area shown? A zone or a district has no code of its own in place codes: its states or LGAs stand in */
  private inArea = computed(() => {
    const d = this.data(), parent = d?.parent ?? 'NG';
    const grouped = parent.startsWith('Z-') || parent.includes('SD');
    const prefixes = grouped ? (d?.children ?? []).map((k) => k.code) : [parent];
    return (c: CaseRow) => parent === 'NG' || prefixes.some((p) => (c.pu_code ?? c.area_code).startsWith(p));
  });
  private passes(c: CaseRow, f: 'open' | 'urgent' | 'new') {
    if (f === 'urgent') return c.severity === 'critical' || c.severity === 'high';
    if (f === 'new') { this.tick(); return Date.now() - new Date(c.created_at).getTime() < 3_600_000; }
    return true;
  }
  /** How many each filter would show, in the area picked */
  caseCounts = computed(() => {
    const scoped = this.cases().filter((c) => this.caseScope() === 'all' || this.inArea()(c));
    return { open: scoped.length, urgent: scoped.filter((c) => this.passes(c, 'urgent')).length, new: scoped.filter((c) => this.passes(c, 'new')).length };
  });
  /** What the filter would show elsewhere, while following the map */
  hiddenElsewhere = computed(() => this.cases().filter((c) => !this.inArea()(c) && this.passes(c, this.caseFilter())).length);
  emptyCases = computed(() => {
    const where = this.caseScope() === 'area' ? ` in ${this.areaName()}` : '';
    return { open: `No open cases${where}.`, urgent: `Nothing urgent${where}.`, new: `No new cases${where} in the last hour.` }[this.caseFilter()];
  });
  /** The cases shown, most urgent first */
  areaCases = computed(() => {
    const scope = this.caseScope(), f = this.caseFilter();
    return this.cases().filter((c) => (scope === 'all' || this.inArea()(c)) && this.passes(c, f))
      .sort((a, b) => SEV_ORDER[a.severity] - SEV_ORDER[b.severity] || b.created_at.localeCompare(a.created_at));
  });


  constructor() {
    effect(() => { this.layer(); this.stage(); this.draw(); });
    // ?area=19-28 (from the search box): open that area; later searches move the page there too
    const route = inject(ActivatedRoute);
    this.parent = route.snapshot.queryParamMap.get('area') ?? undefined;
    let first = true;
    route.queryParamMap.subscribe((m) => { const a = m.get('area'); if (!first && a) this.open(a); first = false; });
  }

  ngAfterViewInit() {
    this.areaMap = new AreaMap(this.el().nativeElement, window.RUMFA_CONFIG.mapTiles);
    void this.load();
    let pending: ReturnType<typeof setTimeout> | null = null;
    // The figures are pushed by the server (see load); here only the open issues list, when a case changes
    this.stopLive = this.api.onChange(() => { pending ??= setTimeout(() => { pending = null; void this.loadCases(); }, 1000); }, ['cases']);
    this.timers.push(setInterval(() => void this.load(), 60_000), setInterval(() => this.tick.update((n) => n + 1), 20_000));
  }
  ngOnDestroy() { this.stopLive(); this.stopPush(); this.unfollow(); this.timers.forEach(clearInterval); this.areaMap?.destroy(); }

  private groupParam() { return [this.zones() && 'zone', this.group() === 'senatorial' && 'senatorial'].filter(Boolean).join(',') || undefined; }

  /** The whole page: on opening, going into an area, changing the grouping, and as a slow safety check */
  async load() {
    try {
      const group = this.groupParam();
      const [d, cases] = await Promise.all([
        this.api.get<DayData>('/map', { parent: this.parent, group }),
        this.api.get<CaseRow[]>('/cases', { status: 'queued,assigned,in_progress,escalated' }).catch(() => this.cases()),
      ]);
      this.show(d); this.cases.set(cases);
      // From now on the server pushes this area's figures when anything in it changes (live count taps included)
      const key = `${d.parent}|${group ?? ''}`;
      if (key !== this.followed) {
        this.unfollow();
        this.unfollow = this.api.follow({ summary: 'election-day', area: d.parent, group });
        this.followed = key;
      }
    } catch (e) { this.ui.error(e); }
  }
  private followed = '';
  private unfollow: () => void = () => undefined;
  private stopPush = this.api.onSummary((x) => {
    if (x.summary !== 'election-day' || x.area !== this.parent || (x.group ?? '') !== (this.groupParam() ?? '')) return;
    this.show(x.data as DayData);
  });
  private show(d: DayData) {
    const first = !this.data();
    this.data.set(d); this.parent = d.parent;
    if (first) this.areaMap?.resize();
    this.loadedAt.set(new Date().toISOString());
    this.draw();
  }
  /** Open issues: only the list, when a case changes (the map's counts come with the pushed figures) */
  private async loadCases() {
    const cases = await this.api.get<CaseRow[]>('/cases', { status: 'queued,assigned,in_progress,escalated' }).catch(() => null);
    if (cases) this.cases.set(cases);
  }

  /** Goes into (or back up to) an area, and back to the top so the map and path are in view */
  open(code: string) {
    this.parent = code;
    void this.load();
    document.querySelector('mat-sidenav-content')?.scrollTo({ top: 0, behavior: 'smooth' });
  }
  setZones(on: boolean) {
    this.zones.set(on); write('rumfa.map.zones', on ? '1' : '0');
    // From a zone, "States" goes back to the whole country
    if (!on && this.parent?.startsWith('Z-')) this.parent = 'NG';
    void this.load();
  }
  setGroup(g: 'lga' | 'senatorial') {
    this.group.set(g); write('rumfa.map.group', g);
    // From a district, "LGAs" goes back to the whole state
    if (g === 'lga' && this.parent?.includes('SD')) this.parent = this.parent.slice(0, 2);
    void this.load();
  }
  pickStage(id: StageId) { this.pickedStage.set(this.pickedStage() === id ? null : id); }
  pickLayer(l: MapLayer) { this.pickedLayer.set(this.pickedLayer() === l ? null : l); }

  /** The map's "reporting" colours follow the stage: agents in place, units sending turnout, units counted… */
  private draw() {
    const d = this.data();
    if (!d || !this.areaMap) return;
    const st = this.stage();
    const reported = (a: DayArea) => st === 'checkin' ? a.checked_in : st === 'accreditation' ? a.turnout_units
      : st === 'irev' ? a.irev : st === 'ec8a' ? a.ec8a : a.reported;
    const shown: MapData = this.layer() === 'reporting' ? { ...d, children: d.children.map((a) => ({ ...a, reported: reported(a) })) } : d;
    this.areaMap.render(shown, this.layer(), (a) => { if (d.childLevel !== 'pu') this.open(a.code); });
  }

  share(a: number, b: number) { return this.pctLabel(b ? a / b : 0); }
  pct(a: number, b: number) { return b ? Math.min(100, Math.round((a / b) * 100)) : 0; }
  sevName(s: string) { return ({ critical: 'Urgent', high: 'High', medium: 'Medium', low: 'Low' } as Record<string, string>)[s] ?? s; }
  /** INEC's code for a state, LGA, ward or unit (19, 19-28, 19-28-02, 19-28-02-003); zones and districts have none */
  inecCode(code: string) { return /^\d{2}(-\d{2,3}){0,3}$/.test(code) ? code : null; }
  place(c: CaseRow) { return (c.where && placeLine(c.where, false)) || c.pu_code || c.area_code; }
}

function read(k: string) { try { return localStorage.getItem(k); } catch { return null; } }
function write(k: string, v: string) { try { localStorage.setItem(k, v); } catch { /* private mode */ } }
