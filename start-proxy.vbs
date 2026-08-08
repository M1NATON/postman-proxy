' start-proxy.vbs — скрытый запуск postman-proxy (без окна терминала)
' двойной клик = прокси стартует в фоне. Если уже запущен — ничего не делает.
Option Explicit
Dim sh, fso, dir, rc, node
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)

' порт уже занят? тогда не дублируем
rc = sh.Run("cmd /c netstat -ano ^| findstr ""8317"" ^| findstr ""LISTENING"" >nul", 0, True)
If rc = 0 Then
  WScript.Quit
End If

' путь к node: Program Files, иначе из PATH
node = sh.ExpandEnvironmentStrings("%ProgramFiles%\nodejs\node.exe")
If Not fso.FileExists(node) Then node = "node"

sh.CurrentDirectory = dir
sh.Run """" & node & """ postman-proxy.mjs", 0, False
