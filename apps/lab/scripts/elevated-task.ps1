<#
.SYNOPSIS
  Runs one script with the given parameters and writes everything it prints, line by line, to a log
  file the Practice Store window is reading. Ends the log with "@@EXIT 0" (done) or "@@EXIT 1" (failed).

.NOTES
  Started by run-elevated.ps1 with administrator rights. Parameters arrive as base64 JSON so that
  paths with spaces and quotes survive two command lines.
  Keep this file ASCII-only: Windows PowerShell 5.1 reads BOM-less UTF-8 as ANSI.
#>
param(
  [Parameter(Mandatory = $true)][string]$Script,
  [Parameter(Mandatory = $true)][string]$LogFile,
  [string]$ParamsB64 = 'e30='
)
function Log([string]$text) { Add-Content -Path $LogFile -Value $text -Encoding UTF8 }

$code = 0
try {
  $params = @{}
  $json = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($ParamsB64))
  $obj = $json | ConvertFrom-Json
  foreach ($p in $obj.PSObject.Properties) { $params[$p.Name] = $p.Value }
  if (-not (Test-Path $Script)) { throw "Script not found: $Script" }
  & $Script @params *>&1 | ForEach-Object { Log ("$_") }
} catch {
  Log ("ERROR: " + $_.Exception.Message)
  $code = 1
}
Log "@@EXIT $code"
exit $code
