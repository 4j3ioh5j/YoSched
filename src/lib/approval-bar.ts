/**
 * Card #841: one approval bar on the schedule for requests and for file merge (FM).
 * Approve (+) and Reject (!) act only on the selected cells; "Select all" selects every cell of the
 * shown month holding an undecided item of the mode in effect. FM wins when both are on.
 */

export type BarMode = "file" | "requests" | null;

export function barModeOf(s: { canEdit: boolean; liveMode: boolean; showFileChanges: boolean; showRequests: boolean }): BarMode {
  if (!s.canEdit || s.liveMode) return null;
  if (s.showFileChanges) return "file";
  if (s.showRequests) return "requests";
  return null;
}

type Req = { staffId: string; startDate: string; endDate: string; status: string };

const pad = (n: number) => String(n).padStart(2, "0");

/** "YYYY-MM" for a 0-based month. */
export function monthParam(year: number, month: number): string {
  return `${year}-${pad(month + 1)}`;
}

/** The page address's month ("YYYY-MM", 2000..2100), or null for anything else. */
export function parseMonthParam(v: unknown): { year: number; month: number } | null {
  if (typeof v !== "string") return null;
  const m = /^(\d{4})-(\d{2})$/.exec(v);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]) - 1;
  if (year < 2000 || year > 2100 || month < 0 || month > 11) return null;
  return { year, month };
}

function monthDates(year: number, month: number): string[] {
  const days = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const out: string[] = [];
  for (let d = 1; d <= days; d++) out.push(`${year}-${pad(month + 1)}-${pad(d)}`);
  return out;
}

export function selectAllKeys(mode: BarMode, o: {
  year: number;
  month: number;
  shownStaffIds: readonly string[];
  fileMarkKeys: Iterable<string>;
  requests: readonly Req[];
  requestFilter: string;
}): Set<string> {
  const out = new Set<string>();
  if (!mode) return out;
  const shown = new Set(o.shownStaffIds);
  const dates = monthDates(o.year, o.month);
  const first = dates[0];
  const last = dates[dates.length - 1];
  if (mode === "file") {
    for (const k of o.fileMarkKeys) {
      const i = k.lastIndexOf(":");
      const staffId = k.slice(0, i);
      const date = k.slice(i + 1);
      if (shown.has(staffId) && date >= first && date <= last) out.add(k);
    }
    return out;
  }
  // Only pending requests are approved or rejected; a filter that hides them selects nothing.
  if (o.requestFilter !== "all" && o.requestFilter !== "pending") return out;
  for (const r of o.requests) {
    if (r.status !== "pending" || !shown.has(r.staffId)) continue;
    for (const d of dates) if (r.startDate <= d && d <= r.endDate) out.add(`${r.staffId}:${d}`);
  }
  return out;
}

export function sameKeys(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const k of a) if (!b.has(k)) return false;
  return true;
}

/**
 * The month to restore from the tab's memory (sessionStorage) after the first paint: none when the
 * page address names a month (the address wins), else the remembered month when it is valid.
 */
export function monthToRestore(urlMonth: { year: number; month: number } | null, sessionRaw: string | null): { year: number; month: number } | null {
  if (urlMonth || !sessionRaw) return null;
  try {
    const saved = JSON.parse(sessionRaw);
    if (
      Number.isInteger(saved?.year) && saved.year >= 2000 && saved.year <= 2100 &&
      Number.isInteger(saved?.month) && saved.month >= 0 && saved.month <= 11
    ) return { year: saved.year, month: saved.month };
  } catch { /* malformed storage */ }
  return null;
}

/** What "+" / "!" / "^" act on: with FM on, + and ! always decide file changes; ^ only resets requests. */
export function plusBangTarget(key: string, mode: BarMode): "file" | "requests" {
  return mode === "file" && key !== "^" ? "file" : "requests";
}

/**
 * When the bar's mode changes (FM off, RQ hidden, Live), a selection made by Select all is
 * cleared; a selection the user changed by hand since then is kept.
 */
export function selectAllCleanup(
  owner: { mode: BarMode; keys: ReadonlySet<string> } | null,
  mode: BarMode,
  selection: ReadonlySet<string>,
): { clearSelection: boolean; dropOwner: boolean } {
  if (!owner || owner.mode === mode) return { clearSelection: false, dropOwner: false };
  return { clearSelection: selection.size > 0 && sameKeys(selection, owner.keys), dropOwner: true };
}

function* daysOf(start: string, end: string): Generator<string> {
  const d = new Date(`${start}T00:00:00Z`);
  const stop = new Date(`${end}T00:00:00Z`);
  for (let i = 0; d <= stop && i < 3660; i++, d.setUTCDate(d.getUTCDate() + 1)) yield d.toISOString().slice(0, 10);
}

/** How many of these requests have a day outside the selected cells (a request is decided as a whole). */
export function requestsBeyondCells(
  requests: readonly { id: string; staffId: string; startDate: string; endDate: string }[],
  ids: readonly string[],
  cells: readonly { staffId: string; date: string }[],
): number {
  const sel = new Set(cells.map((c) => `${c.staffId}:${c.date}`));
  const want = new Set(ids);
  let n = 0;
  for (const r of requests) {
    if (!want.has(r.id)) continue;
    for (const d of daysOf(r.startDate, r.endDate)) if (!sel.has(`${r.staffId}:${d}`)) { n++; break; }
  }
  return n;
}
