import { Geolocation } from '@capacitor/geolocation';

export interface GeoFix { lat: number; lng: number; accuracy: number; at: string }

let last: { fix: GeoFix; t: number } | null = null;
let pending: Promise<GeoFix | null> | null = null;

/**
 * Where the phone is now, for geotagging a report: a fix from the last 2 minutes is reused, otherwise the phone is
 * asked (up to 12 s). Never throws and never holds up the report: null when location is off or not allowed.
 */
export function currentFix(): Promise<GeoFix | null> {
  if (last && Date.now() - last.t < 120_000) return Promise.resolve(last.fix);
  pending ??= (async () => {
    try {
      const p = await Geolocation.getCurrentPosition({ enableHighAccuracy: true, timeout: 12_000, maximumAge: 60_000 });
      const fix = { lat: p.coords.latitude, lng: p.coords.longitude, accuracy: Math.round(p.coords.accuracy), at: new Date(p.timestamp || Date.now()).toISOString() };
      last = { fix, t: Date.now() };
      return fix;
    } catch { return null; }
    finally { setTimeout(() => (pending = null)); }
  })();
  return pending;
}

/** A fix from somewhere else in the app (e.g. the check-in), so the next report doesn't ask again */
export function rememberFix(fix: GeoFix) { last = { fix, t: Date.now() }; }
