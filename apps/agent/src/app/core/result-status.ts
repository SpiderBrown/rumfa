import { Injectable, effect, inject, signal } from '@angular/core';
import { Api } from './api';
import { Outbox } from './outbox';

export interface MyResult {
  id: string; version: number; source: string; total_valid: number; submitted_at: string;
  processed_at: string | null; review_needed: boolean | null; outcome: string | null; has_photo: boolean;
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
    this.timer = setInterval(() => { const r = this.latest(); if (r && !r.processed_at) void this.load(); }, 20_000);
  }
  private outbox = inject(Outbox);
  /** A result just went: show "checking", then what the check found */
  private onSent = effect(() => { if (this.outbox.resultSentAt() && this.started) void this.load(); });
  async load() {
    const r = await this.api.get<MyResult | null>('/results/mine').catch(() => undefined);
    if (r !== undefined) this.latest.set(r);
  }
}
