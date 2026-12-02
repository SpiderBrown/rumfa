/** Field task types (same as the agent app): each has its own steps */
export type TaskType = 'go_there' | 'phone_call' | 'check_report' | 'simple';
export type Outcome = 'sorted' | 'not_sorted' | 'false_alarm';

export interface CaseTask {
  id: string; kind: string; task_type: TaskType; title: string; status: string; created_at: string; seen_at: string | null;
  started_at: string | null; on_way_at: string | null; arrived_at: string | null; done_at: string | null; cleared_at: string | null;
  cleared_reason: string | null; tries: number; missed: number; arrived_distance_m: number | null; outcome: Outcome | null;
  last_note: string | null; assignee: { id: string; full_name: string; phone: string; role: string; area_code: string } | null;
}

export const TASK_TYPES: Record<TaskType, { label: string; icon: string; hint: string }> = {
  go_there: { label: 'Go there', icon: 'directions_walk', hint: 'On my way, arrived (location checked), report back' },
  phone_call: { label: 'Phone call', icon: 'call', hint: 'Calls are counted; after 3 with no answer the app suggests going there' },
  check_report: { label: 'Check and report', icon: 'search', hint: 'Find out what happened and report back' },
  simple: { label: 'Simple task', icon: 'check_box', hint: 'Just marked done' },
};
export const TASK_TYPE_ORDER: TaskType[] = ['go_there', 'phone_call', 'check_report', 'simple'];
export const OUTCOMES: Record<Outcome, string> = { sorted: 'Sorted', not_sorted: 'Not sorted, needs more help', false_alarm: 'False alarm' };

/** The type a coordinator's task starts as for this kind of report (Rumfa's default; the API applies the client's own rules) */
export function defaultTaskType(category: string): TaskType {
  if (['sos', 'violence', 'ballot_snatching', 'thugs', 'agent_denied', 'bvas_failure'].includes(category)) return 'go_there';
  if (category === 'app_problem') return 'phone_call';
  return category ? 'check_report' : 'go_there';
}

export function taskSteps(k: CaseTask): { label: string; at: string | null }[] {
  const end = { label: k.status === 'cleared' ? 'Cleared' : k.task_type === 'simple' ? 'Done' : 'Reported back', at: k.done_at ?? k.cleared_at };
  const start = [{ label: 'Sent', at: k.created_at }, { label: 'Seen', at: k.seen_at }];
  switch (k.task_type) {
    case 'phone_call': return [...start, { label: 'Calling', at: k.started_at }, end];
    case 'check_report': return [...start, { label: 'Checking', at: k.started_at }, end];
    case 'simple': return [...start, end];
    default: return [...start, { label: 'On my way', at: k.on_way_at }, { label: 'Arrived', at: k.arrived_at }, end];
  }
}
export function taskStatus(k: CaseTask): string {
  if (k.status === 'done') return k.task_type === 'simple' ? 'Done' : 'Reported back';
  if (k.status === 'cleared') return 'Cleared';
  if (k.status === 'open') return k.seen_at ? 'Seen' : 'Not seen yet';
  if (k.status === 'on_way') return 'On the way';
  if (k.status === 'arrived') return 'Arrived';
  return k.task_type === 'phone_call' ? 'Calling' : k.task_type === 'check_report' ? 'Checking' : 'Started';
}
