# Operating sync jobs: repairs, naming, deletions, the delivery ledger

What a data manager needs beyond "start the job": putting a town copy right after something went
wrong, keeping many rigs from colliding in one town store, deciding what happens to deletions, and
proving what was delivered.

## Repairs

A repair acts on one target object of a job (`POST /jobs/:id/repair`, or **Repair…** on the job's
target in the Sync tab). A running job is stopped for it and started again after; the audit trail
records who asked and what happened.

| Mode | Logs | Surveys, mud logs, other objects |
|---|---|---|
| `rescan` | Audit a window and re-send only the rows the target is missing. The window is `from`..`to`, or the gap-scan look-back behind the target head. | Send the object again now. |
| `resend` | Send every source row in the window again (an upsert), then audit it. This also overwrites values that were edited or corrupted in town. | Same as rescan. |
| `replace` | Delete the target log and forget its checkpoint; the next pass recreates it and refills it from the start (or from the job's backfill start). | Delete the target object (surveys and mud logs) and send it again; other objects are re-sent in place. |

The result says how many rows were sent, how many gaps were found and filled, and how many rows
the target has in the window that the source does not. The window `from`/`to` are ISO times for
time logs and index values for depth logs.

`DELETE /jobs/:id/checkpoints?targetId=&object=` forgets checkpoints without touching any store.
Checkpoints only record what was confirmed; a pass resumes from the target's own end index, so
forgetting them never loses data, it only re-sends whole objects.

## A folder as a target

A target can be a folder instead of a store: in the job editor choose **Send to: Files in a folder**,
or in a job file give the target `folder` in place of `store`:

```json
{ "id": "files", "name": "Archive", "folder": { "path": "D:\\witsml-archive", "format": "csv", "roll": "day" },
  "timeLog": { "sourceUid": "TIME-1" }, "depthLog": { "sourceUid": "DEPTH-1" }, "trajectory": { "sourceUid": "TRAJ-1" } }
```

What is written, under `<folder>/<well uid>/<wellbore uid>/`:

| Object | File | How it grows |
|---|---|---|
| Time log | `<log uid>_<YYYY-MM-DD>.csv`, `.las`, `.xml` or `.parquet` | Rows added as they arrive; a new file per UTC day (`roll: "none"` keeps one file) |
| Depth log | `<log uid>.csv`, `.las`, `.xml` or `.parquet` | Rows added as they arrive |
| Trajectory, mud log | `trajectory_<uid>.xml`, `mudLog_<uid>.xml` | Rewritten whole when the source changed |
| Other object types | `<type>_<uid>.xml` | Rewritten whole when the source changed |

- **CSV**: a mnemonic line, a unit line, then one line per row, index first.
- **LAS 2.0**: unwrapped, `STEP 0`. A time log gets elapsed seconds since the file's first row as its
  index (`TORIG` in the parameter block) and the ISO time as a last `TIMESTAMP` column. `STOP` is
  rewritten on every append, so the header is right whenever the file is opened.
- **WITSML XML** (`"format": "xml"`): one WITSML 1.4.1.1 log document per file, with a `logCurveInfo`
  per column (unit, description, data type) and the rows in `logData`. The file is a complete
  document after every append and can be loaded into a store. A comma inside a value is written as a
  semicolon.
- **Parquet** (`"format": "parquet"`): the index is a UTC timestamp (milliseconds) for a time log and
  a number for a depth log; a curve is a number column when every value is a number, otherwise text;
  empty cells are nulls. Units and the log's identity are in the file's key-value metadata
  (`openwitsml.columns` and others). A Parquet file cannot be added to, so the newest part is written
  again with the new rows until it holds about 20,000 rows, then the next part (`_p2`, `_p3`) starts.
- Channel selection, renaming, the dictionary and unit conversion apply exactly as for a store.
- A change of the curve set starts a new part (`_p2`, `_p3`) so one file has one header.
- The folder must be a full path on the PC that runs OpenWITSML (or a share its account can write to).
  A target's well and wellbore uid, when set, name the sub-folders.

**Resume.** The last row in the newest file is where the next pass carries on; a half-written last
line (power cut) is removed first. When the files have been moved away, the job's checkpoint keeps the
place, so moving finished day files to an archive does not make the job write them again.

**What a folder cannot do.** Files are only appended to, so there is no gap scan: rows the rig
back-inserts behind the head are not picked up, and deletions are not carried. To write a log again
from the beginning, stop the job and run Repair with **replace** on that log: its files are deleted
and the next pass rebuilds them. A job can have a store and a folder as two targets when both are
wanted.

## Naming across rigs

A target's well uid, wellbore uid, log uid and the names may hold templates:

| Template | Becomes |
|---|---|
| `{uid}` | the source uid of the same object |
| `{rig}` | the source connection's name as a slug (`Rig 12 EDR` → `rig-12-edr`) |
| `{job}` | the job's name as a slug |

`{uid}-{rig}` as the target well uid makes `Noor-01-rig-12-edr`, so a job definition copied from rig
to rig never writes two rigs' wells over each other. The stored job keeps the template.

Saving a job is refused when one of its targets would write the same well and wellbore uids to the
same store as another job that copies a *different* source well there. Two jobs copying the same
source well to the same place are allowed (a backup job, say).

## Following the rig's active well

A job with **follow the rig's active well** on (`source.followActiveWell`) is checked every 5
minutes, and on `POST /jobs/:id/follow`: the rig store's active wells are listed, the newest active
wellbore (by creation time) is taken, and if it is not the job's current source the job moves to
it, with that wellbore's first time log, first depth log, first trajectory and first mud log. The
job restarts if it was running; the move is audited and written to the job's events. Use `{uid}` templates on the target so each well gets
its own town copy.

## Deletions

By default nothing is ever deleted in town by a sync job. The gap scan reports rows the target has
in its window that the source does not (`extraOnTarget` on the object's status and a warning in the
job's events), so a deletion or re-index on the rig is visible without being copied.

With **propagateDeletes** on a target:

- trajectory stations removed on the rig are removed in town (1.4.1.1 targets; a partial
  DeleteFromStore naming the station uids);
- objects of the `objects` kinds that this job wrote (it holds a checkpoint for them) and that no
  longer exist on the rig are deleted in town.

Log rows are never deleted either way. Every deletion is audited.

## Data quality

Every pass checks the rows it moves, per curve: the share of empty cells, the longest run of one
unchanged value, steps more than twenty times the typical step, and index values that repeat. A
curve that is more than half null (over 20 rows or more), frozen for 60 samples or more, or spiky
is listed on the job's status (`quality` on the time or depth log), on the dashboard tile, and once
in the job's events when the picture changes ("data quality back to normal" when it clears). The
**Suspect data from the rig** alert fires when a curve stays frozen or dead for 15 minutes. Nothing
is altered: the rows reach town as they are; the point is that a stuck sensor is known about.

## QA/QC on logs: analyse, compare, trim, offset, splice, prune

Six operations on any log, from the Inspector (the
**QA/QC** block under a log's curves: *Compare with…* picks any log on any store, *Splice…* ticks the
wellbore's other logs), the API (`POST /qaqc/<operation>`) and the command line
(`openwitsml analyse|compare|trim|offset|splice|prune-curves`). The four that change a store take
`dryRun` (the screen always previews first) and are audited with what they changed.

| Operation | What it does | Reads / writes |
|---|---|---|
| `analyse` | Coverage over a window: per curve the values, the null share, the longest null run and every run of 60 rows or more (`nullRun`), constant curves, curves without a unit; the typical index step and the largest gap; repeated index values; curves with no value anywhere; header problems (no index curve, a curve declared twice). | reads |
| `compare` | Two logs side by side, rig against town: curves only on one side, units that differ, rows only on one side (with examples), and per curve the rows whose values differ beyond a tolerance (default 1e-6 relative) or are null on one side only; a town curve kept in another unit is converted into the rig's unit first (`converted`). `mapping` names the town's renamed curves; the Inspector fills it from the sync job. | reads |
| `trim` | Deletes the rows outside `keep.from..keep.to` with the store's range delete, one side at a time; the boundary rows stay. | writes |
| `offset` | Moves the index of the rows in a window by `delta` (seconds for time logs, index units for depth logs): the rows are read, the window deleted, the rows written at their new index. If the write fails the originals are written back. | writes |
| `splice` | Merges several logs of a wellbore into one: every row of any source, and per curve the first source (in request order) that has a value. The target is created from the first source's header with the union of curves, or gets the curves it lacks. | writes |
| `prune-curves` | Deletes the curves whose limits are empty (no value anywhere), the index curve excepted. | writes |

Reads are paged (`pageSize`, default 5,000 rows) and capped (`maxRows`, default 500,000); a window
beyond the cap is reported as truncated by `analyse` and `compare` and refused by `offset` and
`splice` ("do it in parts"). Everything works on 1.3.1.1 and 1.4.1.1 stores alike.

## The delivery ledger

Every batch of rows a job writes is added to a ledger: one row per day, job, target and object with
the row count and the first and last index written that day. Gap fills and repairs count too.

- `GET /delivery?jobId=&targetId=&from=2026-10-01&to=2026-10-31` returns it as JSON;
  `&format=csv` downloads a spreadsheet (job name, target, object, rows, first and last index).
- The Sync tab shows the last days for the selected job with a **Download CSV** button.

The ledger is small (one row per log per day) and is never pruned. It is the contractual answer
to "what did you deliver on the 14th": rows delivered per well per day, per town store.

## Dictionaries

`company` is the dictionary every log opts into with *use company dictionary*. Named dictionaries
(`PUT /dictionaries/<id>` with `{ name, csv }` or `{ entries }`) hold another standard, an
operator's or a contractor's, and a log picks one with `dictionary: "<id>"`. Every save bumps the
dictionary's version, keeps the previous version (`GET /dictionaries/<id>` lists them), and writes
what was added, removed and changed to the audit trail. An alias may belong to one mnemonic only;
saving is refused otherwise. A dictionary in use by a job cannot be deleted.

A dictionary entry's unit is applied only when the rig unit can reach it: a `psi` entry meeting a
`degC` curve keeps `degC`, and the job says so once in its events (`timeLog mapping: MTOA: dictionary
unit psi cannot be reached from the rig unit degC; kept degC`). Two rig curves that map to one
standard name are reported the same way: the second keeps its rig name.

## Checking a mapping before it runs

**Preview** in the job editor (`POST /sync/preview`) dry-runs one log's mapping as the editor holds
it, saved or not: each curve's town name and unit and where they came from (this job's channel row,
the dictionary, the town log, or the rig as it is), the notes above, whether the town log exists and
which curves the job would add to it, and the newest rig rows next to what town would get. Nothing
is written. The town log's units overrule the job's: a curve the town log already holds in `psi` is
written in `psi` whatever the channel row says, so a unit change after the first pass does not mix
two units in one column. To change the unit of a curve that town already holds, give it a new
target mnemonic (a new column) or repair the town log.

The same names and units can be changed from the Inspector: open the rig log, and its Curves table
shows *Sent*, *In town as* and *Town unit* for the job that carries it; *Save town mapping* writes
into the job, which picks the change up on its next pass.
