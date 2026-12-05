// Election-day controls, set in Rumfa Console → Load and health without a restart or an app update (platform_settings
// 'runtime'): how often phones and screens refresh, when the API starts turning away non-urgent requests, request
// limits per person, and switches for features that can wait. Every API copy re-reads them every 10 s.
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Db } from '../database/db.service';
import { metrics } from './load';

export interface RuntimeSettings {
  /** Phones send live count totals at most this often (seconds; 0 = at once, on every tap) */
  liveCountEverySeconds: number;
  /** …and at most this often while the server is busy writing them (it says so in its answers, by itself) */
  liveCountBusySeconds: number;
  /** The server works out watched summaries (live count, results by area) and pushes them this often (seconds) */
  summaryPushSeconds: number;
  /** Heavy summaries (map, election day, results by area) are shared between viewers for this long (seconds) */
  summaryCacheSeconds: number;
  /** Screens that listen for pushes still reload everything this often, in case a push was missed (seconds) */
  screenSafetyRefreshSeconds: number;
  /** The situation room reloads its whole case list this often (minutes); changed cases arrive one by one in between */
  roomFullReloadMinutes: number;
  /** Requests in progress on one API copy before non-urgent ones are turned away */
  busyInFlight: number;
  /** Requests waiting for a database connection before non-urgent ones are turned away */
  busyDbWaiting: number;
  /** Phones told "busy" wait about this long before trying again (seconds; each adds a random spread) */
  busyRetrySeconds: number;
  /** Requests a signed-in person may make per minute */
  personPerMinute: number;
  /** Requests per minute from one internet address (many phones share one on Nigerian networks) */
  addressPerMinute: number;
  /** Turn away everything that isn't urgent (results, reports, SOS, live counts, sign-in) */
  urgentOnly: boolean;
  /** Photos, videos and voice notes in chats */
  chatMedia: boolean;
  /** Calls over the internet from the apps */
  appCalls: boolean;
}

const envSeconds = (k: string, d: number) => { const n = Number(process.env[k] ?? d); return Number.isFinite(n) && n >= 0 ? n : d; };

/** The defaults (two of them from the server's environment, read when first needed) */
export const runtimeDefaults = (): RuntimeSettings => ({
  liveCountEverySeconds: envSeconds('LIVE_COUNT_EVERY_SECONDS', 2),
  liveCountBusySeconds: 5,
  summaryPushSeconds: 1,
  summaryCacheSeconds: Number(process.env.SUMMARY_CACHE_SECONDS ?? 5),
  screenSafetyRefreshSeconds: 60,
  roomFullReloadMinutes: 5,
  busyInFlight: 300,
  busyDbWaiting: 30,
  busyRetrySeconds: 20,
  personPerMinute: 600,
  addressPerMinute: 20_000,
  urgentOnly: false,
  chatMedia: true,
  appCalls: true,
});

/** The allowed range of each number (the Console's sliders use the same) */
export const RUNTIME_RANGES: Record<string, [number, number]> = {
  liveCountEverySeconds: [0, 120],
  liveCountBusySeconds: [1, 120],
  summaryPushSeconds: [1, 60],
  summaryCacheSeconds: [0, 120],
  screenSafetyRefreshSeconds: [15, 600],
  roomFullReloadMinutes: [1, 60],
  busyInFlight: [20, 5000],
  busyDbWaiting: [1, 1000],
  busyRetrySeconds: [5, 300],
  personPerMinute: [60, 10_000],
  addressPerMinute: [600, 200_000],
};
const SWITCHES = ['urgentOnly', 'chatMedia', 'appCalls'] as const;

/** Only known keys, numbers inside their range, switches as booleans; anything else is refused */
export function checkRuntime(input: Record<string, unknown>, base: RuntimeSettings = runtimeDefaults()): RuntimeSettings {
  const out: RuntimeSettings = { ...base };
  for (const [k, v] of Object.entries(input ?? {})) {
    if (k in RUNTIME_RANGES) {
      const [lo, hi] = RUNTIME_RANGES[k];
      const n = Number(v);
      if (!Number.isFinite(n) || n < lo || n > hi) throw new Error(`${k} must be between ${lo} and ${hi}`);
      (out as any)[k] = Math.round(n);
    } else if ((SWITCHES as readonly string[]).includes(k)) {
      if (typeof v !== 'boolean') throw new Error(`${k} must be true or false`);
      (out as any)[k] = v;
    } else throw new Error(`Unknown setting ${k}`);
  }
  return out;
}

let current: RuntimeSettings | null = null;
/** The settings now (read on every request, so kept in memory) */
export function runtime(): RuntimeSettings { return (current ??= runtimeDefaults()); }

export async function loadRuntime(q: (sql: string, p?: unknown[]) => Promise<any[]>): Promise<RuntimeSettings> {
  const [row] = await q(`select value from public.platform_settings where key = 'runtime'`);
  try { current = checkRuntime(row?.value ?? {}); } catch { current = runtimeDefaults(); }
  return current;
}

/** What the apps need (sent to any signed-in person) */
export function clientRuntime() {
  const r = runtime();
  return { liveCountEverySeconds: r.liveCountEverySeconds, screenSafetyRefreshSeconds: r.screenSafetyRefreshSeconds,
    roomFullReloadMinutes: r.roomFullReloadMinutes, summaryPushSeconds: r.summaryPushSeconds, chatMedia: r.chatMedia, appCalls: r.appCalls };
}

/** Keeps every API copy's settings fresh (every 10 s, and at once when the Console saves on this copy) */
@Injectable()
export class RuntimeService implements OnModuleInit, OnModuleDestroy {
  private timer: ReturnType<typeof setInterval> | null = null;
  private log = new Logger('Runtime');
  constructor(private readonly db: Db, private readonly ds: DataSource) {}
  async onModuleInit() {
    await this.refresh();
    this.timer = setInterval(() => { void this.refresh(); void this.report(); }, 10_000);
    this.timer.unref();
  }
  /** This API copy's numbers for the health screen (the worker serves no requests and reports nothing here) */
  private async report() {
    if (!metrics.serving) return;
    const pool = (this.ds.driver as any)?.master;
    const snap = metrics.snapshot(pool ? { total: pool.totalCount ?? 0, idle: pool.idleCount ?? 0, waiting: pool.waitingCount ?? 0 } : undefined);
    await this.db.system(`insert into public.api_load (instance, snapshot, updated_at) values ($1, $2, now())
      on conflict (instance) do update set snapshot = excluded.snapshot, updated_at = now()`, [snap.instance, JSON.stringify(snap)]).catch(() => undefined);
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }
  async refresh() {
    try { await loadRuntime((sql, p) => this.db.system(sql, p)); } catch (e) { this.log.warn(`Could not read settings: ${(e as Error).message}`); }
  }
}
