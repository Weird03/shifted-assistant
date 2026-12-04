# Starts the installed app with a real task terminal (Claude Code), quits or crashes it, shows what is
# still running from the install folder, then installs again over it. A teammate hit
# "Shifted Assistant cannot be closed" in exactly this situation.
param([string]$Mode = "quit", [switch]$OldKill)
$inst = Split-Path $env:APP_EXE
$out = "$env:RUNNER_TEMP\leftover-$Mode$(if ($OldKill) { '-oldkill' })"
New-Item -ItemType Directory -Force $out | Out-Null
$env:SHIFTED_SMOKE = $out
$env:SHIFTED_SMOKE_LEFTOVER = $Mode
$env:SHIFTED_SMOKE_PROJECT = "C:\Smoke Test\My Project\Shifted.uproject"
if ($OldKill) { $env:SHIFTED_SMOKE_OLD_KILL = "1" } else { Remove-Item Env:SHIFTED_SMOKE_OLD_KILL -ErrorAction SilentlyContinue }
$env:Path = "$env:USERPROFILE\.local\bin;$env:Path"

$p = Start-Process $env:APP_EXE -PassThru
$null = $p.Handle
if (-not $p.WaitForExit(120000)) { $p.Kill(); throw "app didn't finish" }
Start-Sleep 4
Get-Content "$out\report.json"

$left = @(Get-CimInstance Win32_Process | ? { $_.ExecutablePath -and $_.ExecutablePath.StartsWith("$inst\", 'OrdinalIgnoreCase') })
$claude = @(Get-CimInstance Win32_Process -Filter "Name='claude.exe'")
"--- after '$Mode' ($(if ($OldKill) { 'old stop' } else { 'new stop' })): $($left.Count) process(es) still running from the install folder, $($claude.Count) claude.exe"
$left + $claude | Format-Table ProcessId, ParentProcessId, Name, CommandLine -AutoSize -Wrap | Out-String -Width 400

$fail = $null
if ($Mode -eq "quit" -and -not $OldKill -and ($left.Count -or $claude.Count)) { $fail = "processes left running after a normal quit" }

$setup = (Get-ChildItem app/dist -Filter "Shifted-Assistant-Setup-*.exe" | Select-Object -First 1).FullName
$i = Start-Process $setup -ArgumentList "/S" -PassThru -Wait
"installer exit code: $($i.ExitCode)"
if ($i.ExitCode -ne 0) { $fail = "installing again failed (exit $($i.ExitCode)): the 'cannot be closed' case" }

Get-Process claude -ErrorAction SilentlyContinue | Stop-Process -Force
Get-CimInstance Win32_Process | ? { $_.ExecutablePath -and $_.ExecutablePath.StartsWith("$inst\", 'OrdinalIgnoreCase') } | % { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
if ($fail) { throw $fail }
