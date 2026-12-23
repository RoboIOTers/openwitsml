<p align="center">
  <img src="docs/assets/logo.svg" alt="OpenWITSML logo" width="112">
</p>

<h1 align="center">OpenWITSML</h1>

<p align="center">
  <strong>A free, open-source WITSML client for the rig.</strong><br>
  Browse any WITSML store, watch logs live, and send rig data to town safely over bad links:
  with the mnemonics and units you want on the other side.
</p>

<p align="center">
  <a href="https://github.com/RoboIOTers/openwitsml/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/RoboIOTers/openwitsml?label=download&color=f5a524"></a>
  <a href="https://github.com/RoboIOTers/openwitsml/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/RoboIOTers/openwitsml/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-12355b"></a>
  <a href="https://github.com/RoboIOTers/openwitsml/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/RoboIOTers/openwitsml?style=social"></a>
</p>

<p align="center">
  <a href="https://github.com/RoboIOTers/openwitsml/releases/latest/download/OpenWITSML-All-in-One-setup.exe"><strong>⬇ Download for Windows</strong></a> ·
  <a href="docs/GETTING-STARTED.md"><strong>Getting started</strong></a> ·
  <a href="https://roboioters.github.io/openwitsml/tour/"><strong>▶ 2-minute animated tour</strong></a> ·
  <a href="https://roboioters.github.io/openwitsml/">Website</a> ·
  <a href="https://roboioters.github.io/openwitsml/TUTORIAL.html">Illustrated field guide</a> ·
  <a href="docs/README.md">All docs</a>
</p>

> ⭐ **If OpenWITSML is useful to you, please star the repository.** It is the simplest way to help
> other drilling and data engineers find it, and it tells us the work is worth continuing.

---

## Download and install

