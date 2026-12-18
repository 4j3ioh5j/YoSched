import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { connectorMacro, type MacroPlatform } from "@/lib/connector-macro";
import { connectorMenuShown, mergeSettingsFromRow, MERGE_SETTINGS_DEFAULTS } from "@/lib/merge-settings";
import { ConnectorIntro } from "../connector-dialog";
import { ImportExportMenuItems } from "../import-export-menu";
import { FmMoreMenu } from "../fm-more-menu";

// Card #1042 (owner, 2026-12-18, testing 0.764.1 on Windows): (1) say plainly that the connector is a macro, code on
// the person's computer, and that Import and Export work without it; (3) with the connector off in Settings, Connect…
// is not in any menu; (B) a Windows computer is shown nothing about a Mac, and a Mac nothing about Windows.

const read = (p: string) => readFileSync(join(__dirname, "../../..", p), "utf8");
const ADDR = "https://devbox-1.example/yosched/acme/icu";
/** The header a person reads first: everything before Option Explicit. */
const header = (platform: MacroPlatform) => { const m = connectorMacro(ADDR, platform); return m.slice(0, m.indexOf("Option Explicit")); };
const body = (platform: MacroPlatform) => { const m = connectorMacro(ADDR, platform); return m.slice(m.indexOf("Option Explicit")); };
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;|&apos;/g, "'").replace(/&amp;/g, "&");
const NOTICE = /code that runs in Excel/;

