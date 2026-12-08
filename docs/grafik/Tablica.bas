Attribute VB_Name = "Tablica"
' ================================================================
' Tablica -> Grafik podwykonawców (07.12.2026)
'
' Pobiera zlecenia tygodnia z tablicy (serwer na komputerze biurowym)
' i wpisuje je do arkusza tygodnia: za³adunek z kwotami (obrót, km,
' obrót podwykonawcy, zysk) i roz³adunek. Tylko zlecenia - notatki,
' pauzy, pozycje i zmiany kierowców wpisujecie rêcznie jak dot¹d.
'
' Zasady:
' - zlecenia z tablicy nadpisuje tablica (Ÿród³em jest aplikacja),
' - komórek, których makro nie wpisa³o, makro nie rusza,
' - zlecenie, w którym ktoœ coœ zmieni³ rêcznie, zostaje tak, jak jest
'   (makro ju¿ go nie aktualizuje ani nie usuwa),
' - tygodnie przed START_MONDAY zostaj¹ nietkniête.
'
' Co wpisa³o makro, pamiêta ukryty arkusz "_tablica".
'
' Uruchamianie:
' - samo przy otwarciu pliku i co AUTO_MINUTES minut (tylko na
'   komputerze biurowym, OFFICE_PC),
' - rêcznie: Alt+F8 -> TablicaTeraz.
' Arkusz bie¿¹cego tygodnia makro zak³ada samo (kopia ostatniego
' tygodnia, bez wpisów, z datami), nastêpnego - gdy s¹ w nim zlecenia.
' ================================================================
Option Explicit

Private Const TABLICA_URL As String = "http://127.0.0.1:3001/api/grafik/week?day="
Private Const OFFICE_PC As String = "ZETLOG015-PC"
Private Const START_MONDAY As String = "2026-12-07"
Private Const AUTO_MINUTES As Integer = 10
Private Const LOG_SHEET As String = "_tablica"
Private Const MAX_GROUPS As Integer = 12
Private Const LOG_COLS As Integer = 12

' Log: lg(kolumna, wiersz) - 1 tydzieñ (poniedzia³ek yyyy-mm-dd), 2 wiersz, 3 kolumna tekstu,
' 4 klucz wpisu, 5 zlecenie, 6 stan (A = makro, M = zmienione rêcznie), 7-11 formu³y piêciu
' komórek, 12 kiedy.
Private lg() As Variant
Private lgN As Long
Private lgDirty As Boolean

' Wpisy z tablicy dla jednego tygodnia.
Private evN As Long
Private evTruck() As String, evDay() As Integer, evKey() As String, evOrder() As String
Private evText() As String, evRev() As String, evKm() As String, evCost() As String, evFerry() As String
Private truckOfPlate As Object
Private feedMonday As String

Private nextRun As Date
Private busy As Boolean
Private changes As Long
Private notPlaced As String
Private summary As String

' ---------------------------------------------------------------- uruchamianie

Public Sub TablicaTeraz()
    RunSync False
End Sub

Public Sub TablicaAutoStart()
    If UCase$(Environ$("COMPUTERNAME")) <> OFFICE_PC Then Exit Sub
    ScheduleNext 5
End Sub

Public Sub TablicaAuto()
    nextRun = 0
    RunSync True
    ScheduleNext AUTO_MINUTES * 60
End Sub

Public Sub TablicaAutoStop()
    On Error Resume Next
    If nextRun <> 0 Then Application.OnTime nextRun, "TablicaAuto", , False
    nextRun = 0
End Sub

Private Sub ScheduleNext(seconds As Long)
    On Error Resume Next
    If nextRun <> 0 Then Application.OnTime nextRun, "TablicaAuto", , False
    nextRun = Now + seconds / 86400#
    Application.OnTime nextRun, "TablicaAuto"
End Sub

' ---------------------------------------------------------------- g³ówna pêtla

