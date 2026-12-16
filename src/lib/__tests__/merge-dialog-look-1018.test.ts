import { describe, it, expect } from "vitest";
import { fileBadge, datesText, importMeta, exportMeta, chipDim, exportBox, pairingsCountOf } from "@/lib/merge-dialog-look";

// Card #1018 L1: the text in the Merge dialog's file boxes and which month chips are dimmed, as in the
// approved mockup M1 ("1 sheet · Jan 1 – Jan 31, 2027 · 33 people"; "Exported Dec 15, 2026 12:41 · …").

describe("fileBadge", () => {
  it("CSV for a .csv name in any case, XLSX otherwise", () => {
    expect(fileBadge("jan.csv")).toBe("CSV");
    expect(fileBadge("JAN.CSV")).toBe("CSV");
    expect(fileBadge("jan2027-edited.xlsx")).toBe("XLSX");
    expect(fileBadge("noext")).toBe("XLSX");
  });
});

describe("datesText", () => {
  it("one year: the year once", () => {
    expect(datesText({ start: "2027-01-01", end: "2027-01-31" })).toBe("Jan 1 – Jan 31, 2027");
    expect(datesText({ start: "2027-01-01", end: "2027-03-31" })).toBe("Jan 1 – Mar 31, 2027");
  });
  it("across a year: both years", () => {
    expect(datesText({ start: "2026-12-01", end: "2027-01-31" })).toBe("Dec 1, 2026 – Jan 31, 2027");
  });
  it("one day", () => {
    expect(datesText({ start: "2027-01-05", end: "2027-01-05" })).toBe("Jan 5, 2027");
  });
  it("refuses a malformed range (nothing rather than a wrong date)", () => {
    expect(datesText({ start: "2027-1-5", end: "2027-01-31" })).toBe("");
    expect(datesText({ start: "2027-02-01", end: "2027-01-31" })).toBe("");
  });
});

describe("importMeta", () => {
  it("the mockup's line", () => {
    expect(importMeta({ sheets: 1, dates: { start: "2027-01-01", end: "2027-01-31" }, people: 33 })).toBe("1 sheet · Jan 1 – Jan 31, 2027 · 33 people");
  });
  it("plurals", () => {
    expect(importMeta({ sheets: 2, dates: null, people: 1 })).toBe("2 sheets · 1 person");
    expect(importMeta({ sheets: 1, dates: null, people: 0 })).toBe("1 sheet · 0 people");
  });
  it("leaves out what it doesn't know (an older server sends none of it)", () => {
    expect(importMeta({ sheets: 3, dates: null })).toBe("3 sheets");
    expect(importMeta({})).toBe("");
    expect(importMeta({ sheets: Number.NaN, people: -1 })).toBe("");
  });
});

describe("exportMeta", () => {
  it("when, 24-hour, then the export's dates", () => {
    expect(exportMeta("2026-12-15T12:41:00Z", { start: "2027-01-01", end: "2027-01-31" }, "UTC")).toBe("Exported Dec 15, 2026 12:41 · Jan 1 – Jan 31, 2027");
    expect(exportMeta("2026-12-15T21:05:00Z", null, "UTC")).toBe("Exported Dec 15, 2026 21:05");
  });
  it("in the app's zone, not the browser's (card #320)", () => {
    expect(exportMeta("2026-12-15T12:41:00Z", null, "America/Los_Angeles")).toBe("Exported Dec 15, 2026 04:41");
    expect(exportMeta("2026-12-15T23:30:00Z", null, "Asia/Tokyo")).toBe("Exported Dec 16, 2026 08:30");
  });
  it("an unreadable time: just Exported", () => {
    expect(exportMeta("nope", null, "UTC")).toBe("Exported");
  });
});

