# Store editing (M4)

OpenWITSML edits a store the way WITSML expects to be edited: **minimal updates, partial deletes,
pre-flight checks against the server's own capabilities, and a read-back to confirm**. The logic is
pure (`@openwitsml/core` → `editing.ts`, `@openwitsml/sync-engine` → `copy.ts`), so the UI, the CLI and
the daemon all behave the same.

## Pre-flight validation

`validateWriteDocument(op, xml, { type, version, capabilities })` runs before anything is sent and
reports what servers would otherwise reject with a bare return code:

| Check | Server code it pre-empts |
| --- | --- |
| XML well-formed | -409 |
| Plural root matches the type (`<logs>` for `log`) | -401 |
| Default namespace matches the schema version (`…/1series` for 1.4.1.1, `…/131` for 1.3.1.1) | -403 |
| Exactly one data-object per Add/Update/Delete | -444 |
| `uid`, `uidWell`, `uidWellbore` present (Add may omit `uid`: warning) | -407 / -408 |
| GetCap lists the function for this type | -424 |
| Recurring elements (`logCurveInfo`, `trajectoryStation`, `geologyInterval`, …) carry a uid in an update | -445 |
| Log data rows/points within GetCap `maxDataNodes` / `maxDataPoints` | -446 / -447 |
| No empty non-recurring container (`<commonData/>`) in a delete | -419 |
| 1.4.1.1 well has `name` and `timeZone`; child objects have `name` | -409 |

Warnings cover server-managed elements in a write and version mismatches; info lines say whether a
delete is partial or whole and whether the server supports `cascadedDelete`.

## Minimal updates

`planUpdate(storeXml, editedXml)` diffs the object as read from the store against the edited
document and produces:

- an **UpdateInStore** document with only the changed leaves, wrapped in their parents' identity
  (servers merge updates element by element, so nothing else is re-sent);
- a **partial DeleteFromStore** for anything removed, because UpdateInStore cannot remove elements.
  Recurring elements are deleted by uid (`<logCurveInfo uid="ECD"/>` also drops that curve's data);
  a removed container lists its leaves, since an empty container is illegal (PDS: -419).

Recurring elements are matched by uid and other repeats by position. A uid change is refused:
identity cannot be updated, so copy the object to a new uid instead.

### Server-managed elements

These are ignored by the diff and stripped before AddToStore, because the server owns them. Each
one beyond the obvious timestamps was found live against PDS, when a read-back did not match:

| Type | Elements |
| --- | --- |
| all | `commonData/dTimCreation`, `commonData/dTimLastChange` |
| wellbore | `isActive` (derived from whether any child object is growing) |
| log | `objectGrowing`, `dataRowCount`, `startIndex`/`endIndex`, `startDateTimeIndex`/`endDateTimeIndex`, per-curve `minIndex`/`maxIndex`/`minDateTimeIndex`/`maxDateTimeIndex`, `logData` |
| trajectory | `objectGrowing`, `mdMn`, `mdMx` (recomputed from the stations) |
| mudLog | `objectGrowing`, `startMd`, `endMd` |

## Read-back verification

After applying, the UI re-reads the object and diffs it against the edited document again. Anything
left over is reported as "store still differs: …". That is how the `mdMx` and `isActive` rules
above were found.

## Bulk copy

`copyObjects()` copies a well (all or selected wellbores, or single objects) to another store, or to
the same store under a new well uid:

- parents first, then each object; one failure is recorded and the rest continue;
- **logs** go through the sync engine, so data is batched to the server's limits and each write is
  verified; when the log already exists, only the missing tail is sent;
- other objects are copied whole; with `existing: 'update'` an existing object gets a minimal
  merge update (fields the target has and the source lacks are left alone);
- `dryRun` returns the plan without writing.

## Using it

**UI** — Edit tab: *Edit* (load the selected object, edit the XML, see changes and the exact
documents live, apply, then verify), *New object* (templates for well, wellbore, log, trajectory,
mudLog, message and rig), *Delete* (type the uid to confirm; `cascadedDelete` for wells and
wellbores), *Copy to store* (dry run, then copy). The tree re-lists after every write.

**CLI**

```bash
pnpm cli template --type log --well W --wellbore B --uid L1 --name "New log" --index time > l1.xml
pnpm cli add --type log --file l1.xml --dry-run          # pre-flight only
pnpm cli add --type log --file l1.xml                    # refuses on errors unless --force
pnpm cli diff --type log --file edited.xml               # show the minimal update / partial delete
pnpm cli diff --type log --file edited.xml --apply
pnpm cli copy --well W --to-url https://town/store.svc --to-user u --to-pass p --dry-run
pnpm cli copy --well W --to-url https://town/store.svc --target-well W-TOWN --update
```

**Daemon** — `GET /connections/:id/xml/:type?uidWell=&uidWellbore=&uid=` (editable document),
`POST /connections/:id/store/{add|update|delete}`, `POST /copy` (`CopyRequest` body).
