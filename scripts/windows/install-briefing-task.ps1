# Schedules Jarvis to write your morning briefing every day and a weekly review every Sunday (Windows Task Scheduler).
# Usage (from the repo folder):  npm run schedule:windows            -> 07:00 daily
#                                npm run schedule:windows -- -Time 06:30
# The briefing is saved to <vault>\daily\<date>.md. If the PC was off at that time,
# it runs as soon as you log in. Remove with: npm run unschedule:windows
param(
  [string]$Time = "07:00",
  [string]$Vault = $(if ($env:JARVIS_VAULT) { $env:JARVIS_VAULT } else { Join-Path $env:USERPROFILE "Jarvis" })
)
$ErrorActionPreference = "Stop"
$repo = Resolve-Path (Join-Path $PSScriptRoot "..\..")
$node = (Get-Command node -ErrorAction Stop).Source
$bin = Join-Path $repo "bin\jarvis.mjs"
if (-not (Test-Path (Join-Path $Vault "preferences.json"))) {
  throw "No Jarvis vault at $Vault. Run: jarvis init --name <you>"
}
$action = New-ScheduledTaskAction -Execute $node -Argument "`"$bin`" briefing --save --vault `"$Vault`"" -WorkingDirectory $repo
$trigger = New-ScheduledTaskTrigger -Daily -At $Time
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 5)
Register-ScheduledTask -TaskName "Jarvis Morning Briefing" -Action $action -Trigger $trigger -Settings $settings `
  -Description "Writes the Jarvis morning briefing to $Vault\daily" -Force | Out-Null
Write-Host "Scheduled: Jarvis Morning Briefing daily at $Time -> $Vault\daily\<date>.md"

# Weekly review every Sunday at 18:00 -> <vault>\reviews\<year>-W<week>.md
$reviewAction = New-ScheduledTaskAction -Execute $node -Argument "`"$bin`" review --save --vault `"$Vault`"" -WorkingDirectory $repo
$reviewTrigger = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Sunday -At "18:00"
Register-ScheduledTask -TaskName "Jarvis Weekly Review" -Action $reviewAction -Trigger $reviewTrigger -Settings $settings `
  -Description "Writes the Jarvis weekly review to $Vault\reviews" -Force | Out-Null
Write-Host "Scheduled: Jarvis Weekly Review every Sunday at 18:00 -> $Vault\reviews"
Write-Host "Run it now to test: Start-ScheduledTask -TaskName 'Jarvis Morning Briefing'"