describe("chipDim", () => {
  it("the row's two ends, when neither picked nor in the file", () => {
    const n = 6;
    expect([0, 1, 2, 3, 4, 5].map((i) => chipDim(i, n, false, false))).toEqual([true, false, false, false, false, true]);
  });
  it("never a picked chip or one in the file", () => {
    expect(chipDim(0, 6, true, false)).toBe(false);
    expect(chipDim(5, 6, false, true)).toBe(false);
  });
  it("never in a row of one or two", () => {
    expect(chipDim(0, 1, false, false)).toBe(false);
    expect(chipDim(1, 2, false, false)).toBe(false);
  });
});

describe("exportBox", () => {
  const files = [{ id: "f1", name: "Main schedule" }];
  const base = { files, autoName: "jan2027-edited" };
  it("a recognized download: its own file name, when (24-hour) and its dates", () => {
    const auto = { kind: "export" as const, fileId: "f1", name: "Main schedule", exportedAt: "2026-12-15T12:41:00Z", exportFileName: "SCHEDULE_2027-01.xlsx", range: { start: "2027-01-01", end: "2027-01-31" } };
    expect(exportBox({ ...base, auto, choice: null }, "UTC")).toEqual({ name: "SCHEDULE_2027-01.xlsx", meta: "Exported Dec 15, 2026 12:41 · Jan 1 – Jan 31, 2027" });
    const { range: _r, ...old } = auto; // an older server sends no range
    expect(exportBox({ ...base, auto: old, choice: null }, "UTC").meta).toBe("Exported Dec 15, 2026 12:41");
  });
  it("same bytes, same name, new", () => {
    expect(exportBox({ ...base, auto: { kind: "same", fileId: "f1", name: "Main schedule" }, choice: null }, "UTC")).toEqual({ name: "Main schedule", meta: "Merged before" });
    expect(exportBox({ ...base, auto: { kind: "name", fileId: "f1", name: "Main schedule" }, choice: null }, "UTC")).toEqual({ name: "Main schedule", meta: "Same name as a file merged before" });
    expect(exportBox({ ...base, auto: { kind: "new", name: "jan2027-edited" }, choice: null }, "UTC")).toEqual({ name: "jan2027-edited", meta: "A file not merged before" });
  });
  it("still reading", () => {
    expect(exportBox({ ...base, auto: null, choice: null }, "UTC")).toEqual({ name: "", meta: "Reading the file…" });
  });
  it("a choice under Change wins over what YoSched recognized", () => {
    const auto = { kind: "same" as const, fileId: "f1", name: "Main schedule" };
    expect(exportBox({ ...base, auto, choice: { fileId: "f1", name: "", by: "user" } }, "UTC")).toEqual({ name: "Main schedule", meta: "Chosen by you" });
    expect(exportBox({ ...base, auto, choice: { fileId: "", name: "  Feb copy ", by: "user" } }, "UTC")).toEqual({ name: "Feb copy", meta: "A file not merged before" });
    expect(exportBox({ ...base, auto, choice: { fileId: "", name: "", by: "user" } }, "UTC")).toEqual({ name: "jan2027-edited", meta: "A file not merged before" });
    expect(exportBox({ ...base, auto, choice: { fileId: "f9", name: "Made now", by: "made" } }, "UTC")).toEqual({ name: "Made now", meta: "Added to YoSched" });
  });
});

describe("pairingsCountOf (the menu's \"Pairings… · 14\")", () => {
  it("codes plus names from the Pairings list's answer", () => {
    expect(pairingsCountOf(true, { codes: [1, 2, 3], names: [1] })).toBe(4);
    expect(pairingsCountOf(true, { codes: [], names: [] })).toBe(0);
  });
  it("no count (null) for a refusal, an old server or an answer of another shape", () => {
    expect(pairingsCountOf(false, { codes: [1], names: [] })).toBeNull();
    expect(pairingsCountOf(true, null)).toBeNull();
    expect(pairingsCountOf(true, { error: "x" })).toBeNull();
    expect(pairingsCountOf(true, { codes: [1] })).toBeNull();
    expect(pairingsCountOf(true, { codes: "1", names: [] })).toBeNull();
    expect(pairingsCountOf(true, [])).toBeNull();
  });
});
