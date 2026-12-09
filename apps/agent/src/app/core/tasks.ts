import { Injectable, computed, effect, inject, signal } from '@angular/core';
import { Api } from './api';

export type TaskType = 'go_there' | 'phone_call' | 'check_report' | 'simple';
export type TaskStatus = 'open' | 'started' | 'on_way' | 'arrived' | 'done' | 'cleared';
export type Outcome = 'sorted' | 'not_sorted' | 'false_alarm';
type Person = { id: string; full_name: string; phone: string; role: string; area_code: string };

export interface FieldTask {
  id: string; kind: 'room' | 'not_checked_in' | 'team_report' | 'direct' | 'group'; task_type: TaskType; title: string; body: string | null;
  priority: 'urgent' | 'high' | 'normal';
  status: TaskStatus; pu_code: string | null; pu_name: string | null; pu_lat: number | null; pu_lng: number | null;
  /** How sure the unit's location is: confirmed by a coordinator, pinned by its agent, INEC's, or not known */
  pu_loc?: 'confirmed' | 'agent' | 'official' | 'none'; pu_landmark?: string | null;
  /** The unit's agent: who to call for directions */
  pu_agent?: Person | null;
  case_id: string | null; case_status: string | null; created_at: string; seen_at: string | null; started_at: string | null;
  on_way_at: string | null; arrived_at: string | null;
  done_at: string | null; cleared_at: string | null; cleared_reason: string | null; created_by_name: string | null; last_note: string | null;
  assignee_id: string; created_by: string | null; assignee: Person | null;
  /** Calls made for a phone task, and how many were not answered */
  tries: number; missed: number; last_try_at: string | null;
  arrived_distance_m: number | null; outcome: Outcome | null;
  about: Person | null;
  notes?: { id: number; kind: string; body: string; at: string; author: string | null }[];
  /** Where the issue behind it was reported from (the reporter's phone), when known */
  geo?: { lat: number; lng: number; accuracy_m: number | null; at: string } | null;
}

/** The four kinds of task, each with its own steps */
export const TASK_TYPES: Record<TaskType, { label: string; icon: string; hint: string }> = {
  go_there: { label: 'Go there', icon: 'walk', hint: 'On my way, arrived, report back' },
  phone_call: { label: 'Phone call', icon: 'call', hint: 'Call, note each try, report back' },
  check_report: { label: 'Check and report', icon: 'search', hint: 'Find out what happened and report back' },
  simple: { label: 'Simple task', icon: 'checkbox', hint: 'Just mark it done' },
};
export const TYPE_ORDER: TaskType[] = ['go_there', 'phone_call', 'check_report', 'simple'];
export const OUTCOMES: Record<Outcome, string> = { sorted: 'Sorted', not_sorted: 'Not sorted, needs more help', false_alarm: 'False alarm' };
/** After this many calls not answered, suggest going there */
export const SUGGEST_VISIT_AFTER = 3;

/** The steps of a task, by its type: the work itself (sent and seen show as ticks by when it was sent) */
export function taskSteps(k: FieldTask): { label: string; at: string | null }[] {
  const end = { label: k.status === 'cleared' ? 'Cleared' : k.task_type === 'simple' ? 'Done' : 'Reported back', at: k.done_at ?? k.cleared_at };
  const start: { label: string; at: string | null }[] = [];
  switch (k.task_type) {
    case 'phone_call': return [...start, { label: k.tries ? `Calling (${k.tries} ${k.tries === 1 ? 'try' : 'tries'})` : 'Calling', at: k.started_at }, end];
    case 'check_report': return [...start, { label: 'Checking', at: k.started_at }, end];
    case 'simple': return [...start, end];
    default: return [...start, { label: 'On my way', at: k.on_way_at }, { label: 'Arrived', at: k.arrived_at }, end];
  }
}
/** Where it is now, in a word or two */
export function taskStatus(k: FieldTask): string {
  if (k.status === 'done') return k.task_type === 'simple' ? 'Done' : 'Reported back';
  if (k.status === 'cleared') return 'Cleared';
  if (k.status === 'open') return k.seen_at ? 'Seen' : 'New';
  if (k.status === 'on_way') return 'On my way';
  if (k.status === 'arrived') return 'Arrived';
  return k.task_type === 'phone_call' ? 'Calling' : k.task_type === 'check_report' ? 'Checking' : 'Started';
}

