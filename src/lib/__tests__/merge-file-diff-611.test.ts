import { describe, it, expect } from "vitest";
import { exportYearXlsx } from "../export-xlsx";
import { buildPrintedYear } from "../print-month-model";
import { countColumnTotals } from "../count-columns";
import { input, NOW } from "./fixtures/export-input";
import { readScheduleFile, DEFAULT_READ_LIMITS } from "../merge-file-read";
import { matchScheduleFile, defaultMatchSettings, type MatchResult, type StaffCell, type InitialsCell, type CountCell, type CellPos } from "../merge-file-match";
import { diffSchedule, type DiffInput, type DiffRow } from "../merge-file-diff";

// Card #611 slice 2: compare the matched file with YoSched and the last agreed value (the
// baseline). Pure: no database. Nothing is written here; the rows are what the review shows.

const D = "2026-01-05";
const at = (col = 1, row = 3): CellPos[] => [{ sheet: "JAN 2026", row, col }];
const code = (shiftTypeId: string): StaffCell => ({ value: { kind: "code", shiftTypeId, text: shiftTypeId.toUpperCase() }, text: shiftTypeId.toUpperCase(), at: at() });
const blank = (): StaffCell => ({ value: { kind: "blank" }, text: "", at: at() });
const roster = (staffIds: string[], unknown: string[] = [], text = [...staffIds, ...unknown].join(" ")): InitialsCell => ({ staffIds, unknown, text, at: at(5) });
const count = (value: number | null, text = value === null ? "" : String(value)): CountCell => ({ value, text, at: at(6) });

type Over = {
  staff?: Record<string, StaffCell>;
  ded?: Record<string, InitialsCell>;
  agg?: Record<string, InitialsCell>;
  counts?: Record<string, CountCell>;
  yosched?: Record<string, string>;
  yoschedAgg?: Record<string, string[]>;
  yoschedCount?: Record<string, number>;
  baseline?: Record<string, string | null>;
};
function run(o: Over) {
  const match: Pick<MatchResult, "staffCells" | "dedCells" | "aggCells" | "countCells"> = {
    staffCells: new Map(Object.entries(o.staff ?? {})),
    dedCells: new Map(Object.entries(o.ded ?? {})),
    aggCells: new Map(Object.entries(o.agg ?? {})),
    countCells: new Map(Object.entries(o.counts ?? {})),
  };
  const inp: DiffInput = {
    match,
    yosched: new Map(Object.entries(o.yosched ?? {})),
    yoschedAgg: new Map(Object.entries(o.yoschedAgg ?? {})),
    yoschedCount: new Map(Object.entries(o.yoschedCount ?? {})),
    baseline: new Map(Object.entries(o.baseline ?? {})),
  };
  return diffSchedule(inp);
}
const brief = (rows: DiffRow[]) => rows.map((r) => [r.staffId, r.date, r.class, r.yosched, r.file]);
const shift = (shiftTypeId: string) => ({ kind: "shift" as const, shiftTypeId });
const NONE = { kind: "none" as const };

describe("diffSchedule: the three-way classes", () => {
  it("the same value on both sides gives no row and is listed as agreed", () => {
    const r = run({ staff: { [`a|${D}`]: code("or") }, yosched: { [`a|${D}`]: "or" }, baseline: { [`a|${D}`]: "call" } });
    expect(r.rows).toEqual([]);
    expect(r.equal).toEqual([{ staffId: "a", date: D, shiftTypeId: "or" }]);
  });

  it("no agreed value yet: first sync", () => {
    const r = run({ staff: { [`a|${D}`]: code("or") }, yosched: { [`a|${D}`]: "call" } });
    expect(brief(r.rows)).toEqual([["a", D, "first-sync", "call", shift("or")]]);
    expect(r.rows[0].baseline).toBeUndefined();
  });

  it("only YoSched moved from the agreed value", () => {
    const r = run({ staff: { [`a|${D}`]: code("or") }, yosched: { [`a|${D}`]: "call" }, baseline: { [`a|${D}`]: "or" } });
    expect(brief(r.rows)).toEqual([["a", D, "yosched-only", "call", shift("or")]]);
  });

  it("only the file moved from the agreed value", () => {
    const r = run({ staff: { [`a|${D}`]: code("or") }, yosched: { [`a|${D}`]: "call" }, baseline: { [`a|${D}`]: "call" } });
    expect(brief(r.rows)).toEqual([["a", D, "file-only", "call", shift("or")]]);
  });

  it("both moved to different values: a conflict", () => {
    const r = run({ staff: { [`a|${D}`]: code("or") }, yosched: { [`a|${D}`]: "call" }, baseline: { [`a|${D}`]: "x" } });
    expect(brief(r.rows)).toEqual([["a", D, "conflict", "call", shift("or")]]);
  });

  it("YoSched empty and the file holds a shift: the agreed empty value makes it file-only", () => {
    const r = run({ staff: { [`a|${D}`]: code("or") }, baseline: { [`a|${D}`]: null } });
    expect(brief(r.rows)).toEqual([["a", D, "file-only", null, shift("or")]]);
  });

  it("rows come in date order, then staff", () => {
    const r = run({
      staff: { "b|2026-01-06": code("or"), "b|2026-01-05": code("or"), "a|2026-01-06": code("or") },
    });
    expect(r.rows.map((x) => `${x.date} ${x.staffId}`)).toEqual(["2026-01-05 b", "2026-01-06 a", "2026-01-06 b"]);
  });
});

