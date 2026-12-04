; Before installing over an existing copy, close anything still running from the install folder.
; A task terminal's host (node-pty's OpenConsole.exe lives in the install folder) can outlive the app,
; and the stock check then says "Shifted Assistant cannot be closed" although the app itself isn't running.
; the stock check below needs these; they're only included automatically when there's no custom macro
!include "getProcessInfo.nsh"
Var pid

!macro customCheckAppRunning
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -C "Get-CimInstance -ClassName Win32_Process | ? { $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith('$INSTDIR\', 'OrdinalIgnoreCase') -and $$_.ProcessId -ne $$PID } | % { & $$env:SystemRoot\System32\taskkill.exe /PID $$_.ProcessId /T /F *> $$null }"`
  Pop $0
  Sleep 800
  ; then the usual check (it retries and only asks you if something still won't close)
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
!macroend
