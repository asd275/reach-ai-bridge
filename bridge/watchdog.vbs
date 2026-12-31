' Reach AI Bridge watchdog
' Keeps everything ASCII on purpose: VBScript reads .vbs as ANSI, so UTF-8
' comments get mangled and can break parsing.
'
' Runs from Task Scheduler every few minutes. If the local bridge stops
' answering /health it relaunches start-hidden.vbs silently.
' It never kills processes: a port that is already bound but unhealthy is
' left alone on purpose, because guessing which process to kill is worse
' than reporting a dead bridge.
Option Explicit

Dim fso, sh, scriptDir, http, healthy
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = scriptDir

healthy = False
On Error Resume Next
Set http = CreateObject("MSXML2.XMLHTTP.6.0")
http.open "GET", "http://127.0.0.1:8787/health", False
http.setTimeouts 2000, 2000, 2000, 3000
http.send
If Err.Number = 0 Then
  If http.status = 200 Then healthy = True
End If
Err.Clear
On Error GoTo 0

If Not healthy Then
  sh.Run "wscript.exe """ & scriptDir & "\start-hidden.vbs""", 0, False
End If
