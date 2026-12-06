# Units of measure

`@openwitsml/core` → `uom.ts` converts between any two units of the same dimension. The sync engine
uses it for channel mapping, the viewer uses it to line a mud log up with curves indexed in feet, and
the Sync tab uses it for its unit picker and warnings.

## How it works

Units are parsed with the Energistics Unit of Measure Dictionary symbol grammar used by WITSML
1.3.1.1 and 1.4.1.1:

- atoms are joined by `.` (multiply) and `/` (divide). Everything after the first `/` is the
  denominator, so `kg/m.s` means `kg/(m.s)`. Parentheses also work.
- trailing integer exponents: `m3`, `s2`, `ft3`.
- SI prefixes on SI atoms: `kPa`, `MPa`, `mPa`, `mD`, `nT`, `daN`, `us`. Customary atoms take only
  `k`/`M` where the dictionary uses them: `klbf`, `kpsi`, `kft`, `Mlbm`.
- fixed-length atoms the dictionary uses in rates: `dega/30m`, `dega/100ft`, `lbf/100ft2`.

Each atom carries an SI factor and a dimension vector. Any well-formed compound converts to any
other with the same vector: `lbm/galUS` ↔ `kg/m3`, `psi/ft` ↔ `kPa/m`, `kft.lbf` ↔ `kN.m`,
`us/ft` ↔ `us/m`, `rpm` ↔ `rad/s`. Mismatched dimensions are refused with both quantities named
("Cannot convert m/h (length per time) to psi (pressure)").

Temperature offsets apply only to a bare temperature (`degC` ↔ `degF`). Inside a compound a
temperature is a difference, so `degF/100ft` → `degC/100m` only scales.

`gAPI`, `dAPI` and `pu` convert only to themselves.

## Rig spellings

Rig systems rarely use dictionary symbols. These are accepted case-insensitively and normalised:

| Written by the rig | Dictionary symbol |
| --- | --- |
| `ft/hr`, `M/HR`, `hrs`, `sec` | `ft/h`, `m/h`, `h`, `s` |
| `klbs`, `kips`, `klb` | `klbf` |
| `ft-lbs`, `kft-lbs`, `kNm` | `ft.lbf`, `kft.lbf`, `kN.m` |
| `gpm`, `bpm`, `SPM` | `galUS/min`, `bbl/min`, `1/min` |
| `ppg`, `sg`, `g/cc` | `lbm/galUS`, `g/cm3`, `g/cm3` |
| `deg`, `DEGC`, `°F` | `dega`, `degC`, `degF` |
| `API`, `GAPI` | `gAPI` |
| `psia` | `psi` |

An upper-case symbol (`FT`, `PSI`, `KLBF`) is matched to a dictionary atom when only one atom fits.
An unprefixed atom wins: `FT` is feet, not femtotesla. `MPA` stays unknown, because it could be
`MPa` or `mPa`.

Unknown units are never guessed. A curve in an unknown unit can still be copied as-is, but it cannot
be converted.

A mapping's explicit target unit is written in dictionary spelling, so `FT/HR` in the Sync tab reaches
the town store as `ft/h`. An unmapped curve keeps the source's unit exactly.

## Where a value is converted, and where it is only labelled

| Path | Name | Unit | Values |
| --- | --- | --- | --- |
| Sync job, rig store → town store | channel row, else dictionary, else as on the rig | channel row, else dictionary (when reachable), else as on the rig; **an existing town curve's unit overrules all of these** | converted by `converter` when the unit differs; nulls and sentinels untouched; 10 significant digits |
| ETP push into a sync job | same as above: the push only wakes the pass | same | same |
| WITS0 feed → store | channel table | channel table; a **sender unit** on the channel says what the numbers arrive in | converted when a sender unit is set, otherwise written as sent |
| Inspector Table view | | a unit picked under the column | converted for display only; the store, LAS and CSV keep the store's units |
| LAS / CSV export | | as in the store | as in the store |

Two cases are refused before any row is written: a target unit of another quantity (`m/h` to `psi`),
and a town log that already holds the curve in a unit the rig unit cannot reach. Two cases are done
quietly but reported: a dictionary unit the rig unit cannot reach (the rig unit is kept) and a town
unit that differs from the job's setting (the town unit is written). Both appear in the job's events
once per run and in the Sync editor's **Preview**.

## API

```ts
import { convertValue, converter, canConvert, normalizeUnit, quantityOf, compatibleUnits, parseUnit } from '@openwitsml/core';

convertValue(1.21, 'g/cm3', 'ppg');   // 10.098
normalizeUnit('KLBS');                // 'klbf'
quantityOf('psi/ft');                 // 'pressure per length'
compatibleUnits('ppg');               // ['lbm/galUS', 'kg/m3', 'g/cm3', 'lbm/ft3', 'lbm/bbl', 'kg/L']
```
