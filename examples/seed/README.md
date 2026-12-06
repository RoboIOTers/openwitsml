# Seed data

Minimal, schema-valid WITSML 1.4.1.1 documents for one well so an empty store (e.g. a fresh PDS
WITSMLstudio Store, see `docs/TEST-SERVER.md`) has something to browse:

| File | Object | Notes |
| --- | --- | --- |
| `well.xml` | well `Noor-01` | active, `+05:30` |
| `wellbore.xml` | wellbore `Noor-01-WB1` | |
| `log-time.xml` | time log `TIME-1` | 6 curves (TIME, DEPT, ROP, WOB, RPM, SPP), 12 one-second rows, one null value |
| `log-depth.xml` | depth log `DEPTH-1` | 4 curves (DEPT, ROP, GR, ECD), 0.5 m step |
| `log-depth-feet.xml` | depth log `DEPTH-FT` | DEPT in ft, GR, ROP in ft/h over 3280-4110 ft (the MUD-2 interval), for the mixed-unit mud-log overlay |
| `trajectory.xml` | trajectory `TRAJ-1` | tie-in + 3 MWD stations |
| `trajectory-directional.xml` | trajectory `TRAJ-2` | 38-station J-profile (KOP 600 m, 2.5°/30 m to 40°, hold on ~135°), **MD/inc/azi only** — the client computes positions by minimum curvature |
| `mudlog.xml` | mudLog `MUD-1` | 2 geology intervals, 1200–1250 m |
| `mudlog-section.xml` | mudLog `MUD-2` | 12 intervals, 1000–1250 m, 7 lithology types (exercises the lithology column) |

Load in this order (parents first):

```powershell
$u = 'http://localhost:8085/WitsmlStore.svc'
foreach ($f in 'well', 'wellbore', 'log-time', 'log-depth', 'trajectory', 'trajectory-directional', 'mudlog', 'mudlog-section') {
  $type = switch -Wildcard ($f) { 'well' {'well'} 'wellbore' {'wellbore'} 'trajectory*' {'trajectory'} 'mudlog*' {'mudLog'} default {'log'} }
  pnpm cli add --url $u --type $type --file "examples\seed\$f.xml"
}
```

Any fictitious operator/field names; the well name happens to match the one used in other examples in
this repo. Nothing here is real data.

Anti-collision test data (see docs/SURVEYS.md):

| File | Loads | Notes |
| --- | --- | --- |
| `well-location.xml` | update of well `Noor-01` | adds a WGS84 surface location (slot A) |
| `offset-well.xml` | well `Noor-02` | same pad, about 22 m N and 10 m E of Noor-01 |
| `offset-wellbore.xml` | wellbore `Noor-02-WB1` | |
| `offset-trajectory.xml` | trajectory `TRAJ-8` | vertical to 500 m, then builds to 32 deg on azimuth 160 deg |