Private Sub RunSync(silent As Boolean)
    If busy Then Exit Sub
    busy = True
    changes = 0
    notPlaced = ""
    summary = ""
    Dim problems As String
    Dim ok As Boolean
    Dim oldEvents As Boolean, oldScreen As Boolean
    oldEvents = Application.EnableEvents
    oldScreen = Application.ScreenUpdating
    ' Arkusz, na którym ktoœ pracuje, zostaje na wierzchu (nowe arkusze siê nie narzucaj¹).
    Dim prevSheet As Object
    If ActiveWorkbook Is ThisWorkbook Then Set prevSheet = ActiveSheet
    On Error GoTo failed

    Dim thisMonday As Date, monday As Date, w As Integer
    thisMonday = Date - Weekday(Date, vbMonday) + 1
    LoadLog

    For w = -1 To 1
        monday = thisMonday + 7 * w
        If monday >= IsoToDate(START_MONDAY) Then
            Dim body As String
            If Not HttpGet(TABLICA_URL & DateToIso(monday), body) Then
                problems = problems & "Brak po³¹czenia z tablic¹ (dzia³a tylko na komputerze biurowym, gdy serwer tablicy jest w³¹czony)." & vbLf
                Exit For
            End If
            If Not ParseFeed(body) Then
                problems = problems & "Tablica odpowiedzia³a niepe³nymi danymi - spróbuj jeszcze raz." & vbLf
                Exit For
            End If

            Dim ws As Worksheet, found As Integer
            Set ws = FindWeekSheet(monday, found)
            If found > 1 Then
                problems = problems & "Tydzieñ od " & Format(monday, "dd.mm.yyyy") & ": " & found & _
                    " arkusze maj¹ tê datê poniedzia³ku w A5 - popraw daty, makro pominê³o ten tydzieñ." & vbLf
            Else
                If ws Is Nothing And (w = 0 Or (w = 1 And evN > 0)) Then
                    Application.EnableEvents = False
                    Application.ScreenUpdating = False
                    Set ws = CreateWeekSheet(monday)
                    Application.EnableEvents = oldEvents
                End If
                If Not ws Is Nothing Then SyncSheet ws, monday
            End If
        End If
    Next w

    If lgDirty Then SaveLog
    ok = True

finish:
    On Error Resume Next
    If Not prevSheet Is Nothing Then
        If Not ActiveSheet Is prevSheet Then prevSheet.Activate
    End If
    On Error GoTo 0
    Application.EnableEvents = oldEvents
    Application.ScreenUpdating = oldScreen
    busy = False
    If changes > 0 Then
        On Error Resume Next
        If Not ThisWorkbook.AutoSaveOn Then ThisWorkbook.Save
        On Error GoTo 0
    End If
    Dim msg As String
    If ok Then
        msg = "Tablica " & Format(Now, "hh:mm") & ": zmian " & changes
        If Not silent And summary <> "" Then msg = msg & vbLf & vbLf & summary
    Else
        msg = "Tablica: b³¹d"
    End If
    If notPlaced <> "" Then problems = problems & "Nie zmieœci³o siê (oba wiersze dnia zajête):" & vbLf & notPlaced
    If silent Then
        Application.StatusBar = msg & IIf(problems <> "", " - s¹ uwagi: Alt+F8 -> TablicaTeraz", "")
        On Error Resume Next
        Application.OnTime Now + TimeValue("00:00:20"), "ClearStatusBar"
        On Error GoTo 0
    Else
        MsgBox msg & IIf(problems <> "", vbLf & vbLf & problems, ""), IIf(problems <> "", vbExclamation, vbInformation), "Tablica"
    End If
    Exit Sub

failed:
    problems = problems & "B³¹d makra: " & Err.Description & vbLf
    ok = False
    Resume finish
End Sub

' ---------------------------------------------------------------- jeden arkusz tygodnia

