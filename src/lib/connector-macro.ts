/**
 * Card #1029 S1: the Excel macro a person downloads from the Spreadsheet connector dialog. Built in the
 * browser from the address of the schedule page they are on (origin + basePath + /<company>/<schedule>),
 * so no host is written in YoSched's source and the macro reaches the schedule it was downloaded from.
 *
 * Windows desktop Excel (WinHttp). YoSchedSetup asks for the address and the person's connector key and
 * keeps them for their Windows user (SaveSetting: the registry under HKCU), never in a workbook; the
 * macro file itself holds no key. YoSchedTestConnection calls GET <address>/api/connector/ping.
 */

export const MACRO_FILE_NAME = "YoSchedConnector.bas";

/** The schedule's address for the macro: http(s), printable ASCII only (VBA reads a .bas file in the
 *  system code page), no trailing slash. Null when the address can't be written safely. */
export function macroAddress(origin: string, path: string): string | null {
  const a = `${origin}${path}`.replace(/\/+$/, "");
  if (!/^https?:\/\/[^\s/]+(\/[^\s]*)?$/.test(a)) return null;
  if (!/^[\x21-\x7e]+$/.test(a)) return null;
  return a;
}

/** A VBA string literal's inside: a quote is doubled. */
const vbaText = (s: string) => s.replace(/"/g, '""');

export function connectorMacro(address: string): string {
  if (macroAddress(address, "") !== address) throw new Error("The schedule's address can't be written into the macro.");
  const A = vbaText(address);
  const lines = [
    `Attribute VB_Name = "YoSchedConnector"`,
    `' YoSched spreadsheet connector (Windows desktop Excel).`,
    `' Made by YoSched for the schedule at: ${address}`,
    `'`,
    `' 1. Run YoSchedSetup once: it asks for the schedule's address and your connector key and keeps them`,
    `'    for your Windows user (never in a workbook).`,
    `' 2. Run YoSchedTestConnection: it says which schedule and person the key reaches.`,
    `' A key is made in YoSched (Import/Export > Spreadsheet connector) and is shown only once.`,
    `Option Explicit`,
    ``,
    `Private Const APP_NAME As String = "YoSched"`,
    `Private Const SECTION_NAME As String = "Connector"`,
    `Private Const DEFAULT_ADDRESS As String = "${A}"`,
    `Private Const TITLE As String = "YoSched connector"`,
    ``,
    `Public Sub YoSchedSetup()`,
    `    Dim addr As String, key As String`,
    `    addr = Trim$(InputBox("The schedule's address in YoSched:", TITLE, GetSetting(APP_NAME, SECTION_NAME, "Address", DEFAULT_ADDRESS)))`,
    `    If Len(addr) = 0 Then Exit Sub`,
    `    Do While Right$(addr, 1) = "/"`,
    `        addr = Left$(addr, Len(addr) - 1)`,
    `    Loop`,
    `    If LCase$(Left$(addr, 8)) <> "https://" And LCase$(Left$(addr, 7)) <> "http://" Then`,
    `        MsgBox "The address starts with https:// (copy it from the schedule page in YoSched).", vbExclamation, TITLE`,
    `        Exit Sub`,
    `    End If`,
    `    key = Trim$(InputBox("Paste your connector key (it starts with ysk_):", TITLE))`,
    `    If Len(key) = 0 Then Exit Sub`,
    `    If Left$(key, 4) <> "ysk_" Then`,
    `        MsgBox "That is not a connector key. Make one in YoSched: Import/Export > Spreadsheet connector.", vbExclamation, TITLE`,
    `        Exit Sub`,
    `    End If`,
    `    SaveSetting APP_NAME, SECTION_NAME, "Address", addr`,
    `    SaveSetting APP_NAME, SECTION_NAME, "Key", key`,
    `    MsgBox "Saved for your Windows user. Now run YoSchedTestConnection.", vbInformation, TITLE`,
    `End Sub`,
    ``,
    `Public Sub YoSchedTestConnection()`,
    `    Dim addr As String, key As String, http As Object, body As String`,
    `    addr = GetSetting(APP_NAME, SECTION_NAME, "Address", "")`,
    `    key = GetSetting(APP_NAME, SECTION_NAME, "Key", "")`,
    `    If Len(addr) = 0 Or Len(key) = 0 Then`,
    `        MsgBox "Run YoSchedSetup first.", vbExclamation, TITLE`,
    `        Exit Sub`,
    `    End If`,
    `    On Error GoTo Failed`,
    `    Set http = CreateObject("WinHttp.WinHttpRequest.5.1")`,
    `    http.Open "GET", addr & "/api/connector/ping", False`,
    `    http.Option(6) = False ' a redirect (such as to the sign-in page) is shown, never followed`,
    `    http.SetRequestHeader "Authorization", "Bearer " & key`,
    `    http.SetRequestHeader "Accept", "application/json"`,
    `    http.Send`,
    `    body = http.ResponseText`,
    `    If http.Status = 200 Then`,
    `        MsgBox "Connected to " & JsonText(body, "schedule") & " as " & JsonText(body, "person") & "." & vbCrLf & _`,
    `            "Key: " & JsonText(body, "keyName") & ", works until " & Left$(JsonText(body, "keyExpires"), 10) & ".", vbInformation, TITLE`,
    `    ElseIf http.Status >= 300 And http.Status < 400 Then`,
    `        MsgBox "YoSched did not take the call (it answered " & http.Status & "). Download the macro again from the schedule page.", vbExclamation, TITLE`,
    `    Else`,
    `        MsgBox "YoSched answered " & http.Status & ": " & JsonText(body, "error"), vbExclamation, TITLE`,
    `    End If`,
    `    Exit Sub`,
    `Failed:`,
    `    MsgBox "Could not reach YoSched: " & Err.Description, vbExclamation, TITLE`,
    `End Sub`,
    ``,
    `' The text of "name" in YoSched's flat JSON answer.`,
    `Private Function JsonText(ByVal json As String, ByVal name As String) As String`,
    `    Dim p As Long, i As Long, c As String, out As String`,
    `    p = InStr(1, json, Chr$(34) & name & Chr$(34) & ":" & Chr$(34), vbBinaryCompare)`,
    `    If p = 0 Then Exit Function`,
    `    i = p + Len(name) + 4`,
    `    Do While i <= Len(json)`,
    `        c = Mid$(json, i, 1)`,
    `        If c = "\\" Then`,
    `            i = i + 1`,
    `            c = Mid$(json, i, 1)`,
    `            Select Case c`,
    `                Case "n": out = out & vbLf`,
    `                Case "t": out = out & vbTab`,
    `                Case "u": out = out & ChrW$(CLng("&H" & Mid$(json, i + 1, 4))): i = i + 4`,
    `                Case Else: out = out & c`,
    `            End Select`,
    `        ElseIf c = Chr$(34) Then`,
    `            Exit Do`,
    `        Else`,
    `            out = out & c`,
    `        End If`,
    `        i = i + 1`,
    `    Loop`,
    `    JsonText = out`,
    `End Function`,
    ``,
  ];
  return lines.join("\r\n");
}
