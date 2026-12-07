[CmdletBinding()]
param(
    [switch]$SmokeTestToast
)

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

Add-Type -TypeDefinition @"
using System.Collections.Concurrent;
using System.Diagnostics;

public class ProcessOutputCollector {
    public readonly ConcurrentQueue<string> OutLines = new ConcurrentQueue<string>();
    public readonly ConcurrentQueue<string> ErrLines = new ConcurrentQueue<string>();

    public void Attach(Process p) {
        p.OutputDataReceived += (s, e) => {
            if (!string.IsNullOrWhiteSpace(e.Data)) {
                OutLines.Enqueue(e.Data);
            }
        };
        p.ErrorDataReceived += (s, e) => {
            if (!string.IsNullOrWhiteSpace(e.Data)) {
                ErrLines.Enqueue(e.Data);
            }
        };
        p.BeginOutputReadLine();
        p.BeginErrorReadLine();
    }
}
"@

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProjectRoot = Split-Path -Parent $ScriptDir
$WatcherScript = Join-Path $ScriptDir 'watcher.js'
$StartVbs = Join-Path $ProjectRoot 'start-hidden.vbs'
$DataDir = Join-Path $env:LOCALAPPDATA 'VpnOtpWatcher'
if (-not (Test-Path $DataDir)) {
    New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
}
$TrayLogPath = Join-Path $DataDir 'tray.log'
$RunRegPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$RunRegName = 'VpnOtpWatcher'

function Write-TrayLog {
    param([string]$Message)
    try {
        $ts = (Get-Date).ToString('o')
        Add-Content -Path $TrayLogPath -Value "$ts $Message" -Encoding UTF8
    } catch {
        # Ignore logging errors
    }
}

function Show-Toast {
    param(
        [string]$Title,
        [string]$Body,
        [System.Windows.Forms.NotifyIcon]$FallbackIcon = $null
    )

    try {
        [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
        [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null

        $escapedTitle = [System.Security.SecurityElement]::Escape($Title)
        $escapedBody = [System.Security.SecurityElement]::Escape($Body)

        $toastXmlString = @"
<toast duration="short">
  <visual>
    <binding template="ToastGeneric">
      <text>$escapedTitle</text>
      <text>$escapedBody</text>
    </binding>
  </visual>
</toast>
"@

        $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
        $xml.LoadXml($toastXmlString)
        $toast = New-Object Windows.UI.Notifications.ToastNotification $xml
        $appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
        $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId)
        $notifier.Show($toast)
        return $true
    } catch {
        Write-TrayLog "WinRT toast failed: $($_.Exception.Message)"
        if ($FallbackIcon -ne $null) {
            $FallbackIcon.BalloonTipTitle = $Title
            $FallbackIcon.BalloonTipText = $Body
            $FallbackIcon.ShowBalloonTip(4000)
        }
        return $false
    }
}

if ($SmokeTestToast) {
    $ok = Show-Toast -Title 'VPN OTP Watcher Ready' -Body 'Toast notification test succeeded.'
    Write-Output "SmokeTestToast=$ok"
    exit 0
}

# Single-instance mutex guard
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, 'Local\MediAssistVpnOtpWatcherMutex', [ref]$createdNew)
if (-not $createdNew) {
    Show-Toast -Title 'VPN OTP Watcher Already Running' -Body 'Check your Windows system tray (near the clock).' | Out-Null
    exit 0
}

function New-TrayIconBitmap {
    param([System.Drawing.Color]$BgColor)
    $bmp = New-Object System.Drawing.Bitmap 32, 32
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.Clear([System.Drawing.Color]::Transparent)

    $brush = New-Object System.Drawing.SolidBrush $BgColor
    $g.FillEllipse($brush, 1, 1, 30, 30)

    $pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::White), 2
    $g.DrawEllipse($pen, 1, 1, 30, 30)

    $font = New-Object System.Drawing.Font ('Segoe UI', 8, [System.Drawing.FontStyle]::Bold)
    $textBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::White)
    $sf = New-Object System.Drawing.StringFormat
    $sf.Alignment = [System.Drawing.StringAlignment]::Center
    $sf.LineAlignment = [System.Drawing.StringAlignment]::Center
    $g.DrawString('OTP', $font, $textBrush, (New-Object System.Drawing.RectangleF(0, 1, 32, 31)), $sf)

    $g.Dispose()
    $brush.Dispose()
    $pen.Dispose()
    $font.Dispose()
    $textBrush.Dispose()
    $sf.Dispose()

    $hIcon = $bmp.GetHicon()
    $icon = [System.Drawing.Icon]::FromHandle($hIcon)
    $bmp.Dispose()
    return $icon
}

function Find-NodeExe {
    $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $fallback = 'C:\nvm4w\nodejs\node.exe'
    if (Test-Path $fallback) { return $fallback }
    throw 'node.exe not found on PATH or C:\nvm4w\nodejs\node.exe'
}