Private Sub SyncSheet(ws As Worksheet, monday As Date)
    Dim weekId As String
    weekId = DateToIso(monday)
    FixDates ws, monday
    Dim nNew As Long, nUpd As Long, nDel As Long, nTrucks As Long

    ' Kolumny aut: nag³ówek w wierszu 1 ("KNS9890W (kierowca)") co 5 kolumn od B.
    Dim colOfTruck As Object
    Set colOfTruck = CreateObject("Scripting.Dictionary")
    Dim g As Integer, c As Long, plate As String
    For g = 0 To MAX_GROUPS - 1
        c = 2 + g * 5
        plate = NormPlate(PlateOf(CStr(ws.Cells(1, c).Value)))
        If plate <> "" Then
            If truckOfPlate.Exists(plate) Then
                If Not colOfTruck.Exists(truckOfPlate(plate)) Then
                    colOfTruck.Add truckOfPlate(plate), c
                    nTrucks = nTrucks + 1
                End If
            End If
        End If
    Next g

    ' 1. Wpisy makra zmienione rêcznie -> zlecenie zostaje, jak jest.
    Dim i As Long, k As Integer
    For i = 1 To lgN
        If lg(1, i) = weekId And lg(6, i) = "A" Then
            For k = 0 To 4
                If CStr(ws.Cells(CLng(lg(2, i)), CLng(lg(3, i)) + k).Formula) <> CStr(lg(7 + k, i)) Then
                    lg(6, i) = "M"
                    lgDirty = True
                    Exit For
                End If
            Next k
        End If
    Next i
    Dim frozen As Object
    Set frozen = CreateObject("Scripting.Dictionary")
    For i = 1 To lgN
        If lg(6, i) = "M" Then
            If Not frozen.Exists(CStr(lg(5, i))) Then frozen.Add CStr(lg(5, i)), True
        End If
    Next i

    ' Wpisy z tablicy po kluczu.
    Dim evIndex As Object
    Set evIndex = CreateObject("Scripting.Dictionary")
    Dim e As Long
    For e = 1 To evN
        If Not evIndex.Exists(evKey(e)) Then evIndex.Add evKey(e), e
    Next e
    Dim handled() As Boolean
    ReDim handled(0 To evN)

    ' 2. Wpisy makra w tym tygodniu: zostaj¹ / aktualizacja / usuniêcie.
    Dim keep() As Boolean
    ReDim keep(0 To lgN)
    Dim r As Long, wantCol As Long, wantRow As Long
    For i = 1 To lgN
        keep(i) = True
        If lg(1, i) = weekId And lg(6, i) = "A" Then
            r = CLng(lg(2, i))
            c = CLng(lg(3, i))
            e = 0
            If evIndex.Exists(CStr(lg(4, i))) Then e = evIndex(CStr(lg(4, i)))
            If e > 0 Then
                If frozen.Exists(evOrder(e)) Or Not colOfTruck.Exists(evTruck(e)) Then
                    e = 0
                Else
                    wantCol = colOfTruck(evTruck(e))
                    ' Ten sam dzieñ i to samo auto: aktualizacja na miejscu.
                    If wantCol <> c Or (r - 4) \ 2 <> evDay(e) Then e = 0
                End If
            End If
            If e = 0 Then
                If Not frozen.Exists(CStr(lg(5, i))) Then
                    ws.Range(ws.Cells(r, c), ws.Cells(r, c + 4)).ClearContents
                    changes = changes + 1
                    nDel = nDel + 1
                    keep(i) = False
                    lgDirty = True
                End If
            Else
                handled(e) = True
                If WriteEvent(ws, r, c, e, i) Then
                    changes = changes + 1
                    nUpd = nUpd + 1
                End If
            End If
        End If
    Next i
    CompactLog keep

    ' 3. Nowe wpisy: pierwszy wolny z dwóch wierszy dnia.
    For e = 1 To evN
        If Not handled(e) And Not frozen.Exists(evOrder(e)) And colOfTruck.Exists(evTruck(e)) Then
            c = colOfTruck(evTruck(e))
            wantRow = 0
            For r = 4 + 2 * evDay(e) To 5 + 2 * evDay(e)
                If RowFree(ws, r, c) Then
                    wantRow = r
                    Exit For
                End If
            Next r
            If wantRow = 0 Then
                notPlaced = notPlaced & "- " & ws.Name & ", " & PlateOf(CStr(ws.Cells(1, c).Value)) & ", " & _
                    Format(monday + evDay(e), "dd.mm") & ": " & evText(e) & vbLf
            Else
                AddLogRow weekId, wantRow, c, evKey(e), evOrder(e)
                WriteEvent ws, wantRow, c, e, lgN
                changes = changes + 1
                nNew = nNew + 1
            End If
        End If
    Next e

    Dim nFrozen As Long
    For e = 1 To evN
        If frozen.Exists(evOrder(e)) Then nFrozen = nFrozen + 1
    Next e
    summary = summary & "Tydzieñ " & Application.WorksheetFunction.IsoWeekNum(monday) & " - arkusz " & ws.Name & ": " & _
        "z tablicy " & evN & ", auta " & nTrucks & ", dopisane " & nNew & ", zmienione " & nUpd & ", usuniête " & nDel & _
        IIf(nFrozen > 0, ", poprawione rêcznie (bez zmian) " & nFrozen, "") & vbLf
