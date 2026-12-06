#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Removes one local PDS WITSMLstudio Store: its IIS web site, its app pool and its folder.
  With -DropData the store's MongoDB database (every well in it) is deleted too.

.DESCRIPTION
  MongoDB itself, IIS and the URL Rewrite module stay installed: other programs may use them, and a
  later install is then quick.

.NOTES
  Keep this file ASCII-only: Windows PowerShell 5.1 reads BOM-less UTF-8 as ANSI.
#>
param(
  [string]$SiteName = 'WitsmlStore',
  [string]$SiteRoot = 'C:\inetpub\witsml-store',
  [string]$Database = 'WitsmlStore',
  [switch]$DropData
)
$ErrorActionPreference = 'Stop'
Import-Module WebAdministration

# Only ever delete a folder that is a PDS store under inetpub.
$full = [IO.Path]::GetFullPath($SiteRoot)
if (-not $full.StartsWith('C:\inetpub\witsml-store', [StringComparison]::OrdinalIgnoreCase)) { throw "Refusing to remove $full : not a practice store folder." }
if ($SiteName -notmatch '^WitsmlStore[A-Za-z0-9]*$') { throw "Refusing to remove web site $SiteName : not a practice store." }
if ($Database -notmatch '^WitsmlStore[A-Za-z0-9]*$') { throw "Refusing to drop database $Database : not a practice store database." }

if (Get-Website -Name $SiteName -ErrorAction SilentlyContinue) {
  Write-Host "Removing web site $SiteName"
  Stop-Website -Name $SiteName -ErrorAction SilentlyContinue
  Remove-Website -Name $SiteName
} else {
  Write-Host "Web site $SiteName is not there"
}

if (Test-Path "IIS:\AppPools\$SiteName") {
  Write-Host "Removing app pool $SiteName"
  if ((Get-WebAppPoolState -Name $SiteName).Value -ne 'Stopped') { Stop-WebAppPool -Name $SiteName }
  $deadline = (Get-Date).AddSeconds(30)
  while ((Get-WebAppPoolState -Name $SiteName).Value -ne 'Stopped' -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 300 }
  Remove-WebAppPool -Name $SiteName
}

if (Test-Path $full) {
  if (-not (Test-Path (Join-Path $full 'WitsmlStore.svc'))) { throw "Refusing to delete $full : it does not hold a store (no WitsmlStore.svc)." }
  Write-Host "Deleting $full"
  # The worker process can hold the DLLs for a moment after the pool stops.
  for ($try = 1; $try -le 10; $try++) {
    try { Remove-Item -Path $full -Recurse -Force; break }
    catch { if ($try -eq 10) { throw }; Start-Sleep -Seconds 1 }
  }
}

if ($DropData) {
  $shell = Get-ChildItem 'C:\Program Files\MongoDB\Server\*\bin\mongo.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $shell) {
    Write-Warning "mongo.exe not found: the database $Database was left in place."
  } else {
    Write-Host "Deleting database $Database"
    & $shell.FullName $Database --quiet --eval 'db.dropDatabase()' | ForEach-Object { Write-Host "    $_" }
  }
} else {
  Write-Host "The database $Database (its wells) was kept. A later install finds them again."
}
Write-Host 'Done. MongoDB, IIS and URL Rewrite are still installed.'
