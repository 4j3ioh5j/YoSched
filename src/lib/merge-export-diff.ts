import type { RawSheet } from "./merge-file-read";
import { cellText, type CellPos, type MatchResult } from "./merge-file-match";

// Card #842: what "Download the merged file" will change in the user's file, read from the file
// the download actually builds (review #5762): never from a helper with its own scope. The total is
// every cell whose text differs, place by place; the keyed part names the schedule cells behind it.

export type PreviewCell = { staffId: string; date: string; value: string };
export type PreviewOther = { header: string; date: string; value: string };
export type ExportPreview = {
  layout: "yosched" | "original";
  /** Every cell of the downloaded file whose text differs from the upload at the same place. */
  total: number;
  /** People's days whose text in the download differs from the file (every copy compared). */
  cells: PreviewCell[];
  cellCount: number;
  /** Dedicated, list and count columns that change. */
  other: PreviewOther[];
  otherCount: number;
  /** Schedule cells of the upload the download no longer holds. */
  removed: PreviewOther[];
  removedCount: number;
  /** Card #852: cells with text on the upload's days outside the printed months (rows or whole
   *  sheets the match left out): in YoSched's layout the new file does not hold them; in the file's
   *  own layout only those whose text differs at the same place. */
  outsideCount: number;
  /** A list above was cut at the limit; its count is still exact. */
  truncated: boolean;
};

const norm = (s: string) => s.trim();
const textAt = (sheets: ReadonlyMap<string, RawSheet>, p: CellPos): string => norm(cellText(sheets.get(p.sheet)?.rows[p.row]?.[p.col]));
const bySheet = (sheets: readonly RawSheet[]) => new Map(sheets.map((s) => [s.name, s]));

/** Every place (sheet, row, column) whose text differs between the two files, cells only in one included. */
export function rawDiff(upload: readonly RawSheet[], output: readonly RawSheet[]): CellPos[] {
  const up = bySheet(upload), out = bySheet(output);
  const names = [...new Set([...up.keys(), ...out.keys()])];
  const changed: CellPos[] = [];
  for (const sheet of names) {
    const a = up.get(sheet)?.rows ?? [], b = out.get(sheet)?.rows ?? [];
    const rows = Math.max(a.length, b.length);
    for (let row = 0; row < rows; row++) {
      const cols = Math.max(a[row]?.length ?? 0, b[row]?.length ?? 0);
      for (let col = 0; col < cols; col++) {
        if (norm(cellText(a[row]?.[col])) !== norm(cellText(b[row]?.[col]))) changed.push({ sheet, row, col });
      }
    }
  }
  return changed;
}

type Keyed = { at: CellPos[] };
const texts = (sheets: ReadonlyMap<string, RawSheet>, c: Keyed | undefined) => (c ? c.at.map((p) => textAt(sheets, p)).sort() : []);
const sameTexts = (a: string[], b: string[]) => a.length === b.length && a.every((t, i) => t === b[i]);
const splitKey = (k: string) => { const i = k.lastIndexOf("|"); return { id: k.slice(0, i), date: k.slice(i + 1) }; };

/** A column's header at a place, from the match that read it. */
function headerAt(match: MatchResult, p: CellPos): string {
  return match.sheets.find((s) => s.name === p.sheet)?.columns.find((c) => c.col === p.col)?.header ?? "";
}

export function diffExport(a: {
  layout: "yosched" | "original";
  upload: readonly RawSheet[];
  output: readonly RawSheet[];
  uploadMatch: MatchResult;
  outputMatch: MatchResult;
  limit: number;
}): ExportPreview {
  const up = bySheet(a.upload), out = bySheet(a.output);
  const total = rawDiff(a.upload, a.output).length;
  const cells: PreviewCell[] = [], other: PreviewOther[] = [], removed: PreviewOther[] = [];
  let cellCount = 0, otherCount = 0, removedCount = 0;
  // A key changes when the texts of all its copies differ (review #5765: a copy on another sheet,
  // an alias say, is compared too, never only the first one read).
  const changed = (k: string, o: Keyed, u: Keyed | undefined) => !sameTexts(texts(out, o), texts(up, u));
  for (const [k, o] of a.outputMatch.staffCells) {
    if (!changed(k, o, a.uploadMatch.staffCells.get(k))) continue;
    cellCount++;
    if (cells.length < a.limit) { const { id, date } = splitKey(k); cells.push({ staffId: id, date, value: textAt(out, o.at[0]) }); }
  }
  const others: [ReadonlyMap<string, Keyed>, ReadonlyMap<string, Keyed>][] = [
    [a.outputMatch.dedCells, a.uploadMatch.dedCells],
    [a.outputMatch.aggCells, a.uploadMatch.aggCells],
    [a.outputMatch.countCells, a.uploadMatch.countCells],
  ];
  for (const [outMap, upMap] of others) {
    for (const [k, o] of outMap) {
      if (!changed(k, o, upMap.get(k))) continue;
      otherCount++;
      if (other.length < a.limit) other.push({ header: headerAt(a.outputMatch, o.at[0]), date: splitKey(k).date, value: textAt(out, o.at[0]) });
    }
  }
  const allUp: [ReadonlyMap<string, Keyed>, ReadonlyMap<string, Keyed>][] = [
    [a.uploadMatch.staffCells, a.outputMatch.staffCells], ...others.map(([o, u]) => [u, o] as [ReadonlyMap<string, Keyed>, ReadonlyMap<string, Keyed>]),
  ];
  for (const [upMap, outMap] of allUp) {
    for (const [k, u] of upMap) {
      if (outMap.has(k) || texts(up, u).every((t) => t === "")) continue;
      removedCount++;
      if (removed.length < a.limit) removed.push({ header: headerAt(a.uploadMatch, u.at[0]), date: splitKey(k).date, value: textAt(up, u.at[0]) });
    }
  }
  let outsideCount = 0;
  for (const o of a.uploadMatch.outsideRows ?? []) {
    for (const col of o.cols) {
      const p = { sheet: o.sheet, row: o.row, col };
      const was = textAt(up, p);
      if (a.layout === "yosched" ? was !== "" : was !== textAt(out, p)) outsideCount++;
    }
  }
  const truncated = cellCount > cells.length || otherCount > other.length || removedCount > removed.length;
  return { layout: a.layout, total, cells, cellCount, other, otherCount, removed, removedCount, outsideCount, truncated };
}
