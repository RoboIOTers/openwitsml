<#
.SYNOPSIS
  Starts elevated-task.ps1 with administrator rights (Windows shows its permission prompt) and waits
  for it. Runs without administrator rights itself.

.NOTES
  Exit codes: 0 done, 1 the task failed, 2 permission was not given.
  Keep this file ASCII-only: Windows PowerShell 5.1 reads BOM-less UTF-8 as ANSI.
#>
param(
  [Parameter(Mandatory = $true)][string]$Script,
  [Parameter(Mandatory = $true)][string]$LogFile,
  [string]$ParamsB64 = 'e30='
)
$task = Join-Path $PSScriptRoot 'elevated-task.ps1'
$ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
# One string with explicit quotes: Start-Process does not quote array elements that contain spaces.
$argLine = '-NoProfile -ExecutionPolicy Bypass -File "{0}" -Script "{1}" -LogFile "{2}" -ParamsB64 "{3}"' -f $task, $Script, $LogFile, $ParamsB64
try {
  $p = Start-Process -FilePath $ps -ArgumentList $argLine -Verb RunAs -WindowStyle Hidden -PassThru -Wait
} catch {
  Add-Content -Path $LogFile -Value ("Administrator permission was not given: " + $_.Exception.Message) -Encoding UTF8
  exit 2
}
# The task writes its own "@@EXIT n" line to the log; this exit code is a second opinion.
if ($null -ne $p.ExitCode -and $p.ExitCode -ne 0) { exit 1 }
exit 0
