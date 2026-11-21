# Starts the tarmac server (hidden) every time you sign in to Windows, by
# putting a shortcut in your Startup folder. No admin rights needed.
#
#   Install:  powershell -ExecutionPolicy Bypass -File server\install-autostart.ps1
#   Remove:   powershell -ExecutionPolicy Bypass -File server\install-autostart.ps1 -Remove
param([switch]$Remove)

$link = Join-Path ([Environment]::GetFolderPath('Startup')) 'tarmac-server.lnk'
if ($Remove) {
  Remove-Item $link -ErrorAction SilentlyContinue
  "Removed $link"
  return
}

$node   = (Get-Command node -ErrorAction Stop).Source
$server = Join-Path $PSScriptRoot 'server.js'

$shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($link)
$shortcut.TargetPath       = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$shortcut.Arguments        = "-NoProfile -WindowStyle Hidden -Command `"& '$node' '$server'`""
$shortcut.WorkingDirectory = Split-Path $PSScriptRoot -Parent
$shortcut.WindowStyle      = 7   # minimized, so nothing flashes on sign-in
$shortcut.Description      = 'tarmac local server'
$shortcut.Save()

"Created $link"
"tarmac will start at next sign-in. To start it now:  node `"$server`""
