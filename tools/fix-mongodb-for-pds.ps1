#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Replaces a too-new MongoDB with 4.4.x so the PDS WITSMLstudio Store can talk to it.

.DESCRIPTION
  PDS's MongoDB C# driver (2017) uses the legacy OP_QUERY wire opcode, which MongoDB removed in 6.0.
  Symptom from the store: "Command aggregate failed: Unsupported OP_QUERY command: aggregate".
  This script uninstalls the current winget MongoDB.Server, installs 4.4.30, and restarts the IIS app
  pool. The old 9.x/8.x data directory is left in place (PDS never managed to write to it anyway).

  Run from an elevated PowerShell:
    powershell -ExecutionPolicy Bypass -File tools\fix-mongodb-for-pds.ps1
#>
param(
  [string]$Version = '4.4.30',
  [string]$AppPool = 'WitsmlStore'
)
$ErrorActionPreference = 'Stop'
function Step($msg) { Write-Host "`n==> $msg" -ForegroundColor Cyan }

Step 'Checking installed MongoDB'
$exe = Get-ChildItem 'C:\Program Files\MongoDB\Server\*\bin\mongod.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
if ($exe) {
  $ver = (& $exe.FullName --version | Select-Object -First 1) -replace '^db version v', ''
  Write-Host "    found mongod $ver at $($exe.FullName)"
  if ($ver -like "$($Version.Split('.')[0]).$($Version.Split('.')[1]).*") {
    Write-Host "    already on $ver - nothing to do" -ForegroundColor Green
    return
  }
  Step 'Stopping and uninstalling the current MongoDB'
  Stop-Service MongoDB -ErrorAction SilentlyContinue
  winget uninstall --id MongoDB.Server --exact --silent --accept-source-agreements
  if ($LASTEXITCODE -ne 0) { Write-Warning "winget uninstall returned $LASTEXITCODE - continuing" }
} else {
  Write-Host '    no MongoDB found'
}

Step "Installing MongoDB $Version"
winget install --id MongoDB.Server --exact --version $Version --silent --accept-package-agreements --accept-source-agreements
if ($LASTEXITCODE -ne 0 -and $LASTEXITCODE -ne -1978335189) { throw "winget install failed with exit code $LASTEXITCODE" }

Step 'Starting MongoDB service'
$svc = Get-Service -Name MongoDB -ErrorAction SilentlyContinue
if (-not $svc) { throw 'MongoDB service not registered after install. Open Services and check, or reboot and re-run.' }
Set-Service MongoDB -StartupType Automatic
if ($svc.Status -ne 'Running') { Start-Service MongoDB }
$exe = Get-ChildItem 'C:\Program Files\MongoDB\Server\*\bin\mongod.exe' | Select-Object -First 1
Write-Host ("    " + (& $exe.FullName --version | Select-Object -First 1))

Step "Restarting IIS app pool $AppPool"
Import-Module WebAdministration
if (Test-Path "IIS:\AppPools\$AppPool") { Restart-WebAppPool -Name $AppPool } else { Write-Warning "App pool $AppPool not found - run setup-pds-store.ps1 first" }

Write-Host "`nDone. Retry:  pnpm cli wells --url http://localhost:8085/WitsmlStore.svc" -ForegroundColor Green
