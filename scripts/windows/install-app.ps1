# Installs Jarvis as an app on Windows:
#  - "Jarvis" icon on the Desktop and in the Start menu (opens the dashboard in its own window)
#  - starts quietly when you log in, so the app opens instantly (skip with -NoAutostart)
#  - also replaces the old terminal shortcut from earlier versions
# Usage (from the repo folder):  npm run app:windows
param([switch]$NoAutostart, [int]$Port = 4777)
$ErrorActionPreference = "Stop"
$repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$node = (Get-Command node -ErrorAction Stop).Source
$bin = Join-Path $repo "bin\jarvis.mjs"
$icon = Join-Path $repo "assets\jarvis.ico"
$ps = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
$shell = New-Object -ComObject WScript.Shell

function New-JarvisShortcut([string]$Path, [string]$JarvisArgs) {
  $s = $shell.CreateShortcut($Path)
  $s.TargetPath = $ps
  $s.Arguments = "-NoProfile -WindowStyle Hidden -Command `"& '$node' '$bin' $JarvisArgs --port $Port`""
  $s.WorkingDirectory = $repo
  $s.IconLocation = "$icon,0"
  $s.WindowStyle = 7  # minimized: no console flash
  $s.Description = "Jarvis personal assistant"
  $s.Save()
}

$desktop = [Environment]::GetFolderPath("Desktop")
$programs = [Environment]::GetFolderPath("Programs")
New-JarvisShortcut (Join-Path $desktop "Jarvis.lnk") "app"
New-JarvisShortcut (Join-Path $programs "Jarvis.lnk") "app"
Write-Host "Added Jarvis to your Desktop and Start menu."

$startup = Join-Path ([Environment]::GetFolderPath("Startup")) "Jarvis (background).lnk"
if ($NoAutostart) {
  Remove-Item $startup -ErrorAction SilentlyContinue
} else {
  New-JarvisShortcut $startup "app --no-open"
  Write-Host "Jarvis will start quietly when you log in."
}

# Morning briefing + Sunday weekly review in Task Scheduler (safe to run again).
& (Join-Path $PSScriptRoot "install-briefing-task.ps1")

# Stop any Jarvis app that is still running from before this update.
Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -match 'jarvis\.mjs"?\s+app' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Milliseconds 500

# Start it now and open the window.
Start-Process -FilePath $ps -ArgumentList "-NoProfile -WindowStyle Hidden -Command `"& '$node' '$bin' app --port $Port`"" -WindowStyle Hidden
Write-Host "Opening Jarvis... (http://127.0.0.1:$Port)"
