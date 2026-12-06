# Architecture

## Goals

1. **Do everything a WITSML client is expected to do on a rig**: connect to any 1.3.1.1 / 1.4.1.1 store,
   browse, query, inspect and visualise, add/update/delete, and — the part that actually keeps the
   operation running — replicate rig data to town without loss, with the mnemonics and units town wants.
2. **Be trustworthy on a bad link**: a VSAT that drops for an hour must cost zero rows.
3. **Be a library first**: cloud platforms should import the exact protocol code the rig runs.
4. **Be adoptable**: TypeScript, Apache-2.0, small footprint, no vendor lock.

## System shape

```
apps/desktop (React, in the Tauri shell or a browser) ──127.0.0.1 HTTP + SSE──▶ apps/daemon (Fastify)
                                                                                      │
           ┌──────────────────┬──────────────────┬──────────────────┬─────────────────┼──────────────┐
           ▼                  ▼                  ▼                  ▼                 ▼              ▼
    @openwitsml/core   @openwitsml/sync-engine   @openwitsml/wits   @openwitsml/etp   @openwitsml/state   alerts, auth,
    SOAP ⇄ WITSML      jobs, checkpoints, gap    WITS0 in / out     ETP 1.2/1.1 push  SQLite: connections, metrics
    stores, units,     scanner, repairs,                                              jobs, checkpoints,
    conversion         quality, dictionaries                                          audit, events, spool, ledger
```

### Why a daemon

* **Always-on**: sync must survive logouts, UI crashes and reboots → Windows service / systemd unit.
* **One owner of connections**: negotiated version, capabilities, keep-alive pools and GetBaseMsg
  caches live in one process; the UI never holds credentials.
* **Browsers can't**: SOAP with Basic auth to arbitrary hosts is blocked by CORS; the daemon has no such limit.
* **Headless rigs**: a JSON config + the daemon is a complete deployment. The UI is optional.

The desktop shell (Tauri, `apps/shell`) bundles Node, the daemon and the screen, starts the daemon
or attaches to a running one, and updates itself from a signed feed ([INSTALLER.md](INSTALLER.md)).
The daemon also serves the built screen at `/`, so the Windows service or the Linux unit is the
whole app in a browser. For development the UI is a Vite dev server pointed at the daemon with
`VITE_DAEMON_URL`.

## `@openwitsml/core`

```
version.ts        schema versions, namespaces, GetVersion parsing, preference logic
soap.ts           envelope build/parse for the 7 WMLS_* ops, SOAP Fault handling, transport interface
transport-fetch.ts default isomorphic transport on global fetch (browser + Node)
transport-node.ts undici transport with insecure-TLS dispatcher — subpath "@openwitsml/core/node", keeps the main entry browser-safe
optionsIn.ts      typed OptionsIn (returnElements, maxReturnNodes, requestLatestValues, compressionMethod…)
capabilities.ts   capServers parser + supportsFunction()
queries.ts        version-aware query builders (wells, wellbores, log header/limits/data, trajectory, mudLog, id-only)
parsers.ts        XMLout → typed Well / Wellbore / Log (multi-block logData) / Trajectory / MudLog / ObjectRef
client.ts         WitsmlClient: connect(), WMLS surface, typed helpers, explain(code), onCall tracing
errors.ts         WitsmlError (store Result < 1), SoapFaultError, HttpError, TransportError, code table
```

Design rules:

* **No numeric coercion in parsing.** uids, index values and curve values stay strings. Consumers
  convert deliberately (null-value aware) — a `0042` uid or a `-999.25` sentinel must survive.
* **Templates spell elements out** ("requested" style). It is the only style every store honours, and
  `returnElements=` is still available for id-only / header-only.
* **Version differences live in the builders/parsers**, not in callers. 1.4.1.1 needs `uid=""` on
  recurring elements and `uom=""` on measures, `objectGrowing`, `dataRowCount`, and `mnemonicList` /
  `unitList` in logData; 1.3.1.1 orders columns by `logCurveInfo/columnIndex`.
* **Quirks are first-class.** `quirks.logLimitsWithoutCurveList` is the first; each gets a fixture and a test.
* **Transport is injectable.** Tests run against an in-memory fake store; a browser transport can be
  added without touching the client.

## `apps/daemon` API

Every route needs a session once the first admin exists (`Authorization: Bearer`); the minimum role
per route is in [SECURITY.md](SECURITY.md). Public: `/health`, `/auth/status|login|setup`, `/`, `/assets/*`.