End Sub

' Wpisuje piêæ komórek wpisu e w wierszu r od kolumny c; zapamiêtuje w logu (wiersz i).
' Zwraca True, gdy coœ siê zmieni³o.
Private Function WriteEvent(ws As Worksheet, r As Long, c As Long, e As Long, i As Long) As Boolean
    Dim want(0 To 4) As String
    want(0) = evText(e)
    want(1) = evRev(e)
    want(2) = evKm(e)
    want(3) = evCost(e)
    If evRev(e) <> "" And evCost(e) <> "" Then
        want(4) = "=" & ws.Cells(r, c + 1).Address(False, False) & "-" & ws.Cells(r, c + 3).Address(False, False)
        If evFerry(e) <> "" Then want(4) = want(4) & "-" & evFerry(e)
    Else
        want(4) = ""
    End If

    ' Bez zmian wzglêdem tego, co makro wpisa³o ostatnio (log = odczyt z Excela po zapisie)?
    Dim k As Integer
    If CStr(lg(7, i)) = want(0) And SameNum(lg(8, i), want(1)) And SameFormula(lg(9, i), want(2)) _
        And SameNum(lg(10, i), want(3)) And SameFormula(lg(11, i), want(4)) Then
        WriteEvent = False
        Exit Function
    End If

    If want(0) = "" Then
        ws.Cells(r, c).ClearContents
    Else
        ws.Cells(r, c).Value = want(0)
    End If
    For k = 1 To 4
        If want(k) = "" Then
            ws.Cells(r, c + k).ClearContents
        Else
            ws.Cells(r, c + k).Formula = want(k)
        End If
    Next k
    For k = 0 To 4
        lg(7 + k, i) = CStr(ws.Cells(r, c + k).Formula)
    Next k
    lg(12, i) = Format(Now, "yyyy-mm-dd hh:mm")
    lgDirty = True
    WriteEvent = True
End Function

Private Function SameNum(logged As Variant, want As String) As Boolean
    If CStr(logged) = "" Or want = "" Then
        SameNum = (CStr(logged) = want)
    Else
        SameNum = (Abs(Val(CStr(logged)) - Val(want)) < 0.005)
    End If
End Function

Private Function SameFormula(logged As Variant, want As String) As Boolean
    SameFormula = (Replace(UCase$(CStr(logged)), " ", "") = Replace(UCase$(want), " ", ""))
End Function

Private Function RowFree(ws As Worksheet, r As Long, c As Long) As Boolean
    Dim k As Integer
    RowFree = True
    For k = 0 To 4
        If CStr(ws.Cells(r, c + k).Formula) <> "" Then
            RowFree = False
            Exit Function
        End If
    Next k
End Function

' ---------------------------------------------------------------- arkusze tygodni

' Data z komórki: prawdziwa data albo tekst "7.12.2026" / "07.12.2026". 0 = brak.
Private Function CellDate(v As Variant) As Long
    Dim p() As String
    CellDate = 0
    If VarType(v) = vbDate Then
        CellDate = CLng(Int(CDbl(v)))
    ElseIf VarType(v) = vbString Then
        p = Split(Trim$(CStr(v)), ".")
        If UBound(p) = 2 Then
            If IsNumeric(p(0)) And IsNumeric(p(1)) And IsNumeric(p(2)) And Len(p(2)) = 4 Then
                On Error Resume Next
                CellDate = CLng(DateSerial(CInt(p(2)), CInt(p(1)), CInt(p(0))))
                On Error GoTo 0
            End If
        End If
    End If
