import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gridModalOpen } from "@/lib/grid-modal-guard";

// Card #623: the owner found too many buttons across the top of the schedule. Print, Export year
// and Merge with a file now sit under one Import/Export button that drops down.
const grid = readFileSync(join(__dirname, "../schedule-grid.tsx"), "utf8");
const open = grid.indexOf("{ioMenuOpen && (");
const menu = grid.slice(open, grid.indexOf("</>", open));

describe("one Import/Export menu above the schedule (card #623)", () => {
  it("one Import/Export button opens a menu", () => {
    expect(grid).toMatch(/onClick=\{\(\) => setIoMenuOpen\(\(o\) => !o\)\}/);
    expect(grid).toMatch(/aria-haspopup="menu"\s*aria-expanded=\{ioMenuOpen\}/);
    expect(grid).toMatch(/>\s*Import\/Export ▾\s*</);
    expect(open).toBeGreaterThan(-1);
  });

  it("Print, Export year and Merge with a file are in the menu, and only there", () => {
    for (const [click, label] of [
      ["onClick={() => void printMonth()}", "Print"],
      ["onClick={() => setExportMonth({ year: viewYear, month: viewMonth })}", "Export…"], // card #655
      ["onClick={() => setShowMerge(true)}", "Merge with a file"],
    ]) {
      expect(menu, label).toContain(click);
      expect(menu, label).toMatch(new RegExp(`>\\s*${label}\\s*<`));
      expect(grid.split(click).length - 1, label).toBe(1);
      expect(menu.slice(menu.indexOf(click) - 60, menu.indexOf(click)), label).toContain('role="menuitem"');
    }
  });

  it("keeps each item's Live and permission rules", () => {
    expect(menu).toMatch(/onClick=\{\(\) => setExportMonth\(\{ year: viewYear, month: viewMonth \}\)\}\s*disabled=\{liveMode\}/);
    expect(menu).toMatch(/onClick=\{\(\) => setShowMerge\(true\)\}\s*disabled=\{liveMode \|\| !canEdit\}/);
    expect(menu).toContain("Exit Live to export the saved schedule");
    expect(menu).toContain("Exit Live to merge with a file");
  });

  it("choosing an item, clicking outside or Escape closes the menu", () => {
    expect(menu).toMatch(/className="fixed inset-0 z-\[35\]" onClick=\{\(\) => setIoMenuOpen\(false\)\}/);
    expect(menu).toMatch(/role="menu" onClick=\{\(\) => setIoMenuOpen\(false\)\}/);
    const esc = grid.slice(grid.indexOf("if (!ioMenuOpen) return;"), grid.indexOf("}, [ioMenuOpen]);"));
    expect(esc).toMatch(/e\.key === "Escape"/);
    expect(esc).toContain("setIoMenuOpen(false)");
    expect(esc).toContain('removeEventListener("keydown"');
  });

  it("Escape gives keyboard focus back to the Import/Export button (review #3744)", () => {
    const esc = grid.slice(grid.indexOf("if (!ioMenuOpen) return;"), grid.indexOf("}, [ioMenuOpen]);"));
    expect(esc).toMatch(/setIoMenuOpen\(false\);\s*ioMenuButtonRef\.current\?\.focus\(\)/);
    expect(grid).toMatch(/const ioMenuButtonRef = useRef<HTMLButtonElement>\(null\)/);
    expect(grid).toMatch(/ref=\{ioMenuButtonRef\}\s*onClick=\{\(\) => setIoMenuOpen\(\(o\) => !o\)\}/);
  });

  it("the grid's keys stay quiet while the menu is open (no typing into a cell behind it)", () => {
    const none = { showVersions: false, showAlerts: false, showHelp: false, showExport: false, showMerge: false, showIoMenu: false, showFilePanel: false, showConfirm: false, showPairings: false, showMergeHistory: false, showFmMore: false, showConnector: false };
    expect(gridModalOpen(none)).toBe(false);
    expect(gridModalOpen({ ...none, showIoMenu: true })).toBe(true);
    expect(grid).toMatch(/gridModalOpen\(\{[^}]*showIoMenu: ioMenuOpen[^}]*\}\)/);
  });
});
