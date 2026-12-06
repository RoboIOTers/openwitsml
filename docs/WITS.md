# WITS0 in and out

WITS Level 0 is the plain-text feed that rig systems, mud-logging units and MWD systems send over a
serial line or a network port. OpenWITSML reads it into WITSML and sends WITSML back out as WITS0.

```
&&            record start
01081249.8    0108 = bit depth      (record 01, item 08)
01101250.5    0110 = hole depth
0113  18.4    0113 = ROP
!!            record end
```

WITS0 carries no names and no units, only numbered items. Names and units come from a channel table.
`@openwitsml/wits` ships the pre-defined records a rig client meets most: **1** (general, time
based: the default), **2** (drilling, depth based), **8** (MWD formation evaluation) and **12**
(chromatograph gases: C1 to NC6, CO2, acetylene), in metric units. One feed can take items from
several records; a mud-logging unit usually sends 1 and 12 on the same line. Items of other
records, and the spare items, are added by code in the feed editor's *Custom items*. Rig set-ups
differ, so check the tables against the sending system's WITS configuration and change any mnemonic
or unit, item by item. The **Unit** column is what the curve is written in. When the sending system
is configured for another unit (a mud logger sending standpipe pressure in psi into a kPa curve),
put that unit in **Sender unit** and every value is converted on the way in; a sender unit the unit
engine cannot convert to the curve unit is refused when the feed is saved. Empty means the numbers
arrive in the curve unit already.

## Feeds: WITS0 into a WITSML log

A feed listens in one of four ways:

| Transport | Use when |
| --- | --- |
| TCP client | the rig system or mud logger serves WITS0 on a port (most common) |
| TCP server | the sender connects to OpenWITSML. Listens on 127.0.0.1 unless **Listen on** says `0.0.0.0`; then anyone who can reach the port can feed data, so add a Windows Firewall inbound rule for the sender's address only. |
| UDP | the sender sends datagrams. Same **Listen on** rule as TCP server. |
| Serial | an RS-232 cable. The editor lists the COM ports on the PC; data bits, parity, stop bits and RTS/CTS are settable (8N1 by default, older mud-logging units often want 7E1). Uses the `serialport` package, prebuilt, no compiler needed. |

Each record becomes one row of a time-indexed log on the chosen store:
- **Time index.** By default each row is indexed by when the record arrived. A rig's clock often
  drifts or runs in local time. A feed can use the record's own date and time items (`0105`/`0106`)
  instead, with a stated UTC offset.
- **Null values.** `-999.25`, `-9999` and `-8888` become empty cells.
- **Missing objects.** The well, wellbore and log are created on the store if they are not there,
  and each creation is audited.

**Nothing is lost when the store is unreachable.** Rows go into a spool in the state database as
they arrive. They leave it only after the store accepts them, in batches no larger than the store's
GetCap limits. If the store goes down, rows build up in the spool and are written in order when it
comes back. The WITS0 tab shows how many rows are waiting. The same applies across a daemon restart.
The spool is capped at 2,000,000 rows per feed (about 23 days of 1 Hz data; `OPENWITSML_SPOOL_MAX_ROWS`
or the feed's `maxSpoolRows`): beyond that the oldest rows are dropped, with a warning in the
feed's events once an hour, so a store that stays down for a month cannot fill the disk. The
dashboard shows the state database's size and how many rows are waiting.

Once the log is in a WITSML store, the sync engine can carry it to town like any other log.

## Outputs: a WITSML log out as WITS0

An output follows a time log, polling every 2 s by default. It sends each new row as a WITS0
record, built from a mnemonic → code table (for example `DMEA → 0110`). Optionally the row's time
goes out as items `05`/`06` in UTC. It starts at the log's current end, so it does not replay
history.

| Transport | Behaviour |
| --- | --- |
| TCP server | receivers connect and all get the stream |
| TCP client | OpenWITSML connects to the receiver and reconnects if dropped |
| UDP | datagrams to a host and port |
| Serial | written to a COM port |

## Trying it without a rig

```bash
node tools/wits-sim.mjs                      # simulator: TCP server on :7400, one record 1 per second
node tools/wits-sim.mjs --connect host:7400  # or connect to a feed that listens (TCP server)
node tools/wits-sim.mjs --udp host:7400      # or send UDP
```

In the WITS0 tab: **+ New feed** (TCP client to `127.0.0.1:7400`), choose the store and the uids,
then **Save** and **Start**.

## Verified live (PDS store)

- **Outage.** The simulator fed 89 records at 1 s. The store link was cut for about 20 s while it
  ran: 39 rows waited in the spool and were written within seconds of the link returning. The log
  ended up with 89 rows, no gaps, and the simulator's null density reading stored as an empty cell.
- **Round trip.** A WITS0 output on TCP :7401 followed the same log. A receiver decoded every record
  (depth, ROP and standpipe pressure, plus date and time items), with no bad lines.

## API

`GET /wits/record1` · `GET|POST /wits/feeds` · `PUT|DELETE /wits/feeds/:id` ·
`POST /wits/feeds/:id/start|stop` · the same for `/wits/outputs`. Feed and output events go into the
event store under `wits:<id>`, and configuration changes are audited.
