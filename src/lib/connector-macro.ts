/**
 * Card #1029 S1: the Excel macro a person downloads from the Spreadsheet connector dialog. Built in the
 * browser from the address of the schedule page they are on (origin + basePath + /<company>/<schedule>),
 * so no host is written in YoSched's source and the macro reaches the schedule it was downloaded from.
 *
 * Card #1041 (PLAN #7529, APPROVED #7530): one module for desktop Excel on Windows AND Mac; `#If Mac Then` only where
 * the platforms differ. Every call to YoSched goes through HttpCall: Windows keeps WinHttp exactly as S1–S3 shipped it;
 * a Mac runs its own /usr/bin/curl through popen()/pclose() (libSystem, card #1090), with a config file in Excel's sandbox temp folder (the key is
 * never on the command line, and the file is deleted on every path). UTF-8 is plain VBA (no ADODB), the journal is
 * found without a wildcard Dir, and paths use Application.PathSeparator. Setup is one prompt (the key): it tests the
 * connection, puts a YoSched sheet with buttons in the macro's own workbook and offers to save it as .xlsm. Send and
 * Get act on the chosen schedule workbook when the active one is the connector's own (TargetWorkbook). Four public
 * macros, each behind one busy flag (gBusy) that every exit clears, and YoSchedForget (delta 1, review #7532).
 *
 * YoSchedSetup keeps the address and the key for the person on this computer (SaveSetting: the registry under HKCU on
 * Windows, Excel's preferences on a Mac), never in a workbook; the macro file itself holds no key.
 * YoSchedTestConnection calls GET <address>/api/connector/ping.
 *
 * Card #1029 S2: YoSchedSendWorkbook sends a copy of the chosen workbook to POST <address>/api/connector/file
 * for the person's Merge with a file dialog. It never saves or closes their workbook: SaveCopyAs writes a temp
 * copy, which is opened hidden with macros and events OFF and saved as a plain .xlsx (FileFormat 51, so no
 * macros travel). A workbook with a password to open, or with Excel 4.0 macro sheets (which macro security
 * does not switch off — review #7364), is refused before any copy. One cleanup path, on success and on
 * error, restores Excel's settings and deletes both temp files. The key goes only in the Authorization header.
 *
 * Card #1029 S3: after a 200, Send records (SaveSetting) the sent copy's sha256, the workbook's FullName and the time.
 * YoSchedGetFromYoSched writes the cells YoSched prepared (GET <address>/api/connector/writes, a key with the Get
 * scope) into THAT workbook, sets its YoSchedExport stamp, saves it with proof, and only then marks the export as
 * saved (POST /api/connector/confirm). The order and the rules are the approved plan's (_scratch/1029-plan-s3.md,
 * r2, r3, review #7467):
 *   a journal (UTF-8, %LOCALAPPDATA%\YoSched; on a Mac ~/Library/Application Support/YoSched in Excel's container)
 *   is written and closed before the first cell write; every write, then the stamp, then a re-check of the writes,
 *   the anchors and the stamp; Save, proven by Saved = True AND a later "Last Save Time"; a re-check after the save;
 *   the journal deleted; the confirm.
 *   INVARIANT: when the macro returns, the open workbook carries the new stamp ONLY if a save of exactly that state
 *   was proven. Any failure after the first write puts the cells and the stamp back in memory; after a Save attempt
 *   it then saves again with proof, and when that is not proven the journal stays and the person is warned.
 *   A leftover journal is always put back (never trusted as finished) and saved with proof before it is deleted.
 * TS models of the checks: connector-writes.ts (preflight, cellMatches) and the save model in the macro test.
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

/** Card #1042: the computer the macro file is made for. Only the header a person reads differs; the code is the same
 *  module either way (a file made on one computer still runs on the other). */
export type MacroPlatform = "windows" | "mac";

/** Card #1042 (owner, 2026-12-18): the header names only the person's own computer, and says plainly that this is code. */
const headerText = (platform: MacroPlatform) => platform === "mac"
  ? { excel: "desktop Excel for Mac", macros: "Tools > Macro > Macros" }
  : { excel: "desktop Excel on Windows", macros: "Alt+F8" };

/** The module's head: comments, Option Explicit, the Mac's one C declaration, the constants and the module state. */
const headVba = (address: string, platform: MacroPlatform) => String.raw`Attribute VB_Name = "YoSchedConnector"
' YoSched spreadsheet connector (${headerText(platform).excel}).
' Made by YoSched for the schedule at: ${address}
'
' What this is: a macro, which is code that runs in Excel on this computer. It sends your schedule workbook to
' YoSched over the internet and, with Get, writes YoSched's cells into that workbook. If your workplace has rules
' about macros or running code, check with IT before you use it. You don't need it: Import and Export in YoSched
' do the same by hand, without a macro.
'
' Set up once: run YoSchedSetup (${headerText(platform).macros}) and paste your connector key.
' It tests the connection and adds a sheet named YoSched with buttons to this workbook:
'   Test connection  says which schedule and person the key reaches.
'   Send to YoSched  sends a copy of your schedule workbook (as .xlsx, without macros); open Import in YoSched and
'                    choose Use it. Your workbook is not saved or closed.
'   Get from YoSched after "Prepare for Get" in YoSched's Export: writes YoSched's cells into the workbook you sent,
'                    saves it, and marks it as saved in YoSched (a key with Get is needed).
' A key is made in YoSched (Import/Export > Connect) and is shown only once. YoSchedForget deletes this computer's
' copy of the address and the key (from the Macros list; the key still works in YoSched until it is revoked there).
Option Explicit

#If Mac Then
' Card #1041: on a Mac, calls to YoSched go through the Mac's own curl.
' Card #1090: started with popen() and waited for with pclose(), from libSystem.B.dylib (the name macOS 11 and later
' still answer to; /usr/lib/libc.dylib is gone). Never system(): Office for Mac refuses it unless an IT setting allows it.
Private Declare PtrSafe Function yos_popen Lib "/usr/lib/libSystem.B.dylib" Alias "popen" (ByVal command As String, ByVal mode As String) As LongPtr
Private Declare PtrSafe Function yos_pclose Lib "/usr/lib/libSystem.B.dylib" Alias "pclose" (ByVal file As LongPtr) As Long
#Else
#End If

Private Const APP_NAME As String = "YoSched"
Private Const SECTION_NAME As String = "Connector"
Private Const DEFAULT_ADDRESS As String = "${vbaText(address)}"
Private Const TITLE As String = "YoSched connector"
Private Const BUTTON_SHEET As String = "YoSched"
Private Const BUSY_TEXT As String = "The YoSched connector is still busy with the last button. Wait for its message, then try again."

' Review #7530: one connector macro at a time (a second click must not start while Get holds the list below).
Private gBusy As Boolean

' Card #1029 S3: the list of cells YoSched prepared for Get (filled by ParseList).
Private gN As Long, gWrites As Long
Private gExportId As String, gSha As String, gStamp As String, gFile As String
Private gT() As String, gSheet() As String, gRef() As String, gOK() As String, gOR() As String, gNK() As String, gNT() As String
`;

