# Removes the Jarvis app icons and login autostart (your Jarvis folder is untouched).
$names = @(
  (Join-Path ([Environment]::GetFolderPath("Desktop")) "Jarvis.lnk"),
  (Join-Path ([Environment]::GetFolderPath("Programs")) "Jarvis.lnk"),
  (Join-Path ([Environment]::GetFolderPath("Startup")) "Jarvis (background).lnk")
)
foreach ($n in $names) { Remove-Item $n -ErrorAction SilentlyContinue }
Write-Host "Removed Jarvis shortcuts. Your data in the Jarvis folder is unchanged."
