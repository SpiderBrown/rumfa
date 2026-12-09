import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { Geolocation } from '@capacitor/geolocation';
import { Api } from './api';
import { Outbox } from './outbox';
import { rememberFix, type GeoFix } from './geo';

/** A pin must be this precise (metres), as on the server: a weak fix can be a street or two away */
export const PIN_ACCURACY_M = 50;

export type UnitLocationStatus = 'none' | 'official' | 'agent' | 'confirmed';
export interface UnitLocation {
  status: UnitLocationStatus; lat: number | null; lng: number | null; accuracy_m: number | null; landmark: string | null;
  set_by: string | null; set_role: string | null; set_at: string | null; confirmed_by: string | null; confirmed_at: string | null; differs_m: number | null;
}
const NONE: UnitLocation = { status: 'none', lat: null, lng: null, accuracy_m: null, landmark: null, set_by: null, set_role: null, set_at: null,
  confirmed_by: null, confirmed_at: null, differs_m: null };

/**
 * A fresh, precise fix for pinning a unit: never one remembered from earlier (the person may have walked since).
 * Null when location is off or not allowed.
 */
export async function freshFix(): Promise<GeoFix | null> {
  try {
    const p = await Geolocation.getCurrentPosition({ enableHighAccuracy: true, timeout: 20_000, maximumAge: 0 });
    const fix = { lat: p.coords.latitude, lng: p.coords.longitude, accuracy: Math.round(p.coords.accuracy), at: new Date(p.timestamp || Date.now()).toISOString() };
    rememberFix(fix);
    return fix;
  } catch { return null; }
}

/**
 * Where my polling unit is, for directions: pinned by me (its agent), confirmed or set by my coordinator, INEC's, or
 * not known yet. Cached on the phone; a pin made with no signal waits in the outbox like any report.
 */
@Injectable({ providedIn: 'root' })
export class UnitLocations {
  private api = inject(Api);
  private outbox = inject(Outbox);
  readonly mine = signal<UnitLocation>(NONE);
  /** Somebody knows where it is (a pin waiting to send counts) */
  readonly known = computed(() => this.mine().status !== 'none');
  readonly confirmed = computed(() => this.mine().status === 'confirmed');
  private key = () => { const me = this.api.me(); return me ? `rumfa.unitloc.${me.tenant_id}.${me.id}` : null; };
  /** Only the people of one unit have one */
  private pu = () => { const me = this.api.me(); return me && me.area_code?.length === 12 ? me.area_code : null; };

  constructor() {
    effect(() => {
      const k = this.key();
      if (!k || !this.pu()) return;
      untracked(() => {
        try { this.mine.set(JSON.parse(localStorage.getItem(k) ?? 'null') ?? NONE); } catch { /* ignore */ }
        void this.load();
      });
    });
  }

  async load() {
    const pu = this.pu();
    if (!pu) return;
    const pending = this.outbox.items().some((i) => i.kind === 'pu_location' && i.status !== 'sent');
    if (pending) return;   // my own pin, not sent yet, is newer than the server's
    try { this.save(await this.api.get<UnitLocation>(`/units/${pu}/location`)); } catch { /* offline: keep the cache */ }
  }

  /** Pin my unit from where I stand (with what is near it); sent when there is signal */
  async pin(fix: GeoFix, landmark: string) {
    const pu = this.pu();
    if (!pu) return;
    await this.outbox.add('pu_location', { pu, lat: fix.lat, lng: fix.lng, accuracy: fix.accuracy, landmark: landmark.trim() || undefined }, 'Unit location');
    this.save({ ...this.mine(), status: 'agent', lat: fix.lat, lng: fix.lng, accuracy_m: fix.accuracy, landmark: landmark.trim() || this.mine().landmark,
      set_by: this.api.me()?.full_name ?? null, set_role: 'agent', set_at: new Date().toISOString(), confirmed_at: null, confirmed_by: null });
  }

  private save(l: UnitLocation) {
    this.mine.set(l);
    const k = this.key();
    if (k) localStorage.setItem(k, JSON.stringify(l));
  }
}