/** The five public macros (each: the busy guard, then its Run…) and Setup, Forget, Test and Send. */
const MAIN_VBA = String.raw`Public Sub YoSchedSetup()
    If gBusy Then
        MsgBox BUSY_TEXT, vbExclamation, TITLE
        Exit Sub
    End If
    gBusy = True
    On Error GoTo Stray
    RunSetup
    gBusy = False
    Exit Sub
Stray:
    gBusy = False
    MsgBox "The YoSched connector stopped: " & Err.Description, vbExclamation, TITLE
End Sub

Public Sub YoSchedTestConnection()
    If gBusy Then
        MsgBox BUSY_TEXT, vbExclamation, TITLE
        Exit Sub
    End If
    gBusy = True
    On Error GoTo Stray
    RunTest
    gBusy = False
    Exit Sub
Stray:
    gBusy = False
    MsgBox "The YoSched connector stopped: " & Err.Description, vbExclamation, TITLE
End Sub

Public Sub YoSchedSendWorkbook()
    If gBusy Then
        MsgBox BUSY_TEXT, vbExclamation, TITLE
        Exit Sub
    End If
    gBusy = True
    On Error GoTo Stray
    RunSend
    gBusy = False
    Exit Sub
Stray:
    gBusy = False
    MsgBox "The YoSched connector stopped: " & Err.Description, vbExclamation, TITLE
End Sub

Public Sub YoSchedGetFromYoSched()
    If gBusy Then
        MsgBox BUSY_TEXT, vbExclamation, TITLE
        Exit Sub
    End If
    gBusy = True
    On Error GoTo Stray
    RunGet
    gBusy = False
    Exit Sub
Stray:
    gBusy = False
    MsgBox "The YoSched connector stopped: " & Err.Description, vbExclamation, TITLE
End Sub

Public Sub YoSchedForget()
    If gBusy Then
        MsgBox BUSY_TEXT, vbExclamation, TITLE
        Exit Sub
    End If
    gBusy = True
    On Error GoTo Stray
    RunForget
    gBusy = False
    Exit Sub
Stray:
    gBusy = False
    MsgBox "The YoSched connector stopped: " & Err.Description, vbExclamation, TITLE
End Sub

' Card #1041 delta 1 (review #7532): deletes this computer's connector settings (the address, the key, the last Send).
' Not while a Get is unfinished, and not when it can't be known: putting a Get back needs the key.
Private Sub RunForget()
    If Len(JournalFolder()) = 0 Then
        MsgBox "Excel did not say where the record of a Get is kept, so nothing was forgotten.", vbExclamation, TITLE
        Exit Sub
    End If
    If Len(FirstJournal()) > 0 Then
        MsgBox "An earlier Get from YoSched did not finish. Run YoSchedGetFromYoSched to put it back first; nothing was forgotten.", vbExclamation, TITLE
        Exit Sub
    End If
    If MsgBox("Forget the YoSched address and key on this computer?", vbQuestion + vbYesNo + vbDefaultButton2, TITLE) <> vbYes Then Exit Sub
    On Error Resume Next
    DeleteSetting APP_NAME, SECTION_NAME
    On Error GoTo 0
    MsgBox "Forgotten on this computer. The key itself still works until you revoke it in YoSched (Import/Export > Connect).", vbInformation, TITLE
End Sub

' Card #1041: one prompt (the key; the address is the schedule this macro was made for), then the connection test,
' then the button sheet and the offer to save this workbook as .xlsm.
Private Sub RunSetup()
    Dim addr As String, key As String, msg As String, note As String, ok As Boolean
    addr = DEFAULT_ADDRESS
    key = CleanKey(InputBox("Paste your connector key from YoSched (it starts with ysk_):", TITLE))
    If Len(key) = 0 Then Exit Sub
    If Left$(key, 4) <> "ysk_" Or Not PlainAscii(key) Then
        MsgBox "That is not a connector key. Make one in YoSched (Import/Export > Connect), click Copy, and paste it here.", vbExclamation, TITLE
        Exit Sub
    End If
    ' Delta 1 (review #7532): warned before the key first travels. A LAN install without https stays allowed.
    If LCase$(Left$(addr, 7)) = "http://" Then
        If MsgBox("This schedule's address starts with http://, so your key and your workbook travel unencrypted." & vbCrLf & _
            "Use the schedule's https address if it has one (get the macro again from that page). Continue anyway?", vbExclamation + vbYesNo + vbDefaultButton2, TITLE) <> vbYes Then Exit Sub
    End If
    SaveSetting APP_NAME, SECTION_NAME, "Address", addr
    SaveSetting APP_NAME, SECTION_NAME, "Key", key
    msg = PingText(addr, key, ok)
    If Not ok Then
        MsgBox msg & vbCrLf & vbCrLf & "Run YoSchedSetup again once this is fixed.", vbExclamation, TITLE
        Exit Sub
    End If
    note = AddButtons()
    MsgBox msg & vbCrLf & vbCrLf & note, vbInformation, TITLE
    OfferSave
End Sub

' A key as pasted: line breaks, tabs and spaces (a copy may carry them) taken out.
Private Function CleanKey(ByVal s As String) As String
    s = Replace(s, vbCr, "")
    s = Replace(s, vbLf, "")
    s = Replace(s, vbTab, "")
    s = Replace(s, " ", "")
    s = Replace(s, ChrW$(160), "")
    CleanKey = s
End Function

Private Sub RunTest()
    Dim addr As String, key As String, msg As String, ok As Boolean
    addr = GetSetting(APP_NAME, SECTION_NAME, "Address", "")
    key = GetSetting(APP_NAME, SECTION_NAME, "Key", "")
    If Len(addr) = 0 Or Len(key) = 0 Then
        MsgBox "Run YoSchedSetup first.", vbExclamation, TITLE
        Exit Sub
    End If
    msg = PingText(addr, key, ok)
    MsgBox msg, IIf(ok, vbInformation, vbExclamation), TITLE
End Sub

' The connection test's answer, in words; ok only on a 200.
Private Function PingText(ByVal addr As String, ByVal key As String, ByRef ok As Boolean) As String
    Dim status As Long, body As String, errText As String
    ok = False
    If Not HttpCall("GET", addr & "/api/connector/ping", key, "application/json", "", "", "", "", 60, status, body, errText) Then
        PingText = "Could not reach YoSched: " & errText
    ElseIf status = 200 Then
        ok = True
        PingText = "Connected to " & JsonText(body, "schedule") & " as " & JsonText(body, "person") & "." & vbCrLf & _
            "Key: " & JsonText(body, "keyName") & ", works until " & Left$(JsonText(body, "keyExpires"), 10) & "." & vbCrLf & _
            IIf(InStr(1, body, Chr$(34) & "get" & Chr$(34) & ":true", vbBinaryCompare) > 0, "It can send and Get.", "It can only send.")
    ElseIf status >= 300 And status < 400 Then
        PingText = "YoSched did not take the call (it answered " & status & "). Get the macro again from Import/Export > Connect."
    Else
        PingText = "YoSched answered " & status & ": " & JsonText(body, "error")
    End If
End Function

' Card #1041: a YoSched sheet with the four buttons, only in this macro's own workbook. A re-run replaces the buttons;
' a hidden workbook (a Personal Macro Workbook) gets none; a saved workbook that is not already the connector's asks
' first (it may be the schedule itself). Returns a line for Setup's message.
Private Function AddButtons() As String
    Dim ws As Worksheet, b As Object, i As Long, r As Long, macros As Variant, captions As Variant, notes As Variant
    If Not BookVisible(ThisWorkbook) Then
        AddButtons = "This macro is in a hidden workbook, so no buttons were added. Run the macros from " & MacrosPath() & "."
        Exit Function
    End If
    If Len(ThisWorkbook.Path) > 0 And Not IsConnectorBook(ThisWorkbook) Then
        If MsgBox("Add a sheet named YoSched with the connector's buttons to " & ThisWorkbook.Name & "?" & vbCrLf & _
            "Choose No if this is your schedule workbook.", vbQuestion + vbYesNo, TITLE) <> vbYes Then
            AddButtons = "No buttons were added. Run the macros from " & MacrosPath() & "."
            Exit Function
        End If
    End If
    On Error Resume Next
    Set ws = ThisWorkbook.Worksheets(BUTTON_SHEET)
    On Error GoTo Failed
    If ws Is Nothing Then
        Set ws = ThisWorkbook.Worksheets.Add(Before:=ThisWorkbook.Sheets(1))
        ws.Name = BUTTON_SHEET
    End If
    For i = ws.Buttons.Count To 1 Step -1
        ws.Buttons(i).Delete
    Next i
    macros = Array("YoSchedTestConnection", "YoSchedSendWorkbook", "YoSchedGetFromYoSched", "YoSchedSetup")
    captions = Array("Test connection", "Send to YoSched", "Get from YoSched", "Set up again")
    notes = Array("Says which schedule and person your key reaches.", _
        "Sends a copy of your schedule workbook to YoSched. Then open Import in YoSched and choose Use it.", _
        "After Prepare for Get in YoSched: writes its cells into the workbook you sent and saves it.", _
        "Paste a new key, for example when the old one stops working.")
    ws.Columns("B").ColumnWidth = 22
    ws.Range("B2").Value = "YoSched connector for " & DEFAULT_ADDRESS
    ws.Range("B2").Font.Bold = True
    ws.Range("B3").Value = "Keep your schedule workbook open, then click a button. To delete the key from this computer, run YoSchedForget from " & MacrosPath() & "."
    For i = 0 To 3
        r = 5 + i * 2
        Set b = ws.Buttons.Add(ws.Range("B" & r).Left, ws.Range("B" & r).Top, ws.Range("B" & r).Width, ws.Range("B" & r).Height * 1.5)
        b.Caption = captions(i)
        b.OnAction = macros(i)
        ws.Range("C" & r).Value = notes(i)
    Next i
    MarkConnectorBook
    AddButtons = "The YoSched sheet in " & ThisWorkbook.Name & " now has buttons for Test connection, Send and Get."
    Exit Function
Failed:
    AddButtons = "The buttons could not be added (" & Err.Description & "). Run the macros from " & MacrosPath() & "."
End Function

' A workbook that was never saved: offer to keep it as a macro-enabled workbook, so the connector is there next time.
Private Sub OfferSave()
    Dim f As Variant
    If Len(ThisWorkbook.Path) > 0 Then Exit Sub
#If Mac Then
    f = Application.GetSaveAsFilename(InitialFileName:="YoSched Connector.xlsm")
#Else
    f = Application.GetSaveAsFilename(InitialFileName:="YoSched Connector.xlsm", FileFilter:="Excel Macro-Enabled Workbook (*.xlsm), *.xlsm", Title:="Save the YoSched connector")
#End If
    If VarType(f) = vbBoolean Then
        MsgBox "Not saved yet. Before you close it: File > Save As, and choose ""Excel Macro-Enabled Workbook (.xlsm)"".", vbInformation, TITLE
        Exit Sub
    End If
    If LCase$(Right$(f, 5)) <> ".xlsm" Then f = f & ".xlsm"
    On Error GoTo Failed
    ThisWorkbook.SaveAs Filename:=f, FileFormat:=52
    MsgBox "Saved as " & ThisWorkbook.Name & ". Open it whenever you use the connector.", vbInformation, TITLE
    Exit Sub
Failed:
    MsgBox "Excel could not save it there (" & Err.Description & "). Save it yourself: File > Save As, and choose ""Excel Macro-Enabled Workbook (.xlsm)"".", vbExclamation, TITLE
End Sub

Private Function MacrosPath() As String
#If Mac Then
    MacrosPath = "Tools > Macro > Macros"
#Else
    MacrosPath = "Alt+F8"
#End If
End Function

Private Function BookVisible(ByVal wb As Workbook) As Boolean
    Dim w As Window
    For Each w In wb.Windows
        If w.Visible Then
            BookVisible = True
            Exit Function
        End If
    Next w
End Function

' The connector's own workbook carries this property (set with its buttons).
Private Function IsConnectorBook(ByVal wb As Workbook) As Boolean
    Dim p As Object
    On Error Resume Next
    Set p = wb.CustomDocumentProperties("YoSchedConnector")
    IsConnectorBook = Not p Is Nothing
End Function

Private Sub MarkConnectorBook()
    If IsConnectorBook(ThisWorkbook) Then Exit Sub
    ThisWorkbook.CustomDocumentProperties.Add Name:="YoSchedConnector", LinkToContent:=False, Type:=4, Value:="1" ' msoPropertyTypeString
End Sub

' Card #1041: the workbook Send and Get act on. The active one, unless it is the connector's own workbook (its
' buttons were clicked): then the one other visible workbook after a Yes, or the one picked from a numbered list.
Private Function TargetWorkbook(ByVal verb As String) As Workbook
    Dim w As Workbook, c As Collection, n As Long, i As Long, list As String, pick As String
    Set w = ActiveWorkbook
    If Not w Is Nothing Then
        If Not w Is ThisWorkbook Or Not IsConnectorBook(ThisWorkbook) Then
            Set TargetWorkbook = w
            Exit Function
        End If
    End If
    Set c = New Collection
    For Each w In Application.Workbooks
        If Not w Is ThisWorkbook Then
            If BookVisible(w) Then c.Add w
        End If
    Next w
    n = c.Count
    If n = 0 Then
        MsgBox "Open your schedule workbook first, then click " & verb & " again.", vbExclamation, TITLE
    ElseIf n = 1 Then
        If MsgBox(verb & ": " & c(1).Name & "?", vbQuestion + vbYesNo, TITLE) = vbYes Then Set TargetWorkbook = c(1)
    Else
        For i = 1 To n
            list = list & i & ". " & c(i).Name & vbCrLf
        Next i
        pick = Trim$(InputBox(verb & ": which workbook? Type its number." & vbCrLf & vbCrLf & list, TITLE))
        If pick Like "#" Or pick Like "##" Or pick Like "###" Then
            i = CLng(pick)
            If i >= 1 And i <= n Then Set TargetWorkbook = c(i)
        End If
        If TargetWorkbook Is Nothing And Len(pick) > 0 Then MsgBox "There is no workbook " & pick & " in the list.", vbExclamation, TITLE
    End If
End Function

Private Sub RunSend()
    Dim addr As String, key As String, wb As Workbook, copyWb As Workbook, status As Long
    Dim ext As String, tmp As String, stamp As String, tmpCopy As String, tmpXlsx As String, body As String, errText As String
    Dim oldSec As Long, oldEvents As Boolean, oldAlerts As Boolean, changed As Boolean
    addr = GetSetting(APP_NAME, SECTION_NAME, "Address", "")
    key = GetSetting(APP_NAME, SECTION_NAME, "Key", "")
    If Len(addr) = 0 Or Len(key) = 0 Then
        MsgBox "Run YoSchedSetup first.", vbExclamation, TITLE
        Exit Sub
    End If
    Set wb = TargetWorkbook("Send to YoSched")
    If wb Is Nothing Then Exit Sub
    If wb.HasPassword Then
        MsgBox "This workbook has a password to open, so a copy can't be sent. Remove the password, or send a copy without one.", vbExclamation, TITLE
        Exit Sub
    End If
    If wb.Excel4MacroSheets.Count + wb.Excel4IntlMacroSheets.Count > 0 Then
        MsgBox "This workbook has Excel 4.0 macro sheets; YoSched can't take a copy of it safely. Remove them, or send a copy without them.", vbExclamation, TITLE
        Exit Sub
    End If
    tmp = TempFolder()
    If Len(tmp) = 0 Then
        MsgBox "Excel did not say where its temporary folder is, so a copy can't be made. Nothing was sent.", vbExclamation, TITLE
        Exit Sub
    End If
    ext = ".xlsx"
    If InStrRev(wb.Name, ".") > 0 Then ext = Mid$(wb.Name, InStrRev(wb.Name, "."))
    Randomize
    stamp = tmp & Sep() & "YoSched-" & Format$(Now, "yyyymmddhhnnss") & "-" & CStr(Int(Rnd * 1000000))
    tmpCopy = stamp & ext
    tmpXlsx = stamp & "-send.xlsx"
    oldSec = Application.AutomationSecurity
    oldEvents = Application.EnableEvents
    oldAlerts = Application.DisplayAlerts
    On Error GoTo Failed
    wb.SaveCopyAs tmpCopy
    changed = True
    Application.AutomationSecurity = 3 ' msoAutomationSecurityForceDisable: the copy's macros never run
    Application.EnableEvents = False
    Application.DisplayAlerts = False
    Set copyWb = Workbooks.Open(Filename:=tmpCopy, UpdateLinks:=0, ReadOnly:=True, AddToMru:=False)
    copyWb.SaveAs Filename:=tmpXlsx, FileFormat:=51
    copyWb.Close SaveChanges:=False
    Set copyWb = Nothing
    If Not HttpCall("POST", addr & "/api/connector/file", key, "application/json", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", UrlEncodeUtf8(wb.Name), tmpXlsx, "", 120, status, body, errText) Then
        errText = "Could not reach YoSched: " & errText
    ElseIf status = 200 Then
        errText = ""
        ' Card #1029 S3: Get writes only into this workbook, and only while YoSched holds exactly this copy.
        SaveSetting APP_NAME, SECTION_NAME, "LastSendSha", JsonText(body, "sha256")
        SaveSetting APP_NAME, SECTION_NAME, "LastSendFullName", wb.FullName
        SaveSetting APP_NAME, SECTION_NAME, "LastSendAt", Format$(Now, "yyyy-mm-dd hh:nn:ss")
        If MsgBox("Sent " & JsonText(body, "name") & " to " & JsonText(body, "schedule") & " (" & JsonNumber(body, "sheets") & " sheets)." & vbCrLf & _
            "In YoSched open Import and choose Use it. It is kept for " & JsonNumber(body, "hours") & " hours." & vbCrLf & vbCrLf & _
            "Open the schedule in your browser now?", vbInformation + vbYesNo, TITLE) = vbYes Then
            ' Card #1041: the workbook was sent; a browser that does not open must not say otherwise.
            On Error Resume Next
            wb.FollowHyperlink addr
            On Error GoTo Failed
        End If
    ElseIf status >= 300 And status < 400 Then
        errText = "YoSched did not take the call (it answered " & status & "). Get the macro again from Import/Export > Connect."
    Else
        errText = "YoSched answered " & status & ": " & JsonText(body, "error")
    End If
Cleanup:
    On Error Resume Next
    If Not copyWb Is Nothing Then copyWb.Close SaveChanges:=False
    If changed Then
        Application.AutomationSecurity = oldSec
        Application.EnableEvents = oldEvents
        Application.DisplayAlerts = oldAlerts
    End If
    KillIf tmpCopy
    KillIf tmpXlsx
    On Error GoTo 0
    If Len(errText) > 0 Then MsgBox errText, vbExclamation, TITLE
    Exit Sub
Failed:
    errText = "Could not send the workbook: " & Err.Description
    Resume Cleanup
End Sub

' A header value: the text as UTF-8, every byte but A-Z a-z 0-9 - . _ ~ written as %XX.
Private Function UrlEncodeUtf8(ByVal s As String) As String
    Dim b() As Byte, n As Long, i As Long, c As Long, out As String
    n = Utf8Encode(s, b)
    For i = 0 To n - 1
        c = b(i)
        If (c >= 48 And c <= 57) Or (c >= 65 And c <= 90) Or (c >= 97 And c <= 122) Or c = 45 Or c = 46 Or c = 95 Or c = 126 Then
            out = out & Chr$(c)
        Else
            out = out & "%" & Right$("0" & Hex$(c), 2)
        End If
    Next i
    UrlEncodeUtf8 = out
End Function

' The digits of the number "name" in YoSched's flat JSON answer.
Private Function JsonNumber(ByVal json As String, ByVal name As String) As String
    Dim p As Long, i As Long, c As String, out As String
    p = InStr(1, json, Chr$(34) & name & Chr$(34) & ":", vbBinaryCompare)
    If p = 0 Then Exit Function
    i = p + Len(name) + 3
    Do While i <= Len(json)
        c = Mid$(json, i, 1)
        If c Like "[0-9]" Then out = out & c Else Exit Do
        i = i + 1
    Loop
    JsonNumber = out
End Function

' The text of "name" in YoSched's flat JSON answer.
Private Function JsonText(ByVal json As String, ByVal name As String) As String
    Dim p As Long, i As Long, c As String, out As String, h As String
    p = InStr(1, json, Chr$(34) & name & Chr$(34) & ":" & Chr$(34), vbBinaryCompare)
    If p = 0 Then Exit Function
    i = p + Len(name) + 4
    Do While i <= Len(json)
        c = Mid$(json, i, 1)
        If c = "\" Then
            i = i + 1
            c = Mid$(json, i, 1)
            Select Case c
                Case "n": out = out & vbLf
                Case "t": out = out & vbTab
                Case "u"
                    ' Card #1041 delta 1: only four hex digits are decoded; anything else is kept as it is.
                    h = Mid$(json, i + 1, 4)
                    If h Like "[0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f][0-9A-Fa-f]" Then
                        out = out & ChrW$(CLng("&H" & h))
                        i = i + 4
                    Else
                        out = out & "\u"
                    End If
                Case Else: out = out & c
            End Select
        ElseIf c = Chr$(34) Then
            Exit Do
        Else
            out = out & c
        End If
        i = i + 1
    Loop
    JsonText = out
End Function
`;

