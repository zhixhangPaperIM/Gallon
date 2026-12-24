$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $ProjectRoot

if (-not (Test-Path (Join-Path $ProjectRoot "dist/src/cli/main.js"))) {
  npm run build
}

$api = Get-NetTCPConnection -LocalPort 37421 -ErrorAction SilentlyContinue
$restartRequired = $false
if ($api) {
  try {
    Invoke-RestMethod "http://127.0.0.1:37421/workspace" -TimeoutSec 2 | Out-Null
  } catch {
    $process = Get-CimInstance Win32_Process -Filter "ProcessId = $($api.OwningProcess)"
    $cliPath = [IO.Path]::GetFullPath((Join-Path $ProjectRoot "dist\src\cli\main.js"))
    if ($process.CommandLine -and $process.CommandLine.Contains($cliPath)) {
      Stop-Process -Id $api.OwningProcess -Force
      Start-Sleep -Milliseconds 300
      $restartRequired = $true
    }
  }
}
if (-not $api -or $restartRequired) {
  Start-Process -FilePath "node.exe" `
    -ArgumentList "`"$ProjectRoot\dist\src\cli\main.js`" serve" `
    -WorkingDirectory $ProjectRoot `
    -WindowStyle Hidden
}

Start-Process "http://127.0.0.1:37421/"
