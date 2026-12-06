<#
.SYNOPSIS
  Extracts WITSML 1.3.1.1 and 1.4.1.1 data-object structure (element sequences, attributes, enumerations)
  from Energistics.DataAccess.dll (Energistics Standards DevKit, generated from the Energistics XSDs) into compact JSON
  that packages/core uses for schema-version conversion.

.DESCRIPTION
  The DLL ships with the PDS WITSMLstudio Store (C:\inetpub\witsml-store\bin by default) and in the
  PDS "witsml" GitHub repository. Run it again only when updating the tables:

    powershell -ExecutionPolicy Bypass -File tools\extract-witsml-schema.ps1

  Output: packages\core\src\schema\witsml-131.ts and witsml-141.ts
  Keep this file ASCII-only (Windows PowerShell 5.1).
#>
param(
  [string]$Dll = 'C:\inetpub\witsml-store\bin\Energistics.DataAccess.dll',
  [string]$OutDir = (Join-Path $PSScriptRoot '..\packages\core\src\schema')
)
$ErrorActionPreference = 'Stop'
$asm = [Reflection.Assembly]::LoadFrom($Dll)
try { $all = $asm.GetTypes() } catch [Reflection.ReflectionTypeLoadException] { $all = $_.Exception.Types | Where-Object { $_ } }

$T_ELEM = [Xml.Serialization.XmlElementAttribute]
$T_ATTR = [Xml.Serialization.XmlAttributeAttribute]
$T_TEXT = [Xml.Serialization.XmlTextAttribute]
$T_IGNORE = [Xml.Serialization.XmlIgnoreAttribute]
$T_ARR = [Xml.Serialization.XmlArrayAttribute]
$T_ARRITEM = [Xml.Serialization.XmlArrayItemAttribute]
$T_ENUM = [Xml.Serialization.XmlEnumAttribute]
$T_ANY = [Xml.Serialization.XmlAnyElementAttribute]

function Unwrap([Type]$t) {
  $list = $false
  if ($t.IsArray -and $t -ne [byte[]]) { $list = $true; $t = $t.GetElementType() }
  elseif ($t.IsGenericType -and $t.GetGenericTypeDefinition() -eq [System.Collections.Generic.List`1]) { $list = $true; $t = $t.GetGenericArguments()[0] }
  if ($t.IsGenericType -and $t.GetGenericTypeDefinition() -eq [Nullable`1]) { $t = $t.GetGenericArguments()[0] }
  return @{ Type = $t; List = $list }
}

