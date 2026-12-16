import { describe, it, expect } from "vitest";
import { defaultMatchSettings, fileMonths, sheetsForRange } from "../merge-file-match";
import type { RawSheet } from "../merge-file-read";

// Card #993 P1: which months an uploaded file holds, so the merge dialog can pick them. Each
// sheet's month is read exactly as the review reads it (its name, else most of its real dates);
// the six-chip window only settles a name written without a year. A CSV's dates are text, so
// text dates that carry their year count too (review #7008); text dates without one never do.

const S = defaultMatchSettings("MM-DD");
const WIN = { start: "2026-11-01", end: "2027-04-30" };
const months = (sheets: RawSheet[]) => fileMonths(sheets, S, WIN).map((m) => [m.sheet, m.year, m.month0]);

describe("fileMonths", () => {
  it("a sheet named with its month and year", () => {
    expect(months([{ name: "JAN 2027", rows: [["DATE", "AA"], [{ date: "2027-01-05" }, "OR"]] }])).toEqual([["JAN 2027", 2027, 0]]);
  });
  it("the name wins over the dates, as in the review", () => {
    expect(months([{ name: "FEB 2027", rows: [["DATE", "AA"], [{ date: "2027-01-05" }, "OR"]] }])).toEqual([["FEB 2027", 2027, 1]]);
  });
  it("a name without a year is settled by the window, and is unknown when the window does not hold that month", () => {
    const s = { ...S, sheetNamePattern: "{MON}" };
    expect(fileMonths([{ name: "JAN", rows: [["DATE", "AA"], ["01-05", "OR"]] }], s, WIN).map((m) => [m.year, m.month0])).toEqual([[2027, 0]]);
    expect(fileMonths([{ name: "JUL", rows: [["DATE", "AA"], ["07-05", "OR"]] }], s, WIN).map((m) => [m.year, m.month0])).toEqual([[null, null]]);
  });
  it("an unnamed sheet takes the month most of its real dates are in", () => {
    const rows = [["DATE", "AA"], [{ date: "2026-12-30" }, "OR"], [{ date: "2027-01-02" }, "OR"], [{ date: "2027-01-03" }, "OR"]];
    expect(months([{ name: "Sheet1", rows }])).toEqual([["Sheet1", 2027, 0]]);
  });
  it("a sheet with no date header is unknown", () => {
    expect(months([{ name: "Notes", rows: [["hello"]] }])).toEqual([["Notes", null, null]]);
  });
  it("two date columns not yet chosen: only the name counts", () => {
    const rows = [["DATE", "AA", "DATE"], [{ date: "2027-03-01" }, "OR", { date: "2027-03-01" }]];
    expect(months([{ name: "FEB 2027", rows }])).toEqual([["FEB 2027", 2027, 1]]);
    expect(months([{ name: "Sheet1", rows }])).toEqual([["Sheet1", null, null]]);
  });
  it("a CSV's text dates count when they carry their year (review #7008)", () => {
    expect(months([{ name: "schedule.csv", rows: [["DATE", "AA"], ["2027-01-15", "OR"], ["2027-01-16", "OR"]] }])).toEqual([["schedule.csv", 2027, 0]]);
    expect(months([{ name: "schedule.csv", rows: [["DATE", "AA"], ["Fri 01/15/2027", "OR"], ["01/16/2027", "OR"]] }])).toEqual([["schedule.csv", 2027, 0]]);
  });
  it("text dates without a year, or that read two ways, never count", () => {
    expect(months([{ name: "schedule.csv", rows: [["DATE", "AA"], ["01-15", "OR"]] }])).toEqual([["schedule.csv", null, null]]);
    // DD-MM and MM-DD both allowed: 03/04/2027 could be March 4 or April 3.
    const both = { ...S, dateColumnFormats: ["MM-DD", "DD-MM"] as typeof S.dateColumnFormats };
    expect(fileMonths([{ name: "x.csv", rows: [["DATE", "AA"], ["03/04/2027", "OR"]] }], both, WIN).map((m) => m.year)).toEqual([null]);
  });
  it("a two-way text date is skipped whatever the window holds (card #1002)", () => {
    // 03/11/2027: March 11 is inside the six-chip window, November 3 is not; both readings are allowed.
    const both = { ...S, dateColumnFormats: ["MM-DD", "DD-MM"] as typeof S.dateColumnFormats };
    expect(fileMonths([{ name: "x.csv", rows: [["DATE", "AA"], ["03/11/2027", "OR"], ["03/12/2027", "OR"]] }], both, WIN).map((m) => m.year)).toEqual([null]);
    // One reading only (13 is no month): it counts.
    expect(fileMonths([{ name: "x.csv", rows: [["DATE", "AA"], ["03/13/2027", "OR"]] }], both, WIN).map((m) => [m.year, m.month0])).toEqual([[2027, 2]]);
  });
  it("a dated text month outside the six-chip window still counts (card #1002)", () => {
    expect(months([{ name: "schedule.csv", rows: [["DATE", "AA"], ["07/15/2027", "OR"], ["07/16/2027", "OR"]] }])).toEqual([["schedule.csv", 2027, 6]]);
  });
  it("the month it reports is the one the review keeps for that month's dates", () => {
    const sheets: RawSheet[] = [
      { name: "DEC 2026", rows: [["DATE", "AA"], [{ date: "2026-12-05" }, "OR"]] },
      { name: "JAN 2027", rows: [["DATE", "AA"], [{ date: "2027-01-05" }, "OR"]] },
    ];
    for (const m of fileMonths(sheets, S, WIN)) {
      const last = new Date(Date.UTC(m.year!, m.month0! + 1, 0)).toISOString().slice(0, 10);
      const first = `${m.year}-${String(m.month0! + 1).padStart(2, "0")}-01`;
      expect(sheetsForRange(sheets, S, { start: first, end: last }).keep.map((s) => s.name)).toContain(m.sheet);
    }
  });
});
