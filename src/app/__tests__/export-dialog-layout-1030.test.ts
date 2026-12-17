import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ExportDialog } from "../export-dialog";

// Card #1030 S2: Export gains "In the original file's layout". The decisions are unit-tested in
// src/lib/__tests__/export-original-1030.test.ts; these render the dialog's first paint and pin its wiring.

const read = (p: string) => readFileSync(join(__dirname, "../../..", p), "utf8");
const dialog = read("src/app/export-dialog.tsx");

type Extra = { canEdit?: boolean; heldWorkbook?: { form: () => FormData; label: string } | null; startLayout?: "original" | "yosched" };
const render = (extra: Extra) => renderToStaticMarkup(createElement(ExportDialog, {
  yearChoices: [2026],
  currentMonth: { year: 2026, month: 0 },
  templates: { year: "Schedule {year}", month: "Schedule {month} {year}", range: "Schedule {from} to {to}" },
  prepare: async () => ({ ok: false as const, message: "" }),
  onClose: () => {},
  ...extra,
} as never));
const held = { form: () => { const f = new FormData(); f.set("fileId", "file-1"); return f; }, label: "Shared MD.xlsx" };

describe("the Layout choice", () => {
  it("shows for a person who may import, with YoSched's layout first", () => {
    const html = render({ canEdit: true });
    expect(html).toContain("data-export-layout");
    expect(html).toMatch(/YoSched&#x27;s layout[\s\S]*In the original file&#x27;s layout/);
    // YoSched's layout: the formats and the file name, as before.
    expect(html).toContain("Excel");
    expect(html).not.toContain("data-export-workbook");
  });
  it("never shows for a person who may not import, even when opened with the original layout (review #7396 W2)", () => {
    const html = render({ canEdit: false, startLayout: "original", heldWorkbook: held });
    expect(html).not.toContain("data-export-layout");
    expect(html).not.toContain("data-export-workbook");
    expect(html).toContain("Excel");
    expect(html).toMatch(/>Export<\/button>/);
  });
  it("opened from Export ▾ (startLayout original): the workbook line replaces the formats, the held workbook prefilled", () => {
    const html = render({ canEdit: true, startLayout: "original", heldWorkbook: held });
    expect(html).toContain("data-export-workbook");
    expect(html).toContain("Shared MD.xlsx");
    expect(html).toContain("the workbook of this visit&#x27;s import");
    expect(html).not.toContain('value="xlsx"');
    expect(html).toContain("named by the file name pattern in Settings › File Import");
  });
  it("without a held workbook it asks for one, and Export stays off", () => {
    const html = render({ canEdit: true, startLayout: "original" });
    expect(html).toContain("None chosen");
    expect(html).toContain('aria-label="Choose the workbook"');
    expect(html).toMatch(/<button type="button" disabled="" class="[^"]*">Export<\/button>/);
  });
  it("a held workbook without a file id is not known yet: Export stays off and says why", () => {
    const html = render({ canEdit: true, startLayout: "original", heldWorkbook: { form: () => new FormData(), label: "New.xlsx" } });
    expect(html).toContain("data-export-workbook-note");
    expect(html).toContain("YoSched doesn&#x27;t know this file yet");
    expect(html).toMatch(/<button type="button" disabled="" class="[^"]*">Export<\/button>/);
  });
});

describe("wiring", () => {
  it("a startLayout wins over the remembered layout; without one the remembered key is read in an effect", () => {
    expect(dialog).toContain('const [layoutChoice, setLayoutChoice] = useState<ExportLayout>(startLayout ?? "yosched");');
    expect(dialog).toMatch(/useEffect\(\(\) => \{\s*if \(startLayout\) return;/);
    expect(dialog).toContain("const layout = effectiveLayout(layoutChoice, canEdit);");
  });
  it("Export waits for the workbook's id and the waiting-changes read; a warning turns it into Export anyway", () => {
    expect(dialog).toContain("const canExport = !busy && !nameError && !rangeError && (!original || (!!workbook?.fileId && !!waitKey && waitingNow !== null));");
    expect(dialog).toContain('{warning ? "Export anyway" : "Export"}');
    expect(dialog).toContain("const warning = original ? waitingWarning(waitingNow) : null;");
    expect(dialog).not.toMatch(/window\.confirm/);
  });
  it("the original export prepares the scope first, then asks the route and downloads only a confirmed original layout", () => {
    const run = dialog.slice(dialog.indexOf("const onExportOriginal = "));
    const prep = run.indexOf("await prepare(runScope)");
    const ask = run.indexOf("await requestOriginal(");
    const dl = run.indexOf("startDownloads(");
    expect(prep).toBeGreaterThan(-1);
    expect(ask).toBeGreaterThan(prep);
    expect(dl).toBeGreaterThan(ask);
    expect(run.slice(ask, dl)).toContain("if (!r.ok) { fail(r.message); return; }");
  });
});
