' Hermes autostart (login) - GLB sidecar guard
'
' Design notes:
' 1) This file is deliberately pure ASCII. The earlier version referenced
'    "Hermes<Chinese>.js"; saved as GBK/ANSI the Chinese characters turned into
'    literal "?" characters, so VBScript looked for a file that does not exist
'    and the guard never started. That is why Hermes / Ollama stayed down
'    after clicking the desktop shortcut.
' 2) The guard script is now referenced by its ASCII name "hermes-guard.js".
'
' Steps: wait up to 60s for the guard, then start it, then verify Hermes API.

Option Explicit

On Error Resume Next

Dim fso  : Set fso  = CreateObject("Scripting.FileSystemObject")
Dim sh   : Set sh   = CreateObject("Wscript.Shell")
Dim http : Set http = CreateObject("MSXML2.XMLHTTP")

Dim base   : base   = fso.GetParentFolderName(WScript.ScriptFullName)
Dim nodeExe: nodeExe = fso.BuildPath(base, "node\node.exe")
Dim guardJs: guardJs = fso.BuildPath(base, "hermes-guard.js")

sh.CurrentDirectory = base

' 1) Probe whether Hermes is already serving.
Dim i : i = 0
Do While i < 12
    http.Open "GET", "http://127.0.0.1:17841/health", False
    http.SetTimeouts 2000, 2000, 2000, 2000
    http.Send
    If Err.Number = 0 Then
        If http.Status = 200 Then
            WScript.Quit 0
        End If
    End If
    Err.Clear
    WScript.Sleep 2000
    i = i + 1
Loop

' 2) Hermes is not up: start the guard if the script exists.
If fso.FileExists(guardJs) Then
    sh.Run """" & nodeExe & """ """ & guardJs & """", 0, False
Else
    ' Fall back to launching the service directly.
    sh.CurrentDirectory = fso.BuildPath(base, "Hermes")
    sh.Run """" & nodeExe & """ src\hermes.js", 0, False
End If

' 3) Give the stack time to come up, then report.
WScript.Sleep 8000