End Function

' Arkusz, którego A5 to ten poniedzia³ek. found = ile takich arkuszy.
Private Function FindWeekSheet(monday As Date, ByRef found As Integer) As Worksheet
    Dim ws As Worksheet
    found = 0
    For Each ws In ThisWorkbook.Worksheets
        If ws.Name <> LOG_SHEET Then
            If CellDate(ws.Range("A5").Value) = CLng(monday) Then
                found = found + 1
                Set FindWeekSheet = ws
            End If
        End If
    Next ws
    If found <> 1 Then Set FindWeekSheet = Nothing
End Function

' Arkusz z najpóŸniejszym poniedzia³kiem w A5 (przy remisie - ten bardziej na prawo).
Private Function LatestWeekSheet() As Worksheet
    Dim ws As Worksheet, d As Long, best As Long
    best = 0
    For Each ws In ThisWorkbook.Worksheets
        If ws.Name <> LOG_SHEET And ws.Visible = xlSheetVisible Then
            d = CellDate(ws.Range("A5").Value)
            If d > 0 And d >= best Then
                best = d
                Set LatestWeekSheet = ws
            End If
        End If
    Next ws
End Function

' Nowy tydzieñ: kopia ostatniego tygodnia (nag³ówki aut zostaj¹), dni puste, daty od poniedzia³ku.
Private Function CreateWeekSheet(monday As Date) As Worksheet
    Dim src As Worksheet, ws As Worksheet
    Set src = LatestWeekSheet()
    If src Is Nothing Then Exit Function
    If CellDate(src.Range("A5").Value) > CLng(monday) Then Exit Function

    Dim oldAlerts As Boolean
    oldAlerts = Application.DisplayAlerts
    Application.DisplayAlerts = False
    src.Copy After:=src
    Application.DisplayAlerts = oldAlerts
    Set ws = ThisWorkbook.Sheets(src.Index + 1)

    Dim baseName As String, nm As String, n As Integer
    baseName = "Tydzien_" & Format(Application.WorksheetFunction.IsoWeekNum(monday), "00") & "_(" & Year(monday + 3) & ")"
    nm = baseName
    n = 1
    Do While SheetExists(nm)
        n = n + 1
        nm = baseName & "_" & n
    Loop
    ws.Name = nm

    Dim lastCol As Long, g As Integer
    lastCol = 6
    For g = 0 To MAX_GROUPS - 1
        If Trim$(CStr(ws.Cells(1, 2 + g * 5).Value)) <> "" Then lastCol = 6 + g * 5
    Next g
    ws.Range(ws.Cells(4, 2), ws.Cells(17, lastCol)).ClearContents
    FixDates ws, monday
    changes = changes + 1
    Set CreateWeekSheet = ws
End Function

Private Sub FixDates(ws As Worksheet, monday As Date)
    ' Prawdziwe daty (tak¿e w miejsce dat wpisanych jako tekst).
    Dim d As Integer, v As Variant
    For d = 0 To 6
        v = ws.Cells(5 + 2 * d, 1).Value
        If VarType(v) <> vbDate Or CellDate(v) <> CLng(monday + d) Then
            ws.Cells(5 + 2 * d, 1).Value = monday + d
            changes = changes + 1
        End If
    Next d
End Sub

Private Function SheetExists(nm As String) As Boolean
    Dim sh As Object
    On Error Resume Next
    Set sh = ThisWorkbook.Sheets(nm)
    SheetExists = Not sh Is Nothing
    On Error GoTo 0
End Function

' ---------------------------------------------------------------- log (ukryty arkusz _tablica)

