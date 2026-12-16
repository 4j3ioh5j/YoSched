import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Card #993 slice P6: requests (RQ) get the violet bar under the toolbar, like file merge's orange
// one. The model and the batch are unit tested in src/lib/__tests__/request-bar-993p6.test.ts and
// request-batch-993p6.test.ts; these check the grid is wired to them.
const grid = readFileSync(join(__dirname, "../schedule-grid.tsx"), "utf8");
const body = (src: string, start: string, end: string) => { const i = src.indexOf(start); expect(i, start).toBeGreaterThan(-1); const j = src.indexOf(end, i); expect(j, end).toBeGreaterThan(i); return src.slice(i, j); };

describe("the violet bar", () => {
  const bar = body(grid, "{/* Card #993 P6: the violet RQ bar", "{/* Live mode banner");

  it("shows only in request mode, when something is pending or a batch is running; FM's bar wins", () => {
    expect(bar).toContain('{barMode === "requests" && requestBar && requestBarUp && (');
    expect(bar).toContain('tone="requests"');
    expect(grid).toContain("const requestBarUp = !!requestBar && (requestBarShown(requestBar) || !!requestBusy);");
    // The orange FM bar comes first and only one mode is ever in effect.
    expect(grid.indexOf('{barMode === "file" && fileBar && (')).toBeLessThan(grid.indexOf('{barMode === "requests" && requestBar && requestBarUp && ('));
  });

  it("is built from the requests, the month shown, the shown columns, the selection and the RQ filter", () => {
    const m = body(grid, "const requestBar = useMemo(", "const requestBarUp");
    expect(m).toContain('barMode === "requests" ? requestBarModel({');
    expect(m).toContain("requests: localRequests, year: viewYear, month: viewMonth,");
    expect(m).toContain("shownStaffIds: gridStaff.map((p) => p.id),");
    expect(m).toContain("selection, requestFilter,");
    expect(m).toContain("[barMode, localRequests, viewYear, viewMonth, gridStaff, selection, requestFilter]");
  });

  it("Approve and Deny act on the bar's own cells through the + / ! handler, and are off while a batch runs", () => {
    expect(grid).toContain("const requestBarActs = !!requestBar && !requestBusy && requestBar.approve.count > 0;");
    expect(bar).toContain('onClick: () => void requestApproveRef.current("approved", { cells: requestBar.targets, scope: requestBar.scope }),');
    expect(bar).toContain('onClick: () => void requestApproveRef.current("declined", { cells: requestBar.targets, scope: requestBar.scope }),');
    expect(bar.match(/enabled: requestBarActs,/g)).toHaveLength(2);
  });

  it("says how far a running batch has got instead of the counts", () => {
    expect(bar).toContain("pills={requestBusy ? [] : [");
    expect(bar).toContain("`${requestBusy.verb} ${requestBusy.done} of ${requestBusy.total}");
    // The trial showed "Approve all 0" mid-batch: plain labels while busy.
    expect(bar).toContain('label: requestBusy ? "Approve" : requestBar.approve.label,');
    expect(bar).toContain('label: requestBusy ? "Deny" : requestBar.reject.label,');
  });

  it("Done turns RQ off and remembers it, as the RQ button does", () => {
    expect(bar).toContain("onDone={turnRequestsOff}");
    const off = body(grid, "const turnRequestsOff = useCallback(", "}, []);");
    expect(off).toContain("setShowRequests(false);");
    expect(off).toContain('schedSet(localStorage, "yosched:showRequests", "false")');
  });
});

describe("one request batch at a time", () => {
  const fn = body(grid, "const handleRequestSetStatus = useCallback(", "const requestApproveRef = useRef(handleRequestSetStatus);");

  it("a batch on its way refuses another, from the bar or the keys", () => {
    expect(fn).toMatch(/=> \{\n\s*if \(requestDeciding\.current\) return;/);
    // The keys reach the same handler.
    expect(grid).toContain('requestApproveRef.current(e.key === "+" ? "approved" : e.key === "!" ? "declined" : "pending");');
  });

  it("the guard and the busy state clear in finally, and a left page shows nothing", () => {
    expect(fn).toMatch(/requestDeciding\.current = true;\s*setRequestBusy\(\{ verb, done: 0, total: explicit\.length, month \}\);/);
    expect(fn).toMatch(/\} finally \{\s*requestDeciding\.current = false;\s*if \(printMountedRef\.current\) setRequestBusy\(null\);\s*\}/);
    expect(fn).toMatch(/if \(!printMountedRef\.current\) return;\s*const \{ ops, failed, busy, busyText, flagged, flaggedReason, stillScheduled \} = result;/);
  });

  it("the bar's cells replace the selection; eligibility still comes from the pre-batch snapshot", () => {
    expect(fn).toMatch(/if \(only\) \{\s*cells\.push\(\.\.\.only\.cells\);/);
    expect(fn).toContain("const explicit = localRequests\n      .filter((r) => isEligible(r.status)");
    expect(fn.indexOf("const explicit = localRequests")).toBeLessThan(fn.indexOf("await runRequestStatusBatch"));
  });

  it("runs through runRequestStatusBatch and records Undo only from what the server applied", () => {
    expect(fn).toContain("result = await runRequestStatusBatch<RequestStatus>({");
    expect(fn).toContain('if (ops.length === 1) pushUndoEntry({ kind: "request-status", item: ops[0] });');
    expect(fn).toContain('else if (ops.length > 1) pushUndoEntry({ kind: "request-status-multi", items: ops });');
  });
});

// Card #998: the grid restores what the batch says was last confirmed, and the note names the
// batch's captured month.
describe("after a batch (card #998)", () => {
  const h = body(grid, "const handleRequestSetStatus = useCallback(", "const requestApproveRef");
  it("a failed or flagged request goes back to its latest confirmed status, not the pre-batch one", () => {
    expect(h).toContain("onResult: (id, outcome, r, restoreTo) => {");
    expect(h).toContain('if (outcome === "flagged") setLocalRequests((prev) => prev.map((x) => (x.id === id ? { ...x, status: restoreTo, flaggedReason: r.flaggedReason ?? null } : x)));');
    expect(h).toContain('else if (outcome === "failed") setLocalRequests((prev) => prev.map((x) => (x.id === id ? { ...x, status: restoreTo } : x)));');
    expect(h).not.toContain("status: preStatus.get(id)");
  });
  it("the whole-request note uses the month captured when the batch started", () => {
    expect(h).toContain("const note = wholeDecisionText(target, beyond, only?.scope, month);");
    expect(h).not.toContain("this month");
  });
});

// Card #998 review warning (#6997): the PATCH answer's own status reaches the batch.
describe("patchRequestStatus passes the server's status on", () => {
  it("returns the answer's status when it is a request status", () => {
    const p = body(grid, "async function patchRequestStatus(", "async function handleUndo");
    expect(p).toContain("status: isRequestStatus(body?.status) ? body.status : undefined,");
  });
});
