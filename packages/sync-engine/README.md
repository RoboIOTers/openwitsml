# @openwitsml/sync-engine

Rig → town WITSML replication: one job copies a source well/wellbore on the rig store to one or more
town stores, with the mnemonics and units town wants, through bad links, and proves what it did.
Drilled live against PDS WITSMLstudio (outage, gap, load and repair drills in `tools/`).

## What it does

| | |
|---|---|
| Parents and objects | creates the well, wellbore and logs on the target (re-uid, rename, `{uid}`/`{rig}` templates), adds curves that appear later |
| Mapping | per-curve mnemonic, unit (converted through the unit engine), description and class; a company or named dictionary for the rest; an existing town curve's unit overrules both (`reconcileWithTarget`); `previewMapping` dry-runs it |
| Logs | resumes from the **target's** end index, pulls bounded batches (`maxReturnNodes`, Result-2 continuation, inclusive-start dedupe), writes, verifies the end index moved, checkpoints; batches fit the target's `maxDataNodes`/`maxDataPoints` and shrink on timeouts; decreasing logs honoured; rows can go over ETP 1.2 ChannelDataLoad instead of UpdateInStore (`writeVia: 'etp'`, through `SyncDeps.etpWriterFor`) |
| Failures | exponential back-off with jitter (to 5 min), one log line per failure then every 20th, "recovered" when it clears; the store that failed is named |
| Gap scanner | audits a look-back window behind the target head every 15 min (paging capped replies), re-sends missing rows, counts rows town has that the rig does not |
| Whole objects | trajectory and mud log copied whole and re-sent when `dTimLastChange` moves; any other object types kept per object; optional deletion propagation |
| Repairs | rescan / resend a window, or replace the target copy; checkpoints can be forgotten |
| Data quality | mostly-null, frozen and spiky curves and duplicate indices on every pass |
| Versions | 1.3.1.1 and 1.4.1.1 on either side, converted losslessly |
| Multi-target | one job, N town stores, each with its own rules and checkpoints |

The daemon adds persistence (SQLite checkpoints, events, delivery ledger), ETP-woken passes,
alerts and the screen; the CLI runs a job headless: `openwitsml sync --config job.json [--once]`
(see `examples/sync/`).

## The pass

```
runOnce (every intervals.timeLog ms, or when ETP pushes)
 ├─ ensureParents: well, wellbore exist on target (create if allowed)
 ├─ per log kind:
 │    prepareLog: source header, channel plan, target log (create / add curves), index kind, caps
 │    cursor = target end index (else backfill.from)
 │    loop: GetLogData(source, from cursor, maxReturnNodes) → map → UpdateInStore(target)
 │          → GetLogLimits(target) must show the end index moved → checkpoint → quality check
 │    until not partial
 │    gap scan when due
 ├─ trajectory / mudLog / objects on their own cadence
 └─ status: lag, rows, batch size, quality, extra-on-target, last error (with side)
```

"No data missed in town" rests on three things: the **checkpoint** advances only when the target
confirms, the **rig store is the spool** (nothing is copied anywhere while town is down; the job
resumes from town's own end index), and the **gap scanner** catches what the other two cannot see,
such as rows the EDR back-inserted behind the head.

## Using it as a library

```ts
import { SyncJobRunner, MemoryCheckpointStore } from '@openwitsml/sync-engine';
const runner = new SyncJobRunner(config, { clientFor: (ref) => clients.get(ref), checkpoints: new MemoryCheckpointStore(), onEvent: console.log });
await runner.runOnce();            // one catch-up pass
runner.start(); /* ... */ await runner.stop();
await runner.repair({ targetId: 'town', kind: 'timeLog', mode: 'resend', from: '2026-10-28T00:00:00Z' });
```

`clientFor` returns a `WitsmlClient` per `StoreRef`; `checkpoints` is any `CheckpointStore`
(memory, JSON file, or the daemon's SQLite one). Tests use `test/fake-store.ts`, an in-memory store
good enough to prove the contract without SOAP.

## Drills

| | |
|---|---|
| `node tools/outage-drill.mjs` | replicate through a link proxy, cut the link while the rig keeps writing, restore it: town ends identical to the rig |
| `node tools/gap-drill.mjs` | delete rows in town and back-insert rows on the rig behind the head: the scanner repairs both |
| `node tools/load-test.mjs` | a day of 1 Hz data: 15,000 rows/s written, 7,000 rows/s synced |

See `docs/OPERATIONS.md` for repairs, naming, deletions and the ledger, and `docs/PERFORMANCE.md`.