Private Function LogSheet() As Worksheet
    Dim ws As Worksheet
    On Error Resume Next
    Set ws = ThisWorkbook.Worksheets(LOG_SHEET)
    On Error GoTo 0
    If ws Is Nothing Then
        Dim oldEvents As Boolean
        oldEvents = Application.EnableEvents
        Application.EnableEvents = False
        Set ws = ThisWorkbook.Worksheets.Add(After:=ThisWorkbook.Sheets(ThisWorkbook.Sheets.Count))
        ws.Name = LOG_SHEET
        ws.Range("A1:L1").Value = Array("tydzien", "wiersz", "kolumna", "klucz", "zlecenie", "stan", _
            "tekst", "obrot", "km", "obrot podwykonawcy", "zysk", "kiedy")
        ws.Visible = xlSheetVeryHidden
        Application.EnableEvents = oldEvents
    End If
    Set LogSheet = ws
End Function

Private Sub LoadLog()
    Dim ws As Worksheet, last As Long, i As Long, k As Integer, data As Variant
    Set ws = LogSheet()
    last = ws.Cells(ws.Rows.Count, 1).End(xlUp).Row
    lgN = 0
    ReDim lg(1 To LOG_COLS, 1 To 16)
    lgDirty = False
    If last < 2 Then Exit Sub
    data = ws.Range(ws.Cells(2, 1), ws.Cells(last, LOG_COLS)).Value
    For i = 1 To last - 1
        If CStr(data(i, 1)) <> "" Then
            AddLogRow StripQuote(CStr(data(i, 1))), CLng(data(i, 2)), CLng(data(i, 3)), StripQuote(CStr(data(i, 4))), StripQuote(CStr(data(i, 5)))
            For k = 6 To LOG_COLS
                lg(k, lgN) = StripQuote(CStr(data(i, k)))
            Next k
        End If
    Next i
    lgDirty = False
End Sub

Private Sub SaveLog()
    Dim ws As Worksheet, i As Long, k As Integer, out() As Variant, last As Long
    Set ws = LogSheet()
    last = ws.Cells(ws.Rows.Count, 1).End(xlUp).Row
    If last >= 2 Then ws.Range(ws.Cells(2, 1), ws.Cells(last, LOG_COLS)).ClearContents
    If lgN > 0 Then
        ReDim out(1 To lgN, 1 To LOG_COLS)
        For i = 1 To lgN
            For k = 1 To LOG_COLS
                ' Wszystko poza wierszem i kolumn¹ jako tekst (apostrof): daty, numery zleceñ
                ' i formu³y z grafiku nie mog¹ siê zamieniæ w daty ani policzyæ.
                If k = 2 Or k = 3 Then
                    out(i, k) = lg(k, i)
                Else
                    out(i, k) = "'" & CStr(lg(k, i))
                End If
            Next k
        Next i
        ws.Range(ws.Cells(2, 1), ws.Cells(lgN + 1, LOG_COLS)).Value = out
    End If
    lgDirty = False
End Sub

Private Function StripQuote(s As String) As String
    If Left$(s, 1) = "'" Then StripQuote = Mid$(s, 2) Else StripQuote = s
End Function

Private Sub AddLogRow(wk As String, r As Long, c As Long, key As String, orderNo As String)
    lgN = lgN + 1
    If lgN > UBound(lg, 2) Then
        ReDim Preserve lg(1 To LOG_COLS, 1 To UBound(lg, 2) * 2)
    End If
    lg(1, lgN) = wk
    lg(2, lgN) = r
    lg(3, lgN) = c
    lg(4, lgN) = key
    lg(5, lgN) = orderNo
    lg(6, lgN) = "A"
    Dim k As Integer
    For k = 7 To LOG_COLS
        lg(k, lgN) = ""
    Next k
    lgDirty = True
End Sub

Private Sub CompactLog(keep() As Boolean)
    Dim i As Long, j As Long, k As Integer, n As Long
    n = lgN
    j = 0
    For i = 1 To n
        If keep(i) Then
            j = j + 1
            If j <> i Then
                For k = 1 To LOG_COLS
                    lg(k, j) = lg(k, i)
                Next k
            End If
        End If
    Next i
    lgN = j
End Sub

