import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gridModalOpen, keysStayOut } from "@/lib/grid-modal-guard";
import { runUndo, undoneOnPage, type UndoDeps } from "@/app/merge-history";

// Card #993 P5-2 review #7179: two follow-ups.
// W1: an Undo whose list is collapsed or closed mid-flight still frees its host and reloads.
// W2: grid shortcuts and clipboard handlers stay out of the FM List panel and the More menu.
const src = (p: string) => readFileSync(join(__dirname, "../../../", p), "utf8");

describe("W1: an Undo finishes for its host even when the list is gone", () => {
  const deps = (over: Partial<UndoDeps>) => {
    const calls: string[] = [];
    const d: UndoDeps = {
      post: async () => ({ ok: true, status: 200, body: { leftAlone: [] } }),
      alive: () => true,
      alert: (t) => calls.push(`alert:${t.slice(0, 10)}`),
      onBusy: (b) => calls.push(`busy:${b}`),
      onUndone: () => calls.push("undone"),
      fail: (m) => calls.push(`fail:${m}`),
      ...over,
    };
    return { d, calls };
  };

  it("collapsed mid-Undo: the host is freed and reloads (the write happened)", async () => {
    let alive = true;
    const { d, calls } = deps({ alive: () => alive, post: async () => { alive = false; return { ok: true, status: 200, body: {} }; } });
    await runUndo("run-1", d);
    expect(calls).toEqual(["busy:true", "undone", "busy:false"]);
  });

  it("the notes are shown even when the list is gone", async () => {
    const { d, calls } = deps({ alive: () => false, post: async () => ({ ok: true, status: 200, body: { leftAlone: [{}, {}] } }) });
    await runUndo("run-1", d);
    expect(calls).toEqual(["busy:true", "alert:2 cells we", "undone", "busy:false"]);
  });

  it("a refusal frees the host, and is shown only while the list is there", async () => {
    const gone = deps({ alive: () => false, post: async () => ({ ok: false, status: 409, body: { error: "Changed since." } }) });
    await runUndo("run-1", gone.d);
    expect(gone.calls).toEqual(["busy:true", "busy:false"]);
    const here = deps({ post: async () => ({ ok: false, status: 409, body: { error: "Changed since." } }) });
    await runUndo("run-1", here.d);
    expect(here.calls).toEqual(["busy:true", "fail:Changed since.", "busy:false"]);
  });

  it("a lost answer frees the host and never reports success", async () => {
    const { d, calls } = deps({ post: async () => { throw new Error("Network down"); } });
    await runUndo("run-1", d);
    expect(calls).toEqual(["busy:true", "fail:Network down", "busy:false"]);
    const gone = deps({ alive: () => false, post: async () => { throw new Error("x"); } });
    await runUndo("run-1", gone.d);
    expect(gone.calls).toEqual(["busy:true", "busy:false"]);
  });

  it("the list uses runUndo and clears its own busy state only while mounted", () => {
    const h = src("src/app/merge-history.tsx");
    const undo = h.slice(h.indexOf("async function undo("), h.indexOf("return (", h.indexOf("async function undo(")));
    expect(undo).toContain("await runUndo(run.id, {");
    expect(undo).toContain("alive: () => mounted.current,");
    expect(undo).toContain("if (mounted.current) setUndoing(false);");
    expect(undo).not.toMatch(/onBusy\?\.\(/); // runUndo owns the host's busy state
  });
});

describe("W2: grid keys stay out of the FM List panel and the More menu", () => {
  const at = (inside: boolean) => ({ closest: vi.fn((s: string) => (inside && s === "[data-grid-keys-off]" ? {} : null)) });

  it("keysStayOut: true only for a target inside a marked control", () => {
    expect(keysStayOut(at(true) as unknown as EventTarget)).toBe(true);
    expect(keysStayOut(at(false) as unknown as EventTarget)).toBe(false);
    expect(keysStayOut(null)).toBe(false);
    expect(keysStayOut({} as EventTarget)).toBe(false); // the document or window: no closest()
  });

  it("an open More menu blocks grid keys like the Import/Export menu", () => {
    const none = { showVersions: false, showAlerts: false, showHelp: false, showExport: false, showMerge: false, showIoMenu: false, showFilePanel: false, showConfirm: false, showPairings: false, showMergeHistory: false, showFmMore: false, showConnector: false };
    expect(gridModalOpen(none)).toBe(false);
    expect(gridModalOpen({ ...none, showFmMore: true })).toBe(true);
  });

  it("every grid key and clipboard handler checks it", () => {
    const g = src("src/app/schedule-grid.tsx");
    for (const fn of ["function onKeyDown(e: KeyboardEvent)", "function onCopy(e: ClipboardEvent)", "function onCut(e: ClipboardEvent)", "async function onPaste(e: ClipboardEvent)"]) {
      const i = g.indexOf(fn);
      expect(i, fn).toBeGreaterThan(-1);
      expect(g.slice(i, i + 900), fn).toContain("if (keysStayOut(t)) return;");
    }
    expect(g).toContain("showMergeHistory, showFmMore: fmMoreOpen || fcExportOpen, showConnector, showTimeline: timelineAt !== null });"); // card #1030 S2: Export ▾ too
    expect(g).toContain("onOpenChange={setFmMoreOpen}");
  });

  it("the panel, the List toggle and the menu are marked", () => {
    expect(src("src/app/merge-list-panel.tsx")).toContain("<div data-print-hide data-merge-list data-grid-keys-off");
    expect(src("src/app/schedule-grid.tsx")).toContain('<button type="button" data-fm-list data-grid-keys-off');
    expect(src("src/app/fm-more-menu.tsx")).toContain("<details ref={ref} data-fm-more data-grid-keys-off");
  });

  it("the menu tells the host it closed on close and on unmount (no stuck key block)", () => {
    const m = src("src/app/fm-more-menu.tsx");
    const eff = m.slice(m.indexOf("if (!open) return;"), m.indexOf("}, [open]);"));
    expect(eff).toContain("onOpenChangeRef.current?.(true);");
    expect(eff).toMatch(/return \(\) => \{[^}]*onOpenChangeRef\.current\?\.\(false\); \};/);
  });
});

