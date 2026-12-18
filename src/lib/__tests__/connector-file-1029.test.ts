import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { sentFileName, NAME_MAX_CHARS } from "../connector-file";
import { loadSentFile, parseSentMeta, sentWhen, XLSX_TYPE, type SentMeta } from "../sent-file-client";
import { MERGE_SETTINGS_DEFAULTS, mergeSettingsFromRow, parseMergeSettings } from "../merge-settings";
import { EXCLUDED_TABLES } from "../backup/tables";
import { connectorMacro } from "../connector-macro";

// Card #1029 S2 ("Send to YoSched"), the parts with no database: the stored name, the dialog's checks on the
// bytes it is given, the setting, the backup exclusion, the rollback script and the macro text.

const ROOT = path.resolve(__dirname, "../../..");
const src = (p: string) => readFileSync(path.join(ROOT, p), "utf8");
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

describe("card #1029 S2: the stored name of a sent workbook", () => {
  it("the macro's percent-encoded UTF-8 name, as .xlsx whatever the workbook was", () => {
    expect(sentFileName(encodeURIComponent("Rota 2027.xlsm"))).toBe("Rota 2027.xlsx");
    expect(sentFileName(encodeURIComponent("Équipe été.xlsb"))).toBe("Équipe été.xlsx");
    expect(sentFileName("Book1")).toBe("Book1.xlsx");
    expect(sentFileName("plain.xls")).toBe("plain.xlsx");
  });
  it("no name, a bad encoding, or nothing left → workbook.xlsx", () => {
    for (const raw of [null, "", "%E0%A4%A", "%zz", "...", "  ", encodeURIComponent('<>:"|?*'), encodeURIComponent("C:\\dir\\")]) {
      expect(sentFileName(raw), String(raw)).toBe("workbook.xlsx");
    }
  });
  it("only the last path part; control, direction and reserved characters removed; leading dots gone", () => {
    expect(sentFileName(encodeURIComponent("C:\\Users\\x\\Docs\\Roster.xlsx"))).toBe("Roster.xlsx");
    expect(sentFileName(encodeURIComponent("../../etc/passwd"))).toBe("passwd.xlsx");
    expect(sentFileName(encodeURIComponent("a\r\nb\u0000c\u202Ed:e*f?.xlsx"))).toBe("abcdef.xlsx");
    expect(sentFileName(encodeURIComponent("..hidden.xlsx"))).toBe("hidden.xlsx");
  });
  it("at most 120 characters before the extension (counted as characters, not UTF-16 units)", () => {
    const long = "é".repeat(300);
    const n = sentFileName(encodeURIComponent(long + ".xlsx"));
    expect([...n.replace(/\.xlsx$/, "")].length).toBe(NAME_MAX_CHARS);
    expect(sentFileName(encodeURIComponent("😀".repeat(200)))).toBe("😀".repeat(NAME_MAX_CHARS) + ".xlsx");
  });
});

