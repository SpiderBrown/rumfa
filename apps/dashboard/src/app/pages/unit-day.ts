import { Component, computed, inject, signal } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { MatIconModule } from '@angular/material/icon';
import { DAY_EVENTS, UNIT_STAGE_TITLES, UNIT_STRIP, type UnitStage } from '@rumfa/shared';
import { Api } from '../core/api';
import { AgoPipe } from '../core/ui';

interface Line { at: string; title: string; detail?: string; icon: string; tone: 'ok' | 'bad' | 'plain' | 'wait'; by?: string | null }
type Figs = { registered?: number | null; accredited?: number | null; rejected?: number | null; total_valid?: number | null; votes?: Record<string, number> } | null;

const ROWS: { key: 'registered' | 'accredited' | 'rejected' | 'total_valid'; label: string }[] = [
  { key: 'registered', label: 'Registered' }, { key: 'accredited', label: 'Accredited' }, { key: 'rejected', label: 'Rejected' }, { key: 'total_valid', label: 'Total valid' },
];

/**
 * One polling unit's election day for the situation room: where it stands now, everything that happened in order
 * (stops with how long they lasted and how they ended), the result from the three places it comes from (what the
 * agent typed, what Claude read on their sheet photo, what INEC put on IReV) side by side, and the cases at the
 * unit with who closed them.
 */
@Component({
  selector: 'app-unit-day',
  imports: [RouterLink, MatIconModule, AgoPipe],
  template: `
  @if (d(); as d) {
    <div class="head">
      <div><h1>{{ unit()?.name ?? pu }}</h1><span class="sub">{{ pu }}@if (unit(); as u) { · {{ u.ward_name }} ward · {{ u.lga_name }} }</span></div>
      <span class="spacer"></span>
      <span class="stage" [class]="'stage ' + d.stage">{{ stageTitle(d.stage) }}@if (d.since) { · {{ d.since | ago }} }</span>
    </div>
    <div class="strip">
      @for (st of strip; track st; let i = $index) {
        <span [class.done]="i < stripIndex()" [class.now]="i === stripIndex()" [class.stop]="i === stripIndex() && d.stage === 'stopped'"><i></i><small>{{ stageTitle(st) }}</small></span>
      }
    </div>

    <div class="cols">
      <section class="card">
        <h2>What happened</h2>
        <ol class="tl">
          @for (l of lines(); track $index) {
            <li [class]="l.tone"><span class="t">{{ time(l.at) }}</span><mat-icon>{{ l.icon }}</mat-icon>
              <span class="x"><b>{{ l.title }}</b>@if (l.detail || l.by) { <small>{{ joined(l) }}</small> }</span></li>
          } @empty { <li class="plain"><span class="x"><small>Nothing reported yet.</small></span></li> }
        </ol>
      </section>

      <div class="side">
        <section class="card">
          <h2>The result, three ways</h2>
          @if (sources(); as s) {
            <table class="cmp">
              <thead><tr><th></th><th>Agent typed</th><th>Sheet photo read</th><th>IReV</th></tr></thead>
              <tbody>
                @for (r of rows; track r.key) {
                  <tr><td>{{ r.label }}</td>
                    @for (f of [s.agent, s.read, s.irev]; track $index) { <td [class.diff]="differs(r.key, f)">{{ f?.[r.key] ?? '–' }}</td> }</tr>
                }
                @for (p of parties(); track p) {
                  <tr><td><b>{{ p }}</b></td>
                    @for (f of [s.agent, s.read, s.irev]; track $index) { <td [class.diff]="differsVote(p, f)">{{ f ? (f.votes?.[p] ?? 0) : '–' }}</td> }</tr>
                }
              </tbody>
            </table>
            <p class="note">{{ sheetLine() }} · {{ irevLine() }}</p>
          }
        </section>

        <section class="card">
          <h2>Cases at this unit</h2>
          @for (c of d.cases; track c.id) {
            <a class="case" [routerLink]="['/room/case', c.id]">
              <span class="sev" [class]="'sev ' + c.severity">{{ c.severity }}</span>
              <span class="ct"><b>{{ c.title }}</b>
                <small>{{ c.status }}@if (c.closed_at) { · closed {{ c.closed_at | ago }}@if (c.at_unit) { from the agent's report } @else if (c.closed_by) { by {{ c.closed_by }} } }
                  @if (c.outcome) { · {{ c.outcome }} }</small></span>
            </a>
          } @empty { <p class="note">No cases.</p> }
        </section>
      </div>
    </div>
  } @else if (error()) { <p class="note">{{ error() }}</p> }`,
  styles: `
    :host { display: block; padding: 20px 24px; }
    .head { display: flex; align-items: center; gap: 12px; } h1 { margin: 0; font-size: 24px; } .sub { color: #64748b; font-size: 14px; } .spacer { flex: 1; }
    .stage { padding: 6px 12px; border-radius: 999px; background: #e0f2f1; color: #0f5c55; font-weight: 700; }
    .stage.stopped, .stage.cancelled, .stage.not_held { background: #fee2e2; color: #991b1b; } .stage.postponed { background: #f1f5f9; color: #334155; }
    .strip { display: flex; gap: 4px; margin: 16px 0; }
    .strip span { flex: 1; display: flex; flex-direction: column; gap: 4px; } .strip i { height: 6px; border-radius: 3px; background: #e2e8f0; }
    .strip small { font-size: 12px; color: #94a3b8; font-weight: 600; } .strip .done i { background: #0f766e; } .strip .now i { background: #f59e0b; }
    .strip .now small { color: #0f172a; } .strip .stop i { background: #dc2626; }
    .cols { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.1fr); gap: 16px; align-items: start; }
    .side { display: flex; flex-direction: column; gap: 16px; }
    .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 14px; padding: 16px; } h2 { margin: 0 0 10px; font-size: 16px; }
    .tl { list-style: none; margin: 0; padding: 0; }
    .tl li { display: grid; grid-template-columns: 70px 28px 1fr; gap: 8px; padding: 7px 0; border-bottom: 1px solid #f1f5f9; align-items: start; }
    .tl .t { color: #64748b; font-size: 13px; font-weight: 600; text-align: right; padding-top: 2px; }
    .tl mat-icon { font-size: 20px; width: 20px; height: 20px; color: #64748b; }
    .tl li.ok mat-icon { color: #15803d; } .tl li.bad mat-icon { color: #b91c1c; } .tl li.wait mat-icon { color: #b45309; }
    .x { display: flex; flex-direction: column; } .x b { font-size: 14px; } .x small { color: #64748b; font-size: 12.5px; }
    .cmp { width: 100%; border-collapse: collapse; font-size: 14px; }
    .cmp th { text-align: right; font-size: 12px; color: #64748b; padding: 4px 8px; } .cmp th:first-child { text-align: left; }
    .cmp td { text-align: right; padding: 6px 8px; border-bottom: 1px solid #f1f5f9; font-variant-numeric: tabular-nums; } .cmp td:first-child { text-align: left; }
    .cmp td.diff { background: #fee2e2; font-weight: 800; color: #991b1b; }
    .note { color: #64748b; font-size: 13px; margin: 8px 0 0; }
    .case { display: flex; gap: 10px; align-items: flex-start; padding: 8px 0; border-bottom: 1px solid #f1f5f9; text-decoration: none; color: inherit; }
    .sev { font-size: 11px; font-weight: 800; text-transform: uppercase; padding: 2px 6px; border-radius: 6px; background: #f1f5f9; }
    .sev.critical { background: #fee2e2; color: #991b1b; } .sev.high { background: #ffedd5; color: #9a3412; }
    .ct { display: flex; flex-direction: column; } .ct small { color: #64748b; }
  `,
})
export class UnitDayPage {
  private api = inject(Api);
  pu = inject(ActivatedRoute).snapshot.paramMap.get('pu') ?? '';
  d = signal<any | null>(null);
  unit = signal<any | null>(null);
  team = signal<any | null>(null);
  error = signal('');
  strip = UNIT_STRIP;
  rows = ROWS;

