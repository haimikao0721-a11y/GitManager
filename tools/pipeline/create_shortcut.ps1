param(
  [string]$Root = (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)),
  [string]$Name = 'Git管理器',
  [string]$OutDir = ([Environment]::GetFolderPath('Desktop'))
)

$distAppExe = Join-Path $Root 'dist\Git管理器.exe'
$rootAppExe = Join-Path $Root 'Git管理器.exe'
$appExe = if (Test-Path $distAppExe) {
  $distAppExe
} elseif (Test-Path $rootAppExe) {
  $rootAppExe
} else {
  $null
}

$launcher = Join-Path $Root 'dist\start.ps1'
if (-not (Test-Path $launcher)) {
  $launcher = Join-Path $Root 'start.ps1'
}
$shortcutPath = Join-Path $OutDir "$Name.lnk"
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)

if ($appExe) {
  $shortcut.TargetPath = $appExe
  $shortcut.Arguments = ''
  $shortcut.WorkingDirectory = Split-Path -Parent $appExe
  $shortcut.IconLocation = "$appExe,0"
} elseif (Test-Path $launcher) {
  $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  if (-not (Test-Path $powershell)) {
    $powershell = 'powershell.exe'
  }
  $shortcut.TargetPath = $powershell
  $shortcut.Arguments = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}"' -f $launcher
  $shortcut.WorkingDirectory = Split-Path -Parent $launcher
  $shortcut.WindowStyle = 7
  $coreExe = Join-Path $Root 'dist\gitcore.exe'
  $appIcon = Join-Path $Root 'assets\app.ico'
  if (Test-Path $coreExe) {
    $shortcut.IconLocation = "$coreExe,0"
  } elseif (Test-Path $appIcon) {
    $shortcut.IconLocation = "$appIcon,0"
  }
} else {
  throw "Launcher not found in $Root"
}

$shortcut.Description = 'Git管理器'
$shortcut.Save()
Write-Output $shortcutPath