describe("card #1029 S2: the dialog takes only the bytes the line showed", () => {
  const bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5]);
  const shown: SentMeta = { name: "Rota.xlsx", size: bytes.length, sha256: sha(bytes), sentAt: "2026-12-17T06:00:00.000Z", expiresAt: "2026-12-18T06:00:00.000Z" };
  const reply = (b: Uint8Array, h: Record<string, string>, status = 200) => new Response(b as Uint8Array<ArrayBuffer>, { status, headers: h });

  it("bytes matching the header AND the shown line → a File named as sent, typed xlsx", async () => {
    const got = await loadSentFile(reply(bytes, { "x-yosched-sha256": sha(bytes), "x-yosched-file-name": encodeURIComponent("Équipe.xlsx") }), shown);
    expect(got.kind).toBe("file");
    if (got.kind !== "file") return;
    expect(got.file.name).toBe("Équipe.xlsx");
    expect(got.file.type).toBe(XLSX_TYPE);
    expect(new Uint8Array(await got.file.arrayBuffer())).toEqual(bytes);
  });
  it("a newer workbook than the line showed → changed, nothing picked", async () => {
    const newer = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 9, 9]);
    expect(await loadSentFile(reply(newer, { "x-yosched-sha256": sha(newer) }), shown)).toEqual({ kind: "changed" });
  });
  it("bytes that don't match the server's own header (or no header) → an error, the line kept", async () => {
    expect(await loadSentFile(reply(bytes, { "x-yosched-sha256": "0".repeat(64) }), shown)).toMatchObject({ kind: "error", gone: false });
    expect(await loadSentFile(reply(bytes, {}), shown)).toMatchObject({ kind: "error", gone: false });
  });
  it("404 (expired) and 403 → the server's text, the line goes; 500 → kept", async () => {
    const j = (status: number) => new Response(JSON.stringify({ error: "Nothing sent" }), { status, headers: { "content-type": "application/json" } });
    expect(await loadSentFile(j(404), shown)).toEqual({ kind: "error", message: "Nothing sent", gone: true });
    expect(await loadSentFile(j(403), shown)).toMatchObject({ gone: true });
    expect(await loadSentFile(j(500), shown)).toMatchObject({ gone: false });
  });
  it("a bad name header keeps the shown name", async () => {
    const got = await loadSentFile(reply(bytes, { "x-yosched-sha256": sha(bytes), "x-yosched-file-name": "%zz" }), shown);
    expect(got.kind === "file" && got.file.name).toBe("Rota.xlsx");
  });
  it("the meta reply: only a whole, well-formed answer draws the line", () => {
    expect(parseSentMeta(true, { name: "a.xlsx", size: 3, sha256: "a".repeat(64), sentAt: "x", expiresAt: "y" })).toMatchObject({ name: "a.xlsx" });
    expect(parseSentMeta(true, { none: true })).toBeNull();
    expect(parseSentMeta(false, { name: "a.xlsx", size: 3, sha256: "a".repeat(64), sentAt: "x", expiresAt: "y" })).toBeNull();
    expect(parseSentMeta(true, { name: "a.xlsx", size: 3, sha256: "nothex", sentAt: "x", expiresAt: "y" })).toBeNull();
    expect(parseSentMeta(true, null)).toBeNull();
  });
  it("when it was sent: 24-hour, in the app's zone", () => {
    expect(sentWhen("2026-12-17T14:05:00.000Z", "UTC")).toBe("Dec 17, 14:05 UTC");
    expect(sentWhen("garbage", "UTC")).toBe("");
  });
});

describe("card #1029 S2: the setting", () => {
  it("24 hours by default; 1 to 168; an unreadable stored value falls back", () => {
    expect(MERGE_SETTINGS_DEFAULTS.connectorFileHours).toBe(24);
    expect(mergeSettingsFromRow({ connectorFileHours: 999 }).connectorFileHours).toBe(24);
    const full = { ...MERGE_SETTINGS_DEFAULTS, connectorFileHours: 72 };
    expect(parseMergeSettings(full)).toMatchObject({ ok: true, value: { connectorFileHours: 72 } });
    for (const h of [0, 169, 2.5, "24"]) expect(parseMergeSettings({ ...full, connectorFileHours: h }), String(h)).toMatchObject({ ok: false });
  });
  it("a save from an older Settings tab (no connectorFileHours) is refused, never reset to the default", () => {
    const { connectorFileHours: _, ...old } = { ...MERGE_SETTINGS_DEFAULTS, connectorFileHours: 72 };
    const r = parseMergeSettings(old);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/missing \(connectorFileHours\)/);
  });
});

describe("card #1029 S2: backups and rollback", () => {
  it("sent workbooks never travel in a backup", () => {
    expect(EXCLUDED_TABLES).toContain("connector_files");
  });
  it("the rollback script empties connector_files too", () => {
    // S3 adds its tables in front; files must still be emptied before the keys they reference.
    expect(src("scripts/connector-rollback.sql")).toMatch(/ARRAY\[(?:'[a-z_]+', )*'connector_files', 'connector_keys'\]/);
  });
});