describe("diffSchedule: blank file cells are never imported", () => {
  it("a blank cell where YoSched has a value is a file-blank row, whatever the agreed value", () => {
    for (const baseline of [undefined, "or", null]) {
      const r = run({ staff: { [`a|${D}`]: blank() }, yosched: { [`a|${D}`]: "or" }, baseline: baseline === undefined ? {} : { [`a|${D}`]: baseline } });
      expect(brief(r.rows)).toEqual([["a", D, "file-blank", "or", null]]);
      expect(r.equal).toEqual([]);
    }
  });

  it("blank on both sides gives no row and is agreed empty", () => {
    const r = run({ staff: { [`a|${D}`]: blank() } });
    expect(r.rows).toEqual([]);
    expect(r.equal).toEqual([{ staffId: "a", date: D, shiftTypeId: null }]);
  });

  // Review #3556: an agreed-empty cell must move the baseline, or a later file edit looks like YoSched's.
  it("two runs: OR agreed, then both sides emptied, then the file adds OR again: file-only", () => {
    const baseline: Record<string, string | null> = { [`a|${D}`]: "or" };
    const first = run({ staff: { [`a|${D}`]: blank() }, baseline });
    for (const e of first.equal) baseline[`${e.staffId}|${e.date}`] = e.shiftTypeId;
    expect(baseline[`a|${D}`]).toBeNull();
    const second = run({ staff: { [`a|${D}`]: code("or") }, baseline });
    expect(brief(second.rows)).toEqual([["a", D, "file-only", null, shift("or")]]);
  });

  it("unreadable cells are skipped: an unknown code, and copies of one date that differ", () => {
    const unknown: StaffCell = { value: { kind: "unknown-code", text: "ZZ" }, text: "ZZ", at: at() };
    const differs: StaffCell = { ...code("or"), differs: ["OR", "CALL"] };
    const r = run({ staff: { [`a|${D}`]: unknown, [`b|${D}`]: differs }, yosched: { [`a|${D}`]: "or", [`b|${D}`]: "x" } });
    expect(r.rows).toEqual([]);
    expect(r.equal).toEqual([]);
  });

  it("a staff member with no column says nothing about their own cells", () => {
    const r = run({ staff: {}, yosched: { [`a|${D}`]: "or" } });
    expect(r.rows).toEqual([]);
  });
});

describe("diffSchedule: a dedicated column (ICU) is the full list of who works it that day", () => {
  it("someone with no column of their own, listed in ICU, gets ICU", () => {
    const r = run({ ded: { [`icu|${D}`]: roster(["b"]) }, yosched: { [`b|${D}`]: "or" } });
    expect(brief(r.rows)).toEqual([["b", D, "first-sync", "or", shift("icu")]]);
    expect(r.rows[0].from).toEqual(["ded"]);
  });

  it("listed in ICU, and their own column is blank: ICU, with no conflict", () => {
    const r = run({ staff: { [`a|${D}`]: blank() }, ded: { [`icu|${D}`]: roster(["a"]) } });
    expect(brief(r.rows)).toEqual([["a", D, "first-sync", null, shift("icu")]]);
  });

  it("their own column says ICU too: one value from both places", () => {
    const r = run({ staff: { [`a|${D}`]: code("icu") }, ded: { [`icu|${D}`]: roster(["a"]) } });
    expect(r.rows[0]).toMatchObject({ class: "first-sync", file: shift("icu"), from: ["staff", "ded"] });
    expect(r.rows[0].at).toHaveLength(2);
  });

  it("someone YoSched has on ICU, left off a filled ICU cell, is taken off ICU", () => {
    const r = run({ ded: { [`icu|${D}`]: roster(["a"]) }, yosched: { [`a|${D}`]: "icu", [`b|${D}`]: "icu" }, baseline: { [`b|${D}`]: "icu" } });
    expect(brief(r.rows)).toEqual([["b", D, "file-only", "icu", NONE]]);
    expect(r.equal).toEqual([{ staffId: "a", date: D, shiftTypeId: "icu" }]);
  });

  it("a blank ICU cell says nothing: no one is taken off", () => {
    const r = run({ ded: { [`icu|${D}`]: roster([], [], "") }, yosched: { [`a|${D}`]: "icu" } });
    expect(r.rows).toEqual([]);
  });

  it("an ICU cell with initials it can't read still adds the ones it can, but takes no one off", () => {
    const r = run({ ded: { [`icu|${D}`]: roster(["a"], ["QQ"]) }, yosched: { [`b|${D}`]: "icu" } });
    expect(brief(r.rows)).toEqual([["a", D, "first-sync", null, shift("icu")]]);
  });

  it("an ICU cell whose copies differ is skipped", () => {
    const r = run({ ded: { [`icu|${D}`]: { ...roster(["a"]), differs: ["AA", "BB"] } }, yosched: { [`b|${D}`]: "icu" } });
    expect(r.rows).toEqual([]);
  });

  it("listed in ICU but taken off elsewhere: the listing wins, with no conflict", () => {
    // B held ICU; the file moves B to CARD and lists someone else in ICU.
    const r = run({
      ded: { [`icu|${D}`]: roster(["a"]), [`card|${D}`]: roster(["b"]) },
      yosched: { [`b|${D}`]: "icu" },
      baseline: { [`b|${D}`]: "icu" },
    });
    expect(brief(r.rows)).toEqual([
      ["a", D, "first-sync", null, shift("icu")],
      ["b", D, "file-only", "icu", shift("card")],
    ]);
  });
});

