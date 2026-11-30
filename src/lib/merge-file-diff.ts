/**
 * Card #611 slice 2: compare a matched schedule file (merge-file-match.ts) with YoSched and the
 * last agreed value (the baseline). Pure: no database, nothing written. The rows are what the
 * review shows; the caller applies the picks later.
 *
 * - A blank file cell is never imported: it says nothing about that cell.
 * - A dedicated column (ICU, CARD) is the full list of who works that shift that day, the way the
 *   grid reads typed initials: anyone listed gets the shift, and anyone YoSched has on it who is
 *   left off a filled cell comes off it. A cell holding initials it can't read takes no one off.
 * - When the file disagrees with itself (a staff column against a dedicated column, or two
 *   dedicated columns), the cell is flagged with what each place says and nothing is picked.
 * - List and count columns are worked out from the schedule, so they are only compared.
 */
import type { CellPos, MatchResult } from "./merge-file-match";

export type FileValue = { kind: "shift"; shiftTypeId: string } | { kind: "none" };

export type DiffClass = "file-blank" | "first-sync" | "yosched-only" | "file-only" | "conflict" | "in-file-conflict";

export type DiffRow = {
  staffId: string;
  date: string;
  class: DiffClass;
  /** YoSched's shift now, or null for no assignment. */
  yosched: string | null;
  /** What the file says; null for file-blank and in-file-conflict. */
  file: FileValue | null;
  /** in-file-conflict: each distinct value the file gives, staff column first. */
  fileOptions?: FileValue[];
  /** The last agreed value; null = agreed empty; undefined = never agreed (first sync). */
  baseline: string | null | undefined;
  /** Where the file's value came from. */
  from: ("staff" | "ded")[];
  /** Card #631: the dedicated columns (shift type ids) that listed them or took them off; absent when none. */
  dedIds?: string[];
  at: CellPos[];
};

export type ListDiff = {
  aggId: string;
  date: string;
  onlyInFile: string[];
  onlyInYoSched: string[];
  unknown: string[];
  /** Of the staff who differ, those with no column of their own in the file that day. */
  withoutColumn: string[];
  text: string;
  at: CellPos[];
};

export type CountDiff = { countId: string; date: string; file: number; yosched: number; at: CellPos[] };

export type DiffInput = {
  match: Pick<MatchResult, "staffCells" | "dedCells" | "aggCells" | "countCells">;
  /** YoSched's real assignments in the range: "staffId|date" → shiftTypeId. */
  yosched: ReadonlyMap<string, string>;
  /** YoSched's list-column members: "aggId|date" → staff ids. */
  yoschedAgg: ReadonlyMap<string, readonly string[]>;
  /** YoSched's count-column totals: "countId|date" → count. */
  yoschedCount: ReadonlyMap<string, number>;
  /** The last agreed value: "staffId|date" → shiftTypeId, or null for agreed empty. */
  baseline: ReadonlyMap<string, string | null>;
  /** Card #631: the columns imported (Settings › File merge). Absent: every staff and dedicated
   *  column. A column not imported makes no claim: it is only compared (staffShown, dedShown). */
  imports?: { staff: boolean; skipDed: ReadonlySet<string> };
};

/** Card #631: a staff cell not imported that differs from YoSched (shown only). */
export type StaffShown = { staffId: string; date: string; file: string; yosched: string | null; at: CellPos[] };
/** Card #631: a dedicated cell not imported whose list differs from YoSched's (shown only). */
export type DedShown = { shiftTypeId: string; date: string; onlyInFile: string[]; onlyInYoSched: string[]; unknown: string[]; text: string; at: CellPos[] };

export type DiffResult = {
  rows: DiffRow[];
  /** Cells where both sides agree (the baseline moves forward to these): the same shift, or
   *  null when both are empty (a blank file cell where YoSched has nothing). Nothing is imported. */
  equal: { staffId: string; date: string; shiftTypeId: string | null }[];
  listDiffs: ListDiff[];
  countDiffs: CountDiff[];
  staffShown: StaffShown[];
  dedShown: DedShown[];
};

type Claims = {
  own: { kind: "blank" } | { kind: "shift"; shiftTypeId: string } | { kind: "skip" } | null;
  listed: { shiftTypeId: string; at: CellPos[] }[];
  removed: { shiftTypeId: string; at: CellPos[] }[];
  ownAt: CellPos[];
};

