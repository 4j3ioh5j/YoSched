import { describe, it, expect } from "vitest";
import { barModeOf, selectAllKeys, parseMonthParam, monthParam, sameKeys, monthToRestore, plusBangTarget, selectAllCleanup, requestsBeyondCells } from "../approval-bar";

// Card #841: one approval bar for requests and file merge (FM). FM wins when both are on.
describe("barModeOf", () => {
  const base = { canEdit: true, liveMode: false, showFileChanges: false, showRequests: false };
  it("is file mode with FM on, also when requests are shown (FM wins)", () => {
    expect(barModeOf({ ...base, showFileChanges: true })).toBe("file");
    expect(barModeOf({ ...base, showFileChanges: true, showRequests: true })).toBe("file");
  });
  it("is request mode with FM off and requests shown", () => {
    expect(barModeOf({ ...base, showRequests: true })).toBe("requests");
  });
  it("is nothing with both off, in Live, or without edit rights", () => {
    expect(barModeOf(base)).toBeNull();
    expect(barModeOf({ ...base, showFileChanges: true, showRequests: true, liveMode: true })).toBeNull();
    expect(barModeOf({ ...base, showFileChanges: true, showRequests: true, canEdit: false })).toBeNull();
  });
});

describe("selectAllKeys", () => {
  const shown = ["s1", "s2"];
  it("file mode: every file mark of the shown month in a shown column, never spill days or hidden people", () => {
    const keys = selectAllKeys("file", {
      year: 2027, month: 0, shownStaffIds: shown,
      fileMarkKeys: ["s1:2027-01-05", "s2:2027-01-31", "s1:2026-12-31", "s2:2027-02-01", "hidden:2027-01-10"],
      requests: [], requestFilter: "all",
    });
    expect([...keys].sort()).toEqual(["s1:2027-01-05", "s2:2027-01-31"]);
  });
  it("request mode: each day of the month a pending request covers, clipped to the month", () => {
    const keys = selectAllKeys("requests", {
      year: 2027, month: 0, shownStaffIds: shown, fileMarkKeys: [],
      requests: [
        { staffId: "s1", startDate: "2026-12-30", endDate: "2027-01-02", status: "pending" },
        { staffId: "s2", startDate: "2027-01-10", endDate: "2027-01-10", status: "approved" },
        { staffId: "s2", startDate: "2027-01-20", endDate: "2027-01-20", status: "declined" },
        { staffId: "hidden", startDate: "2027-01-12", endDate: "2027-01-12", status: "pending" },
      ],
      requestFilter: "all",
    });
    expect([...keys].sort()).toEqual(["s1:2027-01-01", "s1:2027-01-02"]);
  });
  it("request mode follows the request filter: none when pending requests are filtered out", () => {
    const opts = {
      year: 2027, month: 0, shownStaffIds: shown, fileMarkKeys: [],
      requests: [{ staffId: "s1", startDate: "2027-01-04", endDate: "2027-01-04", status: "pending" as const }],
    };
    expect(selectAllKeys("requests", { ...opts, requestFilter: "pending" }).size).toBe(1);
    expect(selectAllKeys("requests", { ...opts, requestFilter: "approved" }).size).toBe(0);
    expect(selectAllKeys("requests", { ...opts, requestFilter: "denied" }).size).toBe(0);
  });
  it("no mode selects nothing", () => {
    expect(selectAllKeys(null, { year: 2027, month: 0, shownStaffIds: shown, fileMarkKeys: ["s1:2027-01-05"], requests: [], requestFilter: "all" }).size).toBe(0);
  });
  it("handles a leap February", () => {
    const keys = selectAllKeys("file", { year: 2028, month: 1, shownStaffIds: shown, fileMarkKeys: ["s1:2028-02-29", "s1:2028-03-01"], requests: [], requestFilter: "all" });
    expect([...keys]).toEqual(["s1:2028-02-29"]);
  });
});

describe("sameKeys", () => {
  it("compares sets by content", () => {
    expect(sameKeys(new Set(["a", "b"]), new Set(["b", "a"]))).toBe(true);
    expect(sameKeys(new Set(["a"]), new Set(["a", "b"]))).toBe(false);
    expect(sameKeys(new Set(), new Set())).toBe(true);
  });
});