describe("diffSchedule: the file disagreeing with itself is flagged, never picked", () => {
  it("their own column says OR, and ICU lists them", () => {
    const r = run({ staff: { [`a|${D}`]: code("or") }, ded: { [`icu|${D}`]: roster(["a"]) }, yosched: { [`a|${D}`]: "or" } });
    expect(brief(r.rows)).toEqual([["a", D, "in-file-conflict", "or", null]]);
    expect(r.rows[0].fileOptions).toEqual([shift("or"), shift("icu")]);
    expect(r.equal).toEqual([]);
  });

  it("their own column says ICU, and a filled ICU cell leaves them off", () => {
    const r = run({ staff: { [`a|${D}`]: code("icu") }, ded: { [`icu|${D}`]: roster(["b"]) }, yosched: { [`a|${D}`]: "icu" } });
    const a = r.rows.find((x) => x.staffId === "a")!;
    expect(a).toMatchObject({ class: "in-file-conflict", fileOptions: [shift("icu"), NONE] });
  });

  it("listed in two dedicated columns on one day", () => {
    const r = run({ ded: { [`icu|${D}`]: roster(["b"]), [`card|${D}`]: roster(["b"]) } });
    expect(r.rows[0]).toMatchObject({ staffId: "b", class: "in-file-conflict", fileOptions: [shift("card"), shift("icu")] });
  });
});

describe("diffSchedule: list and count columns are compared, never merged", () => {
  it("a list column that differs is reported, naming who has no column of their own", () => {
    const r = run({
      staff: { [`a|${D}`]: code("or") },
      agg: { [`vac|${D}`]: roster(["a", "b"], ["QQ"]) },
      yoschedAgg: { [`vac|${D}`]: ["c"] },
      yosched: { [`a|${D}`]: "or" },
    });
    expect(r.rows).toEqual([]);
    expect(r.listDiffs).toEqual([
      { aggId: "vac", date: D, onlyInFile: ["a", "b"], onlyInYoSched: ["c"], unknown: ["QQ"], withoutColumn: ["b", "c"], text: "a b QQ", at: at(5) },
    ]);
  });

  it("a list column that matches, a blank one, and one whose copies differ are not reported", () => {
    const r = run({
      agg: {
        [`vac|${D}`]: roster(["b", "a"]),
        "vac|2026-01-06": roster([], [], ""),
        "vac|2026-01-07": { ...roster(["a"]), differs: ["AA", "BB"] },
      },
      yoschedAgg: { [`vac|${D}`]: ["a", "b"], "vac|2026-01-06": ["a"], "vac|2026-01-07": ["b"] },
    });
    expect(r.listDiffs).toEqual([]);
  });

  it("a count that differs is reported; a match, a blank and a non-number are not", () => {
    const r = run({
      counts: { [`c1|${D}`]: count(3), "c1|2026-01-06": count(2), "c1|2026-01-07": count(null), "c1|2026-01-08": count(null, "lots") },
      yoschedCount: { [`c1|${D}`]: 2, "c1|2026-01-06": 2, "c1|2026-01-07": 4, "c1|2026-01-08": 4 },
    });
    expect(r.countDiffs).toEqual([{ countId: "c1", date: D, file: 3, yosched: 2, at: at(6) }]);
    expect(r.rows).toEqual([]);
  });

  it("a count with no YoSched entry for the day counts as zero", () => {
    const r = run({ counts: { [`c1|${D}`]: count(1) } });
    expect(r.countDiffs).toMatchObject([{ file: 1, yosched: 0 }]);
  });
});

