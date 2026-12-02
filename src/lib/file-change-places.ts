/**
 * Card #648 slice 5: where a file change shows when its person's own column is not on the page
 * (the collapsed Print Columns view hides some staff columns). In order:
 *   1. the dedicated column that carries the change (one of the cell's dedIds), as "+AB −CD"
 *      (+ the file adds them to that shift, − it takes them off, ± a choice or files that disagree);
 *   2. the Other (aggregate) column the person belongs to that day, as "AB → N";
 *   3. a badge on the date row.
 * A place's keys are the grid cell keys of its marks: clicking the place lists each person's
 * change, and each opens the conflict panel of slice 4.
 * Notes (what the file shows but does not import: a blank cell, a column not imported, a list
 * column that differs) never decide anything: a shown person's note marks their own cell, a
 * column's note marks that column, and the rest go where a change would (Other column, date row).
 */
import type { FileMark, PendingView } from "./file-change-marks";

type Note = PendingView["notes"][number];
export type FileNote = { id: string; tip: string };
export type FilePlace = { label: string; tip: string; keys: string[]; notes: FileNote[] };
export type PlaceInput = {
  marks: ReadonlyMap<string, FileMark>;
  notes: readonly Note[];
  /** Staff whose own column the page shows. */
  shownStaff: ReadonlySet<string>;
  /** The dedicated columns the page shows (shift type ids), in column order. */
  dedCols: readonly string[];
  /** The Other (aggregate) columns the page shows, in column order; none in the regular view. */
  aggCols: readonly { id?: string; memberIdsByDate: Record<string, readonly string[]> }[];
  initials: (staffId: string) => string;
  code: (shiftTypeId: string | null) => string;
  /** The file's name for an upload the page lists; null drops its notes. */
  fileLabel: (importId: string) => string | null;
};
export type FilePlaces = {
  /** Keyed `ded:<shiftTypeId>:<date>`, `agg:<column index>:<date>` or `row:<date>`. */
  places: Map<string, FilePlace>;
  /** Notes on a shown person's own cell, keyed `<staffId>:<date>`. */
  cellNotes: Map<string, FileNote[]>;
};

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

export function placeFileChanges(i: PlaceInput): FilePlaces {
  const entries = new Map<string, { marks: { key: string; staffId: string; mark: FileMark }[]; notes: FileNote[] }>();
  const at = (place: string) => entries.get(place) ?? entries.set(place, { marks: [], notes: [] }).get(place)!;
  const dedShown = new Set(i.dedCols);
  const aggOf = (staffId: string, date: string) => i.aggCols.findIndex((c) => (c.memberIdsByDate[date] ?? []).includes(staffId));
  const personPlace = (staffId: string, date: string) => {
    const a = aggOf(staffId, date);
    return a >= 0 ? `agg:${a}:${date}` : `row:${date}`;
  };

  for (const [key, mark] of i.marks) {
    const first = mark.cells[0];
    if (!first || i.shownStaff.has(first.staffId)) continue;
    const ded = new Set(mark.cells.flatMap((c) => c.dedIds));
    const st = i.dedCols.find((d) => ded.has(d));
    at(st ? `ded:${st}:${first.date}` : personPlace(first.staffId, first.date)).marks.push({ key, staffId: first.staffId, mark });
  }

  const cellNotes = new Map<string, FileNote[]>();
  const names = (list: string[]) => list.map(i.initials).join(", ");
  for (const n of i.notes) {
    const file = i.fileLabel(n.importId);
    if (file === null) continue;
    const d = (n.detail ?? {}) as Record<string, unknown>;
    if ((n.kind === "blank" || n.kind === "staff") && n.staffId) {
      const shown = i.shownStaff.has(n.staffId);
      const who = shown ? "" : ` for ${i.initials(n.staffId)}`;
      const tip = n.kind === "blank"
        ? `${file} leaves ${shown ? "this" : i.initials(n.staffId)} blank (YoSched had ${i.code(str(d.yosched) || null)} when the file was shown). Nothing changes.`
        : `${file} shows "${str(d.file)}" ${shown ? "here" : who.trim()} (YoSched had ${i.code(str(d.yosched) || null)} when the file was shown). This column is not imported.`;
      const note = { id: n.id, tip };
      if (shown) {
        const k = `${n.staffId}:${n.date}`;
        cellNotes.set(k, [...(cellNotes.get(k) ?? []), note]);
      } else at(personPlace(n.staffId, n.date)).notes.push(note);
      continue;
    }
    if (n.kind === "list" || n.kind === "ded") {
      const text = str(d.text).trim();
      const lines = [`${file}: ${text ? `"${text}"` : "(blank)"}`];
      if (ids(d.onlyInFile).length) lines.push(`Only in the file: ${names(ids(d.onlyInFile))}`);
      if (ids(d.onlyInYoSched).length) lines.push(`Only in YoSched: ${names(ids(d.onlyInYoSched))}`);
      if (ids(d.unknown).length) lines.push(`Not recognized: ${ids(d.unknown).join(", ")}`);
      if (n.kind === "ded") lines.push("This column is not imported.");
      const note = { id: n.id, tip: lines.join("\n") };
      const a = n.kind === "list" ? i.aggCols.findIndex((c) => c.id !== undefined && c.id === n.columnId) : -1;
      const place = n.kind === "ded" && n.columnId && dedShown.has(n.columnId) ? `ded:${n.columnId}:${n.date}` : a >= 0 ? `agg:${a}:${n.date}` : `row:${n.date}`;
      at(place).notes.push(note);
    }
  }

  const places = new Map<string, FilePlace>();
  for (const [place, e] of entries) {
    const marks = [...e.marks].sort((p, q) => i.initials(p.staffId).localeCompare(i.initials(q.staffId)) || p.key.localeCompare(q.key));
    const st = place.startsWith("ded:") ? place.slice(4, place.lastIndexOf(":")) : null;
    const sign = (m: FileMark) => {
      if (m.kind !== "change") return "±";
      const p = m.cells[0].proposal;
      return p.kind === "shift" && p.id === st ? "+" : "−";
    };
    const label = marks.length === 0
      ? "i"
      : st !== null
        ? marks.map((m) => `${sign(m.mark)}${i.initials(m.staffId)}`).join(" ")
        : marks.map((m) => `${i.initials(m.staffId)} ${m.mark.label}`).join(", ");
    const tip = [...marks.map((m) => `${i.initials(m.staffId)}: ${m.mark.tip}`), ...e.notes.map((n) => n.tip)].join("\n\n");
    places.set(place, { label, tip, keys: marks.map((m) => m.key), notes: e.notes });
  }
  return { places, cellNotes };
}