const GET_VBA = String.raw`' ---- Card #1029 S3: Get from YoSched ----
' Writes the cells YoSched prepared into the workbook you sent, sets the YoSchedExport stamp, saves the workbook
' with proof, and only then tells YoSched it was saved. The stamp is in the open workbook when this returns ONLY
' if a save of exactly that state was proven; otherwise every cell and the stamp are put back.
Private Sub RunGet()
    Dim addr As String, key As String, wb As Workbook, status As Long, errText As String, body As String, why As String, msg As String
    Dim jPath As String, lastSha As String, lastName As String, stampWas As Boolean, stampOld As String
    Dim i As Long, c As Range, phase As Long, oldEvents As Boolean, nCells As Long, changes As Long, leftOut As String
    addr = GetSetting(APP_NAME, SECTION_NAME, "Address", "")
    key = GetSetting(APP_NAME, SECTION_NAME, "Key", "")
    If Len(addr) = 0 Or Len(key) = 0 Then
        MsgBox "Run YoSchedSetup first.", vbExclamation, TITLE
        Exit Sub
    End If
    ' Card #1041: the workbook first (from the connector's own sheet, the schedule workbook is chosen; review #7530:
    ' recovery uses that choice too, never the connector's own workbook).
    Set wb = TargetWorkbook("Get from YoSched into")
    If wb Is Nothing Then Exit Sub
    If Len(JournalFolder()) = 0 Then
        MsgBox "Excel did not say where to keep the record of a Get, so nothing was changed.", vbExclamation, TITLE
        Exit Sub
    End If
    ' Step 1: a Get that never reached a proven save is put back first; no new Get until it is.
    If Len(FirstJournal()) > 0 Then
        RecoverJournal wb
        Exit Sub
    End If
    ' Step 2: the workbook that was sent, saved somewhere, writable, and a format that keeps the stamp.
    If Len(wb.Path) = 0 Then
        MsgBox "Save this workbook first, then send it and prepare it again in YoSched.", vbExclamation, TITLE
        Exit Sub
    End If
    If wb.ReadOnly Then
        MsgBox wb.Name & " is open read-only, so YoSched can't write into it. Open it for editing and run YoSchedGetFromYoSched again.", vbExclamation, TITLE
        Exit Sub
    End If
    Select Case wb.FileFormat
        Case 50, 51, 52, 56
        Case Else
            MsgBox "Get from YoSched writes into Excel workbooks only (.xlsx, .xlsm, .xlsb or .xls). Save it as one, send it, and prepare it again.", vbExclamation, TITLE
            Exit Sub
    End Select
    lastSha = GetSetting(APP_NAME, SECTION_NAME, "LastSendSha", "")
    lastName = GetSetting(APP_NAME, SECTION_NAME, "LastSendFullName", "")
    If Len(lastSha) = 0 Or Len(lastName) = 0 Then
        MsgBox "Send this workbook with this macro first (YoSchedSendWorkbook), then prepare it in YoSched.", vbExclamation, TITLE
        Exit Sub
    End If
    If StrComp(wb.FullName, lastName, vbTextCompare) <> 0 Then
        MsgBox "This is not the workbook you sent (" & lastName & "). Open it, or send this one and prepare it again." & vbCrLf & _
            "The order that works: Send, then Get, then save it anywhere else (such as SharePoint).", vbExclamation, TITLE
        Exit Sub
    End If
    ' Step 3: the list. Its END count must match, and it must be for the copy this macro sent.
    If Not HttpCall("GET", addr & "/api/connector/writes", key, "text/plain", "", "", "", "", 60, status, body, errText) Then
        MsgBox "Could not reach YoSched: " & errText, vbExclamation, TITLE
        Exit Sub
    End If
    If status >= 300 And status < 400 Then
        MsgBox "YoSched did not take the call (it answered " & status & "). Get the macro again from Import/Export > Connect.", vbExclamation, TITLE
        Exit Sub
    ElseIf status <> 200 Then
        MsgBox "YoSched answered " & status & ": " & JsonText(body, "error"), vbExclamation, TITLE
        Exit Sub
    End If
    If Not ParseList(body) Then
        MsgBox "The cells from YoSched did not arrive whole. Run YoSchedGetFromYoSched again.", vbExclamation, TITLE
        Exit Sub
    End If
    If StrComp(gSha, lastSha, vbBinaryCompare) <> 0 Then
        MsgBox "This was prepared for another copy than the one you sent last. Prepare it again in YoSched.", vbExclamation, TITLE
        Exit Sub
    End If
    ' Step 4: every cell YoSched writes, and every cell that placed it, still holds what was sent.
    why = Preflight(wb)
    If Len(why) > 0 Then
        MsgBox "The workbook changed since it was sent (" & why & "). Send it again and prepare it again in YoSched. Nothing was changed.", vbExclamation, TITLE
        Exit Sub
    End If
    ' Step 5
    If MsgBox("Get from YoSched will change " & gWrites & " cells in " & wb.Name & ", save it, and mark it as saved in YoSched. Continue?", vbQuestion + vbYesNo, TITLE) <> vbYes Then Exit Sub
    ' Step 6: the journal, written and closed before the first cell write.
    stampOld = StampGet(wb, stampWas)
    jPath = JournalFolder() & Sep() & "get-" & gExportId & ".txt"
    oldEvents = Application.EnableEvents
    On Error GoTo Failed
    JournalWrite jPath, "YOSCHED-GET-JOURNAL" & vbTab & "1" & vbTab & Esc(wb.FullName) & vbTab & gExportId & vbTab & _
        Format$(Now, "yyyy-mm-dd hh:nn:ss") & vbTab & IIf(stampWas, "1", "0") & vbTab & Esc(stampOld) & vbLf & body
    If Not FileExists(jPath) Then Err.Raise vbObjectError + 513, , "the record of this Get could not be written"
    phase = 1
    ' Step 7: events on, so the workbook's own handlers see each change.
    Application.EnableEvents = True
    For i = 1 To gN
        If gT(i) = "W" Then
            Set c = SheetCell(wb, i)
            If c Is Nothing Then Err.Raise vbObjectError + 514, , "sheet " & gSheet(i) & " is gone"
            If Not WriteCell(c, gNK(i), gNT(i)) Then Err.Raise vbObjectError + 515, , gSheet(i) & "!" & gRef(i) & " did not take its new value"
        End If
    Next i
    ' Step 8: the stamp, after every write; then everything is checked again (a handler may have changed a cell).
    StampSet wb, True, gStamp
    why = Revalidate(wb)
    If Len(why) > 0 Then Err.Raise vbObjectError + 516, , "the workbook changed while YoSched wrote (" & why & ")"
    ' Step 9: save, and require proof.
    phase = 2
    If Not SaveProven(wb, why) Then
        msg = "YoSched could not confirm the save (" & why & "), so the cells were put back."
        GoTo PutBack
    End If
    ' Step 10: a save handler may have changed something after the check.
    why = Revalidate(wb)
    If Len(why) > 0 Then
        msg = "Saving changed the workbook (" & why & "), so the cells were put back."
        GoTo PutBack
    End If
    ' Step 11: the saved file holds every write and the stamp; nothing is left to put back.
    Kill jPath
    Application.EnableEvents = oldEvents
    On Error GoTo 0
    ' Step 12
    ConfirmGet addr, key, wb.Name
    Exit Sub
PutBack:
    ' Review #7464 / #7467: any failure after the first write puts the cells and the stamp back in memory, and
    ' after a Save attempt saves again with proof. Unproven: the journal stays, and the person is warned.
    On Error GoTo RollbackFailed
    changes = Rollback(wb, stampWas, stampOld, nCells, leftOut)
    ' Review #7470: after a Save attempt, always a proven save, even with nothing put back (Saved=True may be a
    ' handler's word, and the disk may hold what that save wrote).
    If phase >= 2 Then
        If Not SaveProven(wb, why) Then
            Application.EnableEvents = oldEvents
            MsgBox msg & vbCrLf & vbCrLf & nCells & " cells were put back, but the workbook could not be saved again (" & why & ")." & vbCrLf & _
                "Do not keep this file as it is: run YoSchedGetFromYoSched again to restore it.", vbCritical, TITLE
            Exit Sub
        End If
    End If
    Kill jPath
    Application.EnableEvents = oldEvents
    MsgBox msg & vbCrLf & vbCrLf & nCells & " cells were put back" & IIf(phase >= 2, " and the workbook was saved", "") & _
        ". Nothing was marked as saved in YoSched." & LeftText(leftOut), vbExclamation, TITLE
    Exit Sub
Failed:
    msg = "Get from YoSched stopped: " & Err.Description & "."
    If phase = 0 Then Resume NothingChanged
    Resume PutBack
NothingChanged:
    On Error Resume Next
    If FileExists(jPath) Then Kill jPath
    On Error GoTo 0
    Application.EnableEvents = oldEvents
    MsgBox msg & " Nothing was changed.", vbExclamation, TITLE
    Exit Sub
RollbackFailed:
    Application.EnableEvents = oldEvents
    MsgBox msg & vbCrLf & vbCrLf & "Not every cell could be put back (" & Err.Description & "). Do not save this workbook: run YoSchedGetFromYoSched again to restore it.", vbCritical, TITLE
End Sub

' Step 12: only after a proven, re-checked save. A refusal leaves the saved workbook as it is: its stamp marks it
' as saved the next time it is sent and imported.
Private Sub ConfirmGet(ByVal addr As String, ByVal key As String, ByVal name As String)
    Dim status As Long, body As String, errText As String
    On Error GoTo Failed
    If Not HttpCall("POST", addr & "/api/connector/confirm", key, "application/json", "application/json", "", "", "{""exportId"":""" & gExportId & """}", 60, status, body, errText) Then
        MsgBox "Wrote " & gWrites & " cells in " & name & " and saved it, but could not reach YoSched (" & errText & _
            "). YoSched marks it as saved the next time you send and import the workbook.", vbExclamation, TITLE
    ElseIf status = 200 Then
        MsgBox "Wrote " & gWrites & " cells in " & name & ", saved it, and YoSched marked it as saved.", vbInformation, TITLE
    Else
        MsgBox "Wrote " & gWrites & " cells in " & name & " and saved it. YoSched did not mark it as saved (" & JsonText(body, "error") & _
            "); it will the next time you send and import the workbook.", vbExclamation, TITLE
    End If
    Exit Sub
Failed:
    MsgBox "Wrote " & gWrites & " cells in " & name & " and saved it, but could not reach YoSched (" & Err.Description & _
        "). YoSched marks it as saved the next time you send and import the workbook.", vbExclamation, TITLE
End Sub

' Step 1, review #7467: a leftover journal is never trusted as finished. Every cell holding the new value gets its
' old one, the stamp goes back if it is ours, and the workbook is saved with proof; only then is the journal deleted.
' Card #1041 (review #7530): wb is the workbook Get chose (TargetWorkbook), never simply the active one.
Private Sub RecoverJournal(ByVal wb As Workbook)
    Dim f As String, jPath As String, jText As String, p As Long, head() As String, fullName As String
    Dim stampWas As Boolean, stampOld As String, nCells As Long, changes As Long, leftOut As String, why As String, oldEvents As Boolean
    f = FirstJournal()
    jPath = JournalFolder() & Sep() & f
    On Error GoTo ReadFailed
    jText = JournalRead(jPath)
    On Error GoTo 0
    p = InStr(1, jText, vbLf)
    If p = 0 Then GoTo Unreadable
    head = Split(Left$(jText, p - 1), vbTab)
    If UBound(head) <> 6 Then GoTo Unreadable
    If head(0) <> "YOSCHED-GET-JOURNAL" Or head(1) <> "1" Then GoTo Unreadable
    If Not ParseList(Mid$(jText, p + 1)) Then GoTo Unreadable
    If head(3) <> gExportId Then GoTo Unreadable
    fullName = Unesc(head(2))
    stampWas = (head(5) = "1")
    stampOld = Unesc(head(6))
    If StrComp(wb.FullName, fullName, vbTextCompare) <> 0 Then GoTo OtherBook
    If wb.ReadOnly Then
        MsgBox "An earlier Get from YoSched into " & wb.Name & " did not finish, and the workbook is open read-only. Open it for editing and run YoSchedGetFromYoSched again.", vbExclamation, TITLE
        Exit Sub
    End If
    oldEvents = Application.EnableEvents
    On Error GoTo Failed
    Application.EnableEvents = True
    changes = Rollback(wb, stampWas, stampOld, nCells, leftOut)
    ' Review #7470: always a proven save, even when nothing had to be put back: Saved=True may be a handler's word.
    If Not SaveProven(wb, why) Then
        Application.EnableEvents = oldEvents
        MsgBox "An earlier Get from YoSched did not finish: " & nCells & " cells were put back in " & wb.Name & ", but it could not be saved (" & why & ")." & vbCrLf & _
            "Save it, then run YoSchedGetFromYoSched again.", vbExclamation, TITLE
        Exit Sub
    End If
    Kill jPath
    Application.EnableEvents = oldEvents
    MsgBox "An earlier Get from YoSched did not finish: " & nCells & " cells were put back in " & wb.Name & " and it was saved. Nothing was marked as saved in YoSched; prepare it again there." & LeftText(leftOut), vbExclamation, TITLE
    Exit Sub
OtherBook:
    If MsgBox("An earlier Get from YoSched into " & fullName & " did not finish. Open that workbook and run YoSchedGetFromYoSched again to put its cells back." & vbCrLf & vbCrLf & _
        "Discard this record instead? Only if that workbook was closed without saving, or you have checked it.", vbExclamation + vbYesNo + vbDefaultButton2, TITLE) = vbYes Then Kill jPath
    Exit Sub
ReadFailed:
    Resume Unreadable
Unreadable:
    If MsgBox("The record of an earlier Get from YoSched (" & jPath & ") can't be read. Delete it?", vbExclamation + vbYesNo + vbDefaultButton2, TITLE) = vbYes Then Kill jPath
    Exit Sub
Failed:
    Application.EnableEvents = oldEvents
    MsgBox "Could not put the cells back (" & Err.Description & "). The record is kept: run YoSchedGetFromYoSched again.", vbCritical, TITLE
End Sub

' The list from GET /api/connector/writes: a header, one line per row, END with the count; fields escaped.
Private Function ParseList(ByVal listText As String) As Boolean
    Dim lines() As String, f() As String, i As Long, cnt As Long, last As Long
    gN = 0
    gWrites = 0
    If Right$(listText, 1) = vbLf Then listText = Left$(listText, Len(listText) - 1)
    lines = Split(listText, vbLf)
    last = UBound(lines)
    If last < 1 Then Exit Function
    f = Split(lines(0), vbTab)
    If UBound(f) <> 6 Then Exit Function
    If f(0) <> "YOSCHED-WRITES" Or f(1) <> "1" Then Exit Function
    If Len(f(5)) = 0 Or Len(f(5)) > 8 Or f(5) Like "*[!0-9]*" Then Exit Function
    cnt = CLng(f(5))
    If lines(last) <> "END" & vbTab & CStr(cnt) Or last <> cnt + 1 Then Exit Function
    gExportId = Unesc(f(2))
    If Len(gExportId) = 0 Or Len(gExportId) > 64 Or gExportId Like "*[!A-Za-z0-9_-]*" Then Exit Function
    gSha = Unesc(f(3))
    gStamp = Unesc(f(4))
    gFile = Unesc(f(6))
    ReDim gT(0 To cnt), gSheet(0 To cnt), gRef(0 To cnt), gOK(0 To cnt), gOR(0 To cnt), gNK(0 To cnt), gNT(0 To cnt)
    For i = 1 To cnt
        f = Split(lines(i), vbTab)
        If UBound(f) <> 6 Then Exit Function
        gT(i) = f(0)
        gSheet(i) = Unesc(f(1))
        gRef(i) = Unesc(f(2))
        gOK(i) = f(3)
        gOR(i) = Unesc(f(4))
        gNK(i) = f(5)
        gNT(i) = Unesc(f(6))
        If Not ValidRef(gRef(i)) Then Exit Function
        If gT(i) = "W" Then
            If gOK(i) <> "E" And gOK(i) <> "S" And gOK(i) <> "N" Then Exit Function
            If gNK(i) <> "E" And gNK(i) <> "S" Then Exit Function
            gWrites = gWrites + 1
        ElseIf gT(i) = "A" Then
            If gOK(i) <> "E" And gOK(i) <> "S" And gOK(i) <> "N" And gOK(i) <> "D" Then Exit Function
        Else
            Exit Function
        End If
    Next i
    gN = cnt
    ParseList = True
End Function

' Card #1041 delta 1: a cell address exactly as YoSched makes it (connector-writes.ts: colLetters + row + 1): 1 to 3
' capital letters, then 1 to 7 digits with no leading 0. "A1:B2", "A1B2", "R1C1" or a defined name never reach Range.
Private Function ValidRef(ByVal s As String) As Boolean
    Dim i As Long, nL As Long, d As String
    i = 1
    Do While i <= Len(s)
        If Not Mid$(s, i, 1) Like "[A-Z]" Then Exit Do
        i = i + 1
    Loop
    nL = i - 1
    If nL < 1 Or nL > 3 Then Exit Function
    d = Mid$(s, i)
    If Len(d) < 1 Or Len(d) > 7 Then Exit Function
    If d Like "*[!0-9]*" Then Exit Function
    If Left$(d, 1) = "0" Then Exit Function
    ValidRef = True
End Function

Private Function Unesc(ByVal s As String) As String
    Dim i As Long, c As String, out As String
    If InStr(1, s, "\") = 0 Then
        Unesc = s
        Exit Function
    End If
    i = 1
    Do While i <= Len(s)
        c = Mid$(s, i, 1)
        If c = "\" And i < Len(s) Then
            i = i + 1
            c = Mid$(s, i, 1)
            If c = "t" Then
                c = vbTab
            ElseIf c = "n" Then
                c = vbLf
            ElseIf c = "r" Then
                c = vbCr
            End If
        End If
        out = out & c
        i = i + 1
    Loop
    Unesc = out
End Function

Private Function Esc(ByVal s As String) As String
    s = Replace(s, "\", "\\")
    s = Replace(s, vbTab, "\t")
    s = Replace(s, vbLf, "\n")
    s = Replace(s, vbCr, "\r")
    Esc = s
End Function

' Row i's cell, or Nothing when its sheet is missing (the exact name: Excel's own lookup ignores case).
' Card #1041 delta 1: only ever one cell (n stays 0 when Excel can't count it).
Private Function SheetCell(ByVal wb As Workbook, ByVal i As Long) As Range
    Dim ws As Worksheet, r As Range, n As Variant
    On Error Resume Next
    Set ws = wb.Worksheets(gSheet(i))
    If ws Is Nothing Then Exit Function
    If StrComp(ws.Name, gSheet(i), vbBinaryCompare) <> 0 Then Exit Function
    Set r = ws.Range(gRef(i))
    If r Is Nothing Then Exit Function
    n = 0
    n = r.Cells.CountLarge
    If n <> 1 Then Exit Function
    Set SheetCell = r
End Function

' A cell against its expected value (TS model: cellMatches). A written cell: no formula, its exact Value2. An anchor:
' its value (.Value, a formula's result included; a date through the workbook's own date system).
Private Function CellMatches(ByVal c As Range, ByVal kind As String, ByVal raw As String, ByVal written As Boolean) As Boolean
    Dim v As Variant
    If written Then
        If c.HasFormula Then Exit Function
        v = c.Value2
    Else
        v = c.Value
    End If
    Select Case kind
        Case "E"
            If IsEmpty(v) Then
                CellMatches = True
            ElseIf VarType(v) = vbString Then
                CellMatches = (Len(v) = 0)
            End If
        Case "S"
            If VarType(v) = vbString Then CellMatches = (StrComp(v, raw, vbBinaryCompare) = 0)
        Case "N"
            If VarType(v) = vbDouble Or VarType(v) = vbCurrency Then CellMatches = (CDbl(v) = Val(raw))
        Case "D"
            If VarType(v) = vbDate Then CellMatches = (Format$(v, "yyyy-mm-dd") = raw)
    End Select
End Function

' Step 4 (TS model: preflight): "" when every row holds what was sent, else the first that does not.
Private Function Preflight(ByVal wb As Workbook) As String
    Dim i As Long, c As Range
    For i = 1 To gN
        Set c = SheetCell(wb, i)
        If c Is Nothing Then
            Preflight = "the sheet " & gSheet(i) & " is missing"
            Exit Function
        End If
        If gT(i) = "W" Then
            If c.MergeCells Then
                If c.MergeArea.Cells(1, 1).Address <> c.Address Then
                    Preflight = gSheet(i) & "!" & gRef(i) & " is inside merged cells"
                    Exit Function
                End If
            End If
            If Not CellMatches(c, gOK(i), gOR(i), True) Then
                Preflight = gSheet(i) & "!" & gRef(i)
                Exit Function
            End If
        ElseIf Not CellMatches(c, gOK(i), gOR(i), False) Then
            Preflight = gSheet(i) & "!" & gRef(i)
            Exit Function
        End If
    Next i
End Function

' After the writes and after the save: every write holds its new value, every anchor its value, the stamp is ours.
Private Function Revalidate(ByVal wb As Workbook) As String
    Dim i As Long, c As Range, present As Boolean
    For i = 1 To gN
        Set c = SheetCell(wb, i)
        If c Is Nothing Then
            Revalidate = "the sheet " & gSheet(i) & " is missing"
            Exit Function
        End If
        If gT(i) = "W" Then
            If Not CellMatches(c, gNK(i), gNT(i), True) Then
                Revalidate = gSheet(i) & "!" & gRef(i)
                Exit Function
            End If
        ElseIf Not CellMatches(c, gOK(i), gOR(i), False) Then
            Revalidate = gSheet(i) & "!" & gRef(i)
            Exit Function
        End If
    Next i
    Dim cur As String
    cur = StampGet(wb, present)
    If Not present Then
        Revalidate = "the YoSchedExport property"
    ElseIf StrComp(cur, gStamp, vbBinaryCompare) <> 0 Then
        Revalidate = "the YoSchedExport property"
    End If
End Function

' A text is written as text: when Excel reads it as something else (7-3 as a date), again with a leading '.
Private Function WriteCell(ByVal c As Range, ByVal kind As String, ByVal s As String) As Boolean
    If kind = "E" Then
        c.Value2 = Empty
        WriteCell = IsEmpty(c.Value2)
        Exit Function
    End If
    If Left$(s, 1) <> "=" And Left$(s, 1) <> "+" And Left$(s, 1) <> "-" And Left$(s, 1) <> "@" Then
        c.Value2 = s
        If CellMatches(c, "S", s, True) Then
            WriteCell = True
            Exit Function
        End If
    End If
    c.Value2 = "'" & s
    WriteCell = CellMatches(c, "S", s, True)
End Function

' Puts back, in memory: first the stamp (if it is ours), then every cell that holds its new value. A cell holding
' neither is listed and left alone. Returns the number of changes made; nCells counts the cells.
Private Function Rollback(ByVal wb As Workbook, ByVal stampWas As Boolean, ByVal stampOld As String, ByRef nCells As Long, ByRef leftOut As String) As Long
    Dim i As Long, c As Range, present As Boolean, changes As Long, nLeft As Long, ok As Boolean
    nCells = 0
    leftOut = ""
    Dim cur As String
    cur = StampGet(wb, present)
    If present Then
        If StrComp(cur, gStamp, vbBinaryCompare) = 0 Then
            StampSet wb, stampWas, stampOld
            changes = 1
        End If
    End If
    For i = gN To 1 Step -1
        If gT(i) = "W" Then
            Set c = SheetCell(wb, i)
            If c Is Nothing Then
                nLeft = nLeft + 1
                If nLeft <= 5 Then leftOut = leftOut & " " & gSheet(i) & "!" & gRef(i)
            ElseIf CellMatches(c, gNK(i), gNT(i), True) Then
                If gOK(i) = "N" Then
                    c.Value2 = Val(gOR(i))
                    ok = CellMatches(c, "N", gOR(i), True)
                Else
                    ok = WriteCell(c, gOK(i), gOR(i))
                End If
                If Not ok Then Err.Raise vbObjectError + 517, , gSheet(i) & "!" & gRef(i) & " could not be put back"
                nCells = nCells + 1
                changes = changes + 1
            ElseIf Not CellMatches(c, gOK(i), gOR(i), True) Then
                nLeft = nLeft + 1
                If nLeft <= 5 Then leftOut = leftOut & " " & gSheet(i) & "!" & gRef(i)
            End If
        End If
    Next i
    If nLeft > 0 Then leftOut = leftOut & IIf(nLeft > 5, " and " & (nLeft - 5) & " more", "")
    Rollback = changes
End Function

Private Function LeftText(ByVal leftOut As String) As String
    If Len(leftOut) > 0 Then LeftText = vbCrLf & "These cells hold something else now and were left as they are:" & leftOut
End Function

' The YoSchedExport property: its text, and whether it is there.
Private Function StampGet(ByVal wb As Workbook, ByRef present As Boolean) As String
    Dim p As Object
    present = False
    On Error Resume Next
    Set p = wb.CustomDocumentProperties("YoSchedExport")
    On Error GoTo 0
    If p Is Nothing Then Exit Function
    present = True
    StampGet = CStr(p.Value)
End Function

Private Sub StampSet(ByVal wb As Workbook, ByVal present As Boolean, ByVal value As String)
    Dim p As Object
    On Error Resume Next
    Set p = wb.CustomDocumentProperties("YoSchedExport")
    On Error GoTo 0
    If Not p Is Nothing Then
        If present And p.Type = 4 Then
            p.Value = value
            Exit Sub
        End If
        p.Delete
    End If
    If present Then wb.CustomDocumentProperties.Add Name:="YoSchedExport", LinkToContent:=False, Type:=4, Value:=value ' msoPropertyTypeString
End Sub

' Save, proven: no error, Saved = True AND "Last Save Time" readable and later than before. A canceled BeforeSave, a
' handler that sets Saved = True itself, or a time that did not move or can't be read: not proven.
Private Function SaveProven(ByVal wb As Workbook, ByRef why As String) As Boolean
    Dim t0 As Date, t1 As Date, en As Long, ed As String
    If Not ReadSaveTime(wb, t0) Then
        why = "Excel did not say when the workbook was last saved"
        Exit Function
    End If
    If DateDiff("s", t0, Now) < 2 Then WaitSeconds 2 ' a second save in the same second
    wb.Saved = False ' Excel writes the file even when it thinks nothing changed
    On Error Resume Next
    wb.Save
    en = Err.Number
    ed = Err.Description
    On Error GoTo 0
    If en <> 0 Then
        why = "the save failed: " & ed
    ElseIf Not wb.Saved Then
        why = "the workbook was not saved (a save handler may have stopped it)"
    ElseIf Not ReadSaveTime(wb, t1) Then
        why = "Excel did not say when the workbook was saved"
    ElseIf t1 <= t0 Then
        why = "the workbook's save time did not change"
    Else
        SaveProven = True
    End If
End Function

Private Function ReadSaveTime(ByVal wb As Workbook, ByRef t As Date) As Boolean
    Dim v As Variant
    On Error Resume Next
    v = wb.BuiltinDocumentProperties("Last Save Time").Value
    If Err.Number <> 0 Then Exit Function
    On Error GoTo 0
    If VarType(v) <> vbDate Then Exit Function
    t = v
    ReadSaveTime = True
End Function

' Card #1041: UTF-8 (sheet names and texts in any language) in plain VBA (no Windows-only object), written and closed before it returns. The
' 0.757 macro's journals start with a byte order mark, which Utf8Decode skips, so a leftover one still reads.
Private Sub JournalWrite(ByVal path As String, ByVal s As String)
    Dim b() As Byte, n As Long
    EnsureFolder JournalFolder()
    n = Utf8Encode(s, b)
    WriteBytesFile path, b, n
End Sub

Private Function JournalRead(ByVal path As String) As String
    Dim b() As Byte, n As Long
    n = ReadBytesFile(path, b)
    JournalRead = Utf8Decode(b, n)
End Function
`;

