import { Injectable, inject, signal } from '@angular/core';
import { Api } from './api';

/** Timings and switches set in Rumfa Console → Load and health (the server tells open screens when they change) */
export interface Runtime {
  liveCountEverySeconds: number; screenSafetyRefreshSeconds: number; roomFullReloadMinutes: number; summaryPushSeconds: number;
  chatMedia: boolean; appCalls: boolean;
}
const DEFAULTS: Runtime = { liveCountEverySeconds: 2, screenSafetyRefreshSeconds: 60, roomFullReloadMinutes: 5, summaryPushSeconds: 1, chatMedia: true, appCalls: true };

@Injectable({ providedIn: 'root' })
export class RuntimeSettings {
  private api = inject(Api);
  readonly value = signal<Runtime>(DEFAULTS);
  private started = false;

  /** Load once, then again whenever Rumfa staff change them */
  start() {
    if (this.started) return;
    this.started = true;
    void this.load();
    this.api.onChange(() => void this.load(), ['runtime']);
  }
  private async load() {
    const r = await this.api.get<Runtime>('/runtime').catch(() => null);
    if (r) this.value.set({ ...DEFAULTS, ...r });
  }
}