**[⬇ Download the All-in-One installer for Windows](https://github.com/RoboIOTers/openwitsml/releases/latest/download/OpenWITSML-All-in-One-setup.exe)**
(this link always gives the newest version), run it, keep the three programs ticked, and follow
[Getting started](docs/GETTING-STARTED.md). Already have an older version? Run the new installer the
same way: it offers **Upgrade** and keeps your stores, sync jobs and settings.

Every release, with release notes and the single-program installers, is on the
**[Releases page](https://github.com/RoboIOTers/openwitsml/releases/latest)**. The files there:

| File | What it installs | Who it is for |
| --- | --- | --- |
| `OpenWITSML-All-in-One_<version>_x64-setup.exe` | OpenWITSML **plus** the Practice Store and the Rig Simulator (each optional) | **Start here** if you want to try it with no rig |
| `OpenWITSML_<version>_x64-setup.exe` | OpenWITSML only, for the current user, no admin rights | A rig or office PC |
| `OpenWITSML_<version>_x64_en-US.msi` | OpenWITSML only, per machine | IT departments that deploy MSI |
| `OpenWITSML-Practice-Store_…` / `OpenWITSML-Rig-Simulator_…` | The two practice programs on their own | Training and testing |

Windows 10 or 11, 64-bit. The installers are not code-signed yet, so Windows SmartScreen asks once:
**More info → Run anyway**. Installed copies update themselves from this repository's releases
(signed update files; you can switch updates to *ask* or *off*).

Linux server or Docker? Run the background service on its own: [docs/LINUX.md](docs/LINUX.md).

## What it does

| | |
| --- | --- |
| **Browse and query** | Any WITSML 1.3.1.1 or 1.4.1.1 store over SOAP: wells, wellbores, logs, trajectories, mud logs and every other object, with a raw query console. |
| **Watch logs live** | Track viewer with zoom, presets and follow-live; push over ETP 1.2 or 1.1 when the store offers it. Surveys in plan, section and 3D, with an indicative anti-collision check. Mud logs with lithology, gas and shows. |
| **Rig → town sync** | Copies rig data to a town or cloud store and keeps it current. Renames curves and converts units on the way, writes in verified batches, keeps checkpoints, resumes after an outage and fills gaps on its own. A target can also be a folder: rows are added to CSV, LAS, WITSML XML or Parquet files as they arrive. |
| **WITS0 in and out** | Serial, TCP or UDP WITS0 into a WITSML log (with a spool so nothing is lost), and any log back out as WITS0. |
| **Edit and QA/QC** | Safe store editing (pre-flight checks, minimal updates, read-back), LAS import and export, CSV export, and log tools: analyse, compare rig against town, trim, offset, splice, prune empty curves. |
| **Run it unattended** | Dashboard of every job and feed, alerts by webhook (Teams, Slack, Google Chat) or email, sign-in with four roles, an audit trail of every write, Prometheus `/metrics`, Windows service or Linux systemd. |
| **Try it without a rig** | The **Practice Store** sets up a local WITSML store with sample wells (`Noor-01`, `Noor-02`); the **Rig Simulator** drills a well (`Noor-SIM-1`) and streams it over ETP 1.2 and WITS0. |

Everything stays on your computer: the program sends nothing anywhere except to the stores and
alert channels you configure.

## Getting started in five minutes

1. [Download the All-in-One installer](https://github.com/RoboIOTers/openwitsml/releases/latest/download/OpenWITSML-All-in-One-setup.exe) and run it (keep all three ticked).
2. Open **OpenWITSML Practice Store** → **Install the store** (Windows asks for administrator once),
   then tick the samples and **Load the ticked samples**. Click **Add the town store** too.
3. Open **OpenWITSML** → **Browse** → **+ Add**, URL `http://localhost:8085/WitsmlStore.svc`, any user
   name and password → **Save & connect** → open well **Noor-01** and its time log.
4. Add the town store the same way (`http://localhost:8086/WitsmlStore.svc`), select the Noor-01
   wellbore, and on the **Sync** tab click **+ New job** to copy it to town. Watch it on **Monitor**.
5. Want live data? Open **OpenWITSML Rig Simulator** → **Start the rig**; its window shows the
   addresses to add in OpenWITSML.

New to it? Watch the **[2-minute animated tour](https://roboioters.github.io/openwitsml/tour/)** (also in the repository at [docs/tour/index.html](docs/tour/index.html)): what each program is for, installing, the rig simulator and the screen layout.

The full walk, with what you should see at each step: **[docs/GETTING-STARTED.md](docs/GETTING-STARTED.md)**.
The illustrated **[field guide](https://roboioters.github.io/openwitsml/TUTORIAL.html)** explains every
screen and use case.

## How it fits together

```
┌──────────────────────────── rig ───────────────────────────┐          ┌──── town ────┐
│  EDR (any make)         ──▶ rig WITSML store               │          │ WITSML store │
│                                  ▲            ▲            │ sat/VSAT │  (cloud)     │
│        ┌─────────────────────────┴────────────┴─────┐      │ ───────▶ └──────────────┘
│        │  openwitsml daemon  (Node, localhost:7391) │      │
│        │   • owns every store connection            │──────┼────────▶ other stores
│        │   • sync engine, WITS0, ETP, alerts        │      │
│        │   • HTTP + SSE API, serves the screen      │      │
│        └──────────────────────┬─────────────────────┘      │
│        ┌──────────────────────┴─────────────────────┐      │
│        │  desktop window (Tauri) or any browser     │      │
│        └────────────────────────────────────────────┘      │
└────────────────────────────────────────────────────────────┘
```

All WITSML traffic goes through one small background service (the daemon), not the window. Sync keeps
running when nobody is logged in, the window is only a view onto it, and the same daemon runs headless
on a Linux server. Details: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## For developers

Node 22.13 or newer and pnpm (`corepack enable`).

```bash
pnpm install && pnpm build && pnpm test

pnpm dev:daemon            # the service on http://127.0.0.1:7391 (also serves the built screen)
pnpm dev:desktop           # the screen with hot reload on http://localhost:5173

# a drilling rig model over ETP 1.2, mirrored into a WITSML store
node tools/etp12-sim.mjs --to-url http://localhost:8085/WitsmlStore.svc --to-user me --to-pass secret

# the command line against any store
export WITSML_URL=https://host/witsml/store.asmx WITSML_USER=me WITSML_PASS=secret
pnpm cli connect
pnpm cli wells --active
pnpm cli data --well W1 --wellbore B1 --uid TIME --start 2026-10-24T00:00:00Z --mnemonics ROP,WOB --csv
pnpm cli copy --well W1 --to-url https://town/store.svc --dry-run
```

Use the protocol code as a library:

```ts
import { WitsmlClient } from '@openwitsml/core';

const store = new WitsmlClient({ url, username, password });
const { version, capabilities } = await store.connect();        // GetVersion → GetCap
const wells = await store.getWells({ activeOnly: true });
const { log } = await store.getLogData({ uidWell, uidWellbore, uid, startDateTimeIndex: '2026-10-24T00:00:00Z' });
for (const block of log!.data) console.log(block.mnemonics, block.rows.length);
```

| Package | What it is |
| --- | --- |
| [`packages/core`](packages/core) | WITSML 1.3.1.1 / 1.4.1.1 SOAP client: the seven WMLS operations, query builders, typed parsers, unit engine, version conversion, WITSML 2.x parsing, editing helpers. Works in browsers and Node. |
| [`packages/sync-engine`](packages/sync-engine) | Rig → town replication, gap scanner, repairs, QA/QC operations, dictionaries. |
| [`packages/etp`](packages/etp) | ETP 1.2 client and in-memory store (compiled Avro codec, gzip, Discovery, Store, ChannelSubscribe, ChannelDataLoad, OAuth 2.0), and the ETP 1.1 client. |
| [`packages/wits`](packages/wits) | WITS0 records 1, 2, 8 and 12, decoder and encoder. |
| [`packages/state`](packages/state) | SQLite state: connections, jobs, checkpoints, audit, events, spool, delivery ledger. |
| [`packages/log-viewer`](packages/log-viewer) · [`packages/export`](packages/export) | Canvas tracks, surveys, 3D · LAS and CSV. |
| [`packages/cli`](packages/cli) | The `openwitsml` command. |
| [`apps/daemon`](apps/daemon) · [`apps/desktop`](apps/desktop) · [`apps/shell`](apps/shell) | The service, the React screen, the Windows app and installers. |
| [`apps/lab`](apps/lab) | Practice Store and Rig Simulator. |

## Status and roadmap

**0.2** is feature-complete for the rig client: SOAP 1.3.1.1 / 1.4.1.1, sync engine, WITS0, ETP 1.2
and 1.1, editing, QA/QC, alerts, sign-in, Windows installers with auto-update and a Linux service, with
around 290 automated tests running on Windows and Ubuntu. It has been exercised end to end against the
open-source store the Practice Store installs.

Next: WITSML 2.x writing and pure-2.x sync targets, Windows code signing, single sign-on, central fleet
management. Tested it against your company's store? Please
[open an issue](https://github.com/RoboIOTers/openwitsml/issues/new/choose) with what worked and what did
not: each store that behaves differently gets a fixture and a test.

Changes by version: [CHANGELOG.md](CHANGELOG.md).

## Contributing

Issues and pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). Security problems go
through [SECURITY.md](SECURITY.md), not public issues.

And again: if this saves you time, **[give it a ⭐](https://github.com/RoboIOTers/openwitsml/stargazers)**.

## License and maintainer

Created by **Imranul Haque Noor**.

[Apache-2.0](LICENSE). Developed and maintained by **Dcimal Intelligence Private Limited**, India
([dcimal.in](https://dcimal.in), [info@dcimal.in](mailto:info@dcimal.in)); commercial support,
deployment and customisation are available from there. Terms of use and disclaimer:
[docs/DISCLAIMER.md](docs/DISCLAIMER.md) (also under **Help** in the program): no warranty, no
liability, and not a safety or well-control system. Not affiliated with Energistics or any equipment
or software vendor. "WITSML" and "ETP" are trademarks of Energistics.
