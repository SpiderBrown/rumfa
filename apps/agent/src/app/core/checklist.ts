import { Injectable, computed, effect, inject, signal } from '@angular/core';
import { Api } from './api';
import { Outbox } from './outbox';

/**
 * An agent's election in three phases: getting ready in the days before, the polling-unit day itself (four moments
 * in INEC's order), and what follows the result. Every checklist question, figure and time belongs to one stage.
 */
export type Phase = 'before' | 'day' | 'after';
export type DayStage = 'ready' | 'eve' | 'opening' | 'voting' | 'counting' | 'leave' | 'sheet' | 'witness' | 'stipend';
export const PHASES: { id: Phase; title: string; section: string }[] = [
  { id: 'before', title: 'Before', section: 'Before election day' },
  { id: 'day', title: 'Election day', section: 'At your polling unit' },
  { id: 'after', title: 'After', section: 'After the result' },
];
export const STAGES: { id: DayStage; phase: Phase; title: string; when: string }[] = [
  { id: 'ready', phase: 'before', title: 'Get ready', when: 'Do these in the days before' },
  { id: 'eve', phase: 'before', title: 'The night before', when: 'Phone charged, data, be there by 7:30 am' },
  // Election day: arrival and setup are one moment (before the first voter); with BVAS, accreditation and voting
  // happen together, voter by voter, until the close of poll; counting runs straight into the announced result.
  { id: 'opening', phase: 'day', title: 'Opening', when: 'Arrive, check in, officials and materials' },
  { id: 'voting', phase: 'day', title: 'Voting', when: 'From the first voter to the close of poll' },
  { id: 'counting', phase: 'day', title: 'Counting', when: 'Live count, the result and the signed sheet' },
  { id: 'leave', phase: 'day', title: 'Before you leave', when: 'Result poster and the upload' },
  { id: 'sheet', phase: 'after', title: 'Your result sheet', when: 'Your copy is evidence. Keep it safe.' },
  { id: 'witness', phase: 'after', title: 'What you witnessed', when: 'Anything you would testify to' },
  { id: 'stipend', phase: 'after', title: 'Your stipend', when: 'Tell us when you are paid' },
];
/** The four moments of election day (progress on the Today tab counts these) */
export const DAY_STAGES = STAGES.filter((s) => s.phase === 'day');
export const stagesOf = (phase: Phase) => STAGES.filter((s) => s.phase === phase);

export interface ChecklistItem {
  code: string; text: string; kind: 'yesno' | 'number' | 'time' | 'auto'; stage: DayStage; problem?: string; hint?: string;
  /** What the two answers say, instead of a bare Yes / No (yes is always the good answer, no the problem) */
  yes?: string; no?: string;
  /** Group name for the full checklist list (the stage title) */
  group: string;
}

const STAGE_TITLE = Object.fromEntries(STAGES.map((s) => [s.id, s.title])) as Record<DayStage, string>;
const item = (i: Omit<ChecklistItem, 'group'>): ChecklistItem => ({ ...i, group: STAGE_TITLE[i.stage] });