const split = (key: string): [string, string] => {
  const i = key.lastIndexOf("|");
  return [key.slice(0, i), key.slice(i + 1)];
};
const sameValue = (a: FileValue, b: FileValue) => a.kind === b.kind && (a.kind === "none" || a.shiftTypeId === (b as { shiftTypeId: string }).shiftTypeId);

export function diffSchedule(input: DiffInput): DiffResult {
  const { match, yosched, baseline } = input;
  const importStaff = input.imports?.staff ?? true;
  const skipDed = input.imports?.skipDed ?? new Set<string>();
  const staffShown: StaffShown[] = [];
  const dedShown: DedShown[] = [];
  const claims = new Map<string, Claims>();
  const claim = (key: string): Claims => {
    let c = claims.get(key);
    if (!c) claims.set(key, (c = { own: null, listed: [], removed: [], ownAt: [] }));
    return c;
  };

  // Each staff member's own column.
  for (const [key, cell] of match.staffCells) {
    if (!importStaff) {
      if (cell.differs || cell.value.kind === "blank") continue;
      const y = yosched.get(key) ?? null;
      if (cell.value.kind === "code" && cell.value.shiftTypeId === y) continue;
      const [staffId, date] = split(key);
      staffShown.push({ staffId, date, file: cell.text, yosched: y, at: cell.at });
      continue;
    }
    const c = claim(key);
    c.ownAt = cell.at;
    if (cell.differs || cell.value.kind === "unknown-code") c.own = { kind: "skip" };
    else if (cell.value.kind === "blank") c.own = { kind: "blank" };
    else c.own = { kind: "shift", shiftTypeId: cell.value.shiftTypeId };
  }

  // Dedicated columns: a filled cell is the day's full list for that shift.
  // Who is on each shift that day, in YoSched or in their own file column: someone left off a
  // filled dedicated cell comes off it (YoSched) or disagrees with the file (own column).
  const holders = new Map<string, Set<string>>(); // "shiftTypeId|date" → staff ids
  const hold = (staffId: string, shiftTypeId: string, date: string) => {
    const k = `${shiftTypeId}|${date}`;
    let set = holders.get(k);
    if (!set) holders.set(k, (set = new Set()));
    set.add(staffId);
  };
  for (const [key, shiftTypeId] of yosched) { const [staffId, date] = split(key); hold(staffId, shiftTypeId, date); }
  for (const [key, c] of claims) if (c.own?.kind === "shift") { const [staffId, date] = split(key); hold(staffId, c.own.shiftTypeId, date); }
  // YoSched's own holders, for a dedicated column only compared.
  const yoHolders = new Map<string, Set<string>>();
  for (const [key, shiftTypeId] of yosched) {
    const [staffId, date] = split(key);
    const k = `${shiftTypeId}|${date}`;
    (yoHolders.get(k) ?? yoHolders.set(k, new Set()).get(k)!).add(staffId);
  }
  for (const [key, cell] of match.dedCells) {
    if (cell.differs || cell.text.trim() === "") continue;
    const [shiftTypeId, date] = split(key);
    if (skipDed.has(shiftTypeId)) {
      const yo = yoHolders.get(key) ?? new Set<string>();
      const fi = new Set(cell.staffIds);
      const onlyInFile = cell.staffIds.filter((s) => !yo.has(s));
      const onlyInYoSched = [...yo].filter((s) => !fi.has(s)).sort();
      if (onlyInFile.length || onlyInYoSched.length || cell.unknown.length) dedShown.push({ shiftTypeId, date, onlyInFile, onlyInYoSched, unknown: [...cell.unknown], text: cell.text, at: cell.at });
      continue;
    }
    for (const staffId of cell.staffIds) claim(`${staffId}|${date}`).listed.push({ shiftTypeId, at: cell.at });
    if (cell.unknown.length > 0) continue;
    const listed = new Set(cell.staffIds);
    for (const staffId of holders.get(key) ?? []) {
      if (!listed.has(staffId)) claim(`${staffId}|${date}`).removed.push({ shiftTypeId, at: cell.at });
    }
  }

  const rows: DiffRow[] = [];
  const equal: DiffResult["equal"] = [];
  for (const [key, c] of claims) {
    if (c.own?.kind === "skip") continue;
    const [staffId, date] = split(key);
    const y = yosched.get(key) ?? null;
    const b = baseline.has(key) ? baseline.get(key)! : undefined;

    // What each place in the file says.
    const options: FileValue[] = [];
    const add = (v: FileValue) => { if (!options.some((o) => sameValue(o, v))) options.push(v); };
    if (c.own?.kind === "shift") add({ kind: "shift", shiftTypeId: c.own.shiftTypeId });
    for (const l of [...c.listed].sort((p, q) => p.shiftTypeId.localeCompare(q.shiftTypeId))) add({ kind: "shift", shiftTypeId: l.shiftTypeId });
    // Taken off a dedicated shift: it counts only when nothing else in the file places them.
    // Against their own column holding that very shift, it is a disagreement.
    const removedOwn = c.own?.kind === "shift" && c.removed.some((r) => r.shiftTypeId === (c.own as { shiftTypeId: string }).shiftTypeId);
    if (options.length === 0 && c.removed.length > 0) add({ kind: "none" });
    else if (removedOwn) add({ kind: "none" });

    const from: DiffRow["from"] = [];
    const at: CellPos[] = [];
    if (c.own?.kind === "shift" || c.own?.kind === "blank") at.push(...c.ownAt);
    if (c.own?.kind === "shift") from.push("staff");
    if (c.listed.length > 0 || c.removed.length > 0) {
      from.push("ded");
      for (const x of [...c.listed, ...c.removed]) for (const p of x.at) if (!at.some((q) => q.sheet === p.sheet && q.row === p.row && q.col === p.col)) at.push(p);
    }
    const dedIds = from.includes("ded") ? [...new Set([...c.listed, ...c.removed].map((x) => x.shiftTypeId))].sort() : undefined;
    const src = dedIds ? { from, dedIds, at } : { from, at };

    if (options.length === 0) {
      // A blank cell of their own (and nothing elsewhere): never imported. Empty on both sides
      // is agreed empty, so a later change on either side is classed against it.
      if (c.own?.kind === "blank") {
        if (y !== null) rows.push({ staffId, date, class: "file-blank", yosched: y, file: null, baseline: b, from: [], at });
        else equal.push({ staffId, date, shiftTypeId: null });
      }
      continue;
    }
    if (options.length > 1) {
      rows.push({ staffId, date, class: "in-file-conflict", yosched: y, file: null, fileOptions: options, baseline: b, ...src });
      continue;
    }
    const file = options[0];
    const f = file.kind === "shift" ? file.shiftTypeId : null;
    if (f === y) {
      equal.push({ staffId, date, shiftTypeId: f });
      continue;
    }
    const cls: DiffClass = b === undefined ? "first-sync" : y === b ? "file-only" : f === b ? "yosched-only" : "conflict";
    rows.push({ staffId, date, class: cls, yosched: y, file, baseline: b, ...src });
  }
  const order = (p: { date: string; staffId: string }, q: { date: string; staffId: string }) => p.date.localeCompare(q.date) || p.staffId.localeCompare(q.staffId);
  rows.sort(order);
  equal.sort(order);

  // List columns: compared only.
  const listDiffs: ListDiff[] = [];
  for (const [key, cell] of match.aggCells) {
    if (cell.differs || cell.text.trim() === "") continue;
    const [aggId, date] = split(key);
    const yo = new Set(input.yoschedAgg.get(key) ?? []);
    const fi = new Set(cell.staffIds);
    const onlyInFile = cell.staffIds.filter((s) => !yo.has(s));
    const onlyInYoSched = [...yo].filter((s) => !fi.has(s));
    if (onlyInFile.length === 0 && onlyInYoSched.length === 0 && cell.unknown.length === 0) continue;
    const withoutColumn = [...onlyInFile, ...onlyInYoSched].filter((s) => !match.staffCells.has(`${s}|${date}`)).sort();
    listDiffs.push({ aggId, date, onlyInFile, onlyInYoSched, unknown: [...cell.unknown], withoutColumn, text: cell.text, at: cell.at });
  }
  listDiffs.sort((p, q) => p.date.localeCompare(q.date) || p.aggId.localeCompare(q.aggId));

  // Count columns: compared only.
  const countDiffs: CountDiff[] = [];
  for (const [key, cell] of match.countCells) {
    if (cell.differs || cell.value === null) continue;
    const [countId, date] = split(key);
    const yo = input.yoschedCount.get(key) ?? 0;
    if (cell.value !== yo) countDiffs.push({ countId, date, file: cell.value, yosched: yo, at: cell.at });
  }
  countDiffs.sort((p, q) => p.date.localeCompare(q.date) || p.countId.localeCompare(q.countId));

  staffShown.sort(order);
  dedShown.sort((p, q) => p.date.localeCompare(q.date) || p.shiftTypeId.localeCompare(q.shiftTypeId));
  return { rows, equal, listDiffs, countDiffs, staffShown, dedShown };
}
