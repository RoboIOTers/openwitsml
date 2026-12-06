#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Starts, stops or restarts one local PDS WITSMLstudio Store (its IIS web site and app pool).
  Starting also makes sure the MongoDB service is running; stopping leaves MongoDB alone, because
  another store on this PC may be using it.

.NOTES
  Keep this file ASCII-only: Windows PowerShell 5.1 reads BOM-less UTF-8 as ANSI.
#>
param(
  [Parameter(Mandatory = $true)][ValidateSet('start', 'stop', 'restart')][string]$Action,
  [string]$SiteName = 'WitsmlStore'
)
$ErrorActionPreference = 'Stop'
Import-Module WebAdministration

if (-not (Test-Path "IIS:\AppPools\$SiteName")) { throw "There is no store named $SiteName on this PC. Install it first." }
$poolState = { (Get-WebAppPoolState -Name $SiteName).Value }

if ($Action -eq 'stop' -or $Action -eq 'restart') {
  Write-Host "Stopping web site and app pool $SiteName"
  Stop-Website -Name $SiteName -ErrorAction SilentlyContinue
  if ((& $poolState) -ne 'Stopped') { Stop-WebAppPool -Name $SiteName }
  $deadline = (Get-Date).AddSeconds(30)
  while ((& $poolState) -ne 'Stopped' -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 300 }
  Write-Host "    app pool is $(& $poolState)"
}

if ($Action -eq 'start' -or $Action -eq 'restart') {
  $mongo = Get-Service -Name 'MongoDB' -ErrorAction SilentlyContinue
  if (-not $mongo) { throw 'The MongoDB service is not installed. Press Install to repair the store.' }
  if ($mongo.Status -ne 'Running') {
    Write-Host 'Starting the MongoDB service'
    Start-Service MongoDB
  }
  Write-Host "Starting app pool and web site $SiteName"
  if ((& $poolState) -ne 'Started') { Start-WebAppPool -Name $SiteName }
  Start-Website -Name $SiteName
  Write-Host "    app pool is $(& $poolState)"
}
Write-Host 'Done.'
