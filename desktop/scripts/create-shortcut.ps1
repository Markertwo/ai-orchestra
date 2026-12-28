# Creates (or refreshes) the "AI Orchestra" shortcut on your Desktop.
#   powershell -ExecutionPolicy Bypass -File desktop\scripts\create-shortcut.ps1
#   ... -Hotkey "CTRL+ALT+K"     use another global hotkey
#   ... -NoHotkey                no hotkey, icon only
# Re-run it if you ever move the ai-orchestra folder. (ASCII only on purpose: PowerShell 5.1 reads
# scripts without a BOM in the ANSI code page.)
param(
  [string]$Hotkey = "CTRL+ALT+O",
  [switch]$NoHotkey
)
$ErrorActionPreference = "Stop"

$desktopApp = Split-Path -Parent $PSScriptRoot
$electron = Join-Path $desktopApp "node_modules\electron\dist\electron.exe"
$icon = Join-Path $desktopApp "assets\icon.ico"
if (-not (Test-Path $electron)) { throw "Electron is not installed. Run 'npm install' in $desktopApp first." }
if (-not (Test-Path $icon)) { throw "Missing $icon. Run: python desktop\scripts\make-icon.py" }

$link = Join-Path ([Environment]::GetFolderPath("Desktop")) "AI Orchestra.lnk"
$shell = New-Object -ComObject WScript.Shell
$s = $shell.CreateShortcut($link)
$s.TargetPath = $electron
$s.Arguments = "."
$s.WorkingDirectory = $desktopApp
$s.IconLocation = "$icon,0"
$s.Description = "AI Orchestra - Claude leads, Codex executes"
$s.WindowStyle = 1
if ($NoHotkey) { $s.Hotkey = "" } else { $s.Hotkey = $Hotkey }
$s.Save()

Write-Output "Created: $link"
Write-Output ("Hotkey : " + $(if ($NoHotkey) { "(none)" } else { $Hotkey }))
