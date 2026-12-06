# Performance and load

Measured on the development PC (Windows 11, Node 24), against the local PDS WITSMLstudio store
(MongoDB 4.4). The test log is one day of 1-second data: 86,400 rows × 12 curves.

## End to end (live, PDS)

| What | Result |
| --- | --- |
| Write a day into the store (`tools/load-store.mjs`, 5,000-row batches) | 5.8 s · 15,000 rows/s · 180,000 values/s |
| Sync that day rig → town (`copy`: read, map, write, verify each batch) | 12.3 s · 7,000 rows/s |
| Viewer: fetch the whole day (PDS caps a reply at 10,000 rows) | 9 requests · about 7.6 s · 86,400 rows shown |
| Daemon: one 10,000-row reply | 0.9 s · 1.5 MB JSON |

At these rates a month of 1-second data (about 2.6 million rows per log) backfills in about
6 minutes on a local network. Over a rig's satellite link, the link sets the pace, not OpenWITSML.

## Code paths (`node --expose-gc tools/load-test.mjs --rows 86400 --curves 12`)

| Stage | rows/s | Note |
| --- | --- | --- |
| Parse the SOAP envelope of a GetFromStore reply (13.6 MB) | 1,050,000 | was 40,000 before the XMLout shortcut (1.4-2.2 s and about 470 MB of heap per reply) |
| Parse the WITSML document (11.7 MB XML) | 820,000 | was 157,000 before rows were scanned instead of tree-parsed |
| Map and convert units (sync) | 800,000 | |
| Build UpdateInStore documents | 410,000 | |
| Viewer series from blocks | 515,000 | |
| Follow mode, one poll merged into a day-long series | 0.04 ms per poll | |
| Table follow, one poll appended | 0.13 ms per poll | |
| Export LAS / CSV | 203,000 / 392,000 | |
| WITS0 encode / decode | 486,000 / 203,000 | |

