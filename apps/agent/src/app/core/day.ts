import { UnitLocations } from './unit-location';
import type { DayQuestion, UnitStage } from '@rumfa/shared';
import { UnitDay } from './unit-day';
import { Injectable, computed, effect, inject, untracked } from '@angular/core';
import type { UnitFigures } from '@rumfa/shared';
import { Api } from './api';
import { Checkin } from './checkin';
import { CHECKLIST, Checklist, DAY_STAGES, STAGES, stagesOf, type ChecklistItem, type DayStage, type Phase } from './checklist';
import { Clock } from './clock';
import { IrevChecks } from './irev-checks';
import { ResultStatus } from './result-status';
import { LiveCount } from './live-count';
import { Outbox } from './outbox';
import { type Stage, UnitFiguresService } from './unit-figures';

/** One thing to do in a stage: a check-in, a question, a time, figures to send, or a page to open. */
export type Task =
  | { kind: 'checkin' }
  | { kind: 'question'; item: ChecklistItem }
  | { kind: 'figures'; stage: Stage; fields: (keyof UnitFigures)[] }
  | { kind: 'accreditation' }
  | { kind: 'count' }
  | { kind: 'result' }
  | { kind: 'irev' }
  | { kind: 'report' }
  | { kind: 'pin' }
  /** The unit moving on (voting started, voting closed…): the agent taps it when it happens; what follows waits for it */
  | { kind: 'stage'; to: UnitStage; event: string; ask: string };

const Q = (code: string): Task => ({ kind: 'question', item: CHECKLIST.find((i) => i.code === code)! });

const S = (to: UnitStage, event: string, ask: string): Task => ({ kind: 'stage', to, event, ask });

/** What each stage asks, in the order it happens. A stage step (voting started…) holds back what comes after it. */
const TASKS: Record<DayStage, Task[]> = {
  ready: [Q('unit_confirmed'), { kind: 'pin' }, Q('agent_tag'), Q('training_done')],
  eve: [Q('phone_ready'), Q('data_received')],
  opening: [{ kind: 'checkin' }, Q('agent_allowed'), Q('officials_present'), Q('materials_present'), Q('security_present'),
    { kind: 'figures', stage: 'setup', fields: ['registered', 'ballots_received'] }],
  // Accreditation and voting go together (BVAS); the BVAS is asked about only once voting has started; the closing
  // figures are announced when voting ends
  voting: [S('voting', 'voting_started', 'Has voting started?'), { kind: 'accreditation' }, Q('bvas_working'),
    S('closed', 'voting_closed', 'Has voting closed?'), Q('voters_turned_away'),
    { kind: 'figures', stage: 'close', fields: ['accredited', 'unused', 'spoiled'] }],
  counting: [S('counting', 'counting_started', 'Has counting started?'), Q('count_public'), { kind: 'count' },
    S('announced', 'result_announced', 'Has the result been announced?'), { kind: 'result' }, Q('ec8a_signed')],
  leave: [Q('ec60e_posted'), Q('irev_upload')],
  sheet: [Q('ec8a_handed'), { kind: 'irev' }],
  witness: [{ kind: 'report' }],
  stipend: [Q('stipend_received')],
};
const AGENT_ONLY = new Set(['figures', 'accreditation', 'count', 'result', 'irev', 'pin']);


/**
 * Where the agent is in the polling-unit day: which tasks of each stage are done, what is left, and the stage
 * they are in now (the first unfinished one after the furthest they have started). Shared by the home screen
 * and "My polling unit".
 */
@Injectable({ providedIn: 'root' })
export class DayJourney {
  private api = inject(Api);
  private ci = inject(Checkin);
  private cl = inject(Checklist);
  private figs = inject(UnitFiguresService);
  private lc = inject(LiveCount);
  private outbox = inject(Outbox);
  private irev = inject(IrevChecks);
  private results = inject(ResultStatus);
  private clock = inject(Clock);
  private loc = inject(UnitLocations);
  private unit = inject(UnitDay);

