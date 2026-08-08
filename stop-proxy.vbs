' stop-proxy.vbs — останавливает postman-proxy (процесс, слушающий порт 8317)
Option Explicit
Dim sh
Set sh = CreateObject("WScript.Shell")
sh.Run "powershell -NoProfile -WindowStyle Hidden -Command ""$p=(Get-NetTCPConnection -LocalPort 8317 -State Listen -ErrorAction SilentlyContinue).OwningProcess; if($p){Stop-Process -Id $p -Force}""", 0, True
