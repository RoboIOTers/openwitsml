# Local test server: PDS WITSMLstudio Store

OpenWITSML's unit tests run against an in-memory fake store. For real protocol behaviour we use the
[PDS WITSMLstudio Store](https://witsml.pds.technology/) — the open-source reference WITSML 1.3.1.1 /
1.4.1.1 (+ ETP) server, written in C# on .NET Framework with MongoDB storage. PDS publishes a
**prebuilt build**, so no Visual Studio is required.

## Install (Windows, once)

Open PowerShell **as Administrator** in the repo root and run:

```powershell
powershell -ExecutionPolicy Bypass -File tools\setup-pds-store.ps1
```

What it does (idempotent, ~10 minutes, mostly downloads):

| Step | Detail |
| --- | --- |
| IIS features | IIS + ASP.NET 4.x + **WCF HTTP Activation** (needed for `.svc`) + WebSockets (for ETP) |
| winget | `MongoDB.Server` **4.4.30** (Community, runs as the `MongoDB` service — see the version note below) and `Microsoft.IIS.URLRewrite` (Web.config has a `<rewrite>` section; IIS returns 500.19 without the module) |
| Deploy | Downloads `PDS.WITSMLstudio.Store.zip`, extracts to `C:\inetpub\witsml-store`, unblocks the DLLs, sets the MongoDB connection string |
| IIS site | App pool `WitsmlStore` (.NET 4.0, Integrated), website on port **8085**, anonymous authentication |
| Check | `GET http://localhost:8085/WitsmlStore.svc` must return 200 |

If Windows asks for a restart after enabling features, reboot and re-run the script.

Endpoints:

| | URL |
| --- | --- |
| WITSML SOAP store | `http://localhost:8085/WitsmlStore.svc` |
| Alias | `http://localhost:8085/api/soap` |
| Auth | Anonymous — the store ignores credentials, so any username/password works |

Parameters: `-Port 8085 -SiteRoot C:\inetpub\witsml-store -MongoUri mongodb://localhost:27017/WitsmlStore`,
`-MongoVersion 4.4.30`, `-SkipWindowsFeatures`, `-SkipWinget`.

**MongoDB version matters.** The Store's MongoDB driver dates from 2017 and uses the legacy `OP_QUERY`
wire opcode, which MongoDB **removed in 6.0**. With MongoDB 6+ every store read/write faults with
`Command aggregate failed: Unsupported OP_QUERY command` (surfaced by OpenWITSML as a `SoapFaultError`
or `-1002 Error reading data from data store`). If you already have a newer MongoDB installed, run:

```powershell
powershell -ExecutionPolicy Bypass -File tools\fix-mongodb-for-pds.ps1    # Administrator
```

It swaps the winget `MongoDB.Server` package for 4.4.30 and restarts the app pool.

## Verify with OpenWITSML

```powershell
pnpm cli connect --url http://localhost:8085/WitsmlStore.svc
```

Expected: `versions: ["1.3.1.1","1.4.1.1"]`, `using: 1.4.1.1`, vendor PDS, and a function list including
`WMLS_GetFromStore`, `WMLS_AddToStore`, `WMLS_UpdateInStore`, `WMLS_DeleteFromStore`.

## Seed it (the store starts empty)

```powershell
$u = 'http://localhost:8085/WitsmlStore.svc'
pnpm cli add --url $u --type well       --file examples\seed\well.xml
pnpm cli add --url $u --type wellbore   --file examples\seed\wellbore.xml
pnpm cli add --url $u --type log        --file examples\seed\log-time.xml
pnpm cli add --url $u --type log        --file examples\seed\log-depth.xml
pnpm cli add --url $u --type trajectory --file examples\seed\trajectory.xml

pnpm cli wells --url $u
pnpm cli logs  --url $u --well Noor-01 --wellbore Noor-01-WB1
pnpm cli data  --url $u --well Noor-01 --wellbore Noor-01-WB1 --uid TIME-1 --csv
```

Each `add` prints `Result 1` on success. Re-running an `add` returns `-405` (uid already exists) — use
`update` to append rows to a growing log, e.g. `pnpm cli update --type log --file my-new-rows.xml`.

## Use it from the UI

1. `pnpm dev:daemon` (terminal 1) and `pnpm dev:desktop` (terminal 2), open http://localhost:5173.
2. **+ Add** → name `PDS local`, URL `http://localhost:8085/WitsmlStore.svc`, any user/password, **Save & connect**.
3. Expand `Noor-01` → `Noor-01 WB1` → click **Realtime Time Log** → **Fetch**.

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| `HTTP 500.19` from the `.svc` URL | URL Rewrite module missing → `winget install Microsoft.IIS.URLRewrite`, or delete the `<rewrite>` block from `Web.config`. |
| `HTTP 404` for `WitsmlStore.svc` | WCF HTTP Activation not enabled → `Enable-WindowsOptionalFeature -Online -FeatureName WCF-HTTP-Activation45 -All`. |
| `500` with "Could not load file or assembly" | DLLs still marked as downloaded → `Get-ChildItem C:\inetpub\witsml-store -Recurse \| Unblock-File`, then `Restart-WebAppPool WitsmlStore`. |
| SOAP fault mentioning MongoDB / timeout | `Start-Service MongoDB`; check `mongodb://localhost:27017` in `Web.config`. |
| `Unsupported OP_QUERY command` / `-1002 Error reading data from data store` | MongoDB 6+ installed → `tools\fix-mongodb-for-pds.ps1` (installs 4.4.30). |
| `-1002 Error reading data from data store` on a **mudLog** query | PDS cannot project any `geologyInterval` sub-template (server bug). Query with an id-only template plus `returnElements=all` — `WitsmlClient.getMudLogs` already does. If MongoDB is the cause instead, every object type fails, not just mudLog. |
| `-461 ... a mnemonic element must be specified` | Your query has `<logCurveInfo/>` without `<mnemonic/>`; PDS enforces the spec rule. OpenWITSML's builders already include it. |
| `-443 ... uom attribute must match ... Units Dictionary` | PDS validates every `uom` against the unit dictionary — but it also raises **the same code for an invalid enumeration value**. Example: `typeTrajStation` must be one of the 1.4.1.1 `TrajStationType` values (`magnetic MWD`, `gyro MWD`, `magnetic multi-shot`, `gyro north seeking`, `tie in point`, `unknown`, …); `MWD` or `MD INCL and azi` are not valid. If your units look right, check enums next. |
| Port 8085 in use | Re-run with `-Port 8090`. |
| OpenWITSML says `non-SOAP response` | You pointed it at the site root; the store is at `/WitsmlStore.svc`. |

## Replication drills (no second store needed)

```powershell
node tools\outage-drill.mjs     # link cut/restore through a local proxy: town must equal rig afterwards
node tools\gap-drill.mjs        # rows deleted in town + back-inserted on the rig: gap scanner must repair
```

Both create and purge their own town wells (`Noor-01-LINK`, `Noor-01-GAP`) on the local store.

## A second store for replication tests

Rig→town sync is best tested across two real stores. `tools\add-pds-town-site.ps1` (Administrator)
clones the deployed site to `C:\inetpub\witsml-store-town`, gives it its own MongoDB database and
serves it on **port 8086**. Then:

```powershell
pnpm cli sync --config examples\sync\pds-local-rig-to-town.json --once   # same-store demo (re-uid)
Stop-WebAppPool WitsmlStoreTown    # simulate the satellite dropping
Start-WebAppPool WitsmlStoreTown   # ...and coming back: the job resumes from the town store's end index
```

## Why not Docker?

The Store is .NET Framework 4.5.2 (Windows-only). A Windows container works but is heavier than IIS on
a dev box. A Linux-friendly alternative for CI is on the wish-list (a thin WITSML store on top of our own
`@openwitsml/core` parsers is a plausible side project). The daemon itself runs on Linux and in Docker:
see [LINUX.md](LINUX.md).
