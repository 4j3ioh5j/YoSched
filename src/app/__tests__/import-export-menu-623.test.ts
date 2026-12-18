import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gridModalOpen } from "@/lib/grid-modal-guard";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ImportExportMenuItems } from "../import-export-menu";

// Card #623: the owner found too many buttons across the top of the schedule. Print, Export year
// and Merge with a file now sit under one Import/Export button that drops down.
const grid = readFileSync(join(__dirname, "../schedule-grid.tsx"), "utf8");
const open = grid.indexOf("{ioMenuOpen && (");
const menu = grid.slice(open, grid.indexOf("</>", open));
// Card #1030 S1: the items moved into ImportExportMenuItems (Print · Import · Export · Connect); the grid's menu passes it
// each click handler and the Live/permission flags.
const items = readFileSync(join(__dirname, "../import-export-menu.tsx"), "utf8");
const render = (liveMode: boolean, canEdit: boolean) => renderToStaticMarkup(createElement(ImportExportMenuItems,
  { liveMode, canEdit, onPrint: () => {}, onImport: () => {}, onExport: () => {}, onConnect: () => {} }));
const item = (html: string, label: string) => {
  const m = [...html.matchAll(/<button([^>]*)>([^<]*)<\/button>/g)].find((b) => b[2] === label);
  expect(m, label).toBeTruthy();
  return m![1];
};

describe("one Import/Export menu above the schedule (card #623)", () => {
  it("one Import/Export button opens a menu", () => {
    expect(grid).toMatch(/onClick=\{\(\) => setIoMenuOpen\(\(o\) => !o\)\}/);
    expect(grid).toMatch(/aria-haspopup="menu"\s*aria-expanded=\{ioMenuOpen\}/);
    expect(grid).toMatch(/>\s*Import\/Export ▾\s*</);
    expect(open).toBeGreaterThan(-1);
  });

  it("Print, Import (once Merge with a file), Export and Connect are in the menu, and only there (card #1030)", () => {
    expect(menu).toContain("<ImportExportMenuItems liveMode={liveMode} canEdit={canEdit}");
    for (const [click, label] of [
      ["onPrint={() => void printMonth()}", "Print"],
      ["onExport={() => setExportMonth({ year: viewYear, month: viewMonth })}", "Export…"], // card #655
      ["onImport={() => setShowMerge(true)}", "Import…"],
      ["onConnect={canConnect ? () => setShowConnector(true) : undefined}", "Connect…"], // card #1042: only while the connector is on
    ]) {
      expect(menu, label).toContain(click);
      expect(item(render(false, true), label), label).toContain('role="menuitem"');
      // the handler is wired in the menu only (the old onClick spelling is gone from the grid)
      expect(grid.split(click).length - 1, label).toBe(1);
    }
    expect(grid).not.toContain("onClick={() => setShowMerge(true)}");
    expect(grid).not.toContain("Merge with a file<");
    expect([...render(false, true).matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((b) => b[1])).toEqual(["Print", "Import…", "Export…", "Connect…"]);
  });

  it("keeps each item's Live and permission rules", () => {
    expect(items).toMatch(/onClick=\{p\.onExport\}\s*disabled=\{p\.liveMode\}/);
    expect(items).toMatch(/onClick=\{p\.onImport\}\s*disabled=\{p\.liveMode \|\| !p\.canEdit\}/);
    expect(item(render(true, true), "Export…")).toMatch(/ disabled=""/);
    expect(item(render(true, true), "Import…")).toMatch(/ disabled=""/);
    expect(item(render(false, false), "Import…")).toMatch(/ disabled=""/);
    expect(item(render(false, false), "Export…")).not.toMatch(/ disabled=""/);
    expect(items).toContain("Exit Live to export the saved schedule");
    expect(items).toContain("Exit Live to import a file");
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
