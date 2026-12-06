#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Installs the PDS WITSMLstudio Store (open-source WITSML 1.3.1.1/1.4.1.1 + ETP reference server)
  on this Windows machine as a local test server for OpenWITSML.

.DESCRIPTION
  Uses the prebuilt build PDS publishes (no Visual Studio needed):
    1. enables IIS + ASP.NET 4.x + WCF HTTP activation + WebSockets
    2. installs MongoDB Community and the IIS URL Rewrite module via winget
    3. downloads and extracts PDS.WITSMLstudio.Store.zip to the site root
    4. creates an IIS app pool + website on the chosen port, anonymous auth
    5. smoke-tests the WCF endpoint

  Run from an elevated PowerShell:
    powershell -ExecutionPolicy Bypass -File tools\setup-pds-store.ps1
  Then connect OpenWITSML to:  http://localhost:8085/WitsmlStore.svc

.NOTES
  Idempotent - safe to re-run. Reboot if Windows reports RestartNeeded for the WCF features.
  Keep this file ASCII-only: Windows PowerShell 5.1 reads BOM-less UTF-8 as ANSI and mangles quotes.
#>
param(
  [int]$Port = 8085,
  [string]$SiteName = 'WitsmlStore',
  [string]$SiteRoot = 'C:\inetpub\witsml-store',
  [string]$ZipUrl = 'https://witsml.pds.technology/builds/PDS.WITSMLstudio.Store.zip',
  [string]$MongoUri = 'mongodb://localhost:27017/WitsmlStore',
  # PDS's 2017 MongoDB driver needs the legacy OP_QUERY opcode, removed in MongoDB 6.0. 4.4 is the last safe line.
  [string]$MongoVersion = '4.4.30',
  [switch]$SkipWindowsFeatures,
  [switch]$SkipWinget
)

$ErrorActionPreference = 'Stop'
function Step($msg) { Write-Host "`n==> $msg" -ForegroundColor Cyan }

# ---------------------------------------------------------------- 1. Windows features
if (-not $SkipWindowsFeatures) {
  Step 'Enabling IIS, ASP.NET 4.x, WCF HTTP activation and WebSockets'
  $features = @(
    'IIS-WebServerRole', 'IIS-WebServer', 'IIS-CommonHttpFeatures', 'IIS-StaticContent', 'IIS-DefaultDocument',
    'IIS-HttpErrors', 'IIS-ApplicationDevelopment', 'IIS-NetFxExtensibility45', 'IIS-ISAPIExtensions',
    'IIS-ISAPIFilter', 'IIS-ASPNET45', 'IIS-WebSockets', 'IIS-HealthAndDiagnostics', 'IIS-HttpLogging',
    'IIS-Security', 'IIS-RequestFiltering', 'IIS-Performance', 'IIS-HttpCompressionStatic',
    'IIS-WebServerManagementTools', 'IIS-ManagementConsole',
    'NetFx4-AdvSrvs', 'WCF-Services45', 'WCF-HTTP-Activation45'
  )
  $restart = $false
  foreach ($f in $features) {
    $state = (Get-WindowsOptionalFeature -Online -FeatureName $f).State
    if ($state -eq 'Enabled') { Write-Host "    $f already enabled"; continue }
    Write-Host "    enabling $f"
    $r = Enable-WindowsOptionalFeature -Online -FeatureName $f -All -NoRestart
    if ($r.RestartNeeded) { $restart = $true }
  }
  if ($restart) { Write-Warning 'Windows reports a restart is needed for some features. Reboot, then re-run this script.' }
}

# ---------------------------------------------------------------- 2. MongoDB + URL Rewrite
if (-not $SkipWinget) {
  Step "Installing MongoDB Community Server $MongoVersion and IIS URL Rewrite (winget)"
  $mongoExe = Get-ChildItem 'C:\Program Files\MongoDB\Server\*\bin\mongod.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($mongoExe) {
    $mongoVer = (& $mongoExe.FullName --version | Select-Object -First 1) -replace '^db version v', ''
    if ([int]$mongoVer.Split('.')[0] -ge 6) {
      Write-Warning "MongoDB $mongoVer is installed; the PDS Store cannot use MongoDB 6+ (legacy OP_QUERY removed)."
      Write-Warning 'Run tools\fix-mongodb-for-pds.ps1 afterwards to swap it for 4.4.x.'
    } else {
      Write-Host "    MongoDB $mongoVer already installed"
    }
  } else {
    Write-Host "    installing MongoDB.Server $MongoVersion"
    winget install --id MongoDB.Server --exact --version $MongoVersion --silent --accept-package-agreements --accept-source-agreements
    if ($LASTEXITCODE -ne 0 -and $LASTEXITCODE -ne -1978335189) { throw "winget install MongoDB.Server failed with exit code $LASTEXITCODE" }
  }
  $rewrite = winget list --id Microsoft.IIS.URLRewrite --exact --accept-source-agreements 2>$null | Select-String 'Microsoft.IIS.URLRewrite'
  if ($rewrite) {
    Write-Host '    Microsoft.IIS.URLRewrite already installed'
  } else {
    Write-Host '    installing Microsoft.IIS.URLRewrite'
    winget install --id Microsoft.IIS.URLRewrite --exact --silent --accept-package-agreements --accept-source-agreements
    if ($LASTEXITCODE -ne 0 -and $LASTEXITCODE -ne -1978335189) { throw "winget install Microsoft.IIS.URLRewrite failed with exit code $LASTEXITCODE" }
  }
}

