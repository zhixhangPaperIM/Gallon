$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $ProjectRoot

npm run check
npm run build
npm link

$desktop = [Environment]::GetFolderPath("Desktop")
$shortcutPath = Join-Path $desktop "Gallon.lnk"
$startMenu = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs"
$startShortcutPath = Join-Path $startMenu "Gallon.lnk"
$null = New-Item -ItemType Directory -Force -Path $startMenu
$shell = New-Object -ComObject WScript.Shell
foreach ($shortcutTarget in @($shortcutPath, $startShortcutPath)) {
  $shortcut = $shell.CreateShortcut($shortcutTarget)
  $shortcut.TargetPath = "powershell.exe"
  $shortcut.Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$ProjectRoot\tools\start-paperim.ps1`""
  $shortcut.WorkingDirectory = $ProjectRoot
  $shortcut.Description = "启动 Gallon Personal Agent"
  $shortcut.IconLocation = "$ProjectRoot\assets\gallon-icon.ico"
  $shortcut.Save()
}

$appData = Join-Path $env:APPDATA "personal-agent"
New-Item -ItemType Directory -Force -Path $appData | Out-Null
@"
Gallon 安装完成

桌面入口：$shortcutPath
开始菜单：$startShortcutPath
CLI：gallon（兼容：paperim、personal-agent）
HTTP API：http://127.0.0.1:37421
MCP Bridge：$ProjectRoot\tools\paperim-mcp.mjs
缓存：本项目未发现独立缓存目录，运行状态保留在 %APPDATA%\personal-agent
默认工作区：C:\Gallon\workspace（可在设置中选择或新建项目）
通知区域：启动 Gallon 后显示托盘图标，右键可重启或退出
"@ | ForEach-Object {
  [IO.File]::WriteAllText(
    (Join-Path $appData "INSTALL.txt"),
    $_,
    [Text.UTF8Encoding]::new($false)
  )
}

Write-Host "Gallon installed."
Write-Host "Desktop shortcut: $shortcutPath"
Write-Host "CLI: gallon (compatibility aliases: paperim, personal-agent)"
