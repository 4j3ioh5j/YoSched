import { describe, it, expect } from "vitest";
import { rawDiff, diffExport } from "../merge-export-diff";
import type { RawSheet } from "../merge-file-read";
import type { MatchResult, CellPos } from "../merge-file-match";

// Card #842: the preview of a merged file is read from the file the download builds, compared with
// the upload place by place (review #5762), and every copy of a schedule cell is compared (review #5765).

const sheet = (name: string, rows: (string | number | null)[][]): RawSheet => ({ name, rows });
const at = (sheet: string, row: number, col: number): CellPos => ({ sheet, row, col });
function match(p: {
  staff?: Record<string, CellPos[]>; ded?: Record<string, CellPos[]>; count?: Record<string, CellPos[]>;
  headers?: Record<string, Record<number, string>>;
}): MatchResult {
  const m = <T,>(o: Record<string, CellPos[]> | undefined, extra: T) => new Map(Object.entries(o ?? {}).map(([k, a]) => [k, { ...extra, text: "", at: a }]));
  return {
    sheets: Object.entries(p.headers ?? {}).map(([name, cols]) => ({ name, year: 2026, month: 0, headerRow: 0, dateCol: 0, dayCol: null, dateRows: [], columns: Object.entries(cols).map(([c, header]) => ({ col: Number(c), header, target: null })) })),
    staffCells: m(p.staff, { value: { kind: "blank" as const } }),
    dedCells: m(p.ded, { staffIds: [] as string[], unknown: [] as string[] }),
    aggCells: new Map(),
    countCells: m(p.count, { value: null }),
    datesSeen: [], staffWithoutColumn: [], staffOnlyInLists: [], unknownCodes: [], unknownNames: [], pickedNames: [], flags: [],
  } as unknown as MatchResult;
}

describe("rawDiff", () => {
  it("every place whose text differs, rows and sheets only in one file included", () => {
    const up = [sheet("Jan", [["DATE", "AA"], ["2026-01-02", "ORL"]])];
    const out = [sheet("Jan", [["DATE", "AA"], ["2026-01-02", "ORL "], ["2026-01-03", "X"]]), sheet("Feb", [["DATE"]])];
    expect(rawDiff(up, out)).toEqual([at("Jan", 2, 0), at("Jan", 2, 1), at("Feb", 0, 0)]);
  });
  it("a cell emptied in the download counts", () => {
    expect(rawDiff([sheet("S", [["A", "B"]])], [sheet("S", [["A"]])])).toEqual([at("S", 0, 1)]);
  });
  it("the same file: nothing", () => {
    const s = [sheet("S", [["A", 1], [null, "x"]])];
    expect(rawDiff(s, s)).toEqual([]);
  });
});

