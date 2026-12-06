#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Installs the OpenWITSML daemon as a Windows service (auto-start, restart on failure) using WinSW.

.DESCRIPTION
  Downloads WinSW (MIT, .NET Framework build), writes a service definition that runs
  `node apps\daemon\dist\index.js` from this repo with a fixed data directory, installs and starts it.
  Run `pnpm build` first. Re-run to update the definition. Use -Uninstall to remove.

    powershell -ExecutionPolicy Bypass -File tools\install-service.ps1
    powershell -ExecutionPolicy Bypass -File tools\install-service.ps1 -Uninstall

  The service keeps its connections, jobs and checkpoints in -DataDir (default C:\ProgramData\openwitsml).
  Interactive tools (CLI, `pnpm dev:daemon`) default to %APPDATA%\openwitsml; point them at the same
  directory with the OPENWITSML_DATA_DIR environment variable when you want one shared registry.
#>
param(
  [string]$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path,
  [string]$ServiceId = 'openwitsml-daemon',
  [string]$ServiceDir = 'C:\ProgramData\openwitsml\service',
  [string]$DataDir = 'C:\ProgramData\openwitsml',
  [int]$Port = 7391,
  # 127.0.0.1 = this PC only. 0.0.0.0 (or the rig-LAN address) lets other PCs on the rig open the
  # screen at http://<this-pc>:7391/ once an admin exists; add a firewall rule for the rig subnet.
  [string]$ListenHost = '127.0.0.1',
  [string]$NodePath = '',
  [string]$WinswUrl = 'https://github.com/winsw/winsw/releases/download/v2.12.0/WinSW-x64.exe',
  [switch]$Uninstall
)
$ErrorActionPreference = 'Stop'
function Step($msg) { Write-Host "`n==> $msg" -ForegroundColor Cyan }

$exe = Join-Path $ServiceDir "$ServiceId.exe"
$xml = Join-Path $ServiceDir "$ServiceId.xml"

if ($Uninstall) {
  Step "Removing service $ServiceId"
  if (Test-Path $exe) {
    & $exe stop 2>$null | Out-Null
    & $exe uninstall
  } else { Write-Host '    not installed' }
  return
}

$daemon = Join-Path $RepoRoot 'apps\daemon\dist\index.js'
if (-not (Test-Path $daemon)) { throw "Daemon build not found at $daemon - run 'pnpm build' first" }
if (-not $NodePath) { $NodePath = (Get-Command node -ErrorAction Stop).Source }
Write-Host "    node   : $NodePath"
Write-Host "    daemon : $daemon"
Write-Host "    data   : $DataDir"

Step 'Fetching WinSW'
New-Item -ItemType Directory -Force $ServiceDir, $DataDir | Out-Null
if (-not (Test-Path $exe)) {
  Invoke-WebRequest -Uri $WinswUrl -OutFile $exe -UseBasicParsing
  Unblock-File $exe
}
Write-Host ("    {0} ({1:N1} MB)" -f $exe, ((Get-Item $exe).Length / 1MB))

Step 'Writing service definition'
$definition = @"
<service>
  <id>$ServiceId</id>
  <name>OpenWITSML Daemon</name>
  <description>OpenWITSML: WITSML store connections and rig-to-town sync jobs (http://$ListenHost`:$Port)</description>
  <executable>$NodePath</executable>
  <arguments>"$daemon"</arguments>
  <workingdirectory>$RepoRoot</workingdirectory>
  <env name="OPENWITSML_DATA_DIR" value="$DataDir"/>
  <env name="OPENWITSML_PORT" value="$Port"/>
  <env name="OPENWITSML_HOST" value="$ListenHost"/>
  <env name="OPENWITSML_LOG_LEVEL" value="info"/>
  <env name="OPENWITSML_SECRET_SCOPE" value="machine"/>
  <env name="NODE_ENV" value="production"/>
  <env name="NODE_OPTIONS" value="--max-old-space-size=768"/>
  <startmode>Automatic</startmode>
  <onfailure action="restart" delay="10 sec"/>
  <onfailure action="restart" delay="60 sec"/>
  <resetfailure>1 hour</resetfailure>
  <stoptimeout>20 sec</stoptimeout>
  <log mode="roll-by-size">
    <sizeThreshold>10240</sizeThreshold>
    <keepFiles>8</keepFiles>
  </log>
</service>
"@
Set-Content -Path $xml -Value $definition -Encoding UTF8

Step "Installing and starting $ServiceId"
$status = (& $exe status 2>$null)
if ($status -match 'NonExistent') {
  & $exe install
} else {
  & $exe stop 2>$null | Out-Null
  & $exe refresh 2>$null | Out-Null
}
& $exe start
Start-Sleep -Seconds 3
try {
  $h = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 10
  Write-Host "    daemon answered: $($h.service) $($h.version)" -ForegroundColor Green
} catch {
  Write-Warning "Service started but the daemon did not answer on port $Port yet: $($_.Exception.Message)"
  Write-Warning "Logs: $ServiceDir\$ServiceId.out.log / .err.log"
}
Write-Host "`nService '$ServiceId' installed (auto-start). Logs in $ServiceDir. Data in $DataDir." -ForegroundColor Green
