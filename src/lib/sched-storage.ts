// Card #612 S3a: what the browser remembers (localStorage, sessionStorage) belongs to ONE schedule:
// a key is stored as yosched:<scheduleId>:<name>. Callers pass the key they always used (e.g.
// "yosched:showRequests"); the first schedule (schema public) takes over that old, shared value
// the first time it reads it, so nobody loses their choices on upgrade. Other schedules never see
// it. ScheduleProviders sets the scope; outside a schedule (tests) keys are used as given.

type Readable = Pick<Storage, "getItem"> & Partial<Pick<Storage, "setItem">>;
type Writable = Pick<Storage, "setItem">;
type Removable = Pick<Storage, "removeItem">;

let scope: { id: string; first: boolean } | null = null;

/** Set by ScheduleProviders (the schedule this page belongs to). */
export function setStorageScope(s: { id: string; first: boolean } | null): void {
  scope = s;
}

/** The stored key for an old key name in the current schedule. */
export function schedKey(key: string): string {
  return scope ? `yosched:${scope.id}:${key.replace(/^yosched[:.]/, "")}` : key;
}

export function schedGet(store: Readable | null | undefined, key: string): string | null {
  if (!store) return null;
  const k = schedKey(key);
  const v = store.getItem(k);
  if (v !== null || k === key || !scope?.first) return v;
  const old = store.getItem(key); // the first schedule takes over the shared value, once
  if (old !== null) {
    try { store.setItem?.(k, old); } catch { /* quota / private mode: read it again next time */ }
  }
  return old;
}

export function schedSet(store: Writable | null | undefined, key: string, value: string): void {
  store?.setItem(schedKey(key), value);
}

export function schedRemove(store: Removable | null | undefined, key: string): void {
  store?.removeItem(schedKey(key));
}
