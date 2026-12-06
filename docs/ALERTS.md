# Dashboard and alerts

## Dashboard

The **Dashboard** tab is the screen the app opens on. It refreshes every 5 s and shows:
- **One group per rig** (the jobs' source store), with a rollup pill: *ok*, *behind*, *problem* or
  *stopped*, so a town office with many rigs reads the state of each at a glance. A filter box
  narrows by rig, well, job or feed name.
- **One tile per sync job.** Running or stopped and phase, the source well and wellbore by *name*
  (uids in the tooltip), when the last pass completed and, while passes fail, when the next attempt
  is. For each target: how far the time log and the depth log trail the rig, rows written, when
  surveys and mud logs last synced, gaps the scanner filled, and the last error, prefixed with the
  store it came from (*Rig store:* or *Town store:*).
- **One tile per WITS0 feed.** *receiving*, *silent* (running but nothing for 2 min), *waiting for
  data* (never received), *store unreachable* or *stopped*; when the last record arrived, rows
  written, rows waiting in the spool.
- **Open alerts** across the top, each with **acknowledge 1 h**.
- **The latest warnings and errors** from every job and feed.
- The state database's size on disk and any rows waiting in spools.

Lag colours: green when up to date, amber for more than 30 s behind, red past the alert limit.

## Alerts

The daemon checks every 30 s. A condition must last its set time before anything is sent, so a
one-poll blip stays quiet.

| Alert | Fires when | Default wait |
| --- | --- | --- |
| Sync job failing | a job's target is in error (link down, store refusing writes) | 2 min |
| Town behind the rig | a time log trails the source by more than the limit (default 5 min) | 5 min |
| Town depth log behind the rig | a depth log trails the source by more than the limit (default 50 index units) | 10 min |
| Sync job not completing | a running job has not finished a pass | 10 min |
| WITS0 feed silent | a running feed has received no record (counted from its start when none has come yet) | 2 min |
| WITS0 feed cannot write | the feed's store refuses or is unreachable and rows are waiting in the spool | 5 min |

When an alert **opens**, a message goes to every channel, or only to the channels routed for that
job or feed (**Who hears about what** in the settings: the night-shift Teams channel for rig A, the
mud-logging contractor's mail for their feed). A reminder follows every 60 min while it stays open
(adjustable). **Acknowledge** on the dashboard (`POST /alerts/<key>/ack`, operator role) silences
reminders for an hour, or for the minutes given; the alert still clears on its own, and the
acknowledgement is audited. One **RESOLVED** message is sent when it clears. Every alert, reminder,
resolution and failed delivery is also kept in the event store (`GET /events?jobId=alerts`).

Channels:

- **Webhook:** a JSON POST with a `text` field, which Microsoft Teams, Slack and Google Chat show as
  a message. The body also carries `status`, `rule`, `subject`, `message` and `since` for any other
  endpoint.
- **Email:** over SMTP (Office 365, Gmail, the company relay). The password is sealed at rest like
  connection passwords and never returned by the API.

Set them up under Dashboard, **Alert settings**, and press **Send test** to check delivery at once.
Over the API: `GET|PUT /alerts/settings`, `POST /alerts/test`, `GET /alerts` (open now).

Open alerts are kept in memory. After a daemon restart, conditions are re-checked from scratch, so
an outage still under way alerts again after its wait.

## Monitoring from a NOC: `/metrics`

`GET /metrics` serves Prometheus text (viewer role): per job, running, failed passes in a row,
back-off and age of the last pass; per target, error (with the store it came from), time lag in
seconds, depth lag, rows written and gaps filled; per WITS0 feed, running, records, rows written,
spool depth, age of the last record; open alerts by rule; state database size and row counts.
Point a Prometheus, Grafana Agent or any scraper at it; the names start with `openwitsml_`.

## Verified live

Using a local webhook receiver and the WITS0 simulator:
- **Test message:** delivered.
- **Silent feed:** a feed started with no sender stayed quiet for its first minute, then raised
  "WITS0 feed silent".
- **Resolved:** starting the simulator sent RESOLVED about 30 s later.

Unit tests cover the waits, reminders, blips and SMTP password handling.
