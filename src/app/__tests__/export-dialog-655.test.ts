import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Card #655: one "Export…" item opens a dialog that exports this month, a whole year or a
// range of whole months, as Excel, PDF or both.
const read = (p: string) => readFileSync(join(__dirname, "../../..", p), "utf8");
const grid = read("src/app/schedule-grid.tsx");
const menu = read("src/app/import-export-menu.tsx"); // card #1030: the menu items live here
const dialog = existsSync(join(__dirname, "../export-dialog.tsx")) ? read("src/app/export-dialog.tsx") : "";
const ensureRoute = read("src/app/api/versions/ensure/route.ts");

describe("menu item (card #655)", () => {
  it("is 'Export…', freezes the month on screen at the click, and stays off in Live", () => {
    expect(grid).toContain("onExport={() => setExportMonth({ year: viewYear, month: viewMonth })}");
    expect(menu).toMatch(/onClick=\{p\.onExport\}\s*disabled=\{p\.liveMode\}/);
    expect(menu).toMatch(/>\s*Export…\s*</);
    expect(menu).not.toMatch(/>\s*Export year\s*</);
    expect(grid).not.toMatch(/>\s*Export year\s*</);
    expect(menu).toContain("Exit Live to export the saved schedule");
    expect(grid).toMatch(/\{exportMonth && !liveMode && \(\s*<ExportDialog/);
  });

  it("the old dialog file is gone", () => {
    expect(existsSync(join(__dirname, "../export-year-dialog.tsx"))).toBe(false);
  });
});

describe("dialog (card #655)", () => {
  it("offers This month, A whole year and A range, and Excel, PDF and Both", () => {
    for (const s of ["This month", "A whole year", "A range", "Excel", "PDF", "Both"]) expect(dialog).toContain(s);
  });

  it("reads the remembered format in an effect, never in a useState initializer, inside try/catch", () => {
    expect(dialog).not.toMatch(/useState\(\s*\(\)\s*=>[^)]*localStorage/);
    expect(dialog).toMatch(/useEffect\(\(\) => \{\s*try \{\s*(?:\/\/[^\n]*\n\s*)?setFormat\(parseExportFormat\(schedGet\(localStorage, FORMAT_KEY\)\)\);\s*\} catch \{/);
    expect(dialog).toMatch(/try \{\s*schedSet\(localStorage, FORMAT_KEY, f\);\s*\} catch \{/);
    expect(dialog).toContain('const FORMAT_KEY = "yosched.exportFormat";');
  });

  it("Export is disabled while the scope or the name is invalid", () => {
    // Card #1030 S2: the original layout adds its own conditions after these (export-dialog-layout-1030).
    expect(dialog).toMatch(/const canExport = !busy && !nameError && !rangeError && \(!original \|\| /);
    expect(dialog).toMatch(/const rangeError = original \? oScope : scopeError\(scope\);/);
  });

  it("awaits prepare(scope), builds from its frozen input, and passes the stale check to the downloads", () => {
    const run = dialog.slice(dialog.indexOf("const onExport = "));
    const prep = run.indexOf("await prepare(runScope)");
    const build = run.indexOf("runExport(");
    expect(prep).toBeGreaterThan(-1);
    expect(build).toBeGreaterThan(prep);
    expect(run).toMatch(/const input = ensured\.input;/);
    expect(run).toMatch(/runExport\(name, \(\) => buildExportFiles\(input, months, now, \(\) => fetchPdfFonts\(BASE_PATH, input\.printLayout\.pdfFont\), runFormat\), browserExportEnv\(\), runFormat, stale\)/);
  });

  it("the name note lists only the files that will be saved", () => {
    expect(dialog).toMatch(/formatFiles\(format\)\.map\(\(k\) => `\$\{nameState\.name\}\.\$\{k\}`\)/);
  });
});

describe("grid prepare(scope) (card #655)", () => {
  const p = grid.slice(grid.indexOf("prepare={(scope: ExportScope) => {"));
  it("freezes the input, then hashes only the scope's months, before the wait", () => {
    const input = p.indexOf("const input = scheduleInputRef.current(false);");
    const months = p.indexOf("scopeMonths(scope).map(");
    const wait = p.indexOf("prepareYearExport(");
    expect(input).toBeGreaterThan(-1);
    expect(months).toBeGreaterThan(input);
    expect(wait).toBeGreaterThan(months);
  });
  it("the version comment names the scope", () => {
    expect(p).toMatch(/autoVersionComment\("export", new Date\(\), dateFormat, zone, scopeLabel\(scope\)\)/);
  });
});

describe("version save cap (card #655)", () => {
  it("the ensure route uses the shared export range cap", () => {
    expect(ensureRoute).toMatch(/import \{ EXPORT_RANGE_MAX \} from "@\/lib\/export-scope";/);
    expect(ensureRoute).toMatch(/b\.months\.length > EXPORT_RANGE_MAX/);
    expect(ensureRoute).not.toMatch(/MAX_MONTHS = 12/);
  });
});
