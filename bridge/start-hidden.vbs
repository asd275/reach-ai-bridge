' 无垠学堂 AI 桥 · 隐藏窗口静默启动
' 用相对自身位置的方式找 server.js，换目录、换机器都不用改
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = scriptDir
sh.Run "node.exe """ & scriptDir & "\server.js""", 0, False