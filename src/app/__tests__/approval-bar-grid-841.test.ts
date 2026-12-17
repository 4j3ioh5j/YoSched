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
  it("card #993 P6: the toolbar's request trio and Select all are gone (requests have their own violet bar)", () => {
    expect(grid).not.toContain("Card #841: the approval bar for requests");
    expect(grid).not.toMatch(/>\s*Approve requests\s*</);
    expect(grid).not.toMatch(/>\s*Reject requests\s*</);
    expect(grid).not.toContain("Select all (");
    for (const gone of ["toggleSelectAll", "selectAllSet", "allSelected", "selectAllOwnerRef", "selectAllCleanup", "barDecide", "barTarget"]) expect(grid).not.toContain(gone);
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

describe("FL became FM (File merge), now FC (File changes, card #1030)", () => {
  it("on the toolbar, the place marks and the merge window", () => {
    expect(grid).toMatch(/>\s*FC\s*(<|\{)/);
    expect(grid).not.toMatch(/>\s*(FL|FM)\s*</);
    expect(grid).toContain("`FC ${p.keys.length}`");
    expect(grid).not.toContain("`FL ");
    expect(grid).not.toContain("`FM ");
    expect(dialog).toContain("(FC)");
    expect(dialog).not.toContain("(FL)");
    expect(dialog).not.toContain("(FM)");
  });
});
