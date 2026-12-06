# WITSML 1.3.1.1 ↔ 1.4.1.1

Rigs still run 1.3.1.1 stores; town and cloud stores are mostly 1.4.1.1. OpenWITSML syncs and copies
between them. Each side is queried in its own version, and every document is converted on the way
across.

## Where the rules come from

`tools/extract-witsml-schema.ps1` reflects `Energistics.DataAccess.dll` (the Energistics Standards
DevKit, whose classes are generated from the Energistics XSDs). For both versions it writes
`packages/core/src/schema/witsml-131.ts` and `witsml-141.ts`, which hold:

- every data object's container and class (25 objects in 1.3.1.1, 26 in 1.4.1.1);
- the xs:sequence of each type's child elements, its attributes and its simple content;
- every enumeration's values.

The converter (`convertDocument` in `@openwitsml/core`) is driven by those tables rather than by
hand-written lists. Re-run the script only to refresh the tables; the DLL ships with the PDS
WITSMLstudio Store.

## What the conversion does

| Change | 1.3.1.1 → 1.4.1.1 | 1.4.1.1 → 1.3.1.1 |
| --- | --- | --- |
| Namespace and `version` | `…/schemas/131` → `…/schemas/1series` | reverse |
| Wellbore depths | `mdCurrent`, `tvdCurrent` → `md`, `tvd` | reverse |
| Trajectory | `gridCorUsed` is kept (1.4.1.1 has both) | `gridConUsed` → `gridCorUsed` when the latter is absent |
| Log columns | `logCurveInfo/columnIndex` and `indexCurve@columnIndex` → removed; data order → `mnemonicList`/`unitList` | `columnIndex` assigned from `mnemonicList` (index first); several `logData` blocks merged into one, with empty cells where a block lacked a curve |
| Element order | re-ordered to the target xs:sequence | same |
| Elements, attributes and enum values the target lacks | dropped and **reported** | same |

The report has two levels:
- **info:** structural changes, and server-managed fields the target does not keep, such as
  `dataRowCount` and `isActive`.
- **warning:** real data the target cannot hold. Examples: a 1.4.1.1 wellbore's `mdBit` going to
  1.3.1.1, or a 1.3.1.1 station status `valid`, which the 1.4.1.1 `TrajStationStatus` has no value
  for.

`customData` is copied as-is (xs:any). An object type that does not exist in the target version,
such as `attachment` going to 1.3.1.1, is refused with an error. It is never silently skipped.

## Where it is used

- **Sync jobs:** the rig source is read in its own version, and the town target is written in its
  own. Wells, wellbores, trajectories and mud logs are converted whole. Logs are rebuilt from the
  parsed model in the target version, so data rows need no text conversion.
- **Bulk copy:** UI *Copy to store*, CLI `copy --to-version`, and daemon `POST /copy` with a target
  `version`. The report gives `versions`, and each item lists its `warnings`.
- **Library:** `convertDocument(xml, type, to)`, `conformDocument(xml, type)` (re-order to the
  document's own schema), `documentVersion(xml)`, `schemaTables(version)`.

## Verified live (PDS WITSMLstudio, both versions on one endpoint)

PDS keeps 1.3.1.1 and 1.4.1.1 objects apart, so a copy between the two is a real cross-version
write. The test:

- copied Noor-01 (1.4.1.1) → Noor-01-131B (1.3.1.1) → Noor-01-RT2 (1.4.1.1);
- compared every object with the original: well, wellbore, 2 trajectories, 2 mud logs and 3 logs.
  All headers were identical, and all 121 data rows were identical;
- re-ran with `existing: update`, which reported everything as unchanged.

The test also found two problems, both fixed:
- **1.3.1.1 data queries:** they must ask for `logCurveInfo/columnIndex`, or a 1.3.1.1 reply's
  columns cannot be mapped to mnemonics.
- **PDS empty measures:** PDS answers -1002 to a 1.3.1.1 query that contains a bare `<minIndex/>`.
  Measure templates now always carry `uom=""`, which both schemas require anyway.

Log headers on the target are now built from the source's own header document, re-identified and
re-mapped, instead of a minimal one. `stepIncrement`, `description`, `logParam`, comments and
per-curve fields (`mnemAlias`, `sensorOffset`, `dataSource`) now reach the target. This applies to
same-version sync as well.