describe("card #1042: the macro file names only the computer it was made for", () => {
  it("Windows: Windows menus, and no Mac anywhere in the header", () => {
    const h = header("windows");
    expect(h).toContain("' YoSched spreadsheet connector (desktop Excel on Windows).");
    expect(h).toContain("run YoSchedSetup (Alt+F8)");
    expect(h).not.toMatch(/Mac\b|Tools > Macro/);
  });
  it("Mac: Mac menus, and no Windows or Alt keys in the header", () => {
    const h = header("mac");
    expect(h).toContain("' YoSched spreadsheet connector (desktop Excel for Mac).");
    expect(h).toContain("run YoSchedSetup (Tools > Macro > Macros)");
    expect(h).not.toMatch(/Windows|Alt\+/);
  });
  it("both say plainly it is a macro (code), to check with IT, and that Import and Export need no macro", () => {
    for (const p of ["windows", "mac"] as const) {
      const h = header(p).replace(/\r\n' ?/g, " ");
      expect(h, p).toMatch(/a macro, which is code that runs in Excel on this computer/);
      expect(h, p).toContain("check with IT before you use it");
      expect(h, p).toContain("Import and Export in YoSched do the same by hand, without a macro");
    }
  });
  it("the code is the same module either way (a file made on one computer still runs on the other)", () => {
    expect(body("windows")).toBe(body("mac"));
    expect(body("windows")).toMatch(/^Option Explicit\r\n\r\n#If Mac Then\r\n/);
  });
  it("ASCII only with CRLF line ends, both files", () => {
    for (const p of ["windows", "mac"] as const) {
      const m = connectorMacro(ADDR, p);
      expect(/^[\x09\x0d\x0a\x20-\x7e]*$/.test(m), p).toBe(true);
      expect(m.replace(/\r\n/g, "").includes("\n"), p).toBe(false);
    }
  });
  it("a platform that is neither is refused (fails closed, never a guessed header)", () => {
    expect(() => connectorMacro(ADDR, "linux" as MacroPlatform)).toThrow();
    expect(() => connectorMacro(ADDR, undefined as unknown as MacroPlatform)).toThrow();
  });
});

describe("card #1042: the Connect dialog", () => {
  const render = (mac: boolean) => text(renderToStaticMarkup(createElement(ConnectorIntro, { mac })));
  it("Windows sees Windows steps only: no Mac, no Mac menus", () => {
    const t = render(false);
    expect(t).toContain("Alt+F11");
    expect(t).toContain("Alt+F8");
    expect(t).toContain("desktop Excel on Windows");
    expect(t).not.toMatch(/Mac\b|Tools › Macro/);
  });
  it("a Mac sees Mac steps only: no Windows, no Alt keys", () => {
    const t = render(true);
    expect(t).toContain("Tools › Macro › Visual Basic Editor");
    expect(t).toContain("Tools › Macro › Macros");
    expect(t).toContain("desktop Excel for Mac");
    expect(t).not.toMatch(/Windows|Alt\+/);
  });
  it("both show the plain notice first: a macro, check with IT, Import and Export without it", () => {
    for (const mac of [false, true]) {
      const html = renderToStaticMarkup(createElement(ConnectorIntro, { mac }));
      expect(html.indexOf("data-connector-notice")).toBeGreaterThan(-1);
      expect(html.indexOf("data-connector-notice")).toBeLessThan(html.indexOf("data-connector-steps"));
      const t = text(html);
      expect(t).toMatch(NOTICE);
      expect(t).toContain("check with IT before you use it");
      expect(t).toContain("Import and Export do the same by hand, without a macro");
    }
  });
  it("no switch to the other computer's steps; the download is made for this computer; its tooltip names only it", () => {
    const d = read("src/app/connector-dialog.tsx");
    expect(d).not.toContain("data-connector-other-steps");
    expect(d).not.toContain("setMac");
    expect(d).not.toMatch(/Show the (Mac|Windows) steps/);
    expect(d).toContain(`connectorMacro(address, mac ? "mac" : "windows")`);
    expect(d).not.toContain("Windows or Mac");
    expect(d).toContain('title={`A macro for ${mac ? "desktop Excel for Mac" : "desktop Excel on Windows"}');
  });
});

describe("card #1042: Connect… is not shown while the connector is off", () => {
  const on = { ...MERGE_SETTINGS_DEFAULTS, connectorEnabled: true };
  it("the rule: on in Settings AND the person may import; the default (no settings row) is off", () => {
    expect(MERGE_SETTINGS_DEFAULTS.connectorEnabled).toBe(false);
    expect(connectorMenuShown(["schedule:edit"], mergeSettingsFromRow(null))).toBe(false);
    expect(connectorMenuShown(["schedule:edit"], { ...on, connectorEnabled: false })).toBe(false);
    expect(connectorMenuShown(["schedule:edit"], on)).toBe(true);
    expect(connectorMenuShown(["schedule:view"], on)).toBe(false);
    expect(connectorMenuShown([], on)).toBe(false);
  });
  it("an extra import permission in Settings is needed too", () => {
    const s = { ...on, extraPermission: "settings:edit" as const };
    expect(connectorMenuShown(["schedule:edit"], s)).toBe(false);
    expect(connectorMenuShown(["schedule:edit", "settings:edit"], s)).toBe(true);
  });
  it("a stored row with the connector on is read as on; a malformed value is off", () => {
    expect(connectorMenuShown(["schedule:edit"], mergeSettingsFromRow({ id: "default", connectorEnabled: true }))).toBe(true);
    expect(connectorMenuShown(["schedule:edit"], mergeSettingsFromRow({ id: "default", connectorEnabled: "yes" }))).toBe(false);
  });
  it("the Import/Export menu has no Connect… without onConnect, and has it with one", () => {
    const base = { liveMode: false, canEdit: true, onPrint: () => {}, onImport: () => {}, onExport: () => {} };
    const off = renderToStaticMarkup(createElement(ImportExportMenuItems, base));
    expect(off).not.toContain("Connect…");
    expect(off).toContain("Import…");
    expect(renderToStaticMarkup(createElement(ImportExportMenuItems, { ...base, onConnect: () => {} }))).toContain("Connect…");
  });
  it("the file bar's More menu has no Connect… without onConnector", () => {
    const base = { onPairings: () => {}, onHistory: () => {} };
    expect(renderToStaticMarkup(createElement(FmMoreMenu, base))).not.toContain("Connect…");
    expect(renderToStaticMarkup(createElement(FmMoreMenu, { ...base, onConnector: () => {} }))).toContain("Connect…");
  });
  it("the grid passes both menus a Connect handler only when canConnect; canConnect defaults to false", () => {
    const g = read("src/app/schedule-grid.tsx");
    expect(g).toContain("onConnect={canConnect ? () => setShowConnector(true) : undefined}");
    expect(g).toContain("onConnector={canConnect ? () => setShowConnector(true) : undefined}");
    expect(g).toMatch(/canViewManual = false,\s*canConnect = false,/);
    expect(g.match(/setShowConnector\(true\)/g)).toHaveLength(2);
  });
  it("the page decides canConnect from this schedule's saved settings and the person's permissions", () => {
    const p = read("src/app/page.tsx");
    expect(p).toContain(`prisma.mergeSettings.findUnique({ where: { id: "default" } })`);
    expect(p).toContain("const canConnect = connectorMenuShown(permissions!, mergeSettings);");
    expect(p).toContain("canConnect={canConnect}");
  });
  it("Settings says what turning it on means", () => {
    const s = read("src/app/settings/file-merge-section.tsx");
    expect(s).toContain("Off: Connect is not in the menu, every key is refused, and none is deleted.");
    expect(s).toContain("The connector is a macro: code that runs in Excel on each person&apos;s computer");
  });
});