describe("review #7182: an Undo that finishes after the dialog closed never reloads over Live", () => {
  it("undoneOnPage reads Live when the Undo finishes: alert in Live, reload otherwise", () => {
    let live = false;
    const calls: string[] = [];
    const d = { alert: (t: string) => calls.push(`alert:${t}`), reload: () => calls.push("reload") };
    const done = () => undoneOnPage(() => live, d);
    live = true; // entered Live after the Undo was sent
    done();
    expect(calls).toEqual(["alert:The import was undone. Leave Live mode and reload the page to see it."]);
    live = false;
    done();
    expect(calls.at(-1)).toBe("reload");
  });

  it("the dialog's history and the bar's history use the one Live-aware handler", () => {
    const g = src("src/app/schedule-grid.tsx");
    expect(g).toContain("const mergeUndone = useCallback(() => undoneOnPage(() => liveModeRef.current), []);");
    const hist = g.slice(g.indexOf("<MergeHistoryDialog"), g.indexOf("/>", g.indexOf("<MergeHistoryDialog")));
    expect(hist).toContain("onUndone={mergeUndone}");
    const dlg = g.slice(g.indexOf("<MergeFileDialog"), g.indexOf("/>", g.indexOf("<MergeFileDialog")));
    expect(dlg).toContain("onUndone={mergeUndone}");
    const m = src("src/app/merge-file-dialog.tsx");
    expect(m).toContain("onUndone={() => (onUndone ? onUndone() : window.location.reload())}");
    expect(m).not.toContain("onUndone={() => window.location.reload()}");
  });
});