describe("diffExport", () => {
  const base = { layout: "original" as const, limit: 100 };
  it("a person's day changed in the download is a mark with the download's text; the total counts every place", () => {
    const up = [sheet("Jan", [["DATE", "AA", "NOTE"], ["2026-01-02", "ORL", "a"]])];
    const out = [sheet("Jan", [["DATE", "AA", "NOTE"], ["2026-01-02", "D", "b"]])];
    const staff = { "a|2026-01-02": [at("Jan", 1, 1)] };
    const r = diffExport({ ...base, upload: up, output: out, uploadMatch: match({ staff }), outputMatch: match({ staff }) });
    expect(r.cells).toEqual([{ staffId: "a", date: "2026-01-02", value: "D" }]);
    expect(r).toMatchObject({ total: 2, cellCount: 1, otherCount: 0, removedCount: 0, truncated: false });
  });
  it("review #5765: a change on a second copy (an alias on another sheet) is found even when the first copy is the same", () => {
    const up = [sheet("A", [["DATE", "AA"], ["2026-01-02", "D"]]), sheet("B", [["DATE", "AA"], ["2026-01-02", "DAY"]])];
    const out = [sheet("A", [["DATE", "AA"], ["2026-01-02", "D"]]), sheet("B", [["DATE", "AA"], ["2026-01-02", "D"]])];
    const staff = { "a|2026-01-02": [at("A", 1, 1), at("B", 1, 1)] };
    const r = diffExport({ ...base, upload: up, output: out, uploadMatch: match({ staff }), outputMatch: match({ staff }) });
    expect(r.cellCount).toBe(1);
    expect(r.total).toBe(1);
  });
  it("days only in the download (spill days, the rest of the month) are changes", () => {
    const up = [sheet("Jan", [["DATE", "AA"], ["2026-01-02", "D"]])];
    const out = [sheet("Jan", [["DATE", "AA"], ["2026-01-02", "D"], ["2026-01-03", "N"]])];
    const r = diffExport({
      ...base, layout: "yosched", upload: up, output: out,
      uploadMatch: match({ staff: { "a|2026-01-02": [at("Jan", 1, 1)] } }),
      outputMatch: match({ staff: { "a|2026-01-02": [at("Jan", 1, 1)], "a|2026-01-03": [at("Jan", 2, 1)] } }),
    });
    expect(r.cells).toEqual([{ staffId: "a", date: "2026-01-03", value: "N" }]);
    expect(r.total).toBe(2);
  });
  it("dedicated and count columns are listed under their header", () => {
    const up = [sheet("Jan", [["DATE", "OR", "N"], ["2026-01-02", "AA", "1"]])];
    const out = [sheet("Jan", [["DATE", "OR", "N"], ["2026-01-02", "BB", "2"]])];
    const ded = { "or|2026-01-02": [at("Jan", 1, 1)] }, count = { "n|2026-01-02": [at("Jan", 1, 2)] };
    const headers = { Jan: { 1: "OR", 2: "N" } };
    const r = diffExport({ ...base, upload: up, output: out, uploadMatch: match({ ded, count, headers }), outputMatch: match({ ded, count, headers }) });
    expect(r.other).toEqual([{ header: "OR", date: "2026-01-02", value: "BB" }, { header: "N", date: "2026-01-02", value: "2" }]);
    expect(r).toMatchObject({ otherCount: 2, cellCount: 0, total: 2 });
  });
  it("a schedule cell of the upload the download drops is listed as removed; a blank one is not", () => {
    const up = [sheet("Jan", [["DATE", "AA", "BB"], ["2026-01-02", "D", ""]])];
    const out = [sheet("Jan", [["DATE"], ["2026-01-02"]])];
    const r = diffExport({
      ...base, layout: "yosched", upload: up, output: out,
      uploadMatch: match({ staff: { "a|2026-01-02": [at("Jan", 1, 1)], "b|2026-01-02": [at("Jan", 1, 2)] }, headers: { Jan: { 1: "AA", 2: "BB" } } }),
      outputMatch: match({}),
    });
    expect(r.removed).toEqual([{ header: "AA", date: "2026-01-02", value: "D" }]);
    expect(r.removedCount).toBe(1);
  });
  it("lists stop at the limit, counts stay exact and the preview says it was cut", () => {
    const rows = [["DATE", "AA"], ...Array.from({ length: 5 }, (_, i) => [`2026-01-0${i + 1}`, "D"])];
    const outRows = rows.map((r, i) => (i === 0 ? r : [r[0], "N"]));
    const staff = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`a|2026-01-0${i + 1}`, [at("S", i + 1, 1)]]));
    const r = diffExport({ ...base, limit: 2, upload: [sheet("S", rows)], output: [sheet("S", outRows)], uploadMatch: match({ staff }), outputMatch: match({ staff }) });
    expect(r.cells).toHaveLength(2);
    expect(r).toMatchObject({ cellCount: 5, total: 5, truncated: true });
  });
  it("nothing changes: all zero, not cut", () => {
    const s = [sheet("S", [["DATE", "AA"], ["2026-01-02", "D"]])];
    const staff = { "a|2026-01-02": [at("S", 1, 1)] };
    expect(diffExport({ ...base, upload: s, output: s, uploadMatch: match({ staff }), outputMatch: match({ staff }) }))
      .toMatchObject({ total: 0, cellCount: 0, otherCount: 0, removedCount: 0, truncated: false });
  });
});
