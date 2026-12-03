# Runs the installed app in smoke-test mode and takes a real desktop screenshot while it's open
# (the window buttons are drawn by Windows, so only a desktop shot shows them).
param([string]$Out, [string]$Scale = "1")
New-Item -ItemType Directory -Force $Out | Out-Null
$env:SHIFTED_SMOKE = $Out
$env:SHIFTED_SMOKE_SCALE = $Scale
$env:SHIFTED_SMOKE_ENGINE = "C:\Program Files\Fake Epic\UE_5.8\Engine\Binaries\Win64\UnrealEditor.exe"
$env:SHIFTED_SMOKE_PROJECT = "C:\Smoke Test\My Project\Shifted.uproject"
$env:SHIFTED_SMOKE_ENGINE_LOG = "C:\smoke\engine-$Scale.json"
$env:SHIFTED_SMOKE_MARKETPLACE = "C:\Smoke Test\market place"
$env:Path = "$env:USERPROFILE\.local\bin;$env:Path"
Remove-Item $env:SHIFTED_SMOKE_ENGINE_LOG -ErrorAction SilentlyContinue

$p = Start-Process $env:APP_EXE -PassThru
$null = $p.Handle  # keeps the exit code readable
Start-Sleep 9
try {
  Add-Type -AssemblyName System.Windows.Forms, System.Drawing
  $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
  [System.Drawing.Graphics]::FromImage($bmp).CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
  $bmp.Save("$Out\desktop.png")
} catch { "desktop screenshot failed: $_" }
if (-not $p.WaitForExit(180000)) { $p.Kill(); throw "app did not finish the smoke test" }
$report = Get-Content "$Out\report.json" -Raw -ErrorAction SilentlyContinue
$report
if (-not $report) { throw "no report: the app crashed before finishing (exit $($p.ExitCode))" }
if (-not ($report | ConvertFrom-Json).ok) { throw "smoke test failed" }
if ($p.ExitCode -ne 0) { "::warning::all checks passed, but the app exited with code $($p.ExitCode) while closing" }
