# Removes the scheduled Jarvis morning briefing.
Unregister-ScheduledTask -TaskName "Jarvis Morning Briefing" -Confirm:$false -ErrorAction SilentlyContinue
Write-Host "Removed Jarvis Morning Briefing (if it existed)."
