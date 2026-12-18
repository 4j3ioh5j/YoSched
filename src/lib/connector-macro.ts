/**
 * Card #1029 S1: the Excel macro a person downloads from the Spreadsheet connector dialog. Built in the
 * browser from the address of the schedule page they are on (origin + basePath + /<company>/<schedule>),
 * so no host is written in YoSched's source and the macro reaches the schedule it was downloaded from.
 *
 * Windows desktop Excel (WinHttp). YoSchedSetup asks for the address and the person's connector key and
 * keeps them for their Windows user (SaveSetting: the registry under HKCU), never in a workbook; the
 * macro file itself holds no key. YoSchedTestConnection calls GET <address>/api/connector/ping.
 *
 * Card #1029 S2: YoSchedSendWorkbook sends a copy of the active workbook to POST <address>/api/connector/file
 * for the person's Merge with a file dialog. It never saves or closes their workbook: SaveCopyAs writes a temp
 * copy, which is opened hidden with macros and events OFF and saved as a plain .xlsx (FileFormat 51, so no
 * macros travel). A workbook with a password to open, or with Excel 4.0 macro sheets (which macro security
 * does not switch off — review #7364), is refused before any copy. One cleanup path, on success and on
 * error, restores Excel's settings and deletes both temp files. The key goes only in the Authorization header.
 *
 * Card #1029 S3: after a 200, Send records (HKCU) the sent copy's sha256, the workbook's FullName and the time.
 * YoSchedGetFromYoSched writes the cells YoSched prepared (GET <address>/api/connector/writes, a key with the Get
 * scope) into THAT workbook, sets its YoSchedExport stamp, saves it with proof, and only then marks the export as
 * saved (POST /api/connector/confirm). The order and the rules are the approved plan's (_scratch/1029-plan-s3.md,
 * r2, r3, review #7467):
 *   a journal (UTF-8, %LOCALAPPDATA%\YoSched) is written and closed before the first cell write; every write,
 *   then the stamp, then a re-check of the writes, the anchors and the stamp; Save, proven by Saved = True AND a
 *   later "Last Save Time"; a re-check after the save; the journal deleted; the confirm.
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

/**
 * Card #1029 S3: YoSchedGetFromYoSched and its helpers (VBA, appended to the module). String.raw: a backslash is
 * written as itself (the journal's folder, the list's escapes).
 */
