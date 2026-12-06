# OpenWITSML documentation

New here? Watch the **[2-minute animated tour](tour/index.html)**, read **[Getting started](GETTING-STARTED.md)**, then the illustrated
**[field guide](https://roboioters.github.io/openwitsml/TUTORIAL.html)** (also in the program under
**Help → Full tutorial**).

## Using it

| Guide | What it covers |
| --- | --- |
| [Getting started](GETTING-STARTED.md) | Download, install, practice stores, first connection, first sync, live data |
| [Practice Store and Rig Simulator](LAB.md) | The two helper programs for trying everything without a rig |
| [Sync operations](OPERATIONS.md) | Repairs, naming templates across rigs, deletions, the delivery ledger, QA/QC on logs |
| [Units](UNITS.md) | The unit engine, rig spellings, where values are converted |
| [WITS0](WITS.md) | WITS0 feeds in and out: TCP, UDP, serial, records 1/2/8/12 |
| [ETP](ETP.md) | Live push over ETP 1.2 and 1.1, sign-in, OAuth 2.0 |
| [Surveys](SURVEYS.md) | Plan, section, 3D and the indicative anti-collision check |
| [Store editing](EDITING.md) | Validation, minimal updates, templates, guarded delete, bulk copy |
| [WITSML versions](VERSIONS.md) | 1.3.1.1 ↔ 1.4.1.1 conversion |
| [Dashboard and alerts](ALERTS.md) | Webhook and email alerts, routing, acknowledge, `/metrics` |

## Installing and running

| Guide | What it covers |
| --- | --- |
| [Windows installer](INSTALLER.md) | What the installers contain, auto-update, building them |
| [Windows service](SERVICE.md) | Sync with nobody signed in |
| [Linux and Docker](LINUX.md) | The background service on a server |
| [Rig networks](NETWORK.md) | Proxies, company certificates, several PCs on the rig |
| [Security](SECURITY.md) | Sign-in, roles, secrets at rest, what to do before exposing it |
| [Local test store](TEST-SERVER.md) | Setting up the open-source test store by script |

## Inside

| Document | What it covers |
| --- | --- |
| [Architecture](ARCHITECTURE.md) | Packages, the daemon, the HTTP API |
| [Saved state](STATE.md) | The SQLite database and the audit trail |
| [Performance](PERFORMANCE.md) | Load test results and how the program stays light |
| [Manual test walk](MANUAL-TEST.md) | Every function, step by step, for testers |
| [Terms of use](DISCLAIMER.md) | Disclaimer shown under Help |

Contributing: [CONTRIBUTING.md](../CONTRIBUTING.md) · Changes: [CHANGELOG.md](../CHANGELOG.md) ·
Security reports: [SECURITY.md](../SECURITY.md)