function Test-AutoStartEnabled {
    try {
        $prop = Get-ItemProperty -Path $RunRegPath -Name $RunRegName -ErrorAction SilentlyContinue
        return $null -ne $prop
    } catch {
        return $false
    }
}

function Set-AutoStartEnabled {
    param([bool]$Enable)
    if ($Enable) {
        if (-not (Test-Path $RunRegPath)) {
            New-Item -Path $RunRegPath -Force | Out-Null
        }
        $cmdValue = "wscript.exe `"$StartVbs`""
        Set-ItemProperty -Path $RunRegPath -Name $RunRegName -Value $cmdValue -Type String
    } else {
        Remove-ItemProperty -Path $RunRegPath -Name $RunRegName -ErrorAction SilentlyContinue
    }
}

$iconWatching = New-TrayIconBitmap -BgColor ([System.Drawing.Color]::FromArgb(255, 16, 124, 16))
$iconPaused   = New-TrayIconBitmap -BgColor ([System.Drawing.Color]::FromArgb(255, 110, 110, 110))
$iconAlert    = New-TrayIconBitmap -BgColor ([System.Drawing.Color]::FromArgb(255, 202, 80, 16))

$notifyIcon = New-Object System.Windows.Forms.NotifyIcon
$notifyIcon.Icon = $iconWatching
$notifyIcon.Text = 'VPN OTP Watcher - Starting...'
$notifyIcon.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$statusItem = New-Object System.Windows.Forms.ToolStripMenuItem 'Status: Starting...'
$statusItem.Enabled = $false

$checkNowItem = New-Object System.Windows.Forms.ToolStripMenuItem 'Copy Latest OTP Now'
$pauseItem = New-Object System.Windows.Forms.ToolStripMenuItem 'Pause Watching'
$loginItem = New-Object System.Windows.Forms.ToolStripMenuItem 'Sign In / Open Gmail'
$autoStartItem = New-Object System.Windows.Forms.ToolStripMenuItem 'Start Automatically on Login'
$autoStartItem.Checked = Test-AutoStartEnabled
$logsItem = New-Object System.Windows.Forms.ToolStripMenuItem 'Open Data & Logs Folder'
$exitItem = New-Object System.Windows.Forms.ToolStripMenuItem 'Exit'

[void]$menu.Items.Add($statusItem)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add($checkNowItem)
[void]$menu.Items.Add($pauseItem)
[void]$menu.Items.Add($loginItem)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add($autoStartItem)
[void]$menu.Items.Add($logsItem)
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
[void]$menu.Items.Add($exitItem)

$notifyIcon.ContextMenuStrip = $menu

$script:isPaused = $false
$script:isExiting = $false
$script:watcherProc = $null
$script:lastRestartAt = [DateTime]::MinValue
$script:collector = New-Object ProcessOutputCollector

function Send-WatcherCommand {
    param([string]$Cmd)
    try {
        if ($script:watcherProc -and -not $script:watcherProc.HasExited) {
            $json = (@{ cmd = $Cmd } | ConvertTo-Json -Compress)
            $script:watcherProc.StandardInput.WriteLine($json)
            $script:watcherProc.StandardInput.Flush()
        }
    } catch {
        Write-TrayLog "Failed to send command '$Cmd': $($_.Exception.Message)"
    }
}

function Start-WatcherProcess {
    $nodeExe = Find-NodeExe
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $nodeExe
    $psi.Arguments = "`"$WatcherScript`""
    $psi.WorkingDirectory = $ProjectRoot
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8

    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi

    [void]$proc.Start()
    $script:collector.Attach($proc)
    $script:watcherProc = $proc
    Write-TrayLog "Started watcher PID $($proc.Id)"
}

function Set-TrayTooltip {
    param([string]$Text)
    if ($Text.Length -gt 63) {
        $Text = $Text.Substring(0, 60) + '...'
    }
    $notifyIcon.Text = $Text
}

function Update-UiState {
    param([string]$State)
    switch ($State) {
        'watching' {
            $script:isPaused = $false
            $notifyIcon.Icon = $iconWatching
            Set-TrayTooltip 'VPN OTP Watcher - Watching Gmail'
            $statusItem.Text = 'Status: Watching Gmail'
            $pauseItem.Text = 'Pause Watching'
        }
        'paused' {
            $script:isPaused = $true
            $notifyIcon.Icon = $iconPaused
            Set-TrayTooltip 'VPN OTP Watcher - Paused'
            $statusItem.Text = 'Status: Paused'
            $pauseItem.Text = 'Resume Watching'
        }
        'login_open' {
            $notifyIcon.Icon = $iconAlert
            Set-TrayTooltip 'VPN OTP Watcher - Sign In Open'
            $statusItem.Text = 'Status: Sign-in Window Open'
        }
        'auth_required' {
            $notifyIcon.Icon = $iconAlert
            Set-TrayTooltip 'VPN OTP Watcher - Sign-in Required'
            $statusItem.Text = 'Status: Sign-in Required'
        }
        default {
            Set-TrayTooltip "VPN OTP Watcher - $State"
            $statusItem.Text = "Status: $State"
        }
    }
}

$checkNowItem.Add_Click({ Send-WatcherCommand -Cmd 'check_now' })
$notifyIcon.Add_DoubleClick({ Send-WatcherCommand -Cmd 'check_now' })

$pauseItem.Add_Click({
    if ($script:isPaused) {
        Send-WatcherCommand -Cmd 'resume'
    } else {
        Send-WatcherCommand -Cmd 'pause'
    }
})

$loginItem.Add_Click({
    Send-WatcherCommand -Cmd 'login'
    Show-Toast -Title 'Sign In to Medi Assist Gmail' -Body 'Complete sign-in in the Edge window, then close that window to resume watching.' -FallbackIcon $notifyIcon | Out-Null
})

$autoStartItem.Add_Click({
    $next = -not (Test-AutoStartEnabled)
    Set-AutoStartEnabled -Enable $next
    $autoStartItem.Checked = $next
    $msg = if ($next) { 'Watcher will now start automatically on Windows login.' } else { 'Auto-start on Windows login removed.' }
    Show-Toast -Title 'VPN OTP Watcher' -Body $msg -FallbackIcon $notifyIcon | Out-Null
})

$logsItem.Add_Click({
    Start-Process explorer.exe "`"$DataDir`""
})

$exitItem.Add_Click({
    $script:isExiting = $true
    Send-WatcherCommand -Cmd 'quit'
    Start-Sleep -Milliseconds 400
    if ($script:watcherProc -and -not $script:watcherProc.HasExited) {
        try { $script:watcherProc.Kill() } catch {}
    }
    $notifyIcon.Visible = $false
    $notifyIcon.Dispose()
    [System.Windows.Forms.Application]::Exit()
})

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 200
$timer.Add_Tick({
    $errLine = $null
    while ($script:collector.ErrLines.TryDequeue([ref]$errLine)) {
        Write-TrayLog "watcher stderr: $errLine"
    }

    $line = $null
    while ($script:collector.OutLines.TryDequeue([ref]$line)) {
        try {
            $evt = $line | ConvertFrom-Json
            switch ($evt.event) {
                'otp' {
                    $code = [string]$evt.code
                    [System.Windows.Forms.Clipboard]::SetText($code)
                    $ageText = ''
                    if ($null -ne $evt.ageSeconds -and [int]$evt.ageSeconds -gt 180) {
                        $mins = [Math]::Round([int]$evt.ageSeconds / 60)
                        $ageText = " (arrived ~${mins}m ago)"
                    }
                    Show-Toast -Title "Copied VPN OTP: $code" -Body "From $($evt.sender)$ageText - Ready to paste" -FallbackIcon $notifyIcon | Out-Null
                }
                'status' {
                    Update-UiState -State ([string]$evt.state)
                }
                'auth_required' {
                    Update-UiState -State 'auth_required'
                    Show-Toast -Title 'Gmail Sign-in Required' -Body 'Right-click the OTP tray icon and click "Sign In / Open Gmail".' -FallbackIcon $notifyIcon | Out-Null
                }
                'info' {
                    Show-Toast -Title 'VPN OTP Watcher' -Body ([string]$evt.message) -FallbackIcon $notifyIcon | Out-Null
                }
                'error' {
                    Write-TrayLog "watcher error event: $($evt.message)"
                    Show-Toast -Title 'VPN OTP Watcher Error' -Body ([string]$evt.message) -FallbackIcon $notifyIcon | Out-Null
                }
            }
        } catch {
            Write-TrayLog "Failed to handle watcher line '$line': $($_.Exception.Message)"
        }
    }

    if (-not $script:isExiting -and $script:watcherProc -and $script:watcherProc.HasExited) {
        $exitCode = $script:watcherProc.ExitCode
        Write-TrayLog "Watcher exited unexpectedly with code $exitCode"
        $script:watcherProc = $null
        if (([DateTime]::UtcNow - $script:lastRestartAt).TotalSeconds -ge 5) {
            $script:lastRestartAt = [DateTime]::UtcNow
            Update-UiState -State 'Restarting...'
            Start-WatcherProcess
        } else {
            Update-UiState -State "Stopped (exit $exitCode)"
        }
    }
})

try {
    Start-WatcherProcess
    $timer.Start()

    [System.Windows.Forms.Application]::Run()
} catch {
    Write-TrayLog "Fatal tray error: $($_.Exception.ToString())"
} finally {
    $timer.Stop()
    if ($notifyIcon) {
        $notifyIcon.Visible = $false
        $notifyIcon.Dispose()
    }
    $mutex.ReleaseMutex()
    $mutex.Dispose()
}
