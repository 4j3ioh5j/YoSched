import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Card #993 slice P4: the orange FM bar, the FM count and FM turning itself on. The behavior is
// unit tested in src/lib/__tests__/file-merge-bar-993.test.ts; these check the grid is wired to it.
const grid = readFileSync(join(__dirname, "../schedule-grid.tsx"), "utf8");
const barSrc = readFileSync(join(__dirname, "../schedule-approval-bar.tsx"), "utf8");
const body = (src: string, start: string, end: string) => { const i = src.indexOf(start); expect(i, start).toBeGreaterThan(-1); return src.slice(i, src.indexOf(end, i)); };

describe("the read", () => {
  it("runs with FM off too, outside Live, for an editor, unless the server refused it", () => {
    expect(grid).toContain("if (liveMode || !canEdit || (!showFileChanges && pendingForbidden)) return;");
    const e = body(grid, "const arrival = arrivalRef.current;", "}, [");
    expect(e).toContain("if (r.status === 403) setPendingForbidden(true);");
    expect(e).toMatch(/setPendingRead\(\{ from: fileFrom, to: fileTo, view: r\.ok && b \? \(b as PendingView\) : null, arrival \}\)/);
  });
  it("each arrival at a month has its own number, counted before the read starts", () => {
    const inc = grid.indexOf("useEffect(() => { arrivalRef.current++; }, [viewKey]);");
    expect(inc).toBeGreaterThan(-1);
    expect(inc).toBeLessThan(grid.indexOf("const arrival = arrivalRef.current;"));
  });
  it("the marks are still drawn only with FM on", () => {
    expect(body(grid, "const fileMarks = useMemo", "]);")).toMatch(/showFileChanges && !liveMode && pendingView/);
  });
});

describe("FM turning itself on", () => {
  it("decides from a read of exactly the shown days and remembers the arrival it handled", () => {
    const e = body(grid, "const autoOnHandled = useRef<number | null>(null);", "]);");
    expect(e).toContain("arrival: arrivalRef.current, handled: autoOnHandled.current");
    expect(e).toContain("readArrival: pendingRead && pendingRead.from === fileFrom && pendingRead.to === fileTo ? pendingRead.arrival : null");
    expect(e).toContain("if (d.handled) autoOnHandled.current = arrivalRef.current;");
    expect(e).toContain("if (d.turnOn) setFileChangesShown(true);");
    expect(e).toContain("count: fileMonthCount, fmOn: showFileChanges, liveMode, canEdit");
  });
  it("turning FM off by hand answers the arrival at once (Done or the FM button), so a late read can't turn it back on", () => {
    const off = body(grid, "const turnFileChangesOff = useCallback(", "}, [");
    expect(off).toMatch(/autoOnHandled\.current = arrivalRef\.current;\s*setFileChangesShown\(false\);/);
    expect(grid).toContain("onClick={() => (showFileChanges ? turnFileChangesOff() : setFileChangesShown(true))}");
    expect(grid).toContain("onDone={turnFileChangesOff}");
    // The only other way off is this callback: no bare setFileChangesShown(false) elsewhere.
    expect(grid.match(/setFileChangesShown\(false\)/g)).toHaveLength(1);
  });
});

