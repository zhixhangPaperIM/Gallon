param([int]$ServerProcessId = 0)

$ErrorActionPreference = "Stop"
$script:ServerProcessId = $ServerProcessId
$script:ProjectRoot = Split-Path -Parent $PSScriptRoot
$script:CliEntries = @(
  Join-Path $script:ProjectRoot "dist\src\cli\main.js"
  Join-Path $script:ProjectRoot "src\cli\main.ts"
)
$script:ServerPort = 37421
$parsedPort = 0
if ([int]::TryParse($env:PERSONAL_AGENT_PORT, [ref]$parsedPort) -and $parsedPort -ge 1 -and $parsedPort -le 65535) {
  $script:ServerPort = $parsedPort
}
$script:ServerUrl = "http://127.0.0.1:$($script:ServerPort)"
$script:NotifyIcon = $null
$script:AppIcon = $null
$script:Mutex = $null
$script:OwnsMutex = $false

function Get-PortListeners {
  @(Get-NetTCPConnection -LocalPort $script:ServerPort -State Listen -ErrorAction SilentlyContinue)
}

function Get-GallonServerProcesses {
  $listeners = @(Get-PortListeners)
  $processIds = @($listeners | Select-Object -ExpandProperty OwningProcess -Unique)
  foreach ($processId in $processIds) {
    $process = Get-CimInstance -ClassName Win32_Process `
      -Filter "ProcessId = $processId" -ErrorAction SilentlyContinue
    if (-not $process.CommandLine -or $process.CommandLine -notmatch "(?:^|\s)serve(?:\s|$)") {
      continue
    }

    $matchesEntry = $false
    foreach ($entry in $script:CliEntries) {
      if ($process.CommandLine.IndexOf($entry, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
        $matchesEntry = $true
        break
      }
    }
    if ($matchesEntry -or $process.ProcessId -eq $script:ServerProcessId) {
      $process
    }
  }
}

function Test-GallonHealth {
  try {
    $response = Invoke-RestMethod "$($script:ServerUrl)/health" -TimeoutSec 2
    return $response.service -eq "Gallon"
  } catch {
    return $false
  }
}

function Stop-GallonServer {
  $listeners = @(Get-PortListeners)
  if ($listeners.Count -eq 0) {
    return
  }

  $gallonProcesses = @(Get-GallonServerProcesses)
  $managedIds = @($gallonProcesses | Select-Object -ExpandProperty ProcessId -Unique)
  $unmanagedListeners = @($listeners | Where-Object { $managedIds -notcontains $_.OwningProcess })
  if ($unmanagedListeners.Count -gt 0) {
    throw "端口 $($script:ServerPort) 被其他程序占用，未停止该程序。"
  }

  foreach ($process in $gallonProcesses) {
    Stop-Process -Id $process.ProcessId -Force
  }

  $deadline = [DateTime]::UtcNow.AddSeconds(5)
  do {
    Start-Sleep -Milliseconds 200
    $remaining = @(Get-PortListeners | Where-Object { $managedIds -contains $_.OwningProcess })
  } while ($remaining.Count -gt 0 -and [DateTime]::UtcNow -lt $deadline)

  if ($remaining.Count -gt 0) {
    throw "Gallon 服务未能及时停止。"
  }
}

function Start-GallonServer {
  $listeners = @(Get-PortListeners)
  if ($listeners.Count -gt 0) {
    $managedProcesses = @(Get-GallonServerProcesses)
    if (($managedProcesses.Count -gt 0) -and (Test-GallonHealth)) {
      $script:ServerProcessId = $managedProcesses[0].ProcessId
      return
    }
    throw "端口 $($script:ServerPort) 已被其他程序占用，无法启动 Gallon。"
  }

  $cliPath = Join-Path $script:ProjectRoot "dist\src\cli\main.js"
  if (-not (Test-Path -LiteralPath $cliPath)) {
    throw "找不到 Gallon CLI：$cliPath"
  }

  $nodePath = (Get-Command "node.exe" -ErrorAction Stop).Source
  $serverProcess = Start-Process -FilePath $nodePath `
    -ArgumentList "`"$cliPath`" serve" `
    -WorkingDirectory $script:ProjectRoot `
    -WindowStyle Hidden `
    -PassThru
  $script:ServerProcessId = $serverProcess.Id

  $deadline = [DateTime]::UtcNow.AddSeconds(30)
  do {
    if ($serverProcess.HasExited) {
      throw "Gallon 服务进程已退出，启动失败。"
    }
    if (Test-GallonHealth) {
      $managedIds = @(
        Get-GallonServerProcesses | Select-Object -ExpandProperty ProcessId -Unique
      )
      if ($managedIds -contains $serverProcess.Id) {
        return
      }
      throw "端口 $($script:ServerPort) 上的 Gallon 服务不属于当前安装目录。"
    }
    Start-Sleep -Milliseconds 250
  } while ([DateTime]::UtcNow -lt $deadline)

  throw "等待 Gallon 服务启动超时。"
}

function Restart-GallonServer {
  Stop-GallonServer
  Start-GallonServer
}

function Show-GallonNotice {
  param(
    [Parameter(Mandatory = $true)][string]$Message,
    [switch]$IsError
  )

  if (-not $script:NotifyIcon) {
    return
  }
  $script:NotifyIcon.BalloonTipTitle = "Gallon"
  $script:NotifyIcon.BalloonTipText = $Message
  if ($IsError) {
    $script:NotifyIcon.BalloonTipIcon = [System.Windows.Forms.ToolTipIcon]::Error
  } else {
    $script:NotifyIcon.BalloonTipIcon = [System.Windows.Forms.ToolTipIcon]::Info
  }
  $script:NotifyIcon.ShowBalloonTip(3000)
}

try {
  $script:Mutex = [System.Threading.Mutex]::new($false, "Local\GallonTrayIcon")
  try {
    $script:OwnsMutex = $script:Mutex.WaitOne(0)
  } catch [System.Threading.AbandonedMutexException] {
    $script:OwnsMutex = $true
  }
  if (-not $script:OwnsMutex) {
    return
  }

  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  [System.Windows.Forms.Application]::EnableVisualStyles()

  $iconPath = Join-Path $script:ProjectRoot "assets\gallon-icon.ico"
  $script:AppIcon = [System.Drawing.Icon]::ExtractAssociatedIcon($iconPath)
  $script:NotifyIcon = [System.Windows.Forms.NotifyIcon]::new()
  $script:NotifyIcon.Icon = $script:AppIcon
  $script:NotifyIcon.Text = "Gallon"

  $menu = [System.Windows.Forms.ContextMenuStrip]::new()
  $openItem = [System.Windows.Forms.ToolStripMenuItem]::new("打开 Gallon")
  $restartItem = [System.Windows.Forms.ToolStripMenuItem]::new("重启 Gallon")
  $exitItem = [System.Windows.Forms.ToolStripMenuItem]::new("退出 Gallon")
  $null = $menu.Items.Add($openItem)
  $null = $menu.Items.Add([System.Windows.Forms.ToolStripSeparator]::new())
  $null = $menu.Items.Add($restartItem)
  $null = $menu.Items.Add($exitItem)
  $script:NotifyIcon.ContextMenuStrip = $menu
  $script:NotifyIcon.Visible = $true

  $openItem.add_Click({
    Start-Process "$($script:ServerUrl)/"
  })
  $restartItem.add_Click({
    $restartItem.Enabled = $false
    try {
      Restart-GallonServer
      Show-GallonNotice "Gallon 已重启。"
    } catch {
      Show-GallonNotice $_.Exception.Message -IsError
    } finally {
      $restartItem.Enabled = $true
    }
  })
  $exitItem.add_Click({
    try {
      Stop-GallonServer
      $script:NotifyIcon.Visible = $false
      [System.Windows.Forms.Application]::Exit()
    } catch {
      Show-GallonNotice $_.Exception.Message -IsError
    }
  })
  $script:NotifyIcon.add_DoubleClick({
    Start-Process "$($script:ServerUrl)/"
  })

  [System.Windows.Forms.Application]::Run()
} finally {
  if ($script:NotifyIcon) {
    $script:NotifyIcon.Visible = $false
    $script:NotifyIcon.Dispose()
  }
  if ($script:AppIcon) {
    $script:AppIcon.Dispose()
  }
  if ($script:OwnsMutex -and $script:Mutex) {
    $script:Mutex.ReleaseMutex()
  }
  if ($script:Mutex) {
    $script:Mutex.Dispose()
  }
}
