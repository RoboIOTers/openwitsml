# Saved state and the audit trail

Everything OpenWITSML has to remember lives in one SQLite file, `openwitsml.db`, in the data
directory: `%APPDATA%\openwitsml`, or `C:\ProgramData\openwitsml` for the service, or wherever
`OPENWITSML_DATA_DIR` points. The package is `@openwitsml/state` and uses Node's built-in
`node:sqlite`, so there is nothing to compile. WAL mode lets the daemon and the CLI use the file at the
same time.

| Table | Holds | Kept |
| --- | --- | --- |
| `records` | store connections (passwords sealed, see ARCHITECTURE.md) and sync jobs, as JSON | until deleted |
| `checkpoints` | the last row each job's target confirmed, per job, target and object | until the job is deleted |
| `audit` | every store write and configuration change: when, who, from where, what, the result, the document sent | forever |
| `events` | sync events (info, warn, error) | 30 days |

On first start the daemon imports the JSON files earlier versions wrote (`connections.json`,
`jobs.json`, `checkpoints.json`) and renames them `*.imported.json`.

## The audit trail

Each row records:
- **When** and **who**: the account the daemon or CLI runs as, until logins exist.
- **Where it came from**: `ui` (the screen), `cli`, `api`, `sync` (a job created an object on its
  target) or `copy`.
- **What**: the action, the store, the object type and its uids.
- **The outcome**: the store's return code and message.
- **The document**, for store writes. Documents over 64 KB keep their first 64 KB and a note.

These are recorded:

- every Add, Update and Delete sent from the Edit tab, the Query console or the API;
- CLI `add`, `update`, `delete`, `diff --apply` and `copy`, and objects that CLI `sync` creates.
  Pass `--no-audit` to skip;
- every object a copy creates or updates, and every object a sync job creates on a target. Routine
  data appends are not recorded here; they are in the job's events;
- connection and job changes: create, update, delete, start, stop. Passwords are never recorded.

In the UI, the **Audit** tab lists entries newest first. Filter by well, action or origin, and click
a row to see the document that was sent. Over the API, use
`GET /audit?limit=&before=&uidWell=&action=&origin=` (newest first; `before` pages back by id).
Sync events are at `GET /events?jobId=&minLevel=&since=&limit=`.

## Retention and disk use

- Sync events are kept 30 days. The audit trail is kept for ever unless `OPENWITSML_AUDIT_DAYS` is
  set (then entries older than that are dropped every 6 hours).
- A WITS0 feed's spool is capped at 2,000,000 rows (`OPENWITSML_SPOOL_MAX_ROWS`, or the feed's
  `maxSpoolRows`); the oldest rows beyond it are dropped and the feed's events say so.
- `GET /state/usage` reports the database file size (with its WAL) and the row counts of every
  table; the dashboard shows the size and any rows waiting in spools.
