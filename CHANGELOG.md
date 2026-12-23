# Changelog

All notable changes to OpenWITSML. The format follows [Keep a Changelog](https://keepachangelog.com/);
versions follow [Semantic Versioning](https://semver.org/) once 1.0 is reached. Until then minor
versions may change APIs; the CHANGELOG says when.

## [Unreleased]

## [0.3.3] - 2026-12-23

### Added
- **WITSML XML and Parquet files.** A folder target can write logs as WITSML 1.4.1.1 documents
  (complete after every append, with curve units, descriptions and data types) or as Parquet files
  (typed columns, units in the file metadata, parts of about 20,000 rows). An open log has XML and
  Parquet export buttons beside LAS and CSV.

### Changed
- The Sync editor's connection lists say what each connection is (WITSML, WITSML + ETP, ETP only);
  an ETP-only connection cannot be picked, since a job reads and writes over WITSML. A new job no
  longer proposes the open store as its own target.

## [0.3.2] - 2026-12-22

### Fixed
- **Logs on a store that fails on spelled-out log requests.** When a 1.4.1.1 store answers the log
  header, limits or data template with an error, the log is read the plain way instead: its identity
  with `returnElements` (header-only, data-only). Once that has worked, later log requests to that
  store start with it.
- A wellbore with no logs no longer shows the error of an earlier refused request.
- **ETP errors say what the store said.** A protocol exception, a missing reply or an unreadable
  frame used to show as "Internal error"; the screen now shows the store's own message.
- A WITSML error also lists the elements the refused request asked for.
- **Clicking an object in the ETP 1.1 tree of a store that lists objects but does not serve their
  documents.** Each click showed "Internal error". The panel now says the store does not serve
  documents over ETP, the tree keeps working and a log can still be followed live. Folders of the
  tree are no longer fetched as objects.
- A "this store cannot do that" answer (501) is shown in its own words instead of "Internal error".
- **A removed store stayed on screen.** Removing the open store left its tree and the open object
  in Browse. Removing it now closes it, and each open store has a Disconnect button that closes
  it without removing the saved connection.

## [0.3.1] - 2026-12-22

### Added
- **A folder as a sync target.** A job target can be `folder: { path, format, roll }` instead of a
  store: log rows are appended to CSV or LAS 2.0 files as they arrive (time logs roll to a new file
  per UTC day unless told otherwise), and trajectories, mud logs and the other object types are kept
  as WITSML XML files. The job resumes after the last row on disk, so a restart or a dropped link
  writes nothing twice. In the Sync editor: "Send to: Files in a folder". See
  [docs/OPERATIONS.md](docs/OPERATIONS.md#a-folder-as-a-target).

### Changed
- **Saved connections can be edited.** The pencil beside a store opens its form with everything
  filled in: change the address, user, password, schema version or ETP settings and save. A password
  or secret left empty keeps the saved one.
- **Browse works over ETP 1.1.** A store that only speaks ETP 1.1 used to show an empty tree with a
  notice. Its objects are now listed with the 1.1 Discovery protocol and opened with the 1.1 Store
  protocol, in the same tree as an ETP 1.2 store.

### Fixed
- **Expanding a well on a store that fails on the wellbore listing.** When the store answers the
  usual wellbore request (number, status, type, shape, change times) with an error, the wellbores
  are asked for again with their names only, then with identities only, and the request that worked
  is kept for that store.
- **"Logs (0)" on a store that does have logs.** The log list of a wellbore asked for index limits
  and the curve list of every log in one request. A store that refuses that, or returns nothing for
  it, now gets the request again without the curve list and then as identities only (uid and name),
  so the logs are listed and their limits are read when one is opened.
- **Opening a log on a store that refuses `requestLatestValues`.** The first look at a log asked for
  its newest 500 rows with that option whatever the store said about it. It is now never sent to a
  1.3.1.1 store, never asks for more than the store's `maxRequestLatestValues`, and when the store
  answers it with an error the rows are read from a window behind the log's end index instead.
- A WITSML error on the screen now names the request the store refused (operation, object type,
  options), not only the store's own text.

## [0.3.0] - 2026-12-06

The first public release.

### Added
- **A new interface.** A rail on the left (Monitor, Browse, Sync, WITS0, Query, Audit, Settings,
  Help; Ctrl+1 to 6), a side panel with the stores and the tree only where a selection matters
  (Ctrl+B), a status bar that is always visible (service, open store, jobs running, alarms, last
  update), and a command palette on Ctrl+K. Colours follow high-performance HMI practice: normal
  is quiet, colour only for alarm and warning, and every status also has an icon and a word.
  Light, dark or automatic, compact or comfortable density, under Settings. Links such as
  `#/sync` open a section directly.
- **Monitor**: summary tiles, an alarm table sorted by severity with *Acknowledge for* 15 min to a
  shift, how far town is behind drawn as a bar against its limit, and figures greyed and marked
  stale when the service stops answering instead of an error every five seconds. A first-run
  checklist until the first store is added.
- **Browse**: a log opens with its newest 500 rows on screen; *Latest*, *Whole log* and *Range…*
  replace the fetch form; *Follow live* is a button. Edit and the practice layout picture are
  views of Browse and Monitor instead of tabs of their own.
- Problems are kept as a list with their times instead of the newest replacing the last; the
  service-offline banner counts down to the next retry.
- **Practice Store and Rig Simulator** share the same look: a theme switch, four numbered steps
  in the store, copy buttons on every address, and empty and error states that offer the next action.
- **Upgrade-aware installers.** Over an older version each installer offers *Upgrade to <version>
  (recommended): replace the old program, keep your data*; the all-in-one setup labels each
  program *upgrade x to y*, *repair* or *skipped (newer installed)* and its button reads *Upgrade*.
  See [docs/INSTALLER.md](docs/INSTALLER.md).
- **Animated quick tour** at [docs/tour/index.html](docs/tour/index.html): what each program is for,
  installing, the rig simulator, the screen layout, the first sync.
- **All-in-one setup**: `OpenWITSML-All-in-One_<version>_x64-setup.exe` carries the three installers
  (OpenWITSML, Practice Store, Rig Simulator). All three are ticked; untick what is not wanted, or run
  it unattended with `/S` and optionally `/COMPONENTS=app,store,sim`. Each program still gets its own
  entry in Installed apps and its own uninstaller (`pnpm package:all`,
  [docs/INSTALLER.md](docs/INSTALLER.md)).
- **A picture of what is running** at the top of the Practice Store and Rig Simulator windows: the
  rig, the WITS0 feed, both stores and OpenWITSML as boxes with their addresses (click to copy), and
  lines that move when both ends are up. OpenWITSML shows the same picture on a new **Layout** tab
  (`GET /layout`), with whether each address is already saved as a connection.
- **Rig Simulator: names and curves.** The well, wellbore and log can be given names; each rig curve
  can be switched off, renamed and sent in another unit (converted); curves of your own can be added.
  `tools/etp12-sim.mjs` takes `--curves file.json`, `--well-name`, `--wellbore-name`, `--log-name`.
  The lines of the picture now say which protocol they use.
- **Practice Store and Rig Simulator**: two small Windows programs with their own installers
  (`apps/lab`, `pnpm package:lab`, [docs/LAB.md](docs/LAB.md)). Practice Store installs a local PDS
  WITSMLstudio Store from a window (install, start, stop, repair, remove, a second store to play town,
  sample wells, an empty well); Rig Simulator runs the ETP 1.2 rig model, a replay of a stored log and
  the WITS0 feed with their settings on a form and the rig's live values on screen.
- `tools/etp12-sim.mjs` and `tools/wits-sim.mjs` take `--status` (one `@status {json}` line a second).

### Changed
- Sample wells are now **Noor-01** and **Noor-02** (seed files, Practice Store samples, tests and docs);
  the Rig Simulator drills **Noor-SIM-1** by default.
- The connection option for stores that refuse the curve list in log-limits queries is named for what
  it does: **Leave the curve list out of log-limits queries** (`limitsWithoutCurveList`; the core
  client quirk is `logLimitsWithoutCurveList`). A connection saved with the old option starts with it
  off; tick it again if your store needs it.
- New landing README, [docs/GETTING-STARTED.md](docs/GETTING-STARTED.md), a documentation index
  ([docs/README.md](docs/README.md)) and a project website from `docs/index.html`.

### Removed
- Internal planning documents (the October audit list and the ecosystem research notes).

## [0.2.0] - 2026-11-13

### Added
- **ETP objects tree.** A connection with an ETP URL gets an **ETP objects** tree beside the WITSML
  one; a connection with only an ETP URL (a WITSML 2.x store) is now allowed and gets that tree alone.
  Discovery walks the store from the top level; an object opens parsed (fields, citation, indexes,
  channels, stations) or as its document; a log or channel set is followed live by its URI
  (`GET /connections/:id/etp/log?uri=`). SOAP routes and sync jobs say so when a connection has no
  WITSML URL.
- **LAS import.** A CWLS LAS 2.0 or 3.0 file (unwrapped or wrapped, space, comma or tab delimited)
  becomes a WITSML log under a wellbore: curves with their units (LAS spellings mapped to Energistics
  symbols) and descriptions, depth or time index (ISO times, or a `toLas` export's elapsed index with
  TORIG), rows in pages, the store's end index checked afterwards; an existing log can be extended
  (`existing: 'append'`). Edit tab **Import LAS** (preview, then import), `POST
  /connections/:id/import/las`, CLI `import-las`. `parseLas` lives in `@openwitsml/export` beside `toLas`.
- **QA/QC job catalogue on logs** (`@openwitsml/sync-engine` qaqc module, `POST /qaqc/<op>`, the
  **QA/QC** block under a log in the Inspector, and CLI commands): `analyse` (coverage per curve with
  null runs, steps and gaps, empty curves, header checks), `compare` (two logs side by side, rig against
  town with the job's renames), `trim` (delete rows outside a window), `offset` (move rows' index),
  `splice` (merge logs, first source wins) and `prune-curves` (delete curves with no value). Writes
  take a dry run first on the screen and are audited. On the screen, **Compare with…** picks any log on
  any store and **Splice…** ticks the wellbore's other logs. `docs/OPERATIONS.md` has the table.
- **Sync jobs can write rows over ETP 1.2.** A target's new **Row writes** setting (`writeVia: 'etp'`)
  streams log rows through the target connection's ETP session with ChannelDataLoad instead of one
  UpdateInStore document per batch; the job confirms the head from the channels' end index on the same
  session. Headers, parents, curve additions, whole objects, gap scans and repairs stay on SOAP. Without
  an ETP URL, on ETP 1.1, or on a store without ChannelDataLoad the job says so once and writes over
  SOAP; a failed ETP write fails the pass and reopens the channels next time. The object status
  carries `writeVia` and the Sync tab shows an ETP pill.
- **WITSML 2.0 and 2.1 objects are parsed.** `parseWitsml2` in `@openwitsml/core` reads Well,
  Wellbore, Log, ChannelSet, Channel and Trajectory documents (and keeps any other witsmlv2 object
  generically) into typed objects; `toLogHeader` presents a ChannelSet as a 1.x log header. The daemon
  gains `GET /connections/:id/etp/resources` (Discovery around a URI) and
  `GET /connections/:id/etp/objects?uri=…` (objects fetched over ETP 1.2 and parsed, 1.x documents
  included; missing ones reported beside the rest). `tools/etp12-probe.mjs` prints what the first
  objects of a store are.
- **OAuth 2.0 client credentials for ETP.** A connection's new **ETP sign-in** is the store's username
  and password (as before), a fixed Bearer token, or OAuth 2.0 client credentials: token endpoint URL,
  client id, client secret and optional scope. The daemon fetches the token itself
  (`oauth2ClientCredentials` in `@openwitsml/etp`), caches it, renews it a minute before expiry and
  drops it when a store refuses it; the ETP 1.1 client and the well-known probe take the same sign-in.
  The token or client secret is sealed at rest like the password and never returned by the API
  (`hasEtpSecret`, `etpSecretUnreadable`). A refused token endpoint is reported with its own message
  (HTTP 502, `kind: oauth2`). `tools/etp12-probe.mjs` gains `--token-url --client-id --client-secret
  --scope`; the in-memory store accepts `bearerTokens` for tests.
- **Help tab** (and *Help and About* in the tray menu): a six-step user guide, the full tutorial
  shipped with the screen at `/tutorial.html` (works offline), an About section with the version,
  maintainer (Dcimal Intelligence Private Limited, info@dcimal.in), licence and third-party notices,
  and the terms of use and disclaimer (`docs/DISCLAIMER.md`): no warranty, no liability, not a
  safety or well-control system, the operator owns configuration, data, security and compliance.
- `tools/install-service.ps1 -ListenHost` sets `OPENWITSML_HOST` for the service; `docs/NETWORK.md`
  "Several PCs on the rig" explains how a second rig PC opens the same screen or installs its own.
- Mnemonic and unit mapping, tightened and brought to the screen:
  - **The town log's units win.** When the town log already has a curve in another unit than the
    job asks for, the job converts to the town unit instead (`reconcileWithTarget`) and says so once
    in its events, so two units never mix in one column; a town unit the rig unit cannot reach stops
    the job at start. The log-limits query now asks for each curve's unit so this can be checked.
  - **Nothing silent.** A dictionary unit the rig unit cannot reach, or a dictionary name already taken
    on the log, is a warning in the job's events (once per run) and a note in the preview; the Sync
    editor marks the row.
  - **Preview** (`POST /sync/preview`, viewer role): a dry run of one log's mapping as the editor holds
    it: every curve's town name, unit and where they came from (this job, the dictionary, the town
    log, the rig), the notes, whether the town log exists and what would be added, and the newest rig
    rows as town would get them. Writes nothing.
  - **Apply dictionary to all**, **copy mapping from job…** and **Reset** above the channel table.
  - **WITS0 sender unit**: a feed channel can state what unit the sending system's numbers are in
    (`WitsChannel.sourceUnit`); each value is converted on the way in, and a feed whose sender unit
    cannot reach the curve unit is refused when saved.
  - **In the Inspector**: the Curves table of a log that a sync job carries shows *Sent*, *In town as*
    and *Town unit* columns, editable, with *Save town mapping* writing straight into the job (the
    job picks it up on its next pass). The Table view has a unit picker under every curve name that
    shows that column converted; the store and the exports keep the store's units.
- `@openwitsml/etp`: **ETP 1.2 client** (`Etp12Client`) built from the Avro protocol file Energistics
  publishes for the v1.2 specification (vendored as `packages/etp/schemas/etp-v12.avpr`, generated
  into `src/v12/schema.ts`): session negotiation with gzip, Ping/Pong keepalive, request deadlines,
  send backpressure, multi-part replies, Chunk reassembly, per-item errors, Basic or Bearer auth;
  Discovery, Store (get/put/delete), ChannelSubscribe (metadata, subscribe, live data, ranges,
  unsubscribe), ChannelDataLoad (open, push, close), Dataspace, SupportedTypes;
  `fetchServerCapabilities` for the `.well-known` document; ETP 1.2 URI helpers.
- `@openwitsml/etp`: an in-memory **ETP 1.2 store** (`Etp12Store`) on a dependency-free WebSocket
  server, used by the tests and by the new replay simulator `tools/etp12-sim.mjs`; `tools/etp12-probe.mjs`.
- Daemon: a connection's **ETP version** (`etpVersion`: 1.2, 1.1 or auto). On auto the hub reads the
  server's well-known document, tries 1.2 when advertised and falls back to 1.1 when the handshake
  fails. `POST /connections/:id/etp/test` reports the version, what the server advertised, its
  capabilities and the session. Follow live and ETP-woken sync jobs work over either version.
- Screen: ETP version selector on the connection form.
- `tools/interop/`: scripts that run two independent ETP 1.2 clients (fetpapi, pyetp)
  against `Etp12Store`; both pass (see `docs/ETP.md`, "Verified"). `Etp12Store` takes a
  `supportedDataObjects` option, and OpenSession now returns the data object types both sides listed.
- `tools/etp12-sim.mjs` is a **rig simulator**: a drilling state machine (stands, connections, slips,
  pumps, formation layers, lagged gas, 19 curves) streamed over ETP 1.2, mirrored into a WITSML SOAP
  store with `--to-url`, exposed as a WITSML 1.4 hierarchy and as WITSML 2.1 objects by uuid.
  `docs/TUTORIAL.html` gains chapter 16, "Try it without a rig". Discovery no longer lists a channel
  twice when it is also a stored object.

### Fixed
- **ETP follow.** Two readers asking for the same log at the same moment now share one subscription
  (before, the first to stop also ended the second); a subscription the store refused is not kept,
  so the next Follow tries again; a reader that leaves while the log is still being described no
  longer leaves a subscription behind.
- **ETP-only connections.** Saving one opens its ETP tree at once; a store that speaks only ETP 1.1
  says the tree needs 1.2; a WITS0 feed pointed at one says it needs a SOAP URL; a connection can no
  longer be edited down to no URL at all. A store whose SOAP side is down still shows its ETP tree.
- **ETP object view.** A slow reply for the previous object no longer replaces the one on screen;
  Follow says so when its stream ends instead of showing frozen rows.
- `pnpm package:desktop` builds the screen and the daemon first, so an installer cannot carry a stale screen.
- Avro codec (`packages/etp`): a long beyond ±2^52 in magnitude lost its lowest bit on encode and
  decode, because the zig-zag step computed 2|v| in a double. The sign now goes into the first byte
  directly and every integer up to ±2^53 round-trips exactly. Found by the fastavro cross-check below.
  ETP times in microseconds (about 1.8e15) were never affected.

### Verified
- The compiled Avro codec agrees byte for byte with **fastavro 1.13** (the Python Apache Avro library)
  on 20 ETP 1.2 messages and frames covering every DataValue shape, NaN, ±Infinity, -0, header
  extensions and defaults (`tools/interop/avro-dump.mjs`, `tools/interop/avro_fastavro_check.py`);
  fastavro's bytes are a fixture replayed by the test suite.

### Changed
- Screen: the table view is windowed (`DataTable.tsx`): only the rows in view are in the DOM, so a
  pushed row in Follow mode re-renders about 60 rows instead of thousands, and the 2,000-row cap is
  gone (a day of 1-second data scrolls as one table). Each tab is its own chunk, loaded the first time
  it is opened: the first page carries 357 kB instead of 485 kB. A **colour scheme** switch in the top
  bar (Auto / Light / Dark, remembered on this PC) that the canvas tracks and survey plots follow. The
  tab bar stays put while a long page scrolls; the Stores and Wells panes can be resized with the
  browser's own grip; stores with an ETP URL carry an **ETP** badge; numbers in the data table are
  right-aligned in tabular figures with the index column fixed; keyboard focus is visible. No new
  dependency, no web font, no animation that runs on its own. The Inspector stays mounted behind the
  other tabs, so Follow live, the rows it holds and the scroll position survive a look at the
  Dashboard or the Sync tab.
- `@openwitsml/etp`: the Avro codec compiles schemas into closures once (records through a generated
  object literal); a 100,000-item ChannelData decodes in 35 ms instead of 73 ms and encodes in 21 ms
  instead of 63 ms. The ETP 1.1 client uses the same codec.
- Reply parsing: `XMLout` is lifted out of the SOAP envelope and decoded in one pass, and log rows
  are scanned rather than tree-parsed. A day-long reply costs 215 ms and 77 MB of heap instead of
  2.1-2.9 s and about 550 MB; a 10,000-row page 27 ms instead of 140-300 ms. Numeric character
  references (`&#xD;`) are now decoded, as the XML specification requires.
- Daemon: request logging off at info level (refused requests at info, failures at error, slow ones
  at warn, all at debug); an event-loop watch that warns on stalls; `/health` reports uptime and
  memory; `/metrics` adds `openwitsml_process_*` and `openwitsml_event_loop_delay_seconds`.
- State: `synchronous=FULL`, `journal_size_limit`, cached prepared statements, and `PRAGMA optimize`
  plus `wal_checkpoint(TRUNCATE)` every 6 h and on close.
- Screen: polling stops while the window is hidden (tray, background tab) and resumes at once when shown.
- Installers, service definition, systemd unit and Dockerfile cap the heap
  (`NODE_OPTIONS=--max-old-space-size=768`); the Docker image moves to Node 24; CI also runs Node 26.
- Dependencies: undici 8.12 (fixes a TLS error that could crash the process), fast-xml-parser 5,
  serialport 13, @fastify/cors 11, nodemailer 10, React 19, Vite 8, vitest 5, esbuild 0.28.
- NOTICE carries the Energistics Product License Agreement attribution for the generated schema tables.

## [0.1.0] - 2026-10-29

The first cut, built and drilled against a local PDS WITSMLstudio store (Oct 24–29, 2026).

### Added
- `@openwitsml/core`: WITSML 1.3.1.1 / 1.4.1.1 SOAP client, query builders, parsers (wells, wellbores,
  logs with multi-block data, trajectories with QC fields, mud logs with lithology, shows and gas),
  capabilities, unit engine, lossless 1.3.1.1 ↔ 1.4.1.1 conversion, editing helpers.
- `@openwitsml/sync-engine`: rig → town replication with mapped mnemonics and units, verified writes,
  checkpoints, resume from the target, adaptive batches within the target's limits, back-off, a
  time-based gap scanner, whole-object sync (trajectory, mud log, other object types), optional
  deletion propagation, repairs (rescan / resend / replace), data-quality checks, dictionaries.
- `@openwitsml/wits`: WITS0 records 1, 2, 8 and 12, decoder and encoder.
- `@openwitsml/etp`: ETP 1.1 client (Avro codec, Discovery, ChannelStreaming) with reconnect.
- `@openwitsml/state`: SQLite state (connections, jobs, checkpoints, audit trail, events, WITS0 spool,
  delivery ledger) with retention and a usage report.
- Daemon: connections with sealed passwords, sync jobs woken by ETP push, WITS0 feeds and outputs
  (TCP, UDP, serial), alerts (webhook, email, routing, acknowledge), sign-in and roles, CORS locked
  to the screen, proxy and company-CA support, `/metrics`, naming templates, follow-the-active-well,
  delivery ledger as JSON or CSV, named dictionaries with history.
- Screen: dashboard grouped per rig, store browser, log viewer with presets and live follow,
  surveys in 2D and 3D with anti-collision and a metres/feet switch, mud logs with gas and shows,
  editor, query console, sync jobs with repairs, WITS0, audit, users.
- CLI: `openwitsml` with connect, wells, logs, data (CSV / LAS), objects, query, add / update /
  delete, template, diff, copy, explain, sync.
- Desktop: Tauri shell with per-user NSIS and MSI installers, tray, start-with-Windows, signed
  auto-update, log rotation; Windows service installer (WinSW); Linux systemd unit and Dockerfile.

### Known gaps
Windows code signing, SSO, central fleet management, WITSML 2.0 / ETP
1.2, and testing against vendor stores other than PDS.

[Unreleased]: https://github.com/RoboIOTers/openwitsml/compare/v0.3.3...HEAD
[0.3.3]: https://github.com/RoboIOTers/openwitsml/releases/tag/v0.3.3
[0.3.2]: https://github.com/RoboIOTers/openwitsml/releases/tag/v0.3.2
[0.3.1]: https://github.com/RoboIOTers/openwitsml/releases/tag/v0.3.1
[0.3.0]: https://github.com/RoboIOTers/openwitsml/releases/tag/v0.3.0
[0.2.0]: https://github.com/RoboIOTers/openwitsml/releases/tag/v0.2.0
[0.1.0]: https://github.com/RoboIOTers/openwitsml/releases/tag/v0.1.0