```
Daemon        GET /health · GET /metrics (Prometheus) · GET /state/usage · GET /audit · GET /events
Sign-in       GET /auth/status · POST /auth/setup (first admin) · POST /auth/login · POST /auth/logout · GET /auth/me · POST /auth/password
Users         GET|POST /users · PUT|DELETE /users/:id                                                      admin
Connections   GET|POST /connections · PUT|DELETE /connections/:id · POST /connections/:id/test             admin to change
              GET  /connections/:id/wells[?active=1] · /wells/:w/location · /wells/:w/wellbores
              GET  /connections/:id/wells/:w/wellbores/:b/objects/:type · /logs · /logs/:uid · /logs/:uid/data
              GET  /connections/:id/wells/:w/wellbores/:b/trajectories/:uid · /mudlogs/:uid
              POST /connections/:id/query (raw GetFromStore) · POST /connections/:id/store/add|update|delete   editor
              GET  /connections/:id/explain/:code · GET /connections/:id/xml/:type · POST /connections/:id/import/las (editor, audited)
ETP           POST /connections/:id/etp/test (version, advertised, capabilities, session) · GET /connections/:id/etp/log (SSE: meta, then rows)
              GET  /connections/:id/etp/resources (Discovery) · GET /connections/:id/etp/objects?uri= (parsed WITSML 2.x / 1.x objects)
Sync          GET|POST /jobs · GET|PUT|DELETE /jobs/:id · POST /jobs/:id/start|stop|run-once                 operator to run, editor to change
              POST /jobs/:id/repair · POST /jobs/:id/follow · GET|DELETE /jobs/:id/checkpoints
              GET  /jobs/:id/status · GET /jobs/:id/events · GET /sync/object-types
              GET  /delivery[?jobId&targetId&from&to&format=csv]
              GET|PUT /dictionary · GET /dictionaries · GET|PUT|DELETE /dictionaries/:id
              POST /copy (bulk copy between stores) · POST /qaqc/analyse|compare (viewer) · POST /qaqc/trim|offset|splice|prune-curves (editor, audited)
WITS0         GET /wits/record1 · GET /wits/records · GET /wits/serial-ports
              GET|POST /wits/feeds · PUT|DELETE /wits/feeds/:id · POST /wits/feeds/:id/start|stop
              GET|POST /wits/outputs · PUT|DELETE /wits/outputs/:id · POST /wits/outputs/:id/start|stop
Alerts        GET /alerts · POST /alerts/:key/ack · GET|PUT /alerts/settings (admin) · POST /alerts/test
```

Errors are JSON `{ error: { kind: witsml|http|soap|transport|auth|request|internal, ... } }`; store
errors are `502`, link failures `504`, internal errors carry a request id and no detail. Live data
goes over server-sent events (`/connections/:id/etp/log`); the screen polls the rest.

Connection profiles, sync jobs, checkpoints, the audit trail and sync events are stored in
`%APPDATA%\openwitsml\openwitsml.db` (override with `OPENWITSML_DATA_DIR`); see [STATE.md](STATE.md).

### Secrets at rest

Passwords (connection profiles and inline stores inside `jobs.json`) are sealed with AES-256-GCM as
`enc:v1:…`. The 256-bit data key lives in `secret.key` in the same directory. On Windows that key is
wrapped with **DPAPI**: CurrentUser scope by default, or LocalMachine scope when
`OPENWITSML_SECRET_SCOPE=machine` (the service installer sets this so a LocalSystem service and an
admin shell can share `C:\ProgramData\openwitsml`). On other platforms it is a 0600 file. Copying the
registry to another machine or account yields nothing usable.

- Plaintext passwords in older registries are sealed on first load.
- The API never returns a password: profiles carry `hasPassword`, and inline job stores carry
  `hasPassword` in place of `password`. A `PUT /jobs/:id` that omits a password keeps the stored one
  for the same url and user.
- If the key cannot be unlocked (another Windows account) the daemon refuses to start, saying why. A
  single sealed value it cannot open (a different key file) is kept untouched and reported as
  `passwordUnreadable`, so nothing is silently lost.


## Sync engine (M2 design)

See [`packages/sync-engine/README.md`](../packages/sync-engine/README.md). Key decisions:

* **Checkpoint on confirmed target index, not on send.** Every write is followed by a limits query on
  the target; the checkpoint advances only when the target's end index moved as expected.