/** Card #1041: the one way to call YoSched (WinHttp on Windows, curl on a Mac), and the file, text and folder helpers
 *  both platforms share. No ADODB, no wildcard Dir, no Windows path outside the Windows branch. */
const PLATFORM_VBA = String.raw`' ---- Card #1041: calls to YoSched, files and folders on Windows and Mac ----
' One call to YoSched. False: no HTTP answer came (errText says why). True: status and the body (UTF-8 text).
' The address and the key must be plain printable ASCII with no space before anything is sent or written.
Private Function HttpCall(ByVal method As String, ByVal url As String, ByVal key As String, ByVal accept As String, ByVal contentType As String, ByVal fileName As String, ByVal bodyPath As String, ByVal bodyText As String, ByVal maxSeconds As Long, ByRef status As Long, ByRef body As String, ByRef errText As String) As Boolean
    status = 0
    body = ""
    errText = ""
    If Not PlainAscii(url) Or Not PlainAscii(key) Then
        errText = "the saved address or key is not plain text. Run YoSchedSetup again"
        Exit Function
    End If
#If Mac Then
    HttpCall = CurlCall(method, url, key, accept, contentType, fileName, bodyPath, bodyText, maxSeconds, status, body, errText)
#Else
    HttpCall = WinHttpCall(method, url, key, accept, contentType, fileName, bodyPath, bodyText, maxSeconds, status, body, errText)
#End If
End Function

#If Mac Then
' The Mac's own curl, started with popen() and waited for with pclose(). The command line holds only file names relative to Excel's temporary
' folder: the address, the key and the headers are in the .cfg file, which is deleted on every path. -q first, so no
' ~/.curlrc is read; no "location", so a redirect is reported and never followed.
Private Function CurlCall(ByVal method As String, ByVal url As String, ByVal key As String, ByVal accept As String, ByVal contentType As String, ByVal fileName As String, ByVal bodyPath As String, ByVal bodyText As String, ByVal maxSeconds As Long, ByRef status As Long, ByRef body As String, ByRef errText As String) As Boolean
    Dim tmp As String, base As String, cfg As String, cmd As String, outText As String, b() As Byte, n As Long, rc As Long, code As Long, pipe As LongPtr
    tmp = TempFolder()
    If Len(tmp) = 0 Then
        errText = "Excel did not say where its temporary folder is"
        Exit Function
    End If
    If Len(bodyPath) > 0 Then
        If Left$(bodyPath, Len(tmp) + 1) <> tmp & "/" Then
            errText = "the file to send is not in Excel's temporary folder"
            Exit Function
        End If
    End If
    Randomize
    base = "YoSched-" & Format$(Now, "yyyymmddhhnnss") & "-" & CStr(Int(Rnd * 1000000))
    cfg = "silent" & vbLf & "show-error" & vbLf & "proto = ""=http,https""" & vbLf & _
        "connect-timeout = 10" & vbLf & "max-time = " & CStr(maxSeconds) & vbLf & _
        "request = " & CfgQ(method) & vbLf & "url = " & CfgQ(url) & vbLf & _
        "header = " & CfgQ("Authorization: Bearer " & key) & vbLf & "header = " & CfgQ("Accept: " & accept) & vbLf
    If Len(contentType) > 0 Then cfg = cfg & "header = " & CfgQ("Content-Type: " & contentType) & vbLf
    If Len(fileName) > 0 Then cfg = cfg & "header = " & CfgQ("X-YoSched-File-Name: " & fileName) & vbLf
    If Len(bodyText) > 0 Then cfg = cfg & "data-binary = " & CfgQ("@" & base & ".req") & vbLf
    If Len(bodyPath) > 0 Then cfg = cfg & "data-binary = " & CfgQ("@" & Mid$(bodyPath, Len(tmp) + 2)) & vbLf
    cfg = cfg & "output = " & CfgQ(base & ".body") & vbLf & "write-out = ""%{http_code}""" & vbLf
    On Error GoTo Failed
    ' A call that never reached its cleanup (Excel quit in between) leaves files behind: they go first.
    SweepCurlFiles tmp
    If Len(bodyText) > 0 Then
        n = Utf8Encode(bodyText, b)
        WriteBytesFile tmp & "/" & base & ".req", b, n
    End If
    n = Utf8Encode(cfg, b)
    WriteBytesFile tmp & "/" & base & ".cfg", b, n
    cmd = "cd ""$TMPDIR"" && /usr/bin/curl -q -K '" & base & ".cfg' > '" & base & ".out' 2> '" & base & ".err'"
    ' popen starts the shell; nothing is read from the pipe (curl writes to files); pclose waits and gives its status.
    On Error GoTo NoStart
    pipe = yos_popen(cmd, "r")
    If pipe = 0 Then
        errText = "the Mac did not let Excel start curl"
        GoTo Cleanup
    End If
    rc = yos_pclose(pipe)
    On Error GoTo Failed
    code = rc \ 256
    If rc = -1 Then
        errText = "the Mac did not let Excel start curl"
    ElseIf (rc And 255) <> 0 Then
        errText = "curl was stopped before it finished"
    ElseIf code = 126 Or code = 127 Then
        errText = "the Mac refused to run curl (" & code & ")"
    ElseIf code <> 0 Then
        errText = FirstLine(FileText(tmp & "/" & base & ".err"))
        If Len(errText) = 0 Then errText = "curl stopped with code " & code
    Else
        outText = FirstLine(FileText(tmp & "/" & base & ".out"))
        If outText Like "[1-5]##" Then
            status = CLng(outText)
            body = FileText(tmp & "/" & base & ".body")
            CurlCall = True
        Else
            errText = "the answer had no HTTP status"
        End If
    End If
Cleanup:
    On Error Resume Next
    KillIf tmp & "/" & base & ".cfg"
    KillIf tmp & "/" & base & ".req"
    KillIf tmp & "/" & base & ".out"
    KillIf tmp & "/" & base & ".err"
    KillIf tmp & "/" & base & ".body"
    On Error GoTo 0
    Exit Function
Failed:
    errText = Err.Description
    CurlCall = False
    Resume Cleanup
NoStart:
    ' Card #1090: Excel could not load the C library or was not allowed to call it (an IT setting can forbid it).
    errText = "Excel on this Mac could not start curl (" & Err.Description & ")"
    CurlCall = False
    Resume Cleanup
End Function

' Every leftover curl file of an earlier call (never a workbook copy). The names are listed first, then deleted.
Private Sub SweepCurlFiles(ByVal tmp As String)
    Dim f As String, ext As String, names As Collection, x As Variant
    Set names = New Collection
    On Error Resume Next
    f = Dir$(tmp & "/")
    Do While Len(f) > 0
        If Left$(f, 8) = "YoSched-" And InStrRev(f, ".") > 0 Then
            ext = LCase$(Mid$(f, InStrRev(f, ".")))
            If ext = ".cfg" Or ext = ".req" Or ext = ".out" Or ext = ".err" Or ext = ".body" Then names.Add f
        End If
        f = Dir$()
    Loop
    For Each x In names
        Kill tmp & "/" & x
    Next x
End Sub

' A value in curl's config file: in quotes, with \ and " escaped.
Private Function CfgQ(ByVal s As String) As String
    s = Replace(s, "\", "\\")
    s = Replace(s, """", "\""")
    CfgQ = """" & s & """"
End Function
#Else
' Windows: WinHttp, as S1-S3 shipped it. Timeouts before Open (as WinHttp documents); a redirect (such as to the
' sign-in page) is shown, never followed; the key only in its header.
Private Function WinHttpCall(ByVal method As String, ByVal url As String, ByVal key As String, ByVal accept As String, ByVal contentType As String, ByVal fileName As String, ByVal bodyPath As String, ByVal bodyText As String, ByVal maxSeconds As Long, ByRef status As Long, ByRef body As String, ByRef errText As String) As Boolean
    Dim http As Object, b() As Byte, n As Long
    On Error GoTo Failed
    Set http = CreateObject("WinHttp.WinHttpRequest.5.1")
    http.SetTimeouts 10000, 10000, maxSeconds * 1000, maxSeconds * 1000
    http.Open method, url, False
    http.Option(6) = False ' WinHttpRequestOption_EnableRedirects
    http.SetRequestHeader "Authorization", "Bearer " & key
    http.SetRequestHeader "Accept", accept
    If Len(contentType) > 0 Then http.SetRequestHeader "Content-Type", contentType
    If Len(fileName) > 0 Then http.SetRequestHeader "X-YoSched-File-Name", fileName
    If Len(bodyPath) > 0 Then
        n = ReadBytesFile(bodyPath, b)
        If n > 0 Then
            http.Send b
        Else
            http.Send ""
        End If
    ElseIf Len(bodyText) > 0 Then
        http.Send bodyText
    Else
        http.Send
    End If
    status = http.Status
    body = http.ResponseText
    WinHttpCall = True
    Exit Function
Failed:
    errText = Err.Description
End Function
#End If

' Printable ASCII with no space (a key, an address), and not empty.
Private Function PlainAscii(ByVal s As String) As Boolean
    Dim i As Long, c As Long
    If Len(s) = 0 Then Exit Function
    For i = 1 To Len(s)
        c = AscW(Mid$(s, i, 1))
        If c < 33 Or c > 126 Then Exit Function
    Next i
    PlainAscii = True
End Function

' Text as UTF-8 bytes in b (sized to exactly the bytes); returns the count. A lone surrogate becomes U+FFFD.
Private Function Utf8Encode(ByVal s As String, ByRef b() As Byte) As Long
    Dim i As Long, n As Long, c As Long, d As Long
    If Len(s) = 0 Then Exit Function
    ReDim b(0 To Len(s) * 3 - 1)
    i = 1
    Do While i <= Len(s)
        c = AscW(Mid$(s, i, 1)) And &HFFFF&
        If c >= &HD800& And c <= &HDBFF& And i < Len(s) Then
            d = AscW(Mid$(s, i + 1, 1)) And &HFFFF&
            If d >= &HDC00& And d <= &HDFFF& Then
                c = &H10000 + (c - &HD800&) * &H400& + (d - &HDC00&)
                i = i + 1
            Else
                c = &HFFFD&
            End If
        ElseIf c >= &HD800& And c <= &HDFFF& Then
            c = &HFFFD&
        End If
        If c < &H80& Then
            b(n) = c
            n = n + 1
        ElseIf c < &H800& Then
            b(n) = &HC0& Or (c \ &H40&)
            b(n + 1) = &H80& Or (c And &H3F&)
            n = n + 2
        ElseIf c < &H10000 Then
            b(n) = &HE0& Or (c \ &H1000&)
            b(n + 1) = &H80& Or ((c \ &H40&) And &H3F&)
            b(n + 2) = &H80& Or (c And &H3F&)
            n = n + 3
        Else
            b(n) = &HF0& Or (c \ &H40000)
            b(n + 1) = &H80& Or ((c \ &H1000&) And &H3F&)
            b(n + 2) = &H80& Or ((c \ &H40&) And &H3F&)
            b(n + 3) = &H80& Or (c And &H3F&)
            n = n + 4
        End If
        i = i + 1
    Loop
    ReDim Preserve b(0 To n - 1)
    Utf8Encode = n
End Function

' The first n bytes of b as text. A byte order mark is skipped (the 0.757 macro's journals start with one); a broken
' or overlong sequence becomes U+FFFD and the good text around it is kept.
Private Function Utf8Decode(ByRef b() As Byte, ByVal n As Long) As String
    Dim i As Long, c As Long, need As Long, minV As Long, k As Long, ok As Boolean, out As String, p As Long
    If n <= 0 Then Exit Function
    If n >= 3 Then
        If b(0) = &HEF And b(1) = &HBB And b(2) = &HBF Then i = 3
    End If
    out = Space$(n)
    p = 1
    Do While i < n
        c = b(i)
        minV = 0
        If c < &H80 Then
            need = 0
        ElseIf c >= &HC2 And c <= &HDF Then
            need = 1
            c = c And &H1F
            minV = &H80
        ElseIf c >= &HE0 And c <= &HEF Then
            need = 2
            c = c And &HF
            minV = &H800
        ElseIf c >= &HF0 And c <= &HF4 Then
            need = 3
            c = c And &H7
            minV = &H10000
        Else
            need = -1
        End If
        If need = -1 Then
            c = &HFFFD&
            i = i + 1
        ElseIf need = 0 Then
            i = i + 1
        Else
            ok = (i + need <= n - 1)
            k = 1
            Do While ok And k <= need
                If (b(i + k) And &HC0) = &H80 Then
                    c = c * &H40& + (b(i + k) And &H3F)
                Else
                    ok = False
                End If
                k = k + 1
            Loop
            If ok Then
                If c < minV Or c > &H10FFFF Or (c >= &HD800& And c <= &HDFFF&) Then ok = False
            End If
            If ok Then
                i = i + need + 1
            Else
                c = &HFFFD&
                i = i + 1
            End If
        End If
        If c > &HFFFF& Then
            Mid(out, p, 1) = ChrW$(&HD800& + (c - &H10000) \ &H400&)
            Mid(out, p + 1, 1) = ChrW$(&HDC00& + ((c - &H10000) And &H3FF&))
            p = p + 2
        Else
            Mid(out, p, 1) = ChrW$(c)
            p = p + 1
        End If
    Loop
    Utf8Decode = Left$(out, p - 1)
End Function

' A file's bytes in b (exactly its size); returns the count. An empty file is 0 bytes and b is left alone.
Private Function ReadBytesFile(ByVal path As String, ByRef b() As Byte) As Long
    Dim f As Integer, n As Long, en As Long, ed As String
    f = FreeFile
    Open path For Binary Access Read As #f
    n = LOF(f)
    If n > 0 Then
        ReDim b(0 To n - 1)
        On Error Resume Next
        Get #f, , b
        en = Err.Number
        ed = Err.Description
        On Error GoTo 0
    End If
    Close #f
    If en <> 0 Then Err.Raise en, , ed
    ReadBytesFile = n
End Function

' The first n bytes of b as a new file (an old one is deleted first); closed before it returns, an error raised again.
Private Sub WriteBytesFile(ByVal path As String, ByRef b() As Byte, ByVal n As Long)
    Dim f As Integer, en As Long, ed As String
    If FileExists(path) Then Kill path
    f = FreeFile
    Open path For Binary Access Write As #f
    On Error Resume Next
    If n > 0 Then
        If UBound(b) <> n - 1 Then ReDim Preserve b(0 To n - 1)
        Put #f, , b
    End If
    en = Err.Number
    ed = Err.Description
    Err.Clear
    ' Review #7534: Close writes what is still buffered, so its error (a full disk) counts too.
    Close #f
    If en = 0 And Err.Number <> 0 Then
        en = Err.Number
        ed = Err.Description
    End If
    On Error GoTo 0
    If en <> 0 Then Err.Raise en, , ed
End Sub

' A file's text (UTF-8); "" when there is no such file.
Private Function FileText(ByVal path As String) As String
    Dim b() As Byte, n As Long
    If Not FileExists(path) Then Exit Function
    n = ReadBytesFile(path, b)
    FileText = Utf8Decode(b, n)
End Function

Private Function FirstLine(ByVal s As String) As String
    Dim p As Long
    p = InStr(1, s, vbLf)
    If p > 0 Then s = Left$(s, p - 1)
    p = InStr(1, s, vbCr)
    If p > 0 Then s = Left$(s, p - 1)
    FirstLine = Trim$(s)
End Function

Private Function FileExists(ByVal path As String) As Boolean
    Dim a As Long
    On Error GoTo Nope
    a = GetAttr(path)
    FileExists = ((a And vbDirectory) = 0)
Nope:
End Function

' Review #7534: a folder that is there but can't be read (permission denied 70, path/file access error 75) is an
' error, never "no folder": a journal in it must not be taken as absent (Forget, Get). Anything else is "not there".
Private Function FolderExists(ByVal path As String) As Boolean
    Dim a As Long, en As Long, ed As String
    On Error GoTo Nope
    a = GetAttr(path)
    FolderExists = ((a And vbDirectory) <> 0)
    Exit Function
Nope:
    en = Err.Number
    ed = Err.Description
    If en = 70 Or en = 75 Then Err.Raise en, , ed
End Function

' The folder, and its parent if that is missing too.
Private Sub EnsureFolder(ByVal folder As String)
    Dim p As Long
    If FolderExists(folder) Then Exit Sub
    p = InStrRev(folder, Sep())
    If p > 1 Then
        If Not FolderExists(Left$(folder, p - 1)) Then MkDir Left$(folder, p - 1)
    End If
    MkDir folder
End Sub

Private Sub KillIf(ByVal path As String)
    On Error Resume Next
    If Len(path) = 0 Then Exit Sub
    If FileExists(path) Then Kill path
End Sub

Private Function Sep() As String
    Sep = Application.PathSeparator
End Function

' Excel's temporary folder without a trailing separator; "" when Excel does not say.
Private Function TempFolder() As String
    Dim t As String
#If Mac Then
    t = Environ$("TMPDIR")
#Else
    t = Environ$("TEMP")
#End If
    Do While Len(t) > 1 And (Right$(t, 1) = "/" Or Right$(t, 1) = "\")
        t = Left$(t, Len(t) - 1)
    Loop
    TempFolder = t
End Function

' Where a Get's journal is kept: Windows %LOCALAPPDATA%\YoSched (as 0.757), a Mac ~/Library/Application Support/YoSched
' (inside Excel's own container); "" when Excel does not say.
Private Function JournalFolder() As String
    Dim h As String
#If Mac Then
    h = Environ$("HOME")
    If Len(h) > 0 Then JournalFolder = h & "/Library/Application Support/YoSched"
#Else
    h = Environ$("LOCALAPPDATA")
    If Len(h) > 0 Then JournalFolder = h & "\YoSched"
#End If
End Function

' The first journal file (get-<id>.txt) in the journal folder, found without a wildcard (a Mac's Dir takes none).
Private Function FirstJournal() As String
    Dim folder As String, f As String
    folder = JournalFolder()
    If Len(folder) = 0 Then Exit Function
    If Not FolderExists(folder) Then Exit Function
    f = Dir$(folder & Sep())
    Do While Len(f) > 0
        If LCase$(f) Like "get-?*.txt" Then
            FirstJournal = f
            Exit Function
        End If
        f = Dir$()
    Loop
End Function

' Waits n seconds. A Mac waits on the clock without DoEvents (no other button can start meanwhile); a clock that goes
' back ends the wait.
Private Sub WaitSeconds(ByVal n As Long)
#If Mac Then
    Dim t0 As Date, t As Date
    t0 = Now
    Do
        t = Now
        If t < t0 Then Exit Do
    Loop While DateDiff("s", t0, t) < n
#Else
    Application.Wait Now + TimeSerial(0, 0, n)
#End If
End Sub
`;

/** The macro module: CRLF line ends, ASCII only (VBA reads a .bas in the system code page). */
export function connectorMacro(address: string, platform: MacroPlatform): string {
  if (macroAddress(address, "") !== address) throw new Error("The schedule's address can't be written into the macro.");
  if (platform !== "windows" && platform !== "mac") throw new Error("The macro is made for Windows or a Mac.");
  return [headVba(address, platform), MAIN_VBA, GET_VBA, PLATFORM_VBA].join("\n").split("\n").join("\r\n");
}