// The party agent field checklist, asked at the moment each thing happens. A "No" on an item with `problem`
// is a problem and offers to report it straight away. "auto" items are answered by the app (arrival time from
// check-in). Figures (register, accreditation, ballot papers) are part of the same stages. Codes are stored as
// they are, so a code never changes meaning; questions are worded so the answers can say what happened.
export const CHECKLIST: ChecklistItem[] = [
  item({ stage: 'ready', code: 'unit_confirmed', text: 'Is this your polling unit?', hint: 'If not, tell your coordinator in Chats.', kind: 'yesno', yes: 'That is right', no: 'Wrong unit' }),
  item({ stage: 'ready', code: 'agent_tag', text: 'Do you have your INEC agent tag?', kind: 'yesno', yes: 'I have it', no: 'Not yet' }),
  item({ stage: 'ready', code: 'training_done', text: 'Have you done the agent training?', kind: 'yesno', yes: 'Done', no: 'Not yet' }),
  item({ stage: 'eve', code: 'phone_ready', text: 'Are your phone and power bank charged?', kind: 'yesno', yes: 'Charged', no: 'Not yet' }),
  item({ stage: 'eve', code: 'data_received', text: 'Did you receive data for election day?', kind: 'yesno', yes: 'Received', no: 'Not yet' }),
  item({ stage: 'opening', code: 'arrived', text: 'I arrived at the polling unit by 7:30 am', kind: 'auto' }),
  item({ stage: 'opening', code: 'agent_allowed', text: 'Were you allowed in as party agent?', kind: 'yesno', problem: 'agent_denied', yes: 'Allowed in', no: 'Refused' }),
  item({ stage: 'opening', code: 'officials_present', text: 'Are all 4 polling officials here?', kind: 'yesno', problem: 'materials_late', yes: 'All here', no: 'Some missing' }),
  item({ stage: 'opening', code: 'materials_present', text: 'Are the materials here?', hint: 'BVAS, ballot papers, EC8A forms, ballot box', kind: 'yesno', problem: 'materials_late', yes: 'All here', no: 'Some missing' }),
  item({ stage: 'opening', code: 'security_present', text: 'Is a security officer here?', kind: 'yesno', yes: 'Present', no: 'Not present' }),
  // With BVAS, accreditation and voting start together: one time (start_time); voting_started is no longer asked
  item({ stage: 'voting', code: 'start_time', text: 'Voting started at', hint: 'When the first voter is accredited and votes', kind: 'time' }),
  item({ stage: 'voting', code: 'bvas_working', text: 'Is the BVAS working?', kind: 'yesno', problem: 'bvas_failure', yes: 'Working', no: 'Not working' }),
  item({ stage: 'voting', code: 'voters_turned_away', text: 'Were registered voters turned away?', kind: 'yesno', problem: 'voters_turned_away', yes: 'All could vote', no: 'Some turned away' }),
  item({ stage: 'voting', code: 'voting_ended', text: 'Voting ended at', hint: 'Everyone in the queue by 2:30 pm may still vote', kind: 'time' }),
  item({ stage: 'counting', code: 'count_public', text: 'Is counting done in public?', kind: 'yesno', problem: 'result_dispute', yes: 'In public', no: 'Not in public' }),
  item({ stage: 'counting', code: 'ec8a_signed', text: 'Did you sign the EC8A and get your copy?', kind: 'yesno', problem: 'result_dispute', yes: 'Signed, I have my copy', no: 'No copy' }),
  item({ stage: 'leave', code: 'ec60e_posted', text: 'Was the result poster (EC60E) put up?', kind: 'yesno', problem: 'result_not_posted', yes: 'Put up', no: 'Not put up' }),
  item({ stage: 'leave', code: 'irev_upload', text: 'Did you see the sheet uploaded with the BVAS?', kind: 'yesno', problem: 'upload_failed', yes: 'Uploaded', no: 'Not uploaded' }),
  item({ stage: 'sheet', code: 'ec8a_handed', text: 'Did you hand your EC8A copy to your coordinator?', hint: 'Tribunals accept the paper copy as evidence.', kind: 'yesno', yes: 'Handed in', no: 'Not yet' }),
  item({ stage: 'stipend', code: 'stipend_received', text: 'Have you received your stipend?', kind: 'yesno', yes: 'Received', no: 'Not yet' }),
];
export const CHECKLIST_GROUPS = STAGES.map((s) => s.title).filter((g) => CHECKLIST.some((i) => i.group === g));

export type ItemStatus = 'todo' | 'done' | 'problem';

/**
 * The signed-in person's checklist answers: kept on the phone per person (never shared between people on one
 * phone), sent through the outbox, and restored from the server after a reinstall.
 */
@Injectable({ providedIn: 'root' })
export class Checklist {
  private api = inject(Api);
  private outbox = inject(Outbox);
  readonly answers = signal<Record<string, any>>({});
  readonly done = computed(() => CHECKLIST.filter((i) => this.status(i) !== 'todo').length);
  readonly total = CHECKLIST.length;
  readonly problems = computed(() => CHECKLIST.filter((i) => this.status(i) === 'problem').length);
  private key = () => { const me = this.api.me(); return me ? `rumfa.checklist.${me.tenant_id}.${me.id}` : null; };

  constructor() {
    localStorage.removeItem('rumfa.checklist'); // old shared key from before answers were kept per person
    effect(() => {
      const k = this.key();
      if (!k) return;
      try { this.answers.set(JSON.parse(localStorage.getItem(k) ?? '{}')); } catch { this.answers.set({}); }
      void this.load();
    });
  }

  async load() {
    try {
      const server = await this.api.get<Record<string, any>>('/checklist/mine');
      this.save({ ...server, ...this.answers() }); // answers not yet sent win
    } catch { /* offline */ }
  }

  status(i: ChecklistItem): ItemStatus {
    const v = this.answers()[i.code];
    if (v === undefined || v === null || v === '') return 'todo';
    return v === 'no' && i.problem ? 'problem' : 'done';
  }

  set(code: string, value: any) { this.save({ ...this.answers(), [code]: value }); }

  /** Answers a question and sends it to the situation room (through the outbox). */
  async answer(code: string, value: any) {
    if (value === undefined || value === null || value === '' || this.answers()[code] === value) return;
    this.set(code, value);
    const i = CHECKLIST.find((x) => x.code === code);
    await this.outbox.add('checklist', { pu: this.api.me()!.area_code, item: code, answer: { value } }, `Checklist: ${i?.text ?? code}`);
  }

  itemsOf(stage: DayStage) { return CHECKLIST.filter((i) => i.stage === stage); }

  private save(a: Record<string, any>) {
    this.answers.set(a);
    const k = this.key();
    if (k) localStorage.setItem(k, JSON.stringify(a));
  }
}
