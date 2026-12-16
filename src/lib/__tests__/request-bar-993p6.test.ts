import { describe, it, expect } from "vitest";
import { requestBarModel, requestBarShown, filterShowsPending } from "../request-bar";

// Card #993 slice P6: the violet requests bar's model.

const J = (d: number) => `2027-01-${String(d).padStart(2, "0")}`;
const req = (id: string, staffId: string, startDate: string, endDate: string, status = "pending", flaggedReason: string | null = null) =>
  ({ id, staffId, startDate, endDate, status, flaggedReason });
const requests = [
  req("r1", "a", J(3), J(5)), // three days, one request
  req("r2", "b", J(10), J(10), "pending", "Over the maximum"), // flagged (card #67)
  req("r3", "c", J(12), J(12), "approved"), // decided: never counted
  req("r4", "d", J(14), J(14), "declined"),
  req("r5", "h", J(20), J(20)), // a hidden column
  req("r6", "a", "2027-01-30", "2027-02-02"), // reaches into February: counted once, in January
  req("r7", "b", "2027-02-01", "2027-02-01"), // February only: a shown edge day, not January's
];
const shown = ["a", "b", "c", "d"];
const model = (selection: string[] = [], requestFilter = "all") =>
  requestBarModel({ requests, year: 2027, month: 0, shownStaffIds: shown, selection: new Set(selection), requestFilter });

describe("requestBarModel", () => {
  it("all: pending requests (not cells) with a day this month in a shown column", () => {
    const m = model();
    expect(m.month).toBe("January 2027");
    expect(m.scope).toBe("all");
    expect(m.pending).toBe(3); // r1, r2, r6
    expect(m.hidden).toBe(1); // r5
    expect(m.approve).toEqual({ label: "Approve all 3", count: 3 });
    expect(m.reject).toEqual({ label: "Deny all", count: 3 });
    expect(m.needResolving).toBe(1);
    // The targets are January's cells only (r6's Feb days are decided with it, as a whole).
    expect(m.targets.every((t) => t.date.startsWith("2027-01"))).toBe(true);
    expect(m.targets.filter((t) => t.staffId === "a")).toHaveLength(5); // r1: 3 days, r6: Jan 30, 31
    expect(m.targets.some((t) => t.staffId === "h")).toBe(false);
  });
  it("a selection holding pending requests: the buttons act on it only, counted by request", () => {
    const m = model([`a:${J(3)}`, `a:${J(4)}`, `c:${J(12)}`, `zz:${J(9)}`]);
    expect(m.scope).toBe("selected");
    expect(m.targets).toEqual([{ staffId: "a", date: J(3) }, { staffId: "a", date: J(4) }]);
    expect(m.approve).toEqual({ label: "Approve 1 selected", count: 1 });
    expect(m.reject).toEqual({ label: "Deny 1 selected", count: 1 });
    expect(m.needResolving).toBe(0);
  });
  it("a selection without pending requests is not a scope: the buttons act on all", () => {
    expect(model([`c:${J(12)}`, `zz:${J(9)}`]).scope).toBe("all");
  });
  it("a selected cell in a hidden column is not acted on", () => {
    expect(model([`h:${J(20)}`]).scope).toBe("all");
  });
  it("a selected edge day of the next month holding a pending request is a scope", () => {
    const m = model(["b:2027-02-01"]);
    expect(m.scope).toBe("selected");
    expect(m.approve).toEqual({ label: "Approve 1 selected", count: 1 });
  });
  it("a filter that hides pending requests decides nothing", () => {
    for (const f of ["approved", "denied"]) {
      const m = model([`a:${J(3)}`], f);
      expect(m.pending).toBe(0);
      expect(m.hidden).toBe(0);
      expect(m.scope).toBe("all");
      expect(m.approve.count).toBe(0);
      expect(m.targets).toEqual([]);
      expect(requestBarShown(m)).toBe(false);
    }
    expect(model([], "pending").pending).toBe(3);
    expect(filterShowsPending("all")).toBe(true);
    expect(filterShowsPending("pending")).toBe(true);
    expect(filterShowsPending("approved")).toBe(false);
  });
  it("the flagged count follows the scope", () => {
    expect(model([`b:${J(10)}`]).needResolving).toBe(1);
    expect(model([`a:${J(3)}`]).needResolving).toBe(0);
  });
});

describe("requestBarShown", () => {
  it("shows while something is pending this month, or the selection holds a pending request", () => {
    const none = requestBarModel({ requests: [requests[6]], year: 2027, month: 0, shownStaffIds: shown, selection: new Set(), requestFilter: "all" });
    expect(none.pending).toBe(0);
    expect(requestBarShown(none)).toBe(false);
    const edge = requestBarModel({ requests: [requests[6]], year: 2027, month: 0, shownStaffIds: shown, selection: new Set(["b:2027-02-01"]), requestFilter: "all" });
    expect(requestBarShown(edge)).toBe(true);
    expect(requestBarShown(model())).toBe(true);
  });
});
