import { Injectable, effect, inject, signal } from '@angular/core';
import { Api } from './api';
import { Outbox } from './outbox';

type Figs = { registered: number | null; accredited: number | null; rejected: number | null; totalValid: number | null; votes: Record<string, number> };
export interface MyResult {
  id: string; version: number; source: string; total_valid: number; submitted_at: string;
  registered: number; accredited: number; rejected: number; votes: Record<string, number>;
  processed_at: string | null; review_needed: boolean | null; outcome: string | null; has_photo: boolean;
  /** The reading of my sheet photo, seconds after it is saved (null: no photo, or sheet reading is off) */
  sheet_status: 'reading' | 'matches' | 'differs' | 'unreadable' | 'wrong_unit' | 'not_read' | null; sheet_note: string | null;
  /** The reading of my EC8A photo differs from what I typed: needed until someone (me or the room) says which is right */
  review: { review: 'needed' | 'resolved'; diff: string[]; sheet: Figs | null; final_source: string | null; final_choice: 'agent' | 'sheet' | 'custom' | null;
            decided_at: string | null; decided_by: 'you' | 'agent' | 'room' | null; note: string | null } | null;
}
/** One differing line: what I typed and what the sheet reading shows */
export interface DiffLine { key: string; label: string; mine: number | null; sheet: number | null }
const LABEL: Record<string, string> = { registered: 'Registered voters', accredited: 'Accredited voters', rejected: 'Rejected ballots', totalValid: 'Total valid votes' };
const MINE: Record<string, keyof MyResult> = { registered: 'registered', accredited: 'accredited', rejected: 'rejected', totalValid: 'total_valid' };

/** The fields that differ, side by side (party votes by party code) */
export function diffLines(r: MyResult): DiffLine[] {
  return (r.review?.diff ?? []).map((k) => k.startsWith('votes.')
    ? { key: k, label: k.slice(6), mine: r.votes?.[k.slice(6)] ?? 0, sheet: r.review?.sheet?.votes?.[k.slice(6)] ?? 0 }
    : { key: k, label: LABEL[k] ?? k, mine: (r[MINE[k]] as number) ?? null, sheet: (r.review?.sheet as any)?.[k] ?? null });
}

/**
 * What happened to the agent's result after it was saved: the server checks it in the background (figures add up,
 * IReV sheet, a change since last time) and says so here and by a notification. Updated the moment it is done when
 * the app is open; otherwise checked again every 20 s until then.
 */
@Injectable({ providedIn: 'root' })
export class ResultStatus {
  private api = inject(Api);
  readonly latest = signal<MyResult | null>(null);
  private started = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  start() {
    if (this.started || !this.api.isAgent()) return;
    this.started = true;
    void this.load();
    this.api.onChange(() => void this.load(), ['result_processed']);
    // A live update says when it's done; this is the fallback while something is still being checked or read
    this.timer = setInterval(() => { const r = this.latest(); if (r && (!r.processed_at || r.sheet_status === 'reading')) void this.load(); }, 20_000);
  }
  private outbox = inject(Outbox);
  /** A result just went: show "checking", then what the check found */
  private onSent = effect(() => { if (this.outbox.resultSentAt() && this.started) void this.load(); });
  async load() {
    const r = await this.api.get<MyResult | null>('/results/mine').catch(() => undefined);
    if (r !== undefined) this.latest.set(r);
  }
  /** My figures are right, or the sheet reading is (to correct them, the agent sends the result again) */
  async resolve(choice: 'agent' | 'sheet') {
    await this.api.post('/results/mine/resolve', { choice });
    await this.load();
  }
}
