import { describe, it, expect } from "vitest";
import {
  EXPORT_RANGE_MAX,
  formatFiles,
  parseExportFormat,
  scopeError,
  scopeLabel,
  scopeMonths,
  type ExportScope,
} from "../export-scope";
import {
  DEFAULT_EXPORT_FILE_NAME,
  DEFAULT_EXPORT_FILE_NAME_MONTH,
  DEFAULT_EXPORT_FILE_NAME_RANGE,
  exportTemplateError,
  nameForScope,
  resolveScopeFileName,
} from "../export-filename";
import { autoVersionComment } from "../auto-version";

// Card #655: Export a month, a year or a range of whole months, as Excel, PDF or both.

const range = (fy: number, fm: number, ty: number, tm: number): ExportScope => ({ kind: "range", from: { year: fy, month: fm }, to: { year: ty, month: tm } });

describe("scopeMonths (card #655)", () => {
  it("a month is that one month", () => {
    expect(scopeMonths({ kind: "month", year: 2026, month: 11 })).toEqual([{ year: 2026, month: 11 }]);
  });

  it("a year is its twelve months, January first", () => {
    const ms = scopeMonths({ kind: "year", year: 2027 });
    expect(ms).toHaveLength(12);
    expect(ms[0]).toEqual({ year: 2027, month: 0 });
    expect(ms[11]).toEqual({ year: 2027, month: 11 });
  });

  it("a range crosses the year boundary in order", () => {
    expect(scopeMonths(range(2026, 10, 2027, 1))).toEqual([
      { year: 2026, month: 10 },
      { year: 2026, month: 11 },
      { year: 2027, month: 0 },
      { year: 2027, month: 1 },
    ]);
  });

  it("a one-month range is that month", () => {
    expect(scopeMonths(range(2026, 4, 2026, 4))).toEqual([{ year: 2026, month: 4 }]);
  });

  it("the cap is 24 months, inclusive", () => {
    expect(EXPORT_RANGE_MAX).toBe(24);
    const ms = scopeMonths(range(2026, 0, 2027, 11));
    expect(ms).toHaveLength(24);
    expect(scopeError(range(2026, 0, 2027, 11))).toBeNull();
  });

  it("an invalid scope has no months", () => {
    expect(scopeMonths(range(2027, 0, 2026, 0))).toEqual([]);
    expect(scopeMonths(range(2026, 0, 2028, 0))).toEqual([]);
  });
});

describe("scopeError (card #655)", () => {
  it("rejects a reversed range", () => {
    expect(scopeError(range(2026, 5, 2026, 4))).toMatch(/before/i);
  });
  it("rejects more than 24 months", () => {
    expect(scopeError(range(2026, 0, 2028, 0))).toMatch(/24 months/);
  });
  it.each([
    [{ kind: "year", year: 1899 } as ExportScope],
    [{ kind: "year", year: 3000 } as ExportScope],
    [{ kind: "year", year: 2026.5 } as ExportScope],
    [{ kind: "month", year: 2026, month: 12 } as ExportScope],
    [{ kind: "month", year: 2026, month: -1 } as ExportScope],
    [range(1899, 11, 1900, 0)],
  ])("rejects a bad year or month: %j", (s) => {
    expect(scopeError(s)).not.toBeNull();
    expect(scopeMonths(s)).toEqual([]);
  });
  it("accepts each good kind", () => {
    expect(scopeError({ kind: "month", year: 2026, month: 0 })).toBeNull();
    expect(scopeError({ kind: "year", year: 2026 })).toBeNull();
    expect(scopeError(range(2026, 2, 2026, 7))).toBeNull();
  });
});

describe("format (card #655)", () => {
  it("lists the files of each format", () => {
    expect(formatFiles("xlsx")).toEqual(["xlsx"]);
    expect(formatFiles("pdf")).toEqual(["pdf"]);
    expect(formatFiles("both")).toEqual(["xlsx", "pdf"]);
  });
  it.each([[null], [undefined], [""], ["csv"], ["BOTH"], [3]])("an unknown stored value %j means both", (v) => {
    expect(parseExportFormat(v)).toBe("both");
  });
  it.each(["xlsx", "pdf", "both"])("keeps %s", (v) => {
    expect(parseExportFormat(v)).toBe(v);
  });
});

describe("scope labels and the version comment (card #655)", () => {
  it("names each scope", () => {
    expect(scopeLabel({ kind: "year", year: 2026 })).toBe("2026");
    expect(scopeLabel({ kind: "month", year: 2026, month: 11 })).toBe("December 2026");
    expect(scopeLabel(range(2026, 2, 2026, 7))).toBe("March 2026 to August 2026");
  });
  it("the automatic version comment carries the label", () => {
    const now = new Date(Date.UTC(2026, 11, 3, 15, 0));
    expect(autoVersionComment("export", now, "MM/DD/YYYY", "UTC", "March 2026 to August 2026")).toMatch(/^Auto: exported March 2026 to August 2026 on /);
    expect(autoVersionComment("export", now, "MM/DD/YYYY", "UTC", 2026)).toMatch(/^Auto: exported 2026 on /);
  });
});

describe("file names per scope (card #655)", () => {
  const none = { year: null, month: null, range: null };
  it("built-in defaults", () => {
    expect(DEFAULT_EXPORT_FILE_NAME_MONTH).toBe("SCHEDULE_{YEAR}-{MONTH}");
    expect(DEFAULT_EXPORT_FILE_NAME_RANGE).toBe("SCHEDULE_{FROM}_to_{TO}");
    expect(resolveScopeFileName(none, { kind: "year", year: 2026 })).toBe(DEFAULT_EXPORT_FILE_NAME.replace("{YEAR}", "2026"));
    expect(resolveScopeFileName(none, { kind: "month", year: 2026, month: 2 })).toBe("SCHEDULE_2026-03");
    expect(resolveScopeFileName(none, range(2026, 10, 2027, 1))).toBe("SCHEDULE_2026-11_to_2027-02");
  });
  it("each scope uses its own template; blank means the default", () => {
    const t = { year: "Y_{YEAR}", month: "M_{MONTH}_{YEAR}", range: "R {FROM} {TO} ({YEAR})" };
    expect(resolveScopeFileName(t, { kind: "year", year: 2026 })).toBe("Y_2026");
    expect(resolveScopeFileName(t, { kind: "month", year: 2026, month: 0 })).toBe("M_01_2026");
    expect(resolveScopeFileName(t, range(2026, 0, 2026, 5))).toBe("R 2026-01 2026-06 (2026)");
    expect(resolveScopeFileName({ ...t, month: "  " }, { kind: "month", year: 2026, month: 8 })).toBe("SCHEDULE_2026-09");
  });
  it("the name follows the scope until the user types their own", () => {
    let s = nameForScope({ name: "", edited: false }, none, { kind: "month", year: 2026, month: 0 });
    expect(s.name).toBe("SCHEDULE_2026-01");
    s = nameForScope(s, none, { kind: "year", year: 2026 });
    expect(s.name).toBe("SCHEDULE_2026");
    s = nameForScope({ name: "Mine", edited: true }, none, { kind: "year", year: 2027 });
    expect(s).toEqual({ name: "Mine", edited: true });
  });
  it("templates are checked with sample values filled in", () => {
    expect(exportTemplateError("month", "M_{YEAR}-{MONTH}")).toBeNull();
    expect(exportTemplateError("range", "R_{FROM}_to_{TO}")).toBeNull();
    expect(exportTemplateError("month", "a/b")).not.toBeNull();
    expect(exportTemplateError("range", ".x")).not.toBeNull();
  });
});
