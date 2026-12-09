import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { DAY_EVENTS, DEFAULT_DAY_TEMPLATE, UNIT_STAGE_ENDS, UNIT_STRIP, dayEvent, eventsFor, type DayQuestion, type DayTemplate, type UnitStage } from '@rumfa/shared';
import { Api } from './api';
import { Outbox } from './outbox';

/** Something that happened at the unit, as the phone knows it (sent or still waiting) */
export interface UnitEventLocal { id: string; code: string; at: string; note?: string | null; reason?: string | null; stage_after: UnitStage; by?: string | null; pending?: boolean }
interface Saved { stage: UnitStage; since: string | null; stoppedBy: 'bvas' | 'other' | null; backTo: UnitStage | null; events: UnitEventLocal[];
  template: DayTemplate | null; version: number }

/** Where a unit stage's questions sit among the cards of the Today tab */
export const STAGE_CARD: Record<string, string> = {
  setup: 'opening', voting: 'voting', stopped: 'voting', closed: 'voting', counting: 'counting', announced: 'counting', done: 'leave',
};

/**
 * The polling unit's day as the agent reports it: the stage it is in (setting up, voting, stopped, counting…),
 * every event with its time, and the questions template the organisation's election uses. Kept on the phone, so
 * the stage moves the moment the agent taps, with or without signal; the event follows through the outbox and the
 * server opens or closes cases from it ("BVAS stopped", then "Working again: replaced by the ward officer").
 */
@Injectable({ providedIn: 'root' })
export class UnitDay {
  private api = inject(Api);
  private outbox = inject(Outbox);
  private s = signal<Saved>({ stage: 'setup', since: null, stoppedBy: null, backTo: null, events: [], template: null, version: 0 });

  readonly stage = computed(() => this.s().stage);
  readonly since = computed(() => this.s().since);
  readonly stoppedBy = computed(() => this.s().stoppedBy);
  readonly backTo = computed(() => this.s().backTo);
  readonly events = computed(() => this.s().events);
  readonly template = computed<DayTemplate>(() => this.s().template ?? DEFAULT_DAY_TEMPLATE);
  readonly ended = computed(() => (['not_held', 'cancelled'] as UnitStage[]).includes(this.stage()));
  readonly postponed = computed(() => this.stage() === 'postponed');
  /** Events the agent can report now, in the template's order */
  readonly available = computed(() => eventsFor(this.stage(), this.template(), this.stoppedBy()));
  /** Position on the six-step strip (a stop counts as the stage it interrupted) */
  readonly stripIndex = computed(() => {
    const st = this.stage() === 'stopped' ? (this.backTo() ?? 'voting') : this.stage();
    return UNIT_STRIP.indexOf(st as UnitStage);
  });
  /** The stage has reached this one on the main path (voting, counting…) */
  reached(st: UnitStage) { const i = this.stripIndex(); return i >= 0 && i >= UNIT_STRIP.indexOf(st); }

  private key = () => { const me = this.api.me(); return me?.area_code ? `rumfa.unitday.${me.tenant_id}.${me.id}.${me.area_code}` : null; };

  constructor() {
    effect(() => {
      const k = this.key();
      if (!k) return;
      untracked(() => {
        try { const v = JSON.parse(localStorage.getItem(k) ?? 'null'); if (v) this.s.set(v); } catch { /* fresh */ }
        void this.load();
      });
    });
  }

  /** From the server: the stage (unless the phone has events still to send) and the template */
  async load() {
    if (!this.api.me()?.area_code) return;
    const [unit, tpl] = await Promise.all([
      this.api.get<any>('/day/unit').catch(() => null),
      this.api.get<{ template: DayTemplate; version: number }>('/day/template').catch(() => null),
    ]);
    const cur = this.s();
    const pending = cur.events.filter((e) => e.pending && this.outbox.items().some((i) => i.id === e.id && i.status !== 'sent'));
    const next = { ...cur };
    if (tpl) { next.template = tpl.template; next.version = tpl.version; }
    if (unit && !pending.length) {
      next.stage = unit.stage; next.since = unit.since; next.stoppedBy = unit.stoppedBy; next.backTo = unit.backTo;
      next.events = (unit.events ?? []).map((e: any) => ({ id: e.id, code: e.code, at: e.happened_at, note: e.note, reason: e.reason, stage_after: e.stage_after, by: e.by }));
    }
    this.save(next);
  }

  label(code: string) { return this.template().events.labels[code] || dayEvent(code)?.label || this.template().custom.find((c) => c.code === code)?.label || code; }

  /** The agent reports an event: the stage moves on the phone at once, the server hears it through the outbox */
  async report(code: string, opts: { note?: string; reason?: string; at?: Date } = {}) {
    const me = this.api.me();
    if (!me?.area_code) return;
    const def = dayEvent(code);
    const cur = this.s();
    const at = (opts.at ?? new Date()).toISOString();
    let stage = cur.stage, backTo = cur.backTo, stoppedBy = cur.stoppedBy, since = cur.since;
    if (def?.to && def.from.includes(cur.stage)) {
      const to: UnitStage = def.to === 'back' ? (cur.backTo ?? 'voting') : def.to;
      if (to === 'stopped') { backTo = cur.stage; stoppedBy = code === 'bvas_stopped' ? 'bvas' : 'other'; } else { backTo = null; stoppedBy = null; }
      stage = to; since = at;
    }
    const item = await this.outbox.add('day_event', { pu: me.area_code, code, at, note: opts.note || undefined, reason: opts.reason || undefined }, this.label(code));
    const ev: UnitEventLocal = { id: item.id, code, at, note: opts.note ?? null, reason: opts.reason ?? null, stage_after: stage, by: me.full_name ?? null, pending: true };
    this.save({ ...cur, stage, backTo, stoppedBy, since, events: [...cur.events, ev].sort((a, b) => a.at.localeCompare(b.at)) });
  }

  /** Template questions the app does not know by code (added in Console), as checklist items for a card */
  extraQuestions(known: Set<string>): DayQuestion[] {
    return this.template().questions.filter((q) => !q.off && !known.has(q.code));
  }
  /** A built-in question switched off in Console */
  isOff(code: string) { return !!this.template().questions.find((q) => q.code === code)?.off; }
  question(code: string) { return this.template().questions.find((q) => q.code === code); }

  /** Minutes the unit has been stopped (for "Stopped for 25 min") */
  stoppedFor(now = Date.now()) { const s = this.since(); return this.stage() === 'stopped' && s ? Math.max(0, Math.round((now - Date.parse(s)) / 60_000)) : 0; }

  private save(v: Saved) {
    this.s.set(v);
    const k = this.key();
    if (k) try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* full: still sent */ }
  }
}

export { DAY_EVENTS, UNIT_STAGE_ENDS };
