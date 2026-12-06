#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Adds a second, independent PDS WITSMLstudio Store ("town") next to the one created by
  setup-pds-store.ps1, so rig-to-town replication can be tested across two real stores -
  including stopping the town app pool to simulate a satellite outage.

.DESCRIPTION
  Copies the deployed site, points it at its own MongoDB database and hosts it on another port.
  Run from an elevated PowerShell:
    powershell -ExecutionPolicy Bypass -File tools\add-pds-town-site.ps1
  Then the town store is:  http://localhost:8086/WitsmlStore.svc
  Simulate an outage:      Stop-WebAppPool WitsmlStoreTown   /   Start-WebAppPool WitsmlStoreTown
#>
param(
  [int]$Port = 8086,
  [string]$SiteName = 'WitsmlStoreTown',
  [string]$SiteRoot = 'C:\inetpub\witsml-store-town',
  [string]$SourceRoot = 'C:\inetpub\witsml-store',
  [string]$MongoUri = 'mongodb://localhost:27017/WitsmlStoreTown'
)
$ErrorActionPreference = 'Stop'
function Step($msg) { Write-Host "`n==> $msg" -ForegroundColor Cyan }

if (-not (Test-Path (Join-Path $SourceRoot 'WitsmlStore.svc'))) { throw "No deployed store at $SourceRoot - run setup-pds-store.ps1 first" }

Step "Copying $SourceRoot to $SiteRoot"
New-Item -ItemType Directory -Force $SiteRoot | Out-Null
Copy-Item -Path (Join-Path $SourceRoot '*') -Destination $SiteRoot -Recurse -Force

Step "Pointing Web.config at $MongoUri"
$webConfig = Join-Path $SiteRoot 'Web.config'
$xml = [xml](Get-Content $webConfig -Raw)
$cs = $xml.configuration.connectionStrings.add | Where-Object { $_.name -eq 'MongoDbConnection' }
$cs.connectionString = $MongoUri
$xml.Save($webConfig)

Step "Creating IIS app pool and site '$SiteName' on port $Port"
Import-Module WebAdministration
if (-not (Test-Path "IIS:\AppPools\$SiteName")) { New-WebAppPool -Name $SiteName | Out-Null }
Set-ItemProperty "IIS:\AppPools\$SiteName" -Name managedRuntimeVersion -Value 'v4.0'
Set-ItemProperty "IIS:\AppPools\$SiteName" -Name managedPipelineMode -Value 'Integrated'
if (-not (Get-Website -Name $SiteName -ErrorAction SilentlyContinue)) {
  New-Website -Name $SiteName -Port $Port -PhysicalPath $SiteRoot -ApplicationPool $SiteName | Out-Null
} else {
  Set-ItemProperty "IIS:\Sites\$SiteName" -Name physicalPath -Value $SiteRoot
  Set-ItemProperty "IIS:\Sites\$SiteName" -Name applicationPool -Value $SiteName
}
Set-WebConfigurationProperty -PSPath 'MACHINE/WEBROOT/APPHOST' -Location $SiteName `
  -Filter 'system.webServer/security/authentication/anonymousAuthentication' -Name enabled -Value $true
& icacls $SiteRoot /grant "IIS AppPool\${SiteName}:(OI)(CI)RX" /T /Q | Out-Null
Start-Website -Name $SiteName -ErrorAction SilentlyContinue
Restart-WebAppPool -Name $SiteName

Step 'Smoke test'
$url = "http://localhost:$Port/WitsmlStore.svc"
Start-Sleep -Seconds 2
try { $r = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 60; Write-Host "    HTTP $($r.StatusCode) from $url" -ForegroundColor Green }
catch { Write-Warning "Endpoint did not answer cleanly: $($_.Exception.Message)" }

Write-Host "`nTown store ready: $url" -ForegroundColor Green
Write-Host "Outage drill:  Stop-WebAppPool $SiteName   ...   Start-WebAppPool $SiteName"