Step 'Starting MongoDB service'
$mongo = Get-Service -Name 'MongoDB' -ErrorAction SilentlyContinue
if (-not $mongo) { throw 'MongoDB service not found. Install MongoDB Community Server (winget id MongoDB.Server) and re-run.' }
if ($mongo.Status -ne 'Running') { Start-Service MongoDB }
Set-Service MongoDB -StartupType Automatic
Write-Host "    MongoDB is $((Get-Service MongoDB).Status)"

# ---------------------------------------------------------------- 3. Download + extract
Step "Downloading prebuilt Store from $ZipUrl"
$work = Join-Path $env:TEMP 'pds-witsml-store'
New-Item -ItemType Directory -Force $work | Out-Null
$zip = Join-Path $work 'PDS.WITSMLstudio.Store.zip'
if (-not (Test-Path $zip) -or (Get-Item $zip).Length -lt 1MB) {
  Invoke-WebRequest -Uri $ZipUrl -OutFile $zip -UseBasicParsing
}
Write-Host ("    {0:N1} MB" -f ((Get-Item $zip).Length / 1MB))
$extract = Join-Path $work 'extract'
if (Test-Path $extract) { Remove-Item $extract -Recurse -Force }
Expand-Archive -Path $zip -DestinationPath $extract -Force
$src = Get-ChildItem $extract -Directory | Where-Object { Test-Path (Join-Path $_.FullName 'WitsmlStore.svc') } | Select-Object -First 1
if (-not $src) { throw 'WitsmlStore.svc not found inside the zip - layout changed?' }

Step "Deploying to $SiteRoot"
New-Item -ItemType Directory -Force $SiteRoot | Out-Null
Copy-Item -Path (Join-Path $src.FullName '*') -Destination $SiteRoot -Recurse -Force
# Files extracted from an internet download carry a Zone.Identifier that stops .NET loading the DLLs.
Get-ChildItem $SiteRoot -Recurse -File | Unblock-File

Step 'Pointing Web.config at MongoDB'
$webConfig = Join-Path $SiteRoot 'Web.config'
$xml = [xml](Get-Content $webConfig -Raw)
$cs = $xml.configuration.connectionStrings.add | Where-Object { $_.name -eq 'MongoDbConnection' }
$cs.connectionString = $MongoUri
$xml.Save($webConfig)
Write-Host "    MongoDbConnection = $MongoUri"

# ---------------------------------------------------------------- 4. IIS site
Step "Creating IIS app pool and site '$SiteName' on port $Port"
Import-Module WebAdministration
if (-not (Test-Path "IIS:\AppPools\$SiteName")) {
  New-WebAppPool -Name $SiteName | Out-Null
}
Set-ItemProperty "IIS:\AppPools\$SiteName" -Name managedRuntimeVersion -Value 'v4.0'
Set-ItemProperty "IIS:\AppPools\$SiteName" -Name managedPipelineMode -Value 'Integrated'
Set-ItemProperty "IIS:\AppPools\$SiteName" -Name enable32BitAppOnWin64 -Value $false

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

# ---------------------------------------------------------------- 5. Smoke test
Step 'Smoke-testing the WCF endpoint'
$url = "http://localhost:$Port/WitsmlStore.svc"
Start-Sleep -Seconds 2
try {
  $resp = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 60
  Write-Host "    HTTP $($resp.StatusCode) from $url" -ForegroundColor Green
} catch {
  Write-Warning "Endpoint did not answer cleanly: $($_.Exception.Message)"
  Write-Warning 'See docs/TEST-SERVER.md -> Troubleshooting (500.19 = URL Rewrite missing, 404 = WCF activation missing).'
}

Write-Host "`nPDS WITSMLstudio Store is deployed." -ForegroundColor Green
Write-Host "  WITSML SOAP store : $url"
Write-Host "  Alias             : http://localhost:$Port/api/soap"
Write-Host "  Auth              : anonymous (any username/password accepted)"
Write-Host "  Data              : MongoDB database 'WitsmlStore' (empty until you seed it - see examples/seed)"
Write-Host "`nTry:  pnpm cli connect --url $url"