* **The rig store is the spool.** When town is unreachable nothing is copied anywhere: the rig store
  keeps growing, and the job resumes from town's own end index when the link returns. Failing passes
  back off (double the wait each time, up to 5 min, jittered) and the same failure is logged once,
  then every 20th pass. Only WITS0 feeds, whose source is a wire, spool to SQLite.
* **Batches fit the link and the store.** Rows per write are the job's cap, bounded by the target's
  declared `maxDataNodes`/`maxDataPoints`, halved after a timeout and doubled back after five clean
  passes.
* **Independent gap scanner.** Compares row coverage source vs target over a sliding look-back (every
  15 min by default, paging through capped replies) and re-sends missing spans — this is the
  backstop for back-inserted EDR data and for any logic bug.
* **Mapping is declarative.** `ChannelMapping[]` (source mnemonic → target mnemonic, unit, description,
  class) is validated at save time against the source log's curve set and the UOM dictionary.
* **Multi-target.** One job, N town stores, each with its own create/rename rules and checkpoints.

## Testing strategy

* Unit tests (vitest) with inline fixtures for every builder and parser, per version; fake-transport
  tests for the client's negotiation, error mapping and option merging; the sync engine, repairs and
  data quality against an in-memory fake store (`packages/sync-engine/test/fake-store.ts`); the
  daemon's routes, auth, alerts, metrics and templates through Fastify's `inject`. `pnpm -r test`
  runs offline; CI runs it on Ubuntu and Windows with Node 22 and 24, and compiles the shell.
* Drills against the local PDS WITSMLstudio store ([TEST-SERVER.md](TEST-SERVER.md)): outage, gap,
  load, repairs, proxy, ETP push, WITS0 round trip. They are run by hand and their results are in the
  docs; recorded SOAP exchanges from real vendors become fixtures.
* Not yet: tests of the React screen, and any store other than PDS.

## Security notes

* The daemon binds `127.0.0.1`. It answers CORS only for its own screen, local dev servers and the
  desktop shell; while no admin exists it serves loopback callers only. Details in
  [SECURITY.md](SECURITY.md); rig networks (proxies, company CAs) in [NETWORK.md](NETWORK.md).
* Passwords and webhook URLs are sealed at rest; the API never returns them.
* `insecureTls` is per connection and visible in the UI. Rig stores with self-signed certificates are
  the norm, but the choice is explicit, and a company CA file is the better answer.
* The screen is served with a Content-Security-Policy; desktop updates are signed.
* No telemetry.

## Packaging

`apps/shell` is a Tauri shell: the installer carries `node.exe`, the daemon bundled by esbuild into
one file (plus `serialport` with its native addon), and the built screen. A per-user NSIS installer
(no admin) and an MSI are built by `pnpm package:desktop`; `pnpm release:desktop` signs them and
writes the update feed. The shell attaches to a running daemon or service, or starts its own, keeps
it in the tray, and can start at sign-in. The Windows service is a separate install (WinSW,
[SERVICE.md](SERVICE.md)); Linux gets a systemd unit or a container ([LINUX.md](LINUX.md)).

## Other objects and the mnemonic dictionary

A sync target can list **other object types** (`objects.types`): message, bhaRun, tubular,
wbGeometry, fluidsReport, opsReport, rig, risk, formationMarker, and the others in
`OTHER_OBJECT_TYPES`. Every object of those types in the source wellbore is copied whole, converted
to the target's schema version, and re-sent only when it changes. Changes are detected from
`dTimLastChange`, or else a hash of the document, with a fingerprint checkpoint per object. The
pass runs every 2 min (`intervals.objects`). New rig objects, such as the next message or the next
ops report, appear in town on the next pass. Deletions are reported, and propagated only when the
target says `propagateDeletes` ([OPERATIONS.md](OPERATIONS.md)).

The **company mnemonic dictionary** (`GET|PUT /dictionary`, CSV `mnemonic,aliases|…,unit,description`;
sample in `examples/dictionary-sample.csv`) maps rig-system names to the company standard; named
dictionaries (`/dictionaries/:id`, versioned) hold other standards and a log picks one with
`dictionary`. A log spec with `useDictionary: true` (the default for new logs in the Sync tab)
handles each curve it has not renamed by hand as follows:
- it gets the standard mnemonic;
- it is converted to the dictionary's unit, when that conversion is possible;
- it gets the dictionary's description.

Explicit channel mappings always win. When two rig curves match one standard name, the second keeps
its own name. Jobs read the dictionary on every pass, so edits apply without a restart.
