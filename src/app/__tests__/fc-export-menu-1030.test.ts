import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FcExportMenu } from "../fc-export-menu";

// Card #1030 S2: the orange FC bar's Export ▾. Export opens the Export dialog for the month on screen;
// ▾ "In the original file's layout…" opens it with that layout and the page's held workbook.

const read = (p: string) => readFileSync(join(__dirname, "../../..", p), "utf8");
const grid = read("src/app/schedule-grid.tsx");
const body = (src: string, start: string, end: string) => {
  const i = src.indexOf(start);
  if (i < 0) throw new Error(`start marker not found: ${start}`);
  const j = src.indexOf(end, i);
  if (j < 0) throw new Error(`end marker not found after ${start}`);
  return src.slice(i, j);
};

describe("FcExportMenu", () => {
  it("renders Export, then ▾ with one item, all off the grid's keys", () => {
    const html = renderToStaticMarkup(createElement(FcExportMenu, { onExport() {}, onExportOriginal() {} }));
    expect(html).toMatch(/data-fc-export-open[^>]*>Export<\/button>/);
    expect(html).toMatch(/aria-label="More ways to export"[^>]*>▾<\/summary>/);
    expect([...html.matchAll(/role="menuitem"/g)]).toHaveLength(1);
    expect(html).toContain("In the original file&#x27;s layout…");
    expect(html.match(/data-grid-keys-off/g)).toHaveLength(2);
  });
  it("Export and the item each close the menu and run their own handler", () => {
    const src = read("src/app/fc-export-menu.tsx");
    expect(src).toContain("onClick={() => { setOpen(false); p.onExport(); }}");
    expect(src).toContain("onClick={pick(p.onExportOriginal)}");
    expect(src).toContain("const pick = (f: () => void) => () => { setOpen(false); f(); };");
  });
  it("closes on a click outside and on Esc, and tells the host while it is open", () => {
    const src = read("src/app/fc-export-menu.tsx");
    expect(src).toContain('document.addEventListener("mousedown", down);');
    // Review #7400 W2: Escape gives focus back to ▾, so a keyboard user is not left on a removed item.
    expect(src).toContain('if (e.key === "Escape") { e.preventDefault(); setOpen(false); summaryRef.current?.focus(); }');
    expect(src).toMatch(/<summary ref=\{summaryRef\}/);
    expect(src).toMatch(/onOpenChangeRef\.current\?\.\(true\);/);
    expect(src).toMatch(/return \(\) => \{[^\n]*onOpenChangeRef\.current\?\.\(false\); \};/);
  });
});

describe("the grid", () => {
  const bar = body(grid, "{/* Card #993: the orange FM bar", "onDone={turnFileChangesOff}");
  it("puts Export ▾ in the bar's extra, before List", () => {
    const extra = body(bar, "extra={<>", "</>}");
    expect(extra.indexOf("<FcExportMenu")).toBeGreaterThan(-1);
    expect(extra.indexOf("<FcExportMenu")).toBeLessThan(extra.indexOf("data-fm-list"));
  });
  it("Export opens the month on screen in the remembered layout; ▾ opens it in the original layout", () => {
    expect(bar).toContain("onExport={() => { setExportOriginal(false); setExportMonth({ year: viewYear, month: viewMonth }); }}");
    expect(bar).toContain("onExportOriginal={() => { setExportOriginal(true); setExportMonth({ year: viewYear, month: viewMonth }); }}");
  });
  it("the menu joins the grid's key guard", () => {
    expect(bar).toContain("onOpenChange={setFcExportOpen}");
    expect(grid).toContain("showFmMore: fmMoreOpen || fcExportOpen");
  });
  it("the dialog gets the edit right, the held workbook and the start layout; closing resets the layout", () => {
    const d = body(grid, "<ExportDialog", "/>\n      )}");
    expect(d).toContain("canEdit={canEdit}");
    expect(d).toContain("heldWorkbook={mergeForm ? { form: mergeForm.rebuild, label: mergeForm.fileLabel } : null}");
    expect(d).toContain('startLayout={exportOriginal ? "original" : undefined}');
    expect(d).toContain("onClose={() => { setExportMonth(null); setExportOriginal(false); }}");
  });
  it("no merged-file download, preview or teal marks are left", () => {
    for (const gone of ["downloadMergedHere", "data-out-mark", "data-out-summary", "outbound", "data-merge-retry", "Download the merged file"]) expect(grid, gone).not.toContain(gone);
  });
});

describe("Settings › File Import", () => {
  const section = read("src/app/settings/file-merge-section.tsx");
  it("has no Write it in row (Export chooses the layout)", () => {
    expect(section).not.toContain("Write it in");
    expect(section).not.toContain('select("outputFormat"');
  });
  it("still sends the stored outputFormat on save (the PUT requires every key; older tabs still read it)", async () => {
    const { toDraft, fromDraft } = await import("../settings/file-merge-form");
    const { MERGE_SETTINGS_DEFAULTS } = await import("@/lib/merge-settings");
    for (const v of ["original", "yosched"] as const) {
      const back = fromDraft(toDraft({ ...MERGE_SETTINGS_DEFAULTS, outputFormat: v }));
      expect(back.outputFormat).toBe(v);
    }
    const { parseMergeSettings } = await import("@/lib/merge-settings");
    const parsed = parseMergeSettings(fromDraft(toDraft({ ...MERGE_SETTINGS_DEFAULTS, outputFormat: "original" })));
    expect(parsed.ok && parsed.value.outputFormat).toBe("original");
  });
});
