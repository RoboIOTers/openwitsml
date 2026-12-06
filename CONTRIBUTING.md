# Contributing to OpenWITSML

Thank you. Rig software gets better when the people who run rigs, log mud and manage data in town
report what they see. Code is welcome; so are store quirks, field reports and corrections to the docs.

## Set-up

Node ≥ 22.13 (for `node:sqlite`) and pnpm (`corepack enable` gives you the pinned version).

```bash
pnpm install
pnpm build              # every package, the daemon and the screen
pnpm -r typecheck
pnpm -r test            # unit tests run offline against an in-memory fake store
pnpm dev:daemon         # http://127.0.0.1:7391, restarts on change
pnpm dev:desktop        # http://localhost:5173
```

Tests that need a real WITSML store are drills (`tools/*-drill.mjs`, `tools/load-test.mjs`) against
the local PDS WITSMLstudio store that `docs/TEST-SERVER.md` installs; they are not part of `pnpm test`.
The desktop shell needs Rust and the Visual Studio Build Tools (`docs/INSTALLER.md`).

## Where things live

| | |
|---|---|
| `packages/core` | the WITSML 1.3.1.1 / 1.4.1.1 client: SOAP, query builders, parsers, capabilities, units, version conversion |
| `packages/sync-engine` | rig → town replication: mapping, batches, checkpoints, gap scan, repairs, data quality |
| `packages/wits` | WITS0 records, decoder, encoder |
| `packages/etp` | ETP 1.1 client (Avro, Discovery, ChannelStreaming) |
| `packages/state` | the SQLite state database: records, checkpoints, audit, events, spool, ledger |
| `packages/log-viewer`, `packages/export` | canvas tracks, surveys, anti-collision; LAS / CSV |
| `packages/cli` | the `openwitsml` command |
| `apps/daemon` | the Fastify service: connections, jobs, WITS0, alerts, auth, metrics |
| `apps/desktop` | the React screen |
| `apps/shell` | the Tauri desktop shell and installers |
| `docs/` | one file per subject; start at `docs/README.md` |

## Rules of the house

- **Store quirks are features.** When a store answers differently from the spec, add a fixture named
  after the vendor and a test, and handle it behind a named `quirks` flag or a documented default.
  Never silently special-case.
- **No numeric coercion in parsing.** uids, index values and curve values stay strings until a
  consumer converts them deliberately. `0042` and `-999.25` must survive.
- **Nothing is lost quietly.** A write is confirmed by reading the target's end index back; a
  deletion is a human decision; a dropped row is logged and counted.
- **Every write is audited.** Anything that changes a store or the configuration goes through the
  audit trail with who, where and what.
- **Passwords never leave the daemon.** The API returns `hasPassword`; secrets are sealed at rest.
- **Docs change with the code.** A feature is done when its `docs/*.md` says what it does and what
  it does not, and the README roadmap row matches.
- **Say what was tested.** In a PR, name the store you ran it against, or say it was unit-tested only.

## Style

TypeScript, ESM, strict. Match the surrounding code: long lines are fine, comments explain *why*,
names are plain words. No new dependency without a reason in the PR; native modules need a prebuilt
binary for Windows.

## Commits

One change per commit, imperative subject, a body that says what and why. Reference the audit item
(`D18`, `E25`) when a commit closes one.

## Reporting a security problem

See [SECURITY.md](SECURITY.md). Please do not open a public issue for a vulnerability.
