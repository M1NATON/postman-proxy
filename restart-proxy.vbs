' restart-proxy.vbs — перезапуск postman-proxy (стоп + скрытый старт)
Option Explicit
Dim sh, fso, dir, node
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)

' стоп
sh.Run "powershell -NoProfile -WindowStyle Hidden -Command ""$p=(Get-NetTCPConnection -LocalPort 8317 -State Listen -ErrorAction SilentlyContinue).OwningProcess; if($p){Stop-Process -Id $p -Force}""", 0, True

' старт
node = sh.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe")
If Not fso.FileExists(node) Then node = "node"
sh.CurrentDirectory = dir
sh.Run """" & node & """ postman-proxy.mjs", 0, False