export interface TaskPerson { id: string; full_name: string; role: string; level: string; area_code: string; phone: string; place: string | null }

/** My tasks (mostly coordinators; the room can also task an agent) (from the room, or made from what the team reports), kept live. */
@Injectable({ providedIn: 'root' })
export class Tasks {
  private api = inject(Api);
  readonly list = signal<FieldTask[]>([]);
  readonly open = computed(() => this.list().filter((t) => t.status !== 'done' && t.status !== 'cleared'));
  readonly unseen = computed(() => this.open().filter((t) => !t.seen_at).length);
  private started = false;
  private who = () => { const me = this.api.me(); return me ? `${me.tenant_id}:${me.id}` : null; };

  constructor() {
    // Another person or organisation: never show the previous one's tasks
    let last = this.who();
    effect(() => { const w = this.who(); if (w !== last) { last = w; this.list.set([]); if (w) void this.load(); } });
  }

  start() {
    if (this.started || !this.api.me()) return;
    this.started = true;
    void this.load();
    this.api.onChange(() => void this.load(), ['field_tasks', 'cases', 'checkins']);
    let n = 0;
    setInterval(() => { n++; if (!this.api.live() || n % 5 === 0) void this.load(); }, 60_000);
  }
  async load() {
    const w = this.who();
    if (!w) return;
    const l = await this.api.get<FieldTask[]>('/tasks/mine', { all: 1 }).catch(() => null);
    if (l && this.who() === w) this.list.set(l);
  }
  get(id: string) { return this.api.get<FieldTask>(`/tasks/${id}`); }
  async setStatus(id: string, status: TaskStatus, more: { note?: string; outcome?: Outcome; lat?: number; lng?: number } = {}) {
    const t = await this.api.post<FieldTask>(`/tasks/${id}/status`, { status, ...more }); void this.load(); return t;
  }
  async setType(id: string, type: TaskType) { const t = await this.api.post<FieldTask>(`/tasks/${id}/type`, { type }); void this.load(); return t; }
  /** A call made for a phone task */
  async tried(id: string, result: 'answered' | 'no_answer' | 'busy' | 'off') {
    const t = await this.api.post<FieldTask>(`/tasks/${id}/tries`, { result }); void this.load(); return t;
  }
  /** Tasks I gave (coordinators), and taking one back */
  sent() { return this.api.get<FieldTask[]>('/tasks/sent'); }
  cancel(id: string) { return this.api.post<FieldTask>(`/tasks/${id}/cancel`, {}); }
  people(q = '') { return this.api.get<TaskPerson[]>('/tasks/people', q ? { q } : undefined); }
  create(d: { to: string; type: TaskType; title: string; body?: string; priority?: string; about?: string; pu?: string }) {
    return this.api.post<FieldTask>('/tasks', d);
  }
  /** Can I give this person a task? (the level just below me, in my area; the API checks again) */
  canTask(p: { id: string; role: string; level: string; area_code: string; deputy_of?: string | null }) {
    const me = this.api.me();
    if (!me || me.role !== 'coordinator' || p.id === me.id || !p.area_code.startsWith(me.area_code)) return false;
    if (me.level === 'state') return p.role === 'coordinator' && p.level === 'lga';
    if (me.level === 'lga') return p.role === 'coordinator' && p.level === 'ward';
    if (me.level === 'ward') return p.role === 'agent' || p.role === 'volunteer' || p.deputy_of === me.id;
    return false;
  }
  async addNote(id: string, body: string) { const t = await this.api.post<FieldTask>(`/tasks/${id}/notes`, { body }); void this.load(); return t; }
}