function Export-Version([string]$ver, [string]$ns) {
  $types = @{}
  $enums = @{}
  $queue = New-Object System.Collections.Queue
  $seen = @{}

  function RefOf([Type]$t) {
    if ($t -eq [string]) { return 'string' }
    if ($t -eq [bool]) { return 'boolean' }
    if ($t -eq [DateTime] -or $t.Name -eq 'Timestamp') { return 'dateTime' }
    if ($t -eq [double] -or $t -eq [float] -or $t -eq [decimal]) { return 'double' }
    if ($t -eq [int] -or $t -eq [long] -or $t -eq [int16] -or $t -eq [byte]) { return 'integer' }
    if ($t -eq [byte[]]) { return 'base64' }
    if ($t.IsEnum) {
      if (-not $enums.ContainsKey($t.Name)) {
        $vals = @()
        foreach ($f in $t.GetFields('Public,Static')) {
          $x = $f.GetCustomAttributes($T_ENUM, $false) | Select-Object -First 1
          $vals += $(if ($x -and $x.Name) { $x.Name } else { $f.Name })
        }
        $enums[$t.Name] = $vals
      }
      return 'enum:' + $t.Name
    }
    if ($t.Namespace -and $t.Namespace.StartsWith($ns)) {
      if (-not $seen.ContainsKey($t.FullName)) { $seen[$t.FullName] = $true; $queue.Enqueue($t) }
      return $t.Name
    }
    if ($t -eq [object] -or $t.Name -eq 'XmlElement') { return 'any' }
    return 'string'
  }

  $roots = [ordered]@{}
  foreach ($lt in ($all | Where-Object { $_.Namespace -eq $ns -and $_.Name -like '*List' })) {
    $root = $lt.GetCustomAttributes([Xml.Serialization.XmlRootAttribute], $false) | Select-Object -First 1
    if (-not $root) { continue }
    foreach ($p in $lt.GetProperties()) {
      $xe = $p.GetCustomAttributes($T_ELEM, $false) | Select-Object -First 1
      if (-not $xe) { continue }
      $u = Unwrap $p.PropertyType
      if (-not $u.List) { continue }
      $roots[$xe.ElementName] = @{ plural = $root.ElementName; type = (RefOf $u.Type) }
    }
  }

  while ($queue.Count -gt 0) {
    $t = $queue.Dequeue()
    $chain = @()
    $c = $t
    while ($c -and $c -ne [object] -and $c.Namespace -and $c.Namespace.StartsWith($ns)) { $chain = ,$c + $chain; $c = $c.BaseType }
    $elements = @(); $attributes = @(); $text = $null
    foreach ($k in $chain) {
      $props = $k.GetProperties('Public,Instance,DeclaredOnly') | Sort-Object MetadataToken
      foreach ($p in $props) {
        if ($p.GetCustomAttributes($T_IGNORE, $false)) { continue }
        if ($p.Name -like '*Specified' -and $p.PropertyType -eq [bool]) { continue }
        $u = Unwrap $p.PropertyType
        $xa = $p.GetCustomAttributes($T_ATTR, $false) | Select-Object -First 1
        if ($xa) { $attributes += ,@($(if ($xa.AttributeName) { $xa.AttributeName } else { $p.Name }), (RefOf $u.Type)); continue }
        if ($p.GetCustomAttributes($T_TEXT, $false)) { $text = RefOf $u.Type; continue }
        if ($p.GetCustomAttributes($T_ANY, $false)) { $elements += ,@('*', 'any', 1); continue }
        $xr = $p.GetCustomAttributes($T_ARR, $false) | Select-Object -First 1
        if ($xr) {
          $item = $p.GetCustomAttributes($T_ARRITEM, $false) | Select-Object -First 1
          $elements += ,@($xr.ElementName, ('wrap:' + $item.ElementName + ':' + (RefOf $u.Type)), 0)
          continue
        }
        $xes = @($p.GetCustomAttributes($T_ELEM, $false))
        if ($xes.Count -eq 0) { continue }
        foreach ($xe in $xes) {
          $et = $(if ($xe.Type) { (Unwrap $xe.Type).Type } else { $u.Type })
          $name = $(if ($xe.ElementName) { $xe.ElementName } else { $p.Name })
          $elements += ,@($name, (RefOf $et), $(if ($u.List) { 1 } else { 0 }))
        }
      }
    }
    $entry = [ordered]@{ e = $elements }
    if ($attributes.Count) { $entry.a = $attributes }
    if ($text) { $entry.text = $text }
    $types[$t.Name] = $entry
  }

  $out = [ordered]@{ version = $ver; source = 'Energistics.DataAccess ' + $asm.GetName().Version.ToString(); roots = $roots; types = $types; enums = $enums }
  New-Item -ItemType Directory -Force $OutDir | Out-Null
  $short = $ver.Replace('.', '').Substring(0, 3)
  $file = Join-Path $OutDir ("witsml-" + $short + '.ts')
  $json = $out | ConvertTo-Json -Depth 12 -Compress
  $ts = "// Generated by tools/extract-witsml-schema.ps1 from Energistics.DataAccess (Energistics Standards DevKit). Do not edit.`n" +
    "import type { SchemaTables } from './types.js';`n`n" +
    "export const schema" + $short + ": SchemaTables = " + $json + ";`n"
  [IO.File]::WriteAllText($file, $ts, (New-Object Text.UTF8Encoding($false)))
  Write-Host ("{0}: {1} roots, {2} types, {3} enums -> {4} ({5:N0} bytes)" -f $ver, $roots.Count, $types.Count, $enums.Count, $file, $json.Length)
}

Export-Version '1.3.1.1' 'Energistics.DataAccess.WITSML131'
Export-Version '1.4.1.1' 'Energistics.DataAccess.WITSML141'