  constructor() { void this.load(); }
  async load() {
    try {
      const [d, t] = await Promise.all([this.api.get(`/day/timeline/${this.pu}`), this.api.get(`/team/unit/${this.pu}`).catch(() => null)]);
      this.d.set(d); this.team.set(t); this.unit.set(t?.unit ?? null);
    } catch (e) { this.error.set((e as Error).message); }
  }

  stageTitle(st: string) { return UNIT_STAGE_TITLES[st as UnitStage] ?? st; }
  stripIndex = computed(() => { const d = this.d(); if (!d) return -1; return UNIT_STRIP.indexOf((d.stage === 'stopped' ? 'voting' : d.stage) as UnitStage); });

  sources = computed(() => {
    const d = this.d(); if (!d) return null;
    const last = d.results?.at(-1) ?? null;
    return { agent: last as Figs, read: (d.read?.figures ?? null) as Figs, irev: (d.irev?.figures ?? null) as Figs, last };
  });
  parties = computed(() => { const s = this.sources(); return [...new Set([s?.agent, s?.read, s?.irev].flatMap((f) => Object.keys(f?.votes ?? {})))]; });
  differs(k: keyof NonNullable<Figs>, f: Figs) { const a = this.sources()?.agent; return !!f && !!a && f !== a && f[k] != null && a[k] != null && Number(f[k]) !== Number(a[k]); }
  differsVote(p: string, f: Figs) { const a = this.sources()?.agent; return !!f && !!a && f !== a && Number(f.votes?.[p] ?? 0) !== Number(a.votes?.[p] ?? 0); }
  sheetLine() {
    const r = this.sources()?.last; if (!r) return 'No result from the agent yet';
    return ({ reading: 'Sheet photo being read', matches: 'Sheet photo matches what the agent typed', differs: 'Sheet photo differs from what the agent typed',
      unreadable: 'Sheet photo could not be read', wrong_unit: "Sheet photo is another unit's", not_read: 'Sheet photo not read' } as Record<string, string>)[r.sheet_status] ?? (r.has_photo ? 'Sheet photo sent' : 'No sheet photo');
  }
  irevLine() {
    const i = this.d()?.irev; if (!i?.first_seen_at) return 'Not on IReV yet';
    return i.compare === 'verified' ? 'IReV matches' : i.compare === 'mismatch' ? 'IReV differs' : 'On IReV';
  }