' ---------------------------------------------------------------- dane z tablicy

Private Function ParseFeed(body As String) As Boolean
    Dim lines() As String, f() As String, i As Long, ended As Boolean, expected As Long
    evN = 0
    ReDim evTruck(0 To 0): ReDim evDay(0 To 0): ReDim evKey(0 To 0): ReDim evOrder(0 To 0)
    ReDim evText(0 To 0): ReDim evRev(0 To 0): ReDim evKm(0 To 0): ReDim evCost(0 To 0): ReDim evFerry(0 To 0)
    Set truckOfPlate = CreateObject("Scripting.Dictionary")
    feedMonday = ""

    lines = Split(Replace(body, vbCr, ""), vbLf)
    If UBound(lines) < 0 Then Exit Function
    If Left$(lines(0), 7) <> "GRAFIK" & vbTab Then Exit Function
    For i = 1 To UBound(lines)
        If lines(i) <> "" Then
            f = Split(lines(i), vbTab)
            Select Case f(0)
                Case "WEEK"
                    feedMonday = f(1)
                Case "TRUCK"
                    Dim p As Variant
                    For Each p In Split(f(2), ",")
                        If NormPlate(CStr(p)) <> "" And Not truckOfPlate.Exists(NormPlate(CStr(p))) Then truckOfPlate.Add NormPlate(CStr(p)), f(1)
                    Next p
                Case "EV"
                    If UBound(f) >= 9 Then
                        evN = evN + 1
                        ReDim Preserve evTruck(0 To evN): ReDim Preserve evDay(0 To evN)
                        ReDim Preserve evKey(0 To evN): ReDim Preserve evOrder(0 To evN)
                        ReDim Preserve evText(0 To evN): ReDim Preserve evRev(0 To evN)
                        ReDim Preserve evKm(0 To evN): ReDim Preserve evCost(0 To evN)
                        ReDim Preserve evFerry(0 To evN)
                        evTruck(evN) = f(1)
                        evDay(evN) = CInt(f(2))
                        evKey(evN) = f(3)
                        evOrder(evN) = f(4)
                        evText(evN) = f(5)
                        evRev(evN) = f(6)
                        evKm(evN) = f(7)
                        evCost(evN) = f(8)
                        evFerry(evN) = f(9)
                    End If
                Case "END"
                    ended = True
                    expected = CLng(f(1))
            End Select
        End If
    Next i
    ParseFeed = ended And expected = evN And feedMonday <> ""
End Function

Private Function HttpGet(url As String, ByRef body As String) As Boolean
    Dim http As Object
    On Error GoTo fail
    Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
    http.setTimeouts 2000, 2000, 10000, 30000
    http.Open "GET", url, False
    http.send
    If http.Status <> 200 Then GoTo fail
    body = Utf8Text(http.responseBody)
    HttpGet = True
    Exit Function
fail:
    HttpGet = False
End Function

Private Function Utf8Text(bytes As Variant) As String
    Dim st As Object
    Set st = CreateObject("ADODB.Stream")
    st.Type = 1
    st.Open
    st.Write bytes
    st.Position = 0
    st.Type = 2
    st.Charset = "utf-8"
    Utf8Text = st.ReadText
    st.Close
End Function

' ---------------------------------------------------------------- drobiazgi

Private Function PlateOf(header As String) As String
    Dim pos As Long
    pos = InStr(header, "(")
    If pos > 0 Then PlateOf = Trim$(Left$(header, pos - 1)) Else PlateOf = Trim$(header)
End Function

Private Function NormPlate(s As String) As String
    NormPlate = UCase$(Replace(Replace(Replace(s, " ", ""), "-", ""), Chr(160), ""))
End Function

Private Function IsoToDate(s As String) As Date
    IsoToDate = DateSerial(CInt(Left$(s, 4)), CInt(Mid$(s, 6, 2)), CInt(Mid$(s, 9, 2)))
End Function

Private Function DateToIso(d As Date) As String
    DateToIso = Format(Year(d), "0000") & "-" & Format(Month(d), "00") & "-" & Format(Day(d), "00")
End Function
