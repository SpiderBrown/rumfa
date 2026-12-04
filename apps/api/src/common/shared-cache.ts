import { runtime } from './runtime';

/**
 * One answer shared by everyone asking the same question within a few seconds (Rumfa Console → Load and health →
 * "summaries shared for"): 200 room screens on Kano's results cost one calculation, not 200. Callers check access
 * first; the key must hold everything the answer depends on (client, area, election …). Two requests at the same
 * moment wait for the same calculation.
 */
const store = new Map<string, { at: number; value?: unknown; pending?: Promise<unknown> }>();

export async function shared<T>(key: string, fn: () => Promise<T>, seconds = runtime().summaryCacheSeconds): Promise<T> {
  if (seconds <= 0) return fn();
  const now = Date.now();
  const hit = store.get(key);
  if (hit?.pending) return hit.pending as Promise<T>;
  if (hit && 'value' in hit && now - hit.at < seconds * 1000) return hit.value as T;
  const pending = fn().then(
    (value) => { store.set(key, { at: Date.now(), value }); return value; },
    (e) => { store.delete(key); throw e; });
  store.set(key, { at: now, pending });
  if (store.size > 5000) for (const [k, v] of store) if (!v.pending && now - v.at > 120_000) store.delete(k);
  return pending;
}

/** Work it out now (something changed) and keep it for the others asking (pushed summaries use this) */
export async function refreshShared<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const value = await fn();
  store.set(key, { at: Date.now(), value });
  return value;
}
