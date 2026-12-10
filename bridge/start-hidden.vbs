' Reach AI Bridge - silent hidden launcher
' Keeps everything ASCII on purpose: VBScript reads .vbs as ANSI, so UTF-8
' comments get mangled and can break parsing.
'
' Node lookup: prefer a system-installed node.exe, fall back to PATH.
' PATH-only is unreliable because sandbox runtimes prepend their own node,
' and that path contains a build hash that changes on upgrade.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = scriptDir

candidates = Array( _
  "C:\Program Files\nodejs\node.exe", _
  "C:\Program Files (x86)\nodejs\node.exe", _
  fso.BuildPath(sh.ExpandEnvironmentStrings("%LOCALAPPDATA%"), "Programs\nodejs\node.exe") )

nodeExe = "node.exe"
For Each p In candidates
  If fso.FileExists(p) Then
    nodeExe = """" & p & """"
    Exit For
  End If
Next

sh.Run nodeExe & " """ & scriptDir & "\server.js""", 0, False