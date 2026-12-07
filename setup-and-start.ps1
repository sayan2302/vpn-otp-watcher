$ErrorActionPreference = 'Stop'

$ProjectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$StartVbs = Join-Path $ProjectRoot 'start-hidden.vbs'
$RunRegPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$RunRegName = 'VpnOtpWatcher'

if (-not (Test-Path $RunRegPath)) {
    New-Item -Path $RunRegPath -Force | Out-Null
}
Set-ItemProperty -Path $RunRegPath -Name $RunRegName -Value "wscript.exe `"$StartVbs`"" -Type String
Write-Host "Registered Windows startup entry: $RunRegName"

Start-Process wscript.exe -ArgumentList "`"$StartVbs`""
Write-Host "Started VPN OTP Watcher in the system tray."
