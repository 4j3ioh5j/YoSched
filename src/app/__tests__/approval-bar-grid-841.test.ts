import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Card #841: one approval bar on the schedule for requests and file merge (FM). The behavior is
// unit tested in src/lib/__tests__/approval-bar-841.test.ts and confirm-gate-841.test.ts; these
// check the grid and the page are wired to those helpers.
const grid = readFileSync(join(__dirname, "../schedule-grid.tsx"), "utf8");
const page = readFileSync(join(__dirname, "../page.tsx"), "utf8");
const dialog = readFileSync(join(__dirname, "../merge-file-dialog.tsx"), "utf8");
const body = (src: string, start: string, end: string) => { const i = src.indexOf(start); expect(i, start).toBeGreaterThan(-1); return src.slice(i, src.indexOf(end, i)); };

describe("the bar", () => {
  it("has one mode, named apart from request entry (\"/\"), and FM wins", () => {
    expect(grid).toContain("const barMode = barModeOf({ canEdit, liveMode, showFileChanges, showRequests });");
  });
  it("shows Select all / Deselect all and Approve / Reject for requests only (card #993: FM has its own bar)", () => {
    const bar = body(grid, "{/* Card #841: the approval bar", "{/* Card #841: end of the approval bar */}");
    expect(bar).toMatch(/^\{\/\* Card #841: the approval bar[\s\S]*?\*\/\}\n\s*\{barMode === "requests" && \(/);
    expect(bar).toContain('allSelected ? "Deselect all" : `Select all (${selectAllSet.size})`');
    expect(bar).toMatch(/>\s*Approve requests\s*</);
    expect(bar).toMatch(/>\s*Reject requests\s*</);
    expect(bar).not.toContain('barMode === "file"');
    expect(bar).not.toMatch(/file changes/i);
    expect(bar).toContain("onClick={() => barDecide(true)}");
    expect(bar).toContain("onClick={() => barDecide(false)}");
    // Approve and Reject act on the selection only: nothing to act on, nothing to click.
    expect(bar.match(/disabled=\{!barTarget\}/g)).toHaveLength(2);
    // A request is approved as a whole; the tooltip says so.
    expect(bar).toContain("approved as a whole, its days outside the selection too");
  });
  it("Approve / Reject call the mode's own action", () => {
    const fn = body(grid, "const barDecide = useCallback(", "}, [barMode]);");
    expect(fn).toContain('if (barMode === "file") void fileDecideRef.current(yes ? "approve" : "reject");');
    expect(fn).toContain('else if (barMode === "requests") void requestApproveRef.current(yes ? "approved" : "declined");');
  });
  it("Select all selects the shown month's undecided items of the mode, in shown columns; Deselect clears", () => {
    const sel = body(grid, "const selectAllSet = useMemo(", "const toggleSelectAll");
    expect(sel).toContain("selectAllKeys(barMode, {");
    expect(sel).toContain("shownStaffIds: gridStaff.map((p) => p.id)");
    expect(sel).toContain("fileMarkKeys: fileMarks.keys()");
    expect(sel).toContain("requests: localRequests");
    expect(sel).toContain("requestFilter");
    const toggle = body(grid, "const toggleSelectAll = useCallback(", "}, [");
    expect(toggle).toMatch(/if \(allSelected\) \{[\s\S]*setSelection\(new Set\(\)\);[\s\S]*selectAllOwnerRef\.current = null;/);
    expect(toggle).toMatch(/selectAllOwnerRef\.current = \{ mode: barMode, keys: selectAllSet \};\s*setSelection\(new Set\(selectAllSet\)\);/);
  });
  it("a Select all selection is cleared when its mode closes; a hand selection never is", () => {
    const eff = body(grid, "const owner = selectAllOwnerRef.current;", "}, [barMode]);");
    expect(eff).toContain("selectAllCleanup(owner, barMode, sel).clearSelection ? new Set<string>() : sel");
    // A month change already clears the selection; it forgets the Select all too.
    expect(body(grid, "function clearColFocus()", "\n  }")).toContain("selectAllOwnerRef.current = null;");
  });
  it("the old Approve selected and Approve file buttons are gone", () => {
    expect(grid).not.toContain("Approve selected");
    expect(grid).not.toMatch(/>\s*Approve file\s*</);
    expect(grid).not.toMatch(/>\s*Reject file\s*</);
  });
});

describe("the keys", () => {
  it("with FM on, + and ! always decide file changes; ^ only resets requests", () => {
    const keys = body(grid, 'if (!liveModeRef.current && !picker && canEdit && !activeDedCol && (activeRow || selection.size > 0)', 'if (e.key === "Escape" && !picker)');
    expect(keys).toMatch(/if \(plusBangTarget\(e\.key, barModeRef\.current\) === "file"\) \{\s*void fileDecideRef\.current\(e\.key === "\+" \? "approve" : "reject"\);\s*return;\s*\}/);
    expect(keys).not.toContain("fileKeysTarget");
    expect(grid).toMatch(/useEffect\(\(\) => \{ barModeRef\.current = barMode; \}, \[barMode\]\);/);
  });
  it("a file decision with nothing to decide says so", () => {
    const fn = body(grid, "const handleFileDecide = useCallback", "const fileDecideRef");
    expect(fn).toContain('"No file change to decide in the selected cells."');
  });
});

describe("YoSched's own confirmation", () => {
  it("replaces the browser's confirm box for file decisions, bound to the operation", () => {
    const deps = body(grid, "const fileSendDeps = useCallback(", "}), [confirmGate]);");
    expect(deps).toContain("confirm: (text) => confirmGate.ask(text, alive)");
    expect(grid).not.toMatch(/confirm: \(text\) => window\.confirm\(text\)/);
    const fn = body(grid, "const handleFileDecide = useCallback", "const fileDecideRef");
    expect(fn).toContain("const alive = () => printMountedRef.current && !liveModeRef.current && showFileChangesRef.current && viewKeyRef.current === viewKey;");
    expect(fn).toContain("await sendFileBatches(plan.batches, fileSendDeps(alive), alive)");
    const panel = body(grid, "const handleFilePanelAction = useCallback", "// Delete an existing request");
    expect(panel).toContain("const alive = () => printMountedRef.current && !liveModeRef.current && filePanelRef.current?.id === p.id;");
    expect(panel).toContain("await sendFileBatches(action.batches, fileSendDeps(alive), alive)");
  });
  it("answers no when FM, Live, the month or the panel changes, and on unmount", () => {
    expect(grid).toMatch(/useEffect\(\(\) => \{ confirmGate\.recheck\(\); \}, \[confirmGate, showFileChanges, liveMode, viewKey, filePanel\]\);/);
    expect(grid).toMatch(/useEffect\(\(\) => \(\) => confirmGate\.cancel\(\), \[confirmGate\]\);/);
    // The recheck reads refs that earlier effects update in the same commit.
    expect(grid.indexOf("confirmGate.recheck()")).toBeGreaterThan(grid.indexOf("useEffect(() => { viewKeyRef.current = viewKey; }, [viewKey]);"));
    expect(grid.indexOf("confirmGate.recheck()")).toBeGreaterThan(grid.indexOf("useEffect(() => { showFileChangesRef.current = showFileChanges; }, [showFileChanges]);"));
    expect(grid.indexOf("confirmGate.recheck()")).toBeGreaterThan(grid.indexOf("useEffect(() => { liveModeRef.current = liveMode; }, [liveMode]);"));
  });
  it("is a modal over the grid, so the grid's keys stay off while it is open", () => {
    expect(grid).toMatch(/const modalOpen = gridModalOpen\(\{[^}]*showConfirm: !!confirmAsk[^}]*\}\)/);
    expect(grid).toMatch(/\{confirmAsk && <ConfirmDialog ask=\{confirmAsk\} onAnswer=\{answerConfirm\} \/>\}/);
  });
  it("the dialog takes Escape and Enter for itself, before any dialog under it", () => {
    const d = readFileSync(join(__dirname, "../confirm-dialog.tsx"), "utf8");
    expect(d).toContain('window.addEventListener("keydown", onKey, true);');
    expect(d).toMatch(/e\.preventDefault\(\);\s*e\.stopImmediatePropagation\(\);/);
    expect(d).toContain("const act = confirmKeyAction(e.key, focusedButton());");
    expect(d).not.toContain('onAnswer(ask.id, e.key === "Enter");');
    expect(d).toContain("Approve anyway");
    expect(d).toContain("Cancel");
  });
  it("Enter presses the button that has focus, and focus starts on Cancel (review #5722)", () => {
    const d = readFileSync(join(__dirname, "../confirm-dialog.tsx"), "utf8");
    expect(d).toMatch(/if \(act === "pass"\) return;\s*e\.preventDefault\(\);\s*e\.stopImmediatePropagation\(\);/);
    expect(d).toContain('if (act !== "swallow") onAnswer(ask.id, act === "yes");');
    expect(d).toContain("cancelRef.current?.focus();");
    expect(d).toContain('document.activeElement === cancelRef.current ? "cancel" : document.activeElement === approveRef.current ? "approve" : "other"');
    expect(d).toMatch(/<button ref=\{cancelRef\}/);
    expect(d).toMatch(/<button ref=\{approveRef\}/);
  });
  it("Tab stays inside the dialog, and focus that lands outside it comes back (card #847)", () => {
    const d = readFileSync(join(__dirname, "../confirm-dialog.tsx"), "utf8");
    expect(d).toMatch(/if \(act === "tab"\) \{\s*\(confirmTabTarget\(focusedButton\(\), e\.shiftKey\) === "approve" \? approveRef : cancelRef\)\.current\?\.focus\(\);\s*return;\s*\}/);
    expect(d).toContain('document.addEventListener("focusin", onFocusIn, true);');
    expect(d).toContain("if (!boxRef.current?.contains(e.target as Node)) cancelRef.current?.focus();");
    expect(d).toMatch(/<div ref=\{boxRef\} role="alertdialog"/);
  });
});

describe("the month in the page address", () => {
  it("the page reads ?month and starts the grid on it", () => {
    expect(page).toMatch(/export default async function Home\(\{ searchParams \}: \{ searchParams: Promise<Record<string, string \| string\[\] \| undefined>> \}\)/);
    expect(page).toContain("const initialMonth = parseMonthParam((await searchParams).month);");
    expect(page).toContain("initialMonth={initialMonth}");
    expect(grid).toContain("useState(() => initialMonth?.year ?? today.getFullYear())");
    expect(grid).toContain("useState(() => initialMonth?.month ?? today.getMonth())");
  });
  it("the address wins over the tab's remembered month", () => {
    const restore = body(grid, "useLayoutEffect(() => {\n    if (typeof window === \"undefined\") return;\n    try {\n      const restore", "}, []);");
    expect(restore).toContain('monthToRestore(initialMonthRef.current, schedGet(sessionStorage, "yosched:viewMonth"))');
  });
  it("a month change keeps ?month in the address, with the other parameters", () => {
    const eff = body(grid, 'schedSet(sessionStorage, "yosched:viewMonth"', "}, [viewYear, viewMonth]);");
    expect(eff).toContain("const url = new URL(window.location.href);");
    expect(eff).toContain('url.searchParams.set("month", m);');
    expect(eff).toContain('window.history.replaceState(window.history.state, "", url);');
  });
});

describe("FL is now FM (File merge)", () => {
  it("on the toolbar, the place marks and the merge window", () => {
    expect(grid).toMatch(/>\s*FM\s*(<|\{)/);
    expect(grid).not.toMatch(/>\s*FL\s*</);
    expect(grid).toContain("`FM ${p.keys.length}`");
    expect(grid).not.toContain("`FL ");
    expect(dialog).toContain("(FM)");
    expect(dialog).not.toContain("(FL)");
  });
});