Peak heap for the whole run: about 225 MB, most of it the generated test rows. The reply path on its
own (`parseEnvelope` then `parseLogs`) now takes about 215 ms and 77 MB of heap for the day-long reply,
and about 27 ms and 15 MB for a 10,000-row page (a store's usual cap); before the two shortcuts below it
took 2.1-2.9 s and about 550 MB for the day, 140-300 ms and 63 MB for the page.

## ETP codec (`packages/etp`, 100,000 channel data items, 20 channels x 5,000 rows)

| Codec | Encode | Decode | Items/s decoded |
| --- | --- | --- | --- |
| Schema-walking codec (before) | 63 ms | 73 ms | 1.4 M |
| Compiled codec, ETP 1.1 ChannelData (2.1 MB) | 21 ms | 30 ms | 3.3 M |
| Compiled codec, ETP 1.2 ChannelData (2.2 MB) | 32 ms | 35 ms | 2.9 M |
| ETP 1.2 with gzip (340 KB on the wire, 16 %) | 77 ms | 35 ms | |

The compiled codec turns each schema into reader and writer closures once, reads records through a
generated object literal (one hidden class per record type) and takes ASCII fast paths for strings.
Remaining cost is mostly allocation (a quarter of decode time is garbage collection) and, with gzip,
zlib itself; neither matters at rig rates (a 100-channel, 1 Hz feed is 100 items/s). Measured with the
scratch script behind this table; `tools/etp12-probe.mjs` prints bytes and messages for a live store.
The codec's output is checked byte for byte against fastavro (`docs/ETP.md`, Verified); one million
longs encode in about 45 ms and decode in 15 ms.

## What the load test found and fixed

1. **Long replies failed to parse.** The XML parser's default cap of 1,000 entity expansions
   rejected any long reply, because PDS ends every line with `&#xD;`: "Entity expansion limit
   exceeded". Character references are now unlimited, and DOCTYPE entities stay bounded
   (`ENTITY_OPTIONS` in core). There is a test with a 5,000-row reply and one with an expansion
   bomb.
2. **Follow mode slowed down as the log grew.** Each poll rebuilt the whole series: 51 ms per poll
   after a day, more than a second after a month. New rows are now appended in place, taking
   0.04 ms. The table's de-duplication now checks block edges only: 28 ms became 0.13 ms.
3. **The viewer showed only the first 10,000 rows of a long range.** It now pages through capped
   replies, up to 300,000 rows per view, with a progress count.
4. **The table repeated a row at every poll boundary in Follow mode**, and so did exports made after
   following. Fixed by `appendBlocks`.
5. **Most of a reply's time went into unescaping it, not reading it.** `XMLout` is one escaped string,
   and the generic parser handled it as text with entity processing: on this PC 1.4-2.2 s and about
   470 MB of heap for a day-long reply, more than the WITSML parse itself. `liftXmlOut` (core
   `soap.ts`) now slices the string out of the envelope and decodes its entities in one pass, and
   the small remainder of the envelope is parsed as before. Verified identical to the tree parser
   on live PDS output, and on fixtures in `soap.test.ts`. One deliberate difference: numeric
   character references such as `&#xD;` are decoded, as the XML specification says; fast-xml-parser
   left them as written.
6. **Rows were tree-parsed.** Each `<data>` line became an object with a text node. `liftLogData`
   (core `parsers.ts`) now scans every `<logData>` block for its `mnemonicList`, `unitList` and
   `data` elements and leaves the tree parser a short token in its place; the header still goes
   through the tree parser. Five times faster, and a day of rows costs a string per row.

## The screen

Measured in Chrome on the development PC with the rig simulator pushing one row a second over ETP
1.2 (19 curves) and the Table view open.

| | Before | After |
| --- | --- | --- |
| First page (JavaScript, before gzip) | 485 kB in one file | 357 kB, then 2-34 kB per tab when first opened |
| Table view, 341 rows following live: elements in the DOM | about 8,000 (every row rendered; capped at 2,000 rows) | 955 (26 rows rendered; no cap) |
| Rows the browser re-renders per pushed row | every row in the table | the rows in view, about 60 |
| Long tasks (over 50 ms) in 10 s of pushes | none | none |
| JavaScript heap with the table open | 8-10 MB | 7 MB |

What keeps it cheap, and what was deliberately left out:

- **Windowed table** (`apps/desktop/src/components/DataTable.tsx`): rows are a fixed 24 px, two spacer
  rows hold the scrollbar at the right length, and one scroll listener coalesced to animation frames
  decides which rows to render. Follow mode keeps the tail in view unless the user has scrolled up.
- **A chunk per tab** (`React.lazy` in `App.tsx`): the sync editor, WITS0 panel, log viewer, store
  editor and the rest load the first time their tab is opened, from the daemon's own origin with a
  one-year cache header. Opening the Sync tab the first time fetched 33 kB in 13 ms.
- **System fonts only**: no web font to fetch, nothing to swap in after first paint.
- **No animation that runs on its own.** Status dots are static; a pulse would wake the compositor
  60 times a second for as long as the screen is open, which on a rig is months.
- **CSS does the resizing**: the Stores and Wells panes use the browser's `resize` grip, so nothing
  runs while they are dragged.
- **One stylesheet**, 16 kB, with colour tokens for the light and dark schemes; the scheme switch sets
  one attribute on `<html>` and tells the three canvases to repaint once.

## Running lean for months

Measured on the development PC: the daemon idles at about 66 MB resident and uses no measurable CPU
between passes; with the screen open and polling, the same.

- **Request logging is off** at info level. The screen asks several routes every 3-5 s for as long as
  it is open; two log lines each made that the daemon's main disk writer. Refused (4xx) requests are
  logged at info, failed (5xx) at error, anything slower than 5 s at warn, and everything at debug
  (OPENWITSML_LOG_LEVEL=debug).
- **The screen stops polling while hidden** (tray, background tab) and polls once the moment it is
  shown again (apps/desktop/src/usePolling.ts). Follow-live catches up from the last index it holds.
- **Heap cap**: the installers, the service definition, the systemd unit and the Dockerfile start Node
  with NODE_OPTIONS=--max-old-space-size=768. A leak then fails fast and the service wrapper restarts
  the daemon, instead of the rig PC swapping. 768 MB is several times the biggest reply accepted
  (256 MiB) after the parsing shortcuts above. An installed NODE_OPTIONS wins over the default.
- **Event-loop watch**: /health reports uptime and memory; /metrics adds openwitsml_process_* and
  openwitsml_event_loop_delay_seconds (p99 and the longest stall in the last minute). A stall of 1 s
  or more is logged at warn with the process size beside it.
- **SQLite**: WAL with synchronous=FULL (rig PCs lose power; the WITS0 spool is the only copy of
  unconfirmed rows), journal_size_limit 64 MB, prepared statements cached, and every 6 h
  PRAGMA optimize plus wal_checkpoint(TRUNCATE) so the WAL file shrinks back and the planner
  statistics stay fresh.

## Not yet measured

- A month or more in one store log: PDS storage and query time at that size.
- Many jobs at once, say 10 rigs into one town store.
- Behaviour on a real satellite link: latency and loss. The outage drill covers link drops, not
  speed.