describe("diffSchedule: our own export, read back", () => {
  async function exported() {
    const inp = input();
    const r = await readScheduleFile("MD.xlsx", await exportYearXlsx(buildPrintedYear(inp, 2026, NOW)), DEFAULT_READ_LIMITS);
    if (!r.ok) throw new Error(r.error);
    const sheets = r.sheets.filter((s) => s.name === "JAN 2026");
    const range = { start: "2026-01-01", end: "2026-01-31" };
    const yosched = new Map(inp.assignments.filter((a) => a.date >= range.start && a.date <= range.end).map((a) => [`${a.staffId}|${a.date}`, a.shiftTypeId]));
    const dates: string[] = [];
    for (let d = 1; d <= 31; d++) dates.push(`2026-01-${String(d).padStart(2, "0")}`);
    const totals = countColumnTotals(inp.countColumns, dates, inp.staff.map((s) => s.id), (s, d) => yosched.get(`${s}|${d}`))[0];
    const yoschedCount = new Map(Object.entries(totals).map(([d, n]) => [`c1|${d}`, n]));
    const ctx = {
      staff: inp.staff.map((s) => ({ id: s.id, initials: s.initials, name: s.initials, aliases: [] })),
      shiftTypes: inp.shiftTypes.map((s) => ({ id: s.id, code: s.code, dedicatedColumn: !!s.dedicatedColumn })),
      aggColumns: [],
      countColumns: [{ id: "c1", label: "#" }],
      settings: defaultMatchSettings("MM-DD"),
      layout: null,
      range,
    };
    return { sheets, ctx, yosched, yoschedCount };
  }

  it("the file we just wrote matches YoSched: no rows, no list or count differences", async () => {
    const { sheets, ctx, yosched, yoschedCount } = await exported();
    const d = diffSchedule({ match: matchScheduleFile(sheets, ctx), yosched, yoschedAgg: new Map(), yoschedCount, baseline: new Map() });
    expect(d.rows).toEqual([]);
    expect(d.countDiffs).toEqual([]);
    expect(d.listDiffs).toEqual([]);
    // Every shift the file shows is agreed; B (no column: no January work) is not mentioned.
    expect(d.equal.some((e) => e.staffId === "b")).toBe(false);
    expect(d.equal.find((e) => e.staffId === "a" && e.date === "2026-01-10")).toEqual({ staffId: "a", date: "2026-01-10", shiftTypeId: null });
    expect(d.equal.filter((e) => e.shiftTypeId !== null).map((e) => `${e.staffId} ${e.date} ${e.shiftTypeId}`)).toEqual([
      "a 2026-01-01 hol",
      "a 2026-01-02 orl",
      "c 2026-01-02 or",
      "a 2026-01-03 call",
      "c 2026-01-05 icu",
    ]);
  });

  it("an edit in the file after the last sync is file-only; moving ICU in its column alone is flagged", async () => {
    const { sheets, ctx, yosched, yoschedCount } = await exported();
    const rows = sheets[0].rows;
    const head = rows[1].map((v) => String(v ?? ""));
    const aCol = head.indexOf("AA");
    const icuCol = head.indexOf("ICU");
    rows[2 + 3][aCol] = "OR"; // Jan 4: A blank → OR
    rows[2 + 4][icuCol] = "AA"; // Jan 5: ICU moved from C to A in the ICU column only
    const baseline = new Map<string, string | null>([...yosched].map(([k, v]) => [k, v] as [string, string | null]));
    baseline.set("a|2026-01-04", null); // agreed empty at the last sync
    const d = diffSchedule({ match: matchScheduleFile(sheets, ctx), yosched, yoschedAgg: new Map(), yoschedCount, baseline });
    expect(d.rows.map((r) => [r.staffId, r.date, r.class])).toEqual([
      ["a", "2026-01-04", "file-only"],
      ["a", "2026-01-05", "first-sync"],
      ["c", "2026-01-05", "in-file-conflict"],
    ]);
    expect(d.rows[1].file).toEqual(shift("icu")); // A's own cell was blank, so the ICU listing stands
    expect(d.rows[2].fileOptions).toEqual([shift("icu"), NONE]);
    // The file's count cells are what the export wrote, so they still match YoSched.
    expect(d.countDiffs).toEqual([]);
  });
});