  lines = computed<Line[]>(() => {
    const d = this.d(); if (!d) return [];
    const out: Line[] = [];
    let stopAt: string | null = null;
    for (const e of d.events ?? []) {
      const def = DAY_EVENTS.find((x) => x.code === e.code);
      const reason = def?.reasons?.find((r) => r.code === e.reason)?.label;
      let detail = [reason, e.note].filter(Boolean).join(' · ');
      if (def?.to === 'stopped') stopAt = e.at;
      if (def?.resolves && stopAt) { detail = [`stopped for ${this.mins(Date.parse(e.at) - Date.parse(stopAt))}`, detail].filter(Boolean).join(' · '); stopAt = null; }
      if (e.late) detail = [detail, 'reported late, did not change the stage'].filter(Boolean).join(' · ');
      out.push({ at: e.at, title: def?.label ?? e.code, detail: detail || undefined, by: e.by,
        icon: def?.to === 'stopped' ? 'pause_circle' : def?.tone === 'bad' ? 'warning' : def?.tone === 'go' ? 'check_circle' : 'flag',
        tone: def?.tone === 'go' ? 'ok' : def?.tone === 'bad' || def?.to === 'stopped' ? 'bad' : 'plain' });
    }
    if (stopAt) out.push({ at: new Date().toISOString(), title: 'Still stopped', detail: this.mins(Date.now() - Date.parse(stopAt)), icon: 'hourglass_top', tone: 'wait' });
    for (const c of d.checkins ?? []) out.push({ at: c.at, title: c.inside === false ? 'Checked in outside the area' : 'Checked in', by: c.by, icon: 'location_on', tone: c.inside === false ? 'wait' : 'ok' });
    for (const a of d.answers ?? []) {
      const q = d.questions?.find((x: any) => x.code === a.item_code); const v = a.answer?.value;
      if (a.item_code === 'materials_missing') { out.push({ at: a.at, title: 'Materials missing', detail: String(v), by: a.by, icon: 'inventory_2', tone: 'bad' }); continue; }
      if (!q || (v !== 'yes' && v !== 'no')) continue;
      out.push({ at: a.at, title: q.text, detail: v === 'yes' ? q.yes ?? 'Yes' : q.no ?? 'No', by: a.by, icon: v === 'no' ? 'error' : 'check', tone: v === 'no' ? (q.problem ? 'bad' : 'wait') : 'ok' });
    }
    for (const f of d.figures ?? []) out.push({ at: f.at, title: f.stage === 'accreditation' ? `Accredited so far: ${f.figures?.accredited}` : `Figures (${f.stage})`,
      detail: f.stage === 'accreditation' ? undefined : Object.entries(f.figures ?? {}).map(([k, v]) => `${k.replace(/_/g, ' ')} ${v}`).join(' · '), icon: 'groups', tone: 'plain' });
    for (const r of d.results ?? []) {
      out.push({ at: r.at, title: `Result sent${r.version > 1 ? ` (version ${r.version})` : ''}`, detail: `valid votes ${r.total_valid}${r.has_photo ? ' · with sheet photo' : ''}`, by: r.by, icon: 'description', tone: 'ok' });
      if (r.sheet_read_at) out.push({ at: r.sheet_read_at, title: `Sheet read: ${r.sheet_status}`, detail: r.sheet_note ?? undefined, icon: 'document_scanner', tone: r.sheet_status === 'matches' ? 'ok' : 'wait' });
    }
    if (d.irev?.first_seen_at) out.push({ at: d.irev.first_seen_at, title: 'Sheet on IReV', detail: this.irevLine(), icon: 'cloud_done', tone: d.irev.compare === 'mismatch' ? 'bad' : 'ok' });
    for (const c of d.cases ?? []) {
      out.push({ at: c.created_at, title: `Case: ${c.title}`, icon: 'shield', tone: 'wait' });
      if (c.closed_at || c.resolved_at) out.push({ at: c.closed_at ?? c.resolved_at, title: c.at_unit ? 'Case closed from the agent\'s report' : 'Case closed',
        detail: c.outcome ?? undefined, by: c.closed_by, icon: 'task_alt', tone: 'ok' });
    }
    return out.sort((a, b) => a.at.localeCompare(b.at));
  });

  joined(l: Line) { return [l.detail, l.by].filter(Boolean).join(' · '); }
  mins(ms: number) { const n = Math.max(0, Math.round(ms / 60_000)); return n < 60 ? `${n} min` : `${Math.floor(n / 60)} h ${n % 60} min`; }
  time(iso: string) {
    const d = new Date(iso), today = new Date().toDateString() === d.toDateString();
    return d.toLocaleString('en-GB', { timeZone: 'Africa/Lagos', ...(today ? {} : { day: 'numeric', month: 'short' }), hour: 'numeric', minute: '2-digit', hour12: true });
  }
}
