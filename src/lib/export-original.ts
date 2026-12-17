/**
 * Card #1030 S2: Export "In the original file's layout". The workbook an earlier import knows is written again
 * with YoSched's values by the import's own route (/api/schedule/merge/export, `layout=original`); this module
 * holds the dialog's steps, testable without rendering: which file the workbook is, how many of its changes
 * are still waiting in the chosen months, the request, and the check that the server wrote the original layout.
 */
import { scopeError, scopeMonths, type ExportScope } from "./export-scope";
import { MAX_RANGE_DAYS } from "./merge-months";
import { parseIdentity } from "./merge-file-name";
import type { PendingView } from "./file-change-marks";
import { formatClock } from "./time-zone";

export type ExportLayout = "yosched" | "original";
/** The browser's remembered layout (beside "yosched.exportFormat"). */
export const LAYOUT_KEY = "yosched.exportLayout";

/** Anything but "original" (missing, junk, blocked storage) is YoSched's own layout. */
export function parseExportLayout(v: unknown): ExportLayout {
  return v === "original" ? "original" : "yosched";
}

/** Review #7396 W2: a person who may not import never gets the original layout, whatever the browser
 *  remembered (the Layout choice is not shown to them, so they could not change it back). */
export function effectiveLayout(chosen: ExportLayout, canEdit: boolean): ExportLayout {
  return canEdit ? chosen : "yosched";
}

const pad = (n: number) => String(n).padStart(2, "0");
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();

/** The scope's months, each as its first and last day (YYYY-MM-DD). */
export function scopeWindows(scope: ExportScope): { start: string; end: string }[] {
  return scopeMonths(scope).map(({ year, month }) => ({ start: `${year}-${pad(month + 1)}-01`, end: `${year}-${pad(month + 1)}-${pad(lastDay(year, month))}` }));
}

/** The first and last day of the scope, or null for a scope that is not valid. */
export function scopeDates(scope: ExportScope): { start: string; end: string } | null {
  const w = scopeWindows(scope);
  return w.length ? { start: w[0].start, end: w[w.length - 1].end } : null;
}

/** The original layout is written by the import's route, which takes at most MAX_RANGE_DAYS days. */
export function originalScopeError(scope: ExportScope): string | null {
  const base = scopeError(scope);
  if (base) return base;
  const d = scopeDates(scope);
  if (!d) return "Choose the months to export.";
  const days = (Date.parse(`${d.end}T00:00:00Z`) - Date.parse(`${d.start}T00:00:00Z`)) / 86_400_000 + 1;
  return days > MAX_RANGE_DAYS ? `In the original file's layout, export at most ${MAX_RANGE_DAYS} days (12 months) at a time.` : null;
}

export type WorkbookId =
  | { kind: "known"; fileId: string; name: string }
  | { kind: "new"; name: string }
  | { kind: "failed"; message: string };

export const NOT_KNOWN = "YoSched doesn't know this file yet. Import it once (Import…) so YoSched learns its columns.";

/** Which file in YoSched a picked workbook is, from the file-months reply (as Import reads it). */
export async function identifyWorkbook(fetchFn: (url: string, init?: RequestInit) => Promise<Response>, file: File, signal?: AbortSignal): Promise<WorkbookId> {
  const form = new FormData();
  form.set("file", file, file.name);
  try {
    const r = await fetchFn("/api/schedule/merge/file-months", { method: "POST", body: form, signal });
    const b = await r.json().catch(() => null);
    if (!r.ok) return { kind: "failed", message: `Could not read the workbook: ${typeof b?.error === "string" ? b.error : `the server answered ${r.status}.`}` };
    const id = parseIdentity(b?.identity);
    if (!id) return { kind: "failed", message: "Could not tell which file in YoSched this workbook is." };
    if (id.kind === "new") return { kind: "new", name: id.name };
    return { kind: "known", fileId: id.fileId, name: id.name };
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    return { kind: "failed", message: `Could not read the workbook: ${e instanceof Error ? e.message : "the request failed."}` };
  }
}

export type Waiting = { kind: "count"; count: number; truncated: boolean } | { kind: "unknown" };

/** The people-and-days of `fileId` with a file change still waiting, in the pending views read. */
export function countWaiting(views: readonly PendingView[], fileId: string): { count: number; truncated: boolean } {
  const keys = new Set<string>();
  let truncated = false;
  for (const v of views) {
    truncated ||= v.truncated;
    const imports = new Set(v.imports.filter((i) => i.fileId === fileId).map((i) => i.id));
    for (const c of v.cells) if (imports.has(c.importId)) keys.add(`${c.staffId}:${c.date}`);
  }
  return { count: keys.size, truncated };
}

/** Review #7396 W1: the whole scope, one month a request (the pending route takes at most 100 days), never
 *  the dates the grid happens to show. Any failed or unreadable month makes the answer unknown, never 0. */
export async function readWaiting(fetchFn: (url: string, init?: RequestInit) => Promise<Response>, scope: ExportScope, fileId: string, signal?: AbortSignal): Promise<Waiting> {
  const windows = scopeWindows(scope);
  if (!windows.length) return { kind: "unknown" };
  const views: PendingView[] = [];
  try {
    for (const w of windows) {
      const r = await fetchFn(`/api/schedule/merge/pending?start=${w.start}&end=${w.end}`, { cache: "no-store", signal });
      const b = await r.json().catch(() => null);
      if (!r.ok || !b || !Array.isArray(b.imports) || !Array.isArray(b.cells)) return { kind: "unknown" };
      views.push(b as PendingView);
    }
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    return { kind: "unknown" };
  }
  return { kind: "count", ...countWaiting(views, fileId) };
}