  /**
   * What the agent already sent shows the unit further on than its stage (a voting start time, a live count, a
   * result: phones from before stages, or a step not tapped): the phone tells the server the steps in between,
   * with the times it knows, so the room's timeline and later reports (BVAS stopped…) fit.
   */
  private catching = false;
  private catchUp = effect(() => {
    if (!this.api.atUnit()) return;
    const st = this.unit.stage();
    if (!['setup', 'voting', 'closed', 'counting'].includes(st)) return;
    const a = this.cl.answers(), lc = this.lc.state(), sent = this.resultSent();
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });
    const at = (hhmm?: string) => { const d = hhmm ? new Date(`${today}T${hhmm}:00+01:00`) : new Date(); return isNaN(d.getTime()) || d.getTime() > Date.now() ? new Date() : d; };
    const steps: [UnitStage, string, Date, boolean][] = [
      ['voting', 'voting_started', at(a['start_time']), !!a['start_time']],
      ['closed', 'voting_closed', at(a['voting_ended']), !!a['voting_ended']],
      ['counting', 'counting_started', lc?.seq ? new Date(Math.min(lc.startedAt, Date.now())) : new Date(), !!lc?.seq],
      ['announced', 'result_announced', new Date(), sent],
    ];
    // Only up to the furthest step the agent's own reports show
    let last = -1;
    steps.forEach(([, , , shown], i) => { if (shown) last = i; });
    if (last < 0) return;
    if (this.catching) return;
    this.catching = true;
    untracked(() => {
      void (async () => {
        try { for (const [stage, code, when] of steps.slice(0, last + 1)) if (!this.unit.reached(stage)) await this.unit.report(code, { at: when }); }
        finally { this.catching = false; }
      })();
    });
  });

  readonly resultSent = computed(() => this.outbox.items().some((i) => i.kind === 'result') || this.figs.latest().total_valid != null);
  readonly countDone = computed(() => !!this.lc.state()?.done || this.resultSent());

  tasksOf(id: DayStage): Task[] {
    this.unit.template();
    // Voting did not hold, or was cancelled: there is no sheet to keep or compare
    if (id === 'sheet' && this.unit.ended()) return [];
    const extra = this.unit.extraQuestions(KNOWN).filter((q) => (q.phase === 'day' ? CARD_OF[q.stage] : q.stage) === id).map(asItem);
    return [...TASKS[id], ...extra.map((item): Task => ({ kind: 'question', item }))]
      .filter((t) => this.api.isAgent() || !AGENT_ONLY.has(t.kind))
      .filter((t) => t.kind !== 'question' || !this.unit.isOff(t.item.code));
  }

  /** The unit has reached a stage: the agent said so, or what they sent shows it (older phones answered times) */
  reached(st: UnitStage): boolean {
    if (this.unit.reached(st)) return true;
    const a = this.cl.answers();
    switch (st) {
      case 'voting': return !!a['start_time'] || this.reached('closed');
      case 'closed': return !!a['voting_ended'] || this.reached('counting');
      case 'counting': return !!this.lc.state()?.seq || this.reached('announced');
      case 'announced': return this.resultSent();
      default: return false;
    }
  }
  /** A task that waits for a stage step before it in its card ("after voting has started") */
  waitsFor(id: DayStage, task: Task): Extract<Task, { kind: 'stage' }> | null {
    for (const t of this.tasksOf(id)) {
      if (t === task) return null;
      if (t.kind === 'stage' && !this.reached(t.to)) return t;
    }
    return null;
  }

  figuresDone(stage: Stage) {
    const l = this.figs.latest();
    return stage === 'setup' ? l.registered != null && l.ballots_received != null : this.figs.final() && l.unused != null && l.spoiled != null;
  }

  /** Done, not done, or null for optional tasks */
  taskDone(task: Task): boolean | null {
    switch (task.kind) {
      case 'checkin': return this.ci.checkedIn() && !this.ci.onlyOutside();
      case 'question': return this.cl.status(task.item) !== 'todo';
      case 'figures': return this.figuresDone(task.stage);
      case 'accreditation': return this.figs.accreditationUpdates().length > 0;
      case 'count': return this.countDone();
      case 'result': return this.resultSent();
      case 'irev': { const s = this.irev.list()[0]?.status; return s === 'matches' || s === 'differs' || s === 'unclear'; }
      case 'report': return null;
      // known by anyone (my pin, my coordinator's, INEC's): directions work
      case 'pin': return this.loc.known();
      case 'stage': return this.reached(task.to);
    }
  }
  left(id: DayStage) { return this.tasksOf(id).filter((t) => this.taskDone(t) === false).length; }
  stageDone(id: DayStage) { return this.left(id) === 0 && !this.optional(id); }
  /** A stage with nothing required (only optional things, like a statement): never "done", never "left" */
  optional(id: DayStage) { const t = this.tasksOf(id); return !t.length || t.every((x) => this.taskDone(x) === null); }
  progressed(id: DayStage) { return this.tasksOf(id).some((t) => this.taskDone(t) === true); }

  readonly current = computed<DayStage | null>(() => {
    this.unit.stage(); this.unit.template(); this.cl.answers(); this.figs.history(); this.ci.state(); this.lc.state(); this.resultSent();
    let furthest = -1;
    DAY_STAGES.forEach((s, i) => { if (this.progressed(s.id)) furthest = i; });
    const after = DAY_STAGES.slice(Math.max(0, furthest)).find((s) => !this.stageDone(s.id));
    return (after ?? DAY_STAGES.find((s) => !this.stageDone(s.id)))?.id ?? null;
  });
  readonly doneStages = computed(() => { this.unit.stage(); this.cl.answers(); this.figs.history(); this.ci.state(); this.lc.state(); this.resultSent();
    return DAY_STAGES.filter((s) => this.stageDone(s.id)).length; });
  /** Unanswered tasks in stages before the current one (asked about on the home screen) */
  readonly leftBehind = computed(() => {
    const c = this.current(); this.cl.answers(); this.figs.history();
    const ci = DAY_STAGES.findIndex((s) => s.id === c);
    return DAY_STAGES.slice(0, ci < 0 ? DAY_STAGES.length : ci).reduce((n, s) => n + this.left(s.id), 0);
  });

  /** Every moment of election day done */
  readonly dayDone = computed(() => { this.deps(); return this.unit.ended() || DAY_STAGES.every((s) => this.stageDone(s.id)); });

  /**
   * The phase the agent is in, from the organisation's check-in window: before it opens (and before they check in),
   * election day, then after it closes or once every election-day moment is done. An IReV sheet waiting to be
   * compared also means "after", since that is where it is; a result check that needs the agent means election day.
   */
  readonly phase = computed<Phase>(() => {
    this.deps(); this.clock.min();
    const w = this.ci.state().window;
    // A result check that needs the agent keeps them on election day, where it is settled
    if (this.results.check() === 'action') return 'day';
    if (this.irev.pending().length || this.dayDone()) return 'after';
    if (!w || w.anyDay) return 'day';
    const now = Date.now();
    if (now >= Date.parse(w.closesAt)) return 'after';
    if (now < Date.parse(w.opensAt) && !this.ci.checkedIn()) return 'before';
    return 'day';
  });

  /** Whole days until election day, from the check-in window (null when unknown) */
  readonly daysToGo = computed<number | null>(() => {
    this.clock.min();
    const d = this.ci.state().window?.electionDate;
    if (!d) return null;
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });
    return Math.round((Date.parse(d.slice(0, 10)) - Date.parse(today)) / 86_400_000);
  });

  /** The stage to work on in a phase: election day follows `current`; the others, their first unfinished stage */
  currentIn(phase: Phase): DayStage | null {
    if (phase === 'day') return this.current();
    this.deps();
    return stagesOf(phase).find((s) => this.left(s.id) > 0)?.id ?? null;
  }
  phaseOf(id: DayStage): Phase { return STAGES.find((s) => s.id === id)!.phase; }

  private deps() { this.unit.stage(); this.unit.template(); this.cl.answers(); this.figs.history(); this.ci.state(); this.lc.state(); this.resultSent(); this.irev.list(); }
}

/** Template questions (from Console) that the app has no built-in card for: shown in the card of their stage */
const KNOWN = new Set(CHECKLIST.map((i) => i.code));
const CARD_OF: Record<string, DayStage> = { setup: 'opening', voting: 'voting', stopped: 'voting', closed: 'voting', counting: 'counting', announced: 'counting', done: 'leave' };
function asItem(q: DayQuestion): ChecklistItem {
  const stage = (q.phase === 'day' ? CARD_OF[q.stage] : q.stage) as DayStage;
  return { code: q.code, text: q.text, hint: q.hint, kind: q.kind === 'time' ? 'time' : q.kind === 'number' ? 'number' : 'yesno', stage,
    problem: q.problem, yes: q.yes, no: q.no, group: STAGES.find((s) => s.id === stage)?.title ?? '' };
}

export { CHECKLIST };
export type { ChecklistItem };