describe("the FM count", () => {
  it("is the viewed month's count, none in Live or for a non-editor", () => {
    expect(grid).toContain("const fileMonthCount = useMemo(() => (liveMode || !canEdit ? null : pendingMonthCount(pendingView, viewYear, viewMonth))");
    const btn = body(grid, ">\n            FC", "</button>"); // card #1030: FM became FC
    expect(btn).toContain("badgeText(fileMonthCount) && (");
    expect(btn).toContain("data-fm-count");
  });
  it("is the mockup's yellow corner badge (card #1018 L4); the button is bold when on", () => {
    const btn = body(grid, "{/* Card #648: file changes shown on the schedule", "</button>");
    expect(btn).toContain('"relative px-3 py-1 text-sm rounded');
    expect(btn).toContain('showFileChanges && !liveMode ? "font-bold bg-orange-700');
    const badge = body(btn, "<span data-fm-count", ">");
    for (const c of ["pointer-events-none", "absolute", "-top-[7px]", "-right-[7px]", "rounded-full", "bg-[#fbbf24]", "px-[5px]", "text-[10px]", "font-extrabold", "text-[#111]"]) {
      expect(badge.split(/[\s"]/), c).toContain(c);
    }
  });
});

describe("the List button (card #1018 L4)", () => {
  it("has the mockup's 2px orange outline while the List is open, and none when closed", () => {
    const btn = body(grid, "<button type=\"button\" data-fm-list", "</button>");
    expect(btn).toContain("aria-pressed={fileListOpen}");
    expect(btn).toContain('className={`${buttonClass("secondary", "small")}${fileListOpen ? " outline-2 outline-solid! outline-[#fb923c]" : ""}`}');
    // buttonClass() has focus:outline-none: the open outline's style is important so a click (focus) keeps it (review #7333).
  });
});

describe("the bar", () => {
  const bar = body(grid, "{/* Card #993: the orange FM bar", "{/* Live mode banner (#231).");
  it("shows only in FM mode, above the Live banner", () => {
    expect(bar).toContain('{barMode === "file" && fileBar && (');
    expect(bar).toContain('tone="file"');
  });
  it("never says \"none waiting\" without a good read", () => {
    expect(grid).toContain('const pendingReadState: BarRead = !pendingRead || pendingRead.from !== fileFrom || pendingRead.to !== fileTo ? "reading" : pendingRead.view ? "ok" : "failed";');
    const note = body(bar, "note={<>", "</>}");
    const i = note.indexOf('pendingReadState === "reading"');
    const f = note.indexOf('pendingReadState === "failed"');
    const t = note.indexOf("pendingView?.truncated");
    const none = note.indexOf("No file changes waiting in");
    expect(i).toBeGreaterThan(-1);
    expect(f).toBeGreaterThan(i);
    expect(t).toBeGreaterThan(f);
    expect(none).toBeGreaterThan(t);
    expect(bar).toContain('pills={pendingReadState !== "ok" ? [] : [');
  });
  it("the buttons act on the model's cells, gated by barActions (read, cut short, busy)", () => {
    expect(grid).toContain("const fileBarActs = fileBar ? barActions(fileBar, pendingReadState, !!pendingView?.truncated, fileBusy)");
    expect(bar).toContain('onClick: () => void fileDecideRef.current("approve", fileBar.targets)');
    expect(bar).toContain('onClick: () => void fileDecideRef.current("reject", fileBar.targets)');
    expect(bar).toContain("enabled: fileBarActs.approve");
    expect(bar).toContain("enabled: fileBarActs.reject");
  });
  it("an empty month offers only Done, only after a good, whole read and with no selected change", () => {
    expect(grid).toContain("const fileBarEmpty = !!fileBar && barOnlyDone(fileBar, pendingReadState, !!pendingView?.truncated);");
    expect(bar).toContain("approve={fileBarEmpty ? undefined : {");
    expect(bar).toContain("reject={fileBarEmpty ? undefined : {");
  });
  it("Done turns FM off", () => {
    expect(bar).toContain("onDone={turnFileChangesOff}");
  });
  it("hidden columns are counted, not acted on; the scope is said", () => {
    expect(bar).toContain("in hidden columns (not included)");
    // Card #1018 L4: the mockup's FM bar has no scope line; the hint is in Approve's and Reject's titles.
    const fm = body(grid, "{/* Card #993: the orange FM bar", "{/* Card #993 P6: the violet RQ bar");
    expect(fm).not.toContain("The buttons act on the columns shown.");
    expect(grid).toContain('const FM_SCOPE_HINT = " They act on the columns shown: hidden columns are not included.";');
    expect(fm.match(/\$\{fileBar\.scope === "all" \? FM_SCOPE_HINT : ""\}/g)).toHaveLength(2);
    // The violet RQ bar keeps its line (no mockup for it).
    expect(body(grid, "{/* Card #993 P6: the violet RQ bar", "{/* Live mode banner (#231).")).toContain("The buttons act on the columns shown.");
  });
  it("carries the card #842 download summary (moved from the toolbar)", () => {
    expect(bar).toContain("data-out-summary");
    expect(grid.match(/data-out-summary/g)).toHaveLength(1);
  });
  it("the model reads the shown columns and the selection", () => {
    const m = body(grid, "const fileBar = useMemo(", "]);");
    expect(m).toContain('barMode === "file" ? fileBarModel({');
    expect(m).toContain("shownStaffIds: gridStaff.map((p) => p.id)");
    expect(m).toContain("selection,");
  });
});

describe("deciding", () => {
  it("the bar's cells override the selection; the re-entry guard stays and a busy state renders", () => {
    const fn = body(grid, "const handleFileDecide = useCallback", "const fileDecideRef");
    expect(fn).toContain("const cells = only ?? targetCells(selection, activeCol, activeRow);");
    expect(fn).toContain("if (fileDeciding.current || liveModeRef.current || !canEdit) return;");
    expect(fn).toMatch(/fileDeciding\.current = true;\s*setFileBusy\(true\);/);
    expect(fn).toMatch(/fileDeciding\.current = false;\s*setFileBusy\(false\);/);
    const panel = body(grid, "const handleFilePanelAction = useCallback", "// Delete an existing request");
    expect(panel).toMatch(/fileDeciding\.current = true;\s*setFileBusy\(true\);/);
    expect(panel).toMatch(/fileDeciding\.current = false;\s*setFileBusy\(false\);/);
  });
});

describe("the bar component", () => {
  it("is never printed, and its buttons honor enabled", () => {
    expect(barSrc).toContain("data-print-hide");
    expect(barSrc).toContain("disabled={!p.approve.enabled}");
    expect(barSrc).toContain("disabled={!p.reject.enabled}");
  });
});