/** The warning above Export (the owner's words, card #1030), or null when nothing is waiting. */
const UNKNOWN_WAITING = "YoSched could not tell whether changes from this file are still waiting in these months. If some are, the file will get YoSched's values in those cells. Export anyway?";
export function waitingWarning(w: Waiting | null): string | null {
  if (!w) return null;
  if (w.kind === "unknown") return UNKNOWN_WAITING;
  // Review #7400 W1: a read cut short can leave this file's changes out (other files filled the cap): unknown.
  if (w.count === 0) return w.truncated ? UNKNOWN_WAITING : null;
  const n = `${w.count}${w.truncated ? " or more" : ""}`;
  return `${n} ${w.count === 1 && !w.truncated ? "change is" : "changes are"} still waiting in these months; the file will get YoSched's values in those cells. Export anyway?`;
}

/** The request: the held import's own form (its file, file id and column choices) or a picked workbook,
 *  for the scope's dates, always asking for the original layout. */
export function originalForm(a: { held?: FormData | null; file?: File | null; fileId: string; dates: { start: string; end: string } }): FormData {
  const form = new FormData();
  if (a.held) for (const [k, v] of a.held.entries()) form.append(k, v);
  else if (a.file) form.set("file", a.file, a.file.name);
  form.set("fileId", a.fileId);
  form.set("rangeStart", a.dates.start);
  form.set("rangeEnd", a.dates.end);
  form.set("layout", "original");
  return form;
}

export const OLDER_SERVER = "The server is older than this page and could not write the original layout. Reload the page and try again.";

export type OriginalOut = { ok: true; name: string; mime: string; bytes: Uint8Array } | { ok: false; message: string };

/** POSTs the form and keeps the file only if the server says it wrote the original layout (an older server
 *  ignores `layout` and may have written YoSched's: no download then). */
export async function requestOriginal(fetchFn: (url: string, init?: RequestInit) => Promise<Response>, form: FormData, nameOf: (cd: string | null) => string, signal?: AbortSignal): Promise<OriginalOut> {
  const r = await fetchFn("/api/schedule/merge/export", { method: "POST", body: form, signal });
  if (!r.ok) {
    const b = await r.json().catch(() => null);
    return { ok: false, message: typeof b?.error === "string" ? b.error : `The file could not be made (the server answered ${r.status}).` };
  }
  if (r.headers.get("X-Export-Layout") !== "original") return { ok: false, message: OLDER_SERVER };
  return { ok: true, name: nameOf(r.headers.get("content-disposition")), mime: r.headers.get("content-type") ?? "application/octet-stream", bytes: new Uint8Array(await r.arrayBuffer()) };
}

/** Card #1029 S3: "Prepare for Get from YoSched" (the same form as the original layout's export). */
export const GET_OLDER_SERVER = "The server is older than this page and can't prepare a Get. Reload the page and try again.";
export const GET_KEY_HINT = "Your connector keys can only send. Make a key with Get in Import/Export › Connect.";
export type GetPrepared = { ok: true; exportId: string; cells: number; fileName: string; expiresAt: string; getKey: boolean } | { ok: false; message: string };

export async function requestGetPrepare(fetchFn: (url: string, init?: RequestInit) => Promise<Response>, form: FormData, signal?: AbortSignal): Promise<GetPrepared> {
  const r = await fetchFn("/api/schedule/merge/connector-writes", { method: "POST", body: form, signal });
  // The route never answers 404 itself: a 404 is a server from before it.
  if (r.status === 404) return { ok: false, message: GET_OLDER_SERVER };
  const b = await r.json().catch(() => null) as Record<string, unknown> | null;
  if (!r.ok) return { ok: false, message: typeof b?.error === "string" ? b.error : `The cells could not be prepared (the server answered ${r.status}).` };
  if (!b || b.ok !== true || typeof b.exportId !== "string" || typeof b.cells !== "number" || typeof b.fileName !== "string"
    || typeof b.expiresAt !== "string" || Number.isNaN(Date.parse(b.expiresAt)) || typeof b.getKey !== "boolean") {
    return { ok: false, message: GET_OLDER_SERVER };
  }
  return { ok: true, exportId: b.exportId, cells: b.cells, fileName: b.fileName, expiresAt: b.expiresAt, getKey: b.getKey };
}

/** What the dialog says after a prepare: when to run the macro (24-hour, the app's time zone), and the hint when
 *  no key of the person's may Get. */
export function getReadyText(p: Extract<GetPrepared, { ok: true }>, zone: string): { text: string; hint: string | null } {
  const n = `${p.cells} ${p.cells === 1 ? "cell" : "cells"}`;
  return {
    text: `Ready: ${n} for ${p.fileName}. In Excel run YoSchedGetFromYoSched before ${formatClock(new Date(p.expiresAt), zone)}.`,
    hint: p.getKey ? null : GET_KEY_HINT,
  };
}