const GET_VBA = String.raw`' ---- Card #1029 S3: Get from YoSched ----
' Writes the cells YoSched prepared into the workbook you sent, sets the YoSchedExport stamp, saves the workbook
' with proof, and only then tells YoSched it was saved. The stamp is in the open workbook when this returns ONLY
' if a save of exactly that state was proven; otherwise every cell and the stamp are put back.
Public Sub YoSchedGetFromYoSched()
    Dim addr As String, key As String, wb As Workbook, http As Object, body As String, why As String, msg As String
    Dim jPath As String, lastSha As String, lastName As String, stampWas As Boolean, stampOld As String
    Dim i As Long, c As Range, phase As Long, oldEvents As Boolean, nCells As Long, changes As Long, leftOut As String
    addr = GetSetting(APP_NAME, SECTION_NAME, "Address", "")
    key = GetSetting(APP_NAME, SECTION_NAME, "Key", "")
    If Len(addr) = 0 Or Len(key) = 0 Then
        MsgBox "Run YoSchedSetup first.", vbExclamation, TITLE
        Exit Sub
    End If
    ' Step 1: a Get that never reached a proven save is put back first; no new Get until it is.
    If Len(Dir$(JournalFolder() & "\get-*.txt")) > 0 Then
        RecoverJournal
        Exit Sub
    End If
    Set wb = ActiveWorkbook
    If wb Is Nothing Then
        MsgBox "Open the workbook you sent, then run YoSchedGetFromYoSched again.", vbExclamation, TITLE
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
    On Error GoTo NetFailed
    Set http = CreateObject("WinHttp.WinHttpRequest.5.1")
    http.SetTimeouts 10000, 10000, 60000, 60000
    http.Open "GET", addr & "/api/connector/writes", False
    http.Option(6) = False ' a redirect (such as to the sign-in page) is shown, never followed
    http.SetRequestHeader "Authorization", "Bearer " & key
    http.SetRequestHeader "Accept", "text/plain"
    http.Send
    body = http.ResponseText
    On Error GoTo 0
    If http.Status >= 300 And http.Status < 400 Then
        MsgBox "YoSched did not take the call (it answered " & http.Status & "). Get the macro again from Import/Export > Connect.", vbExclamation, TITLE
        Exit Sub
    ElseIf http.Status <> 200 Then
        MsgBox "YoSched answered " & http.Status & ": " & JsonText(body, "error"), vbExclamation, TITLE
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
    jPath = JournalFolder() & "\get-" & gExportId & ".txt"
    oldEvents = Application.EnableEvents
    On Error GoTo Failed
    JournalWrite jPath, "YOSCHED-GET-JOURNAL" & vbTab & "1" & vbTab & Esc(wb.FullName) & vbTab & gExportId & vbTab & _
        Format$(Now, "yyyy-mm-dd hh:nn:ss") & vbTab & IIf(stampWas, "1", "0") & vbTab & Esc(stampOld) & vbLf & body
    If Len(Dir$(jPath)) = 0 Then Err.Raise vbObjectError + 513, , "the record of this Get could not be written"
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
    If Len(Dir$(jPath)) > 0 Then Kill jPath
    On Error GoTo 0
    Application.EnableEvents = oldEvents
    MsgBox msg & " Nothing was changed.", vbExclamation, TITLE
    Exit Sub
RollbackFailed:
    Application.EnableEvents = oldEvents
    MsgBox msg & vbCrLf & vbCrLf & "Not every cell could be put back (" & Err.Description & "). Do not save this workbook: run YoSchedGetFromYoSched again to restore it.", vbCritical, TITLE
    Exit Sub
NetFailed:
    MsgBox "Could not reach YoSched: " & Err.Description, vbExclamation, TITLE
End Sub

' Step 12: only after a proven, re-checked save. A refusal leaves the saved workbook as it is: its stamp marks it
' as saved the next time it is sent and imported.
Private Sub ConfirmGet(ByVal addr As String, ByVal key As String, ByVal name As String)
    Dim http As Object, body As String
    On Error GoTo Failed
    Set http = CreateObject("WinHttp.WinHttpRequest.5.1")
    http.SetTimeouts 10000, 10000, 60000, 60000
    http.Open "POST", addr & "/api/connector/confirm", False
    http.Option(6) = False
    http.SetRequestHeader "Authorization", "Bearer " & key
    http.SetRequestHeader "Content-Type", "application/json"
    http.SetRequestHeader "Accept", "application/json"
    http.Send "{""exportId"":""" & gExportId & """}"
    body = http.ResponseText
    If http.Status = 200 Then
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
Private Sub RecoverJournal()
    Dim f As String, jPath As String, jText As String, p As Long, head() As String, wb As Workbook, fullName As String
    Dim stampWas As Boolean, stampOld As String, nCells As Long, changes As Long, leftOut As String, why As String, oldEvents As Boolean
    f = Dir$(JournalFolder() & "\get-*.txt")
    jPath = JournalFolder() & "\" & f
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
    Set wb = ActiveWorkbook
    If wb Is Nothing Then GoTo OtherBook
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
        If Not gRef(i) Like "[A-Z]*#" Then Exit Function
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
Private Function SheetCell(ByVal wb As Workbook, ByVal i As Long) As Range
    Dim ws As Worksheet
    On Error Resume Next
    Set ws = wb.Worksheets(gSheet(i))
    If ws Is Nothing Then Exit Function
    If StrComp(ws.Name, gSheet(i), vbBinaryCompare) <> 0 Then Exit Function
    Set SheetCell = ws.Range(gRef(i))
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
    If DateDiff("s", t0, Now) < 2 Then Application.Wait Now + TimeSerial(0, 0, 2) ' a second save in the same second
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

Private Function JournalFolder() As String
    JournalFolder = Environ$("LOCALAPPDATA") & "\YoSched"
End Function

' UTF-8 (sheet names and texts in any language), written and closed before it returns.
Private Sub JournalWrite(ByVal path As String, ByVal s As String)
    Dim st As Object
    If Len(Dir$(JournalFolder(), vbDirectory)) = 0 Then MkDir JournalFolder()
    Set st = CreateObject("ADODB.Stream")
    st.Type = 2
    st.Charset = "utf-8"
    st.Open
    st.WriteText s
    st.SaveToFile path, 2 ' adSaveCreateOverWrite
    st.Close
End Sub

Private Function JournalRead(ByVal path As String) As String
    Dim st As Object, s As String
    Set st = CreateObject("ADODB.Stream")
    st.Type = 2
    st.Charset = "utf-8"
    st.Open
    st.LoadFromFile path
    s = st.ReadText
    st.Close
    If Left$(s, 1) = ChrW$(&HFEFF) Then s = Mid$(s, 2)
    JournalRead = s
End Function
`;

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
    `' 3. Run YoSchedSendWorkbook with your workbook active: a copy of it (as .xlsx, without macros) goes to`,
    `'    YoSched; open Import there and choose Use it. Your workbook is not saved or closed.`,
    `' 4. Run YoSchedGetFromYoSched after "Prepare for Get" in YoSched's Export: it writes YoSched's cells into the`,
    `'    workbook you sent, saves it, and marks it as saved in YoSched (a key with Get is needed).`,
    `' A key is made in YoSched (Import/Export > Connect) and is shown only once.`,
    `Option Explicit`,
    ``,
    `Private Const APP_NAME As String = "YoSched"`,
    `Private Const SECTION_NAME As String = "Connector"`,
    `Private Const DEFAULT_ADDRESS As String = "${A}"`,
    `Private Const TITLE As String = "YoSched connector"`,
    ``,
    `' Card #1029 S3: the list of cells YoSched prepared for Get (filled by ParseList).`,
    `Private gN As Long, gWrites As Long`,
    `Private gExportId As String, gSha As String, gStamp As String, gFile As String`,
    `Private gT() As String, gSheet() As String, gRef() As String, gOK() As String, gOR() As String, gNK() As String, gNT() As String`,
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
    `        MsgBox "That is not a connector key. Make one in YoSched: Import/Export > Connect.", vbExclamation, TITLE`,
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
    `            "Key: " & JsonText(body, "keyName") & ", works until " & Left$(JsonText(body, "keyExpires"), 10) & "." & vbCrLf & _`,
    `            IIf(InStr(1, body, Chr$(34) & "get" & Chr$(34) & ":true", vbBinaryCompare) > 0, "It can send and Get.", "It can only send."), vbInformation, TITLE`,
    `    ElseIf http.Status >= 300 And http.Status < 400 Then`,
    `        MsgBox "YoSched did not take the call (it answered " & http.Status & "). Get the macro again from Import/Export > Connect.", vbExclamation, TITLE`,
    `    Else`,
    `        MsgBox "YoSched answered " & http.Status & ": " & JsonText(body, "error"), vbExclamation, TITLE`,
    `    End If`,
    `    Exit Sub`,
    `Failed:`,
    `    MsgBox "Could not reach YoSched: " & Err.Description, vbExclamation, TITLE`,
    `End Sub`,
    ``,
    `Public Sub YoSchedSendWorkbook()`,
    `    Dim addr As String, key As String, wb As Workbook, copyWb As Workbook, http As Object`,
    `    Dim ext As String, stamp As String, tmpCopy As String, tmpXlsx As String, body As String, errText As String`,
    `    Dim oldSec As Long, oldEvents As Boolean, oldAlerts As Boolean, changed As Boolean, f As Integer, data() As Byte`,
    `    addr = GetSetting(APP_NAME, SECTION_NAME, "Address", "")`,
    `    key = GetSetting(APP_NAME, SECTION_NAME, "Key", "")`,
    `    If Len(addr) = 0 Or Len(key) = 0 Then`,
    `        MsgBox "Run YoSchedSetup first.", vbExclamation, TITLE`,
    `        Exit Sub`,
    `    End If`,
    `    Set wb = ActiveWorkbook`,
    `    If wb Is Nothing Then`,
    `        MsgBox "Open the workbook to send, then run YoSchedSendWorkbook again.", vbExclamation, TITLE`,
    `        Exit Sub`,
    `    End If`,
    `    If wb.HasPassword Then`,
    `        MsgBox "This workbook has a password to open, so a copy can't be sent. Remove the password, or send a copy without one.", vbExclamation, TITLE`,
    `        Exit Sub`,
    `    End If`,
    `    If wb.Excel4MacroSheets.Count + wb.Excel4IntlMacroSheets.Count > 0 Then`,
    `        MsgBox "This workbook has Excel 4.0 macro sheets; YoSched can't take a copy of it safely. Remove them, or send a copy without them.", vbExclamation, TITLE`,
    `        Exit Sub`,
    `    End If`,
    `    ext = ".xlsx"`,
    `    If InStrRev(wb.Name, ".") > 0 Then ext = Mid$(wb.Name, InStrRev(wb.Name, "."))`,
    `    Randomize`,
    `    stamp = Environ$("TEMP") & "\\YoSched-" & Format$(Now, "yyyymmddhhnnss") & "-" & CStr(Int(Rnd * 1000000))`,
    `    tmpCopy = stamp & ext`,
    `    tmpXlsx = stamp & "-send.xlsx"`,
    `    oldSec = Application.AutomationSecurity`,
    `    oldEvents = Application.EnableEvents`,
    `    oldAlerts = Application.DisplayAlerts`,
    `    On Error GoTo Failed`,
    `    wb.SaveCopyAs tmpCopy`,
    `    changed = True`,
    `    Application.AutomationSecurity = 3 ' msoAutomationSecurityForceDisable: the copy's macros never run`,
    `    Application.EnableEvents = False`,
    `    Application.DisplayAlerts = False`,
    `    Set copyWb = Workbooks.Open(Filename:=tmpCopy, UpdateLinks:=0, ReadOnly:=True, AddToMru:=False)`,
    `    copyWb.SaveAs Filename:=tmpXlsx, FileFormat:=51`,
    `    copyWb.Close SaveChanges:=False`,
    `    Set copyWb = Nothing`,
    `    f = FreeFile`,
    `    Open tmpXlsx For Binary Access Read As #f`,
    `    ReDim data(0 To LOF(f) - 1)`,
    `    Get #f, , data`,
    `    Close #f`,
    `    f = 0`,
    `    Set http = CreateObject("WinHttp.WinHttpRequest.5.1")`,
    `    http.SetTimeouts 10000, 10000, 120000, 120000 ' before Open, as WinHttp documents`,
    `    http.Open "POST", addr & "/api/connector/file", False`,
    `    http.Option(6) = False ' a redirect (such as to the sign-in page) is shown, never followed`,
    `    http.SetRequestHeader "Authorization", "Bearer " & key`,
    `    http.SetRequestHeader "Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"`,
    `    http.SetRequestHeader "X-YoSched-File-Name", UrlEncodeUtf8(wb.Name)`,
    `    http.SetRequestHeader "Accept", "application/json"`,
    `    http.Send data`,
    `    body = http.ResponseText`,
    `    If http.Status = 200 Then`,
    `        ' Card #1029 S3: Get writes only into this workbook, and only while YoSched holds exactly this copy.`,
    `        SaveSetting APP_NAME, SECTION_NAME, "LastSendSha", JsonText(body, "sha256")`,
    `        SaveSetting APP_NAME, SECTION_NAME, "LastSendFullName", wb.FullName`,
    `        SaveSetting APP_NAME, SECTION_NAME, "LastSendAt", Format$(Now, "yyyy-mm-dd hh:nn:ss")`,
    `        If MsgBox("Sent " & JsonText(body, "name") & " to " & JsonText(body, "schedule") & " (" & JsonNumber(body, "sheets") & " sheets)." & vbCrLf & _`,
    `            "In YoSched open Import and choose Use it. It is kept for " & JsonNumber(body, "hours") & " hours." & vbCrLf & vbCrLf & _`,
    `            "Open the schedule in your browser now?", vbInformation + vbYesNo, TITLE) = vbYes Then wb.FollowHyperlink addr`,
    `    ElseIf http.Status >= 300 And http.Status < 400 Then`,
    `        errText = "YoSched did not take the call (it answered " & http.Status & "). Get the macro again from Import/Export > Connect."`,
    `    Else`,
    `        errText = "YoSched answered " & http.Status & ": " & JsonText(body, "error")`,
    `    End If`,
    `Cleanup:`,
    `    On Error Resume Next`,
    `    If f <> 0 Then Close #f`,
    `    If Not copyWb Is Nothing Then copyWb.Close SaveChanges:=False`,
    `    If changed Then`,
    `        Application.AutomationSecurity = oldSec`,
    `        Application.EnableEvents = oldEvents`,
    `        Application.DisplayAlerts = oldAlerts`,
    `    End If`,
    `    If Len(Dir$(tmpCopy)) > 0 Then Kill tmpCopy`,
    `    If Len(Dir$(tmpXlsx)) > 0 Then Kill tmpXlsx`,
    `    On Error GoTo 0`,
    `    If Len(errText) > 0 Then MsgBox errText, vbExclamation, TITLE`,
    `    Exit Sub`,
    `Failed:`,
    `    errText = "Could not send the workbook: " & Err.Description`,
    `    Resume Cleanup`,
    `End Sub`,
    ``,
    `' A header value: the text as UTF-8, every byte but A-Z a-z 0-9 - . _ ~ written as %XX.`,
    `Private Function UrlEncodeUtf8(ByVal s As String) As String`,
    `    Dim st As Object, b() As Byte, i As Long, c As Long, out As String`,
    `    If Len(s) = 0 Then Exit Function`,
    `    Set st = CreateObject("ADODB.Stream")`,
    `    st.Type = 2`,
    `    st.Charset = "utf-8"`,
    `    st.Open`,
    `    st.WriteText s`,
    `    st.Position = 0`,
    `    st.Type = 1`,
    `    st.Position = 3 ' after the byte order mark`,
    `    b = st.Read`,
    `    st.Close`,
    `    For i = LBound(b) To UBound(b)`,
    `        c = b(i)`,
    `        If (c >= 48 And c <= 57) Or (c >= 65 And c <= 90) Or (c >= 97 And c <= 122) Or c = 45 Or c = 46 Or c = 95 Or c = 126 Then`,
    `            out = out & Chr$(c)`,
    `        Else`,
    `            out = out & "%" & Right$("0" & Hex$(c), 2)`,
    `        End If`,
    `    Next i`,
    `    UrlEncodeUtf8 = out`,
    `End Function`,
    ``,
    `' The digits of the number "name" in YoSched's flat JSON answer.`,
    `Private Function JsonNumber(ByVal json As String, ByVal name As String) As String`,
    `    Dim p As Long, i As Long, c As String, out As String`,
    `    p = InStr(1, json, Chr$(34) & name & Chr$(34) & ":", vbBinaryCompare)`,
    `    If p = 0 Then Exit Function`,
    `    i = p + Len(name) + 3`,
    `    Do While i <= Len(json)`,
    `        c = Mid$(json, i, 1)`,
    `        If c Like "[0-9]" Then out = out & c Else Exit Do`,
    `        i = i + 1`,
    `    Loop`,
    `    JsonNumber = out`,
    `End Function`,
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
    ...GET_VBA.split("\n"),
  ];
  return lines.join("\r\n");
}