describe("card #1029 S2: the macro's Send to YoSched", () => {
  const m = connectorMacro("https://devbox-1.example/yosched/acme/icu", "windows");
  // Card #1041: YoSchedSendWorkbook's body is RunSend; the call itself is HttpCall (WinHttpCall on Windows, CurlCall on a Mac).
  const part = (head: string) => m.slice(m.indexOf(head), m.indexOf("\r\nEnd ", m.indexOf(head)));
  const send = part("Private Sub RunSend(");
  const win = part("Private Function WinHttpCall(");
  const curl = part("Private Function CurlCall(");
  it("posts the copy to <address>/api/connector/file with the key in the Authorization header only", () => {
    expect(send).toContain(`If Not HttpCall("POST", addr & "/api/connector/file", key, "application/json", "${XLSX_TYPE}", UrlEncodeUtf8(wb.Name), tmpXlsx, "", 120, status, body, errText) Then`);
    expect(send).not.toMatch(/\/api\/connector\/file\?|key=/);
    expect(win).toContain('http.SetRequestHeader "Authorization", "Bearer " & key');
    expect(win).toContain('http.SetRequestHeader "X-YoSched-File-Name", fileName');
    expect(win).toContain('http.SetRequestHeader "Content-Type", contentType');
    expect(win).toContain("http.Option(6) = False");
    expect(curl).toContain('CfgQ("Authorization: Bearer " & key)');
  });
  it("sets its timeouts before Open, as WinHttp documents (review #7370)", () => {
    const t = win.indexOf("http.SetTimeouts");
    expect(t).toBeGreaterThan(-1);
    expect(t).toBeLessThan(win.indexOf("http.Open method, url, False"));
  });
  it("refuses a password to open and Excel 4.0 macro sheets BEFORE any copy (review #7364)", () => {
    const at = (s: string) => { const i = send.indexOf(s); expect(i, s).toBeGreaterThan(-1); return i; };
    const copy = at("wb.SaveCopyAs tmpCopy");
    expect(at("If wb.HasPassword Then")).toBeLessThan(copy);
    expect(at("wb.Excel4MacroSheets.Count + wb.Excel4IntlMacroSheets.Count > 0")).toBeLessThan(copy);
  });
  it("the copy is opened with macros and events off and saved as a plain .xlsx; the person's workbook is never saved or closed", () => {
    expect(send).toMatch(/Application\.AutomationSecurity = 3[\s\S]*Application\.EnableEvents = False[\s\S]*Workbooks\.Open\(Filename:=tmpCopy/);
    expect(send).toContain("copyWb.SaveAs Filename:=tmpXlsx, FileFormat:=51");
    expect(send).not.toMatch(/\bwb\.(Save|SaveAs|Close)\b/);
    expect(send).toContain('stamp = tmp & Sep() & "YoSched-"'); // card #1041: the platform's own separator
    expect(m).toContain('JournalFolder = h & "\\YoSched"'); // a real backslash in the Windows journal path (a template literal drops a lone one)
  });
  it("one cleanup path, reached on success and on error, restores Excel's settings and deletes both temp files", () => {
    const cleanup = send.slice(send.indexOf("Cleanup:"));
    expect(cleanup).toContain("Application.AutomationSecurity = oldSec");
    expect(cleanup).toContain("Application.EnableEvents = oldEvents");
    expect(cleanup).toContain("Application.DisplayAlerts = oldAlerts");
    expect(cleanup).toContain("KillIf tmpCopy");
    expect(cleanup).toContain("KillIf tmpXlsx");
    expect(cleanup).toContain("copyWb.Close SaveChanges:=False");
    expect(send).toMatch(/Failed:\s*\r\n\s*errText = [^\r]*\r\n\s*Resume Cleanup/);
    // No early Exit Sub between the first change to Excel's settings and the cleanup.
    const middle = send.slice(send.indexOf("On Error GoTo Failed"), send.indexOf("Cleanup:"));
    expect(middle).not.toContain("Exit Sub");
  });
  it("no host is written in the macro's source", () => {
    expect(src("src/lib/connector-macro.ts")).not.toMatch(/https?:\/\/[a-z0-9]/i);
  });
});