describe("the month in the page address", () => {
  it("parses YYYY-MM within 2000..2100", () => {
    expect(parseMonthParam("2027-01")).toEqual({ year: 2027, month: 0 });
    expect(parseMonthParam("2026-12")).toEqual({ year: 2026, month: 11 });
  });
  it("refuses anything else", () => {
    for (const bad of [undefined, null, "", "2027-1", "2027-13", "2027-00", "1999-12", "2101-01", "2027-01-05", "abcd-ef", " 2027-01", ["2027-01"]]) {
      expect(parseMonthParam(bad as never)).toBeNull();
    }
  });
  it("writes the same form it reads", () => {
    expect(monthParam(2027, 0)).toBe("2027-01");
    expect(parseMonthParam(monthParam(2026, 11))).toEqual({ year: 2026, month: 11 });
  });
});

describe("monthToRestore: the address wins over the tab's remembered month", () => {
  const saved = JSON.stringify({ year: 2026, month: 11 });
  it("keeps the address's month when both are there and disagree", () => {
    expect(monthToRestore({ year: 2027, month: 0 }, saved)).toBeNull();
  });
  it("restores the remembered month when the address has none", () => {
    expect(monthToRestore(null, saved)).toEqual({ year: 2026, month: 11 });
  });
  it("restores nothing from a missing, malformed or out-of-range value", () => {
    expect(monthToRestore(null, null)).toBeNull();
    expect(monthToRestore(null, "{")).toBeNull();
    expect(monthToRestore(null, JSON.stringify({ year: 1999, month: 0 }))).toBeNull();
    expect(monthToRestore(null, JSON.stringify({ year: 2026, month: 12 }))).toBeNull();
    expect(monthToRestore(null, JSON.stringify({ year: 2026.5, month: 1 }))).toBeNull();
  });
});

describe("plusBangTarget: one key press acts on one kind of item", () => {
  it("in file mode + and ! always decide file changes, with or without a mark under them", () => {
    expect(plusBangTarget("+", "file")).toBe("file");
    expect(plusBangTarget("!", "file")).toBe("file");
  });
  it("^ only ever resets requests", () => {
    expect(plusBangTarget("^", "file")).toBe("requests");
    expect(plusBangTarget("^", "requests")).toBe("requests");
  });
  it("outside file mode the keys act on requests, as before (also with RQ hidden)", () => {
    expect(plusBangTarget("+", "requests")).toBe("requests");
    expect(plusBangTarget("!", null)).toBe("requests");
  });
});

describe("selectAllCleanup: only a selection Select all made is cleared when its mode closes", () => {
  const keys = new Set(["a:2027-01-02", "b:2027-01-03"]);
  const owner = { mode: "file" as const, keys };
  it("clears the Select all selection when FM closes or the bar's mode changes", () => {
    expect(selectAllCleanup(owner, null, new Set(keys))).toEqual({ clearSelection: true, dropOwner: true });
    expect(selectAllCleanup(owner, "requests", new Set(keys))).toEqual({ clearSelection: true, dropOwner: true });
  });
  it("never clears a selection made by hand afterward", () => {
    expect(selectAllCleanup(owner, null, new Set(["a:2027-01-02"]))).toEqual({ clearSelection: false, dropOwner: true });
    expect(selectAllCleanup(owner, null, new Set())).toEqual({ clearSelection: false, dropOwner: true });
  });
  it("does nothing while the mode stays, or with no Select all", () => {
    expect(selectAllCleanup(owner, "file", new Set(keys))).toEqual({ clearSelection: false, dropOwner: false });
    expect(selectAllCleanup(null, null, new Set(keys))).toEqual({ clearSelection: false, dropOwner: false });
  });
});

describe("requestsBeyondCells: a request is approved as a whole", () => {
  const reqs = [
    { id: "r1", staffId: "a", startDate: "2027-01-30", endDate: "2027-02-02", status: "pending" },
    { id: "r2", staffId: "b", startDate: "2027-01-05", endDate: "2027-01-05", status: "pending" },
  ];
  it("counts a request reaching past the selected cells, into the next month too", () => {
    expect(requestsBeyondCells(reqs, ["r1", "r2"], [{ staffId: "a", date: "2027-01-31" }, { staffId: "b", date: "2027-01-05" }])).toBe(1);
  });
  it("counts nothing when every day of each request is selected", () => {
    const all = ["2027-01-30", "2027-01-31", "2027-02-01", "2027-02-02"].map((date) => ({ staffId: "a", date }));
    expect(requestsBeyondCells(reqs, ["r1"], all)).toBe(0);
    expect(requestsBeyondCells(reqs, ["r2"], [{ staffId: "b", date: "2027-01-05" }])).toBe(0);
  });
  it("ignores ids it does not know", () => {
    expect(requestsBeyondCells(reqs, ["zz"], [])).toBe(0);
  });
});
