# Surveys: plan, section, 3D and anti-collision

Open a trajectory in the Inspector to get two views.

## Plan and section

Plan and vertical-section plots, positions from minimum curvature, a station table and CSV export.
See the M3 notes in the README.

## 3D and anti-collision

- **3D view.** The reference survey is drawn in a true-scale box: north and east from its wellhead,
  TVD down. Drag to turn it, use the wheel to zoom, double-click to reset. **Plan** looks straight
  down, **Section** looks along north.
- **Offsets.** Add offset trajectories from any well in the store: well, then wellbore, then
  trajectory. Sidetracks and other wellbores of the same well share its wellhead. Other wells are
  placed from each well's `wellLocation`:
  - projected northing and easting are differenced directly when both wells have them;
  - otherwise latitude and longitude are converted on a local WGS84 tangent plane (sub-metre over a
    field's distances).
  A well without a usable location is drawn from the reference wellhead and flagged, and its
  distances are not meaningful.
- **Closest approach.** At every 10 m of reference MD, the distance to the nearest point on the
  offset path, giving centre-to-centre distance against reference MD and TVD and offset MD. The
  closest point is drawn as a dashed line in the 3D view, and a ladder plot shows distance against
  depth. Distances under 10 m are shown in red.
- **Indicative separation factor.** Enter an error-cone rate (metres per 1000 m of MD, per well).
  SF is centre-to-centre distance divided by the sum of the two cone radii. Below 1 the cones
  overlap; below 1.5 is shown in red. The ladder plot then shows SF, with the 1.0 line dashed.

This is a **screening aid**. It uses no ISCWSA error model, survey tool codes, casing or hole sizes,
or ellipse orientation, so it is not a certified anti-collision study. Plan and drill with certified
well-planning software, under the company's anti-collision policy.

## Survey QC fields, units

The station table shows the station's **status** and **survey tool** when the store has them, and a
**G · B · dip** column: the total gravity (m/s²), total magnetic field (nT) and dip the tool measured
(`trajectoryStation/valid`), which a directional driller compares with the reference model for the
location. Stations whose status says rejected or invalid are highlighted. A **metres / feet** switch
converts the table and the CSV, with dog-leg severity per 30 m or per 100 ft; it defaults to the
unit the store's MD values carry.

PDS WITSMLstudio quirk: it stores `magTotalFieldCalc` and `gravTotalFieldCalc` but drops
`dipAngleCalc` from `valid` (written, not returned).

## Test data

`examples/seed/well-location.xml` gives Noor-01 a location. `offset-well.xml`,
`offset-wellbore.xml` and `offset-trajectory.xml` add Noor-02, about 22 m north and 10 m east on the
same pad. Its survey builds toward Noor-01's path. Against Noor-01 TRAJ-2 the screen shows the closest
approach as 7.4 m, at 790 m reference MD. With a 5 m per 1000 m cone the separation factor there is
0.94.
