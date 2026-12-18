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
    expect(() => connectorMacro("https://devbox-1.example/a\nb", "windows")).toThrow();
  });
});

describe("card #1029: the macro", () => {
  const m = connectorMacro(ADDR, "windows");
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
    const q = connectorMacro('https://devbox-1.example/yosched/a"b/c', "windows");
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
    expect(grid).toContain("onConnect={canConnect ? () => setShowConnector(true) : undefined}"); // card #1042
    expect(src("src/app/import-export-menu.tsx")).toMatch(/>Connect…<\/button>/);
    expect(grid).toContain("onConnector={canConnect ? () => setShowConnector(true) : undefined}"); // card #1042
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

// Card #1029 S3: Send records which copy it sent; YoSchedGetFromYoSched in the approved order (plan §5, r2, r3 and
// review #7467). Excel can't run here: the VBA is checked by its text, and the save rules by the model below.
describe("card #1029 S3: the macro's Get", () => {
  const m = connectorMacro(ADDR, "windows");
  const sub = (name: string) => {
    const a = m.indexOf(`Sub ${name}(`);
    const b = m.indexOf("\r\nEnd Sub", a);
    expect(a, name).toBeGreaterThan(0);
    return m.slice(a, b);
  };
  const fn = (name: string) => {
    const a = m.indexOf(`Function ${name}(`);
    const b = m.indexOf("\r\nEnd Function", a);
    expect(a, name).toBeGreaterThan(0);
    return m.slice(a, b);
  };
  const inOrder = (text: string, parts: string[]) => {
    let at = -1;
    for (const p of parts) {
      const i = text.indexOf(p, at + 1);
      expect(i, `"${p}" after position ${at}`).toBeGreaterThan(at);
      at = i;
    }
  };

  it("Send saves the sent copy's sha256, FullName and time only after a 200", () => {
    // Card #1041: the body of YoSchedSendWorkbook is RunSend, and the status comes back from HttpCall.
    const send = sub("RunSend");
    const ok = send.indexOf("ElseIf status = 200 Then");
    const notOk = send.indexOf("ElseIf status >= 300");
    expect(ok).toBeGreaterThan(send.indexOf("If Not HttpCall("));
    for (const k of ["LastSendSha", "LastSendFullName", "LastSendAt"]) {
      const i = send.indexOf(`SaveSetting APP_NAME, SECTION_NAME, "${k}"`);
      expect(i, k).toBeGreaterThan(ok);
      expect(i, k).toBeLessThan(notOk);
    }
    expect(send).toContain(`"LastSendSha", JsonText(body, "sha256")`);
    expect(send).toContain(`"LastSendFullName", wb.FullName`);
  });

  it("Get refuses before any change: leftover journal first, then Path, ReadOnly, FileFormat, the sent FullName, the list, its copy, the preflight", () => {
    const g = sub("RunGet");
    inOrder(g, [
      "If Len(FirstJournal()) > 0 Then", "RecoverJournal wb",
      "If Len(wb.Path) = 0 Then", "If wb.ReadOnly Then", "Select Case wb.FileFormat", "Case 50, 51, 52, 56",
      `StrComp(wb.FullName, lastName, vbTextCompare) <> 0`,
      `addr & "/api/connector/writes"`, "If Not ParseList(body) Then", "StrComp(gSha, lastSha, vbBinaryCompare) <> 0",
      "why = Preflight(wb)", "vbQuestion + vbYesNo", "JournalWrite jPath",
    ]);
  });

  it("the write order: journal written and closed, writes, stamp, re-check, proven save, re-check, journal deleted, confirm", () => {
    const g = sub("RunGet");
    const main = g.slice(0, g.indexOf("\r\nPutBack:"));
    inOrder(main, [
      "JournalWrite jPath", "If Not FileExists(jPath) Then Err.Raise", "phase = 1", "Application.EnableEvents = True",
      "WriteCell(c, gNK(i), gNT(i))", "StampSet wb, True, gStamp", "why = Revalidate(wb)",
      "phase = 2", "If Not SaveProven(wb, why) Then", "GoTo PutBack",
      "why = Revalidate(wb)", "GoTo PutBack", "Kill jPath", "ConfirmGet addr, key, wb.Name",
    ]);
    // The journal is closed inside JournalWrite before it returns (card #1041: WriteBytesFile closes it, and raises
    // any write error again after the Close).
    inOrder(sub("JournalWrite"), ["n = Utf8Encode(s, b)", "WriteBytesFile path, b, n"]);
    inOrder(sub("WriteBytesFile"), ["Put #f, , b", "Close #f", "If en <> 0 Then Err.Raise en"]);
    // Only one Kill and one confirm in the main path, and the confirm only there.
    expect(main.split("Kill jPath").length).toBe(2);
    expect(g.split("ConfirmGet").length).toBe(2);
  });

  it("any failure after the first write puts back before any message, and after a Save attempt saves again with proof (#7467)", () => {
    const g = sub("RunGet");
    const put = g.slice(g.indexOf("\r\nPutBack:"), g.indexOf("\r\nFailed:"));
    inOrder(put, ["On Error GoTo RollbackFailed", "changes = Rollback(wb, stampWas, stampOld, nCells, leftOut)", "If phase >= 2", "If Not SaveProven(wb, why) Then", "Do not keep this file as it is", "Exit Sub", "Kill jPath", "MsgBox"]);
    expect(put.indexOf("MsgBox")).toBeGreaterThan(put.indexOf("Rollback("));
    // The unproven second save keeps the journal: no Kill before its Exit Sub.
    const unproven = put.slice(put.indexOf("If Not SaveProven"), put.indexOf("Exit Sub"));
    expect(unproven).not.toContain("Kill");
    const failed = g.slice(g.indexOf("\r\nFailed:"));
    inOrder(failed, ["If phase = 0 Then Resume NothingChanged", "Resume PutBack", "NothingChanged:", "RollbackFailed:", "Do not save this workbook"]);
    // RollbackFailed keeps the journal.
    expect(failed.slice(failed.indexOf("RollbackFailed:"))).not.toContain("Kill");
  });

  it("no rollback path trusts Saved=True: recovery always saves with proof, PutBack always does after a Save attempt (#7470)", () => {
    const rj = sub("RecoverJournal");
    // Nothing in recovery reads wb.Saved: the only condition between the put-back and the proven save is none.
    expect(rj).not.toMatch(/wb\.Saved\b/);
    const between = rj.slice(rj.indexOf("changes = Rollback("), rj.indexOf("If Not SaveProven(wb, why) Then"));
    expect(between).not.toMatch(/^\s*If /m);
    inOrder(rj, ["changes = Rollback(", "If Not SaveProven(wb, why) Then", "Exit Sub", "Kill jPath"]);
    const g = sub("RunGet");
    const put = g.slice(g.indexOf("\r\nPutBack:"), g.indexOf("\r\nFailed:"));
    expect(put).not.toMatch(/wb\.Saved\b|changes > 0/);
    inOrder(put, ["changes = Rollback(", "If phase >= 2 Then", "If Not SaveProven(wb, why) Then"]);
    // SaveProven makes Excel write the file even when it thinks nothing changed.
    const sp = fn("SaveProven");
    inOrder(sp, ["wb.Saved = False", "On Error Resume Next", "\r\n    wb.Save\r\n"]);
  });

  it("Rollback takes the stamp away first (only if it is ours), then each cell that holds its new value", () => {
    const r = fn("Rollback");
    inOrder(r, ["cur = StampGet(wb, present)", "StrComp(cur, gStamp, vbBinaryCompare) = 0", "StampSet wb, stampWas, stampOld", "For i = gN To 1 Step -1", "CellMatches(c, gNK(i), gNT(i), True)", "WriteCell(c, gOK(i), gOR(i))"]);
  });

  it("recovery never trusts a leftover journal as finished: put back, save with proof, then delete it (#7467)", () => {
    const rj = sub("RecoverJournal");
    inOrder(rj, ["ParseList(Mid$(jText, p + 1))", "StrComp(wb.FullName, fullName, vbTextCompare)", "changes = Rollback(", "If Not SaveProven(wb, why) Then", "Exit Sub", "Kill jPath"]);
    expect(rj).not.toMatch(/If wb\.Saved Then/);
    const unproven = rj.slice(rj.indexOf("If Not SaveProven"), rj.indexOf("Exit Sub", rj.indexOf("If Not SaveProven")));
    expect(unproven).not.toContain("Kill");
  });

  it("the checks: HasFormula and exact Value2 for written cells, .Value for anchors, MergeCells, the exact sheet name, the END count", () => {
    const cm = fn("CellMatches");
    inOrder(cm, ["If written Then", "If c.HasFormula Then Exit Function", "v = c.Value2", "v = c.Value"]);
    expect(cm).toContain("StrComp(v, raw, vbBinaryCompare) = 0");
    expect(cm).toContain(`Format$(v, "yyyy-mm-dd") = raw`);
    expect(fn("Preflight")).toContain("c.MergeArea.Cells(1, 1).Address <> c.Address");
    expect(fn("SheetCell")).toContain("StrComp(ws.Name, gSheet(i), vbBinaryCompare) <> 0");
    expect(fn("ParseList")).toContain(`lines(last) <> "END" & vbTab & CStr(cnt) Or last <> cnt + 1`);
    expect(fn("ParseList")).toContain(`gExportId Like "*[!A-Za-z0-9_-]*"`);
    inOrder(fn("SaveProven"), ["ReadSaveTime(wb, t0)", "wb.Save", "ElseIf Not wb.Saved Then", "ElseIf Not ReadSaveTime(wb, t1) Then", "ElseIf t1 <= t0 Then", "SaveProven = True"]);
    expect(fn("ReadSaveTime")).toContain(`BuiltinDocumentProperties("Last Save Time")`);
    expect(sub("StampSet")).toContain(`Type:=4`);
  });

  it("the key goes only in the Authorization header; the confirm sends only the export id", () => {
    for (const line of m.split("\r\n")) {
      if (/\bkey\b/.test(line) && /http\./.test(line)) expect(line).toContain(`"Authorization", "Bearer " & key`);
    }
    // Card #1041: on a Mac the key goes only into curl's Authorization header line.
    for (const line of m.split("\r\n")) {
      if (/\bkey\b/.test(line) && /CfgQ\(/.test(line)) expect(line).toContain(`CfgQ("Authorization: Bearer " & key)`);
    }
    expect(sub("ConfirmGet")).toContain(`HttpCall("POST", addr & "/api/connector/confirm", key, "application/json", "application/json", "", "", "{""exportId"":""" & gExportId & """}", 60, status, body, errText)`);
  });

  it("the macro's unescape matches the server's escape (a VBA port, run on adversarial names)", async () => {
    const { encodeList, parseList } = await import("../connector-writes");
    // A JS port of the VBA Unesc, line for line.
    const unesc = (s: string) => {
      if (!s.includes("\\")) return s;
      let out = "";
      for (let i = 0; i < s.length; i++) {
        let c = s[i];
        if (c === "\\" && i < s.length - 1) { i++; c = s[i]; c = c === "t" ? "\t" : c === "n" ? "\n" : c === "r" ? "\r" : c; }
        out += c;
      }
      return out;
    };
    expect(fn("Unesc")).toContain(`If c = "\\" And i < Len(s) Then`);
    const names = ["Jan\t2027", "a\\b", "x\ny\rz", "Équipe 'été'", `"quoted"`, "trail\\", "\\t literal"];
    const text = encodeList({ exportId: "e1", sentSha256: "a".repeat(64), stamp: "v1:e1", fileName: names[3] }, names.map((n) => ({ t: "W" as const, sheet: n, ref: "B2", oldKind: "S" as const, oldRaw: n, newKind: "S" as const, newText: n })));
    const lines = text.slice(0, -1).split("\n");
    expect(lines.at(-1)).toBe(`END\t${names.length}`);
    lines.slice(1, -1).forEach((l, i) => {
      const f = l.split("\t").map(unesc);
      expect([f[1], f[4], f[6]]).toEqual([names[i], names[i], names[i]]);
    });
    expect(parseList(text)?.rows.map((r) => r.sheet)).toEqual(names);
  });
});

// Plan r3 + review #7467: the save rules, as a model of the macro's steps 6–12 (getRun). The invariant: the open
// workbook carries the new stamp after the run ONLY when a save of exactly that state was proven; the confirm is
// sent only then. A save handler's behavior is a parameter.
type SaveBehavior = "ok" | "throws" | "cancel" | "savedTrueNoSave" | "timeUnreadable" | "handlerChangesTarget";
type Book = { cells: Map<string, string>; stamp: string | null; saved: boolean; saveTime: number | null; disk: { cells: Map<string, string>; stamp: string | null } };
function save(b: Book, how: SaveBehavior, round: number): void {
  if (how === "throws") throw new Error("save failed");
  if (how === "cancel") return;
  if (how === "savedTrueNoSave") { b.saved = true; return; }
  if (how === "handlerChangesTarget") b.cells.set("C2", `handler-${round}`);
  b.disk = { cells: new Map(b.cells), stamp: b.stamp };
  b.saved = true;
  b.saveTime = how === "timeUnreadable" ? null : (b.saveTime ?? 0) + 1;
}
function saveProven(b: Book, how: SaveBehavior, round: number): boolean {
  const t0 = b.saveTime;
  if (t0 === null) return false;
  try { save(b, how, round); } catch { return false; }
  return b.saved && b.saveTime !== null && b.saveTime > t0;
}
function getRun(b: Book, writes: [string, string, string][], stamp: string, howBoth: SaveBehavior | [SaveBehavior, SaveBehavior]): { confirmed: boolean; journal: boolean } {
  const [how, how2] = Array.isArray(howBoth) ? howBoth : [howBoth, howBoth];
  const before = b.stamp;
  let journal = true; // written and closed before the first write
  for (const [ref, , nv] of writes) { b.cells.set(ref, nv); b.saved = false; }
  b.stamp = stamp;
  const revalidate = () => writes.every(([ref, , nv]) => b.cells.get(ref) === nv) && b.stamp === stamp;
  if (!revalidate()) throw new Error("model: the writes did not hold");
  let ok = saveProven(b, how, 1) && revalidate();
  if (ok) { journal = false; return { confirmed: true, journal }; }
  // PutBack: stamp first (if ours), then each cell holding its new value; then save again with proof.
  if (b.stamp === stamp) b.stamp = before;
  for (const [ref, old, nv] of writes) if (b.cells.get(ref) === nv) b.cells.set(ref, old);
  b.saved = false;
  ok = saveProven(b, how2, 2);
  if (ok) journal = false;
  return { confirmed: false, journal };
}
/** RecoverJournal: put back what still holds the new values (and our stamp), then save with proof; the journal goes
 *  only after that proof. `trustSaved` is the rule review #7470 removed (skip the save when nothing changed and
 *  Excel says Saved), kept here only to show the test fails under it. */
function recover(b: Book, writes: [string, string, string][], stamp: string, before: string | null, how: SaveBehavior, trustSaved = false): { journal: boolean } {
  let changes = 0;
  if (b.stamp === stamp) { b.stamp = before; changes++; }
  for (const [ref, old, nv] of writes) if (b.cells.get(ref) === nv) { b.cells.set(ref, old); changes++; }
  if (changes > 0) b.saved = false;
  if (trustSaved && changes === 0 && b.saved) return { journal: false };
  return { journal: !saveProven(b, how, 3) };
}

describe("card #1029 S3: the save model (plan r3, review #7467)", () => {
  const fresh = (): Book => ({ cells: new Map([["C2", "E"], ["A2", "2027-01-04"]]), stamp: null, saved: true, saveTime: 100, disk: { cells: new Map([["C2", "E"], ["A2", "2027-01-04"]]), stamp: null } });
  const W: [string, string, string][] = [["C2", "E", "D"]];
  const cases: { how: SaveBehavior; confirmed: boolean; journal: boolean }[] = [
    { how: "ok", confirmed: true, journal: false },
    { how: "throws", confirmed: false, journal: true },
    { how: "cancel", confirmed: false, journal: true },
    { how: "savedTrueNoSave", confirmed: false, journal: true },
    { how: "timeUnreadable", confirmed: false, journal: true },
    { how: "handlerChangesTarget", confirmed: false, journal: false },
  ];
  for (const c of cases) {
    it(`save "${c.how}": the stamp stays only after a proven, re-checked save; confirm only then`, () => {
      const b = fresh();
      const r = getRun(b, W, "v1:e1", c.how);
      expect(r).toEqual({ confirmed: c.confirmed, journal: c.journal });
      expect(b.stamp === "v1:e1").toBe(c.confirmed);
      if (!c.confirmed) {
        // Never a stamp in memory, and the disk is consistent: its stamp only with every write.
        expect(b.stamp).toBeNull();
        if (b.disk.stamp) expect(b.disk.cells.get("C2")).toBe("D");
      }
      if (c.how === "handlerChangesTarget") {
        // Saved again after the put-back: the disk holds no stamp.
        expect(b.disk.stamp).toBeNull();
      }
    });
  }
  it("review #7470: a saved stamp whose re-check failed, then a put-back save a handler faked: recovery saves anyway, and the disk loses the stamp", () => {
    const run = (trustSaved: boolean) => {
      const b = fresh();
      // Round 1: the save wrote the writes and the stamp, but a handler rewrote the target (the re-check fails).
      // Round 2 (the put-back): the handler only set Saved=True. Memory holds nothing to put back.
      expect(getRun(b, W, "v1:e1", ["handlerChangesTarget", "savedTrueNoSave"])).toEqual({ confirmed: false, journal: true });
      expect(b.disk.stamp).toBe("v1:e1");
      expect(b.stamp).toBeNull();
      expect(b.saved).toBe(true);
      // The handler is gone now; the person runs the Get again, which starts with the journal.
      return { b, r: recover(b, W, "v1:e1", null, "ok", trustSaved) };
    };
    const { b, r } = run(false);
    expect(r).toEqual({ journal: false });
    expect(b.disk).toEqual({ cells: new Map([["C2", "handler-1"], ["A2", "2027-01-04"]]), stamp: null });
    // The old rule deletes the journal with the stamp still on disk: the case this test exists for.
    const old = run(true);
    expect(old.r).toEqual({ journal: false });
    expect(old.b.disk.stamp).toBe("v1:e1");
  });
  it("recovery whose proven save fails keeps the journal", () => {
    const b = fresh();
    getRun(b, W, "v1:e1", ["handlerChangesTarget", "savedTrueNoSave"]);
    expect(recover(b, W, "v1:e1", null, "savedTrueNoSave")).toEqual({ journal: true });
  });
  it("a save that happened but could not be proven (time unreadable): the disk holds writes AND stamp, memory neither; the journal stays", () => {
    const b = fresh();
    expect(getRun(b, W, "v1:e1", "timeUnreadable")).toEqual({ confirmed: false, journal: true });
    expect(b.disk).toEqual({ cells: new Map([["C2", "D"], ["A2", "2027-01-04"]]), stamp: "v1:e1" });
    expect(b.stamp).toBeNull();
    expect(b.cells.get("C2")).toBe("E");
  });
});
