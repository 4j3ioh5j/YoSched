import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { connectorMacro, macroAddress, MACRO_FILE_NAME } from "../connector-macro";
import { connectorAddress } from "@/app/connector-dialog";
import { gridModalOpen } from "../grid-modal-guard";

// Card #1029 S1: the Excel macro is built in the browser from the schedule page's own address (no host in
// YoSched's source), holds no key, and the dialog that offers it is one of the grid's modals.

const ROOT = path.resolve(__dirname, "../../..");
const src = (p: string) => readFileSync(path.join(ROOT, p), "utf8");
const ADDR = "https://devbox-1.example/yosched/acme/icu";

describe("card #1029: the macro's address", () => {
  it("is the page's origin + basePath + the schedule prefix", () => {
    expect(connectorAddress("https://devbox-1.example", "/acme/icu")).toBe(ADDR);
    expect(connectorAddress("http://192.0.2.10:3000", "/acme/icu/")).toBe("http://192.0.2.10:3000/yosched/acme/icu");
  });
  it("refuses an address that can't be written safely into a .bas file", () => {
    for (const [o, p] of [["javascript:alert(1)", ""], ["https://devbox-1.example", "/a b"], ["https://devbox-1.example", "/a\r\nEnd Sub"], ["https://devbox-1.example", "/café"], ["ftp://devbox-1.example", "/x"], ["https://", "/x"]]) {
      expect(macroAddress(o, p), `${o}${p}`).toBeNull();
    }
    expect(() => connectorMacro("https://devbox-1.example/a\nb")).toThrow();
  });
});

describe("card #1029: the macro", () => {
  const m = connectorMacro(ADDR);
  it("a VBA module with Setup and Test connection, lines ending CRLF, reaching <address>/api/connector/ping with a Bearer key", () => {
    expect(MACRO_FILE_NAME).toMatch(/\.bas$/);
    expect(m.startsWith('Attribute VB_Name = "YoSchedConnector"\r\n')).toBe(true);
    expect(m.split("\r\n").every((l) => !l.includes("\n"))).toBe(true);
    expect(m).toContain(`Private Const DEFAULT_ADDRESS As String = "${ADDR}"`);
    expect(m).toContain("Public Sub YoSchedSetup()");
    expect(m).toContain("Public Sub YoSchedTestConnection()");
    expect(m).toContain('addr & "/api/connector/ping"');
    expect(m).toContain('"Bearer " & key');
    expect(m).toContain("SaveSetting APP_NAME, SECTION_NAME, \"Key\", key");
    expect(m).toContain("http.Option(6) = False");
    expect(m).not.toMatch(/ysk_[0-9a-f]{24}_/);
    expect(/^[\x09\x0a\x0d\x20-\x7e]*$/.test(m)).toBe(true);
  });
  it("a quote in the address is doubled inside the VBA string", () => {
    const q = connectorMacro('https://devbox-1.example/yosched/a"b/c');
    expect(q).toContain('Private Const DEFAULT_ADDRESS As String = "https://devbox-1.example/yosched/a""b/c"');
  });
  it("YoSched's source names no host: the macro and the dialog take the address from the page", () => {
    for (const f of ["src/lib/connector-macro.ts", "src/app/connector-dialog.tsx"]) {
      expect(src(f), f).not.toMatch(/https?:\/\/[a-z0-9]/i);
    }
    expect(src("src/app/connector-dialog.tsx")).toContain("window.location.origin");
  });
});

describe("card #1029: the dialog on the schedule page", () => {
  const grid = src("src/app/schedule-grid.tsx");
  it("opens from Import/Export and the FM bar's More menu, and keeps the grid's keys off while open", () => {
    // card #1030 S1: the Import/Export menu's item is Connect… (ImportExportMenuItems); the FC bar's More menu keeps onConnector
    expect(grid).toContain("onConnect={() => setShowConnector(true)}");
    expect(src("src/app/import-export-menu.tsx")).toMatch(/>Connect…<\/button>/);
    expect(grid).toContain("onConnector={() => setShowConnector(true)}");
    expect(grid).toContain("{showConnector && <ConnectorDialog onClose={() => setShowConnector(false)} />}");
    expect(grid).toMatch(/const modalOpen = gridModalOpen\(\{[^}]*showConnector, showTimeline: timelineAt !== null \}\)/);
    const none = { showVersions: false, showAlerts: false, showHelp: false, showExport: false, showMerge: false, showIoMenu: false, showFilePanel: false, showConfirm: false, showPairings: false, showMergeHistory: false, showFmMore: false, showConnector: false };
    expect(gridModalOpen({ ...none, showConnector: true })).toBe(true);
  });
  it("calls only the schedule's keys route (cookie session), never a connector route", () => {
    const d = src("src/app/connector-dialog.tsx");
    expect(d).toContain('"/api/schedule/merge/connector-keys"');
    expect(d).not.toContain("/api/connector/");
  });
});
