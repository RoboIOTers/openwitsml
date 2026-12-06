# Manual test: install and try every function

A walk through a fresh install, in the order that needs the least setup. Each step says what to do
and what you should see. Tick them off; anything that differs is a bug worth an issue.

Commands are run from the repository folder after `pnpm install && pnpm build` (the simulators are
part of the repository, not of the installer).

## 0. What you need

- The installer: `OpenWITSML_<version>_x64-setup.exe` (per user, no admin).
- Node 22.13 or newer and this repository, for the simulators.
- Optional: a WITSML 1.4.1.1 SOAP store. The local PDS WITSMLstudio store from
  [TEST-SERVER.md](TEST-SERVER.md) is `http://localhost:8085/WitsmlStore.svc`, with ETP 1.1 at
  `ws://localhost:8085/api/etp`. Parts 1 to 3 need no store at all.

## 1. Install

1. Close any running OpenWITSML (tray icon → **Quit**) and stop `pnpm dev:daemon` if it runs.
2. Run the setup file. Windows SmartScreen warns because the file is not code-signed yet:
   **More info → Run anyway**.
3. Start **OpenWITSML** from the Start menu. A window opens on the Dashboard within a few seconds
   and a tray icon appears.
4. **Help** tab: the version shown is the one you installed; **Full tutorial** opens offline.
5. Close the window: it hides to the tray. Click the tray icon: it comes back.

Data is kept in `%APPDATA%\openwitsml` and survives an uninstall or upgrade; connections you made
before are still there. The daemon's log is `%LOCALAPPDATA%\org.openwitsml.desktop\logs\daemon.log`.

## 2. ETP 1.2 with no store (WITSML 2.x style)

```
node tools/etp12-sim.mjs --uris witsml21
```

1. **Browse** → add a store: name `Sim 2.1`, leave **Store URL** empty, **ETP URL**
   `ws://127.0.0.1:7412/` → **Save & connect**.
   Expect: the row says "(ETP only)" and an **ETP objects** tree appears at once, no error banner.
2. Open the tree: Well → Wellbore → ChannelSet → Channels. Click each.
   Expect: fields, citation, indexes and the channel list; **Document** shows the XML.
3. Click the ChannelSet → **Follow live (ETP push)**.
   Expect: one new row a second, 19 curves. Switch to Dashboard and back: still following.
4. Stop the simulator (Ctrl+C). Expect a message that the stream ended, not frozen rows.
   Start it again and press Follow live again.
5. Click quickly between a Well and the ChannelSet several times: the header and the content always
   belong to the same object.

## 3. ETP 1.2 from the command line

With the simulator running (default `--uris both`):

```
node tools/etp12-probe.mjs --url ws://127.0.0.1:7412/ --log "eml:///witsml14.well(Noor-SIM-1)/witsml14.wellbore(Noor-SIM-1-WB1)/witsml14.log(TIME-SIM)" --seconds 20
```

Expect: capabilities, an open session (gzip), a Discovery walk, 19 channels, twenty seconds of rows.
Sign-in: restart the simulator with `--user rig --pass pw`; the probe without credentials is
refused, with `--user rig --pass pw` it works. On the screen, edit the connection's user and
password the same way.

## 4. ETP beside a SOAP store (1.4.1.1)

```
node tools/etp12-sim.mjs --to-url http://localhost:8085/WitsmlStore.svc --to-user x --to-pass x
```

This writes the same rows into the SOAP store as well `Noor-SIM-1`.

1. Add a store with **Store URL** `http://localhost:8085/WitsmlStore.svc` and **ETP URL**
   `ws://127.0.0.1:7412/`. Expect an **ETP** pill and, above the tree, **WITSML | ETP objects**.
2. WITSML tree → `Noor-SIM-1` → `TIME-SIM` → tick **Follow live**. Expect "(ETP push)" and a row a second.
3. **ETP version**: set it to 1.1 on this connection. Expect the test to fail cleanly (the simulator
   speaks 1.2 only); set it back to automatic.
4. ETP 1.1: a connection with the PDS ETP URL `ws://localhost:8085/api/etp`. Follow live on a time
   log works; the **ETP objects** tree says it needs ETP 1.2.
5. Kill the simulator while following: the daemon log shows reconnect attempts (5 s, 10 s, 20 s);
   start it again and rows resume.

## 5. Browse, view, export (needs the SOAP store)

- Wells → wellbores → logs, trajectories, mud logs open. Log **Tracks** and **Table** both draw;
  the unit picker on a column converts the shown values.
- Trajectory: plan, section and 3D views; metres/feet switch.
- Export a log as LAS and as CSV; open both.
- **Query console**: run a GetFromStore template; the reply and the timing show.

## 6. Edit

- **Edit** tab: create a well, wellbore and log from the templates; change a field; delete what you
  created (the delete asks you to type the uid).
- **LAS import**: import the LAS file you exported in part 5 as a new log under your test wellbore.
- QA/QC on a log (under its curves): **Analyse**, **Empty curves**, **Compare with…**, a **Trim**
  preview.

## 7. Sync rig → town

1. **Sync** → new job: source `Noor-SIM-1 / Noor-SIM-1-WB1 / TIME-SIM`, target the same store with well uid
   `Noor-SIM-1-TOWN`. Rename one curve and change one unit (for example SPPA in psi).
2. **Preview** shows the mapping and converted sample rows. Save and start.
3. Expect: the town well appears in the tree, rows follow within a poll, the Dashboard tile is green
   with a small lag.
4. Outage: stop the simulator for a minute, start it again. Expect the job to catch up with no gap
   (the job's **Repair** panel can re-scan the range to confirm).
5. Optional, ETP writes: point a job's target at an ETP 1.2 store and set **Row writes** to ETP.

## 8. WITS0

```
node tools/wits-sim.mjs
```

**WITS0** tab → new feed, TCP client to `127.0.0.1:7400`, target a log on the SOAP store. Expect the
record counter to climb and rows to arrive in the target log. Stop the simulator: the feed pill goes
silent, then recovers.

## 9. Alerts, audit, users

- **Monitor**, alert settings: add a webhook (any URL you can watch) and a "no data" rule; stop
  the simulator and watch the alert open, then clear.
- **Audit**: every edit, job start and sign-in from the steps above is listed.
- **Settings → Users and sign-in**: create the first admin. Expect the screen to ask you to sign in; a viewer account
  cannot start jobs or edit.

## 10. Tray, update, uninstall

- Tray → **Start with Windows**: sign out and in, the tray icon is there with no window.
- Tray → **Check for updates**: it reads the latest release on GitHub and says whether a newer one
  is out.
- Tray → **Quit (stops syncing)**: `http://127.0.0.1:7391/health` stops answering within 10 s.
- Uninstall from Windows Settings. `%APPDATA%\openwitsml` is left in place on purpose.

## Not testable here yet

A vendor ETP 1.2 store, an OAuth 2.0 token endpoint of a real identity provider, and a real serial
WITS0 line. These are covered by automated tests against local stand-ins only.
