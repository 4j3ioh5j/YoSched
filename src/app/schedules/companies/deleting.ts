import { wallClock, zoneLabel } from "@/lib/time-zone";
import { BASE_PATH } from "@/lib/base-path";
import type { createRequestGuard } from "@/lib/request-guard";

// Card #719 slice 2a: the pure pieces of Delete and the Deleted list (shared by the pages and their tests).
// Slice 2b adds the pure pieces of Erase for good (at the end).

/** The final Delete button is enabled only when the name is typed exactly: same letters, same case,
 *  no extra spaces (the server checks the same thing; the typed text is sent as it is). */
export function nameMatches(typed: string, name: string): boolean {
  return name.length > 0 && typed === name;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const pad2 = (n: number) => (n < 10 ? "0" + n : String(n));

/** "Sat 2026-12-05 22:40 UTC": weekday, date and 24-hour time in `zone`, with the zone's label.
 *  The same text on the server and in the browser (the zone is passed in, never the browser's own). */
export function formatWhen(iso: string, zone: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const w = wallClock(d, zone);
  const day = WEEKDAYS[new Date(Date.UTC(w.year, w.month - 1, w.day)).getUTCDay()];
  return `${day} ${w.year}-${pad2(w.month)}-${pad2(w.day)} ${pad2(w.hour)}:${pad2(w.minute)} ${zoneLabel(d, zone)}`;
}

/** A person the delete leaves with no schedule to open; `you` marks the signed-in login. */
export type StrandedPerson = { loginId: string; name: string; email: string | null; you: boolean };

// Card #719 slice 2b: the pure pieces of "Erase for good" (the requests and the after-reload line).

export type EraseKind = "schedule" | "company";
export type EraseTarget = { kind: EraseKind; id: string };
/** What erasing a deleted schedule or company does (GET /api/dir/erase-preview). `alone`: a schedule
 *  of the company that was deleted earlier on its own. */
export type ErasePreview = { kind: EraseKind; id: string; name: string; address: string;
  people: { name: string; email: string }[]; schedules: { name: string; alone: boolean }[]; companyAdmins: { name: string; email: string }[] };
export type EraseLoad = { ok: true; preview: ErasePreview } | { ok: false; error: string };

/** The open panel's key (one panel at a time on the companies page). */
export const eraseKey = (t: EraseTarget): `erase:${EraseKind}:${string}` => `erase:${t.kind}:${t.id}`;
export const eraseRoute = (t: EraseTarget) => (t.kind === "company" ? "/api/dir/companies/erase" : "/api/dir/schedules/erase");
export const eraseBody = (t: EraseTarget, confirmName: string) =>
  (t.kind === "company" ? { companyId: t.id, confirmName } : { scheduleId: t.id, confirmName });

const TRY_AGAIN = "That didn't work. Try again.";
const isPeople = (v: unknown) => Array.isArray(v) && v.every((p) => p && typeof p.name === "string" && typeof p.email === "string");

/** Read what erasing `t` does. An answer that is not about `t` (another row, another kind) or not in
 *  the expected shape is never shown; the server's own sentence is shown as given. */
export async function fetchErasePreview(t: EraseTarget, fetchFn: (url: string, init?: RequestInit) => Promise<Response>): Promise<EraseLoad> {
  try {
    const res = await fetchFn(`${BASE_PATH}/api/dir/erase-preview?kind=${t.kind}&id=${encodeURIComponent(t.id)}`, { method: "GET" });
    const json = await res.json().catch(() => ({})) as Record<string, unknown>;
    if (!res.ok) return { ok: false, error: typeof json.error === "string" ? json.error : TRY_AGAIN };
    const shaped = json.kind === t.kind && json.id === t.id && typeof json.name === "string" && typeof json.address === "string"
      && isPeople(json.people) && isPeople(json.companyAdmins)
      && Array.isArray(json.schedules) && (json.schedules as unknown[]).every((s) => !!s && typeof (s as { name?: unknown }).name === "string" && typeof (s as { alone?: unknown }).alone === "boolean");
    return shaped ? { ok: true, preview: json as unknown as ErasePreview } : { ok: false, error: TRY_AGAIN };
  } catch {
    return { ok: false, error: "The server couldn't be reached. Try again." };
  }
}

/** Load the preview of `t` and hand it to `apply` only if that panel is still the open one: the
 *  caller invalidates `guard` with the panel's key whenever the open panel changes or closes. */
export async function loadPreviewFor(t: EraseTarget, guard: ReturnType<typeof createRequestGuard>,
  fetchFn: (url: string, init?: RequestInit) => Promise<Response>, apply: (r: EraseLoad) => void): Promise<void> {
  const ticket = guard.begin();
  const r = await fetchErasePreview(t, fetchFn);
  if (guard.isCurrent(ticket)) apply(r);
}

/** "<name> was erased." is shown once after the page reloads: kept in this tab's session storage. */
const ERASED_KEY = "yosched:erased";
export function rememberErased(store: () => Pick<Storage, "setItem">, name: string): void {
  try { store().setItem(ERASED_KEY, name); } catch { /* storage off: the row is gone from the list, which says enough */ }
}
export function takeErased(store: () => Pick<Storage, "getItem" | "removeItem">): string | null {
  try {
    const s = store();
    const name = s.getItem(ERASED_KEY);
    s.removeItem(ERASED_KEY);
    return name || null;
  } catch { return null; }
}
