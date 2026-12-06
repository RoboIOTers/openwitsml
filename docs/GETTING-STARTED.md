# Getting started with OpenWITSML

Prefer to watch first? The [2-minute animated tour](https://roboioters.github.io/openwitsml/tour/) shows the same steps.

This guide takes you from download to a working rig → town sync on one Windows PC, with no rig, no
company store and no command line. Allow about 20 minutes, most of it for the practice store to
install.

> Already have a WITSML store at work? Skip to [Connect to your own store](#connect-to-your-own-store).

## 1. Download

**[Download the All-in-One installer](https://github.com/RoboIOTers/openwitsml/releases/latest/download/OpenWITSML-All-in-One-setup.exe)**
(always the newest version). All releases are on the
[Releases page](https://github.com/RoboIOTers/openwitsml/releases/latest).

It installs three programs, each optional:

| Program | What it is for |
| --- | --- |
| **OpenWITSML** | The client itself: browse stores, view logs, sync rig to town, WITS0, alerts. |
| **OpenWITSML Practice Store** | Sets up a local WITSML store (a "rig" store on port 8085 and, if you want, a "town" store on 8086) and loads sample wells **Noor-01** and **Noor-02**. |
| **OpenWITSML Rig Simulator** | A drilling rig that drills well **Noor-SIM-1** and streams it over ETP 1.2 and WITS0. |

Requirements: Windows 10 or 11, 64-bit. OpenWITSML and the simulator install for your user without
administrator rights; the practice store needs administrator once, to switch on IIS.

## 2. Install

1. Run the setup file. The installers are not code-signed yet, so Windows SmartScreen asks:
   **More info → Run anyway**.
2. Keep all three programs ticked and finish.
3. Start menu entries appear for each program.

## 3. Set up the practice stores

1. Open **OpenWITSML Practice Store**.
2. Click **Install the store**. Windows asks for administrator rights; the install downloads a store
   and its database and takes about ten minutes. When it is done the rig store shows **Running** with
   its address `http://localhost:8085/WitsmlStore.svc`.
3. Under the samples, tick **Sample well Noor-01** (and **Offset well Noor-02** for the 3D and
   anti-collision views) → **Load the ticked samples**.
4. Click **Add the town store**. A second store appears on port 8086. This plays the office or cloud
   copy.

The practice stores accept any user name and password.

## 4. Connect OpenWITSML

1. Open **OpenWITSML**. A window opens on **Monitor** and a tray icon appears. Closing the
   window only hides it; the background service keeps running.
2. Click **Browse** on the left, then **+ Add** under Stores:
   - Name: `Rig store`
   - URL: `http://localhost:8085/WitsmlStore.svc`
   - User and password: anything, for example `practice` / `practice`
3. **Save & connect**. The tree on the left now lists well **Noor-01**.
4. Add the town store the same way: name `Town store`, URL `http://localhost:8086/WitsmlStore.svc`.

## 5. Look at the data

Open **Noor-01** → its wellbore → the **logs**:

- A time log draws as **Tracks** (zoom with the wheel, drag to pan, hover for values) or as a
  **Table**. The unit picker on a column converts what you see.
- **Export** the log as LAS or CSV.
- Open a **trajectory**: plan, section and 3D. With Noor-02 loaded, the 3D view shows both wells and
  the closest approach between them.
- Open a **mud log**: lithology beside the depth curves, with gas and shows.

## 6. Sync rig → town

1. Select the Noor-01 wellbore in the rig store's tree.
2. On the **Sync** tab, click **+ New job**.
3. Source: the rig store and the log. Target: the town store. You can rename curves (for example
   `ROP` → `ROP_AVG`) and change units (for example `SPPA` from kPa to psi); **Preview** shows the
   mapping and a few converted rows before anything is written.
4. Save and start. **Monitor** shows the job: last pass, rows sent, lag behind the rig.
5. Open the town store's tree: well Noor-01 is there with the copied log.

The job keeps checkpoints. Stop a store or pull the network, start it again, and the job resumes
where town left off; a gap scanner fills anything that was missed.

## 7. Live data from the rig simulator

1. Open **OpenWITSML Rig Simulator** → **Start the rig**. It drills well **Noor-SIM-1**: stands,
   connections, formation changes and gas, one row a second.
2. Tick **Also write the rows into a WITSML store** and give it the rig store's address, so the well
   appears in the store's tree and a sync job has something to copy.
3. The section **Connect OpenWITSML to this rig** shows the ETP address. In OpenWITSML, edit the rig
   store connection and put that address in **ETP URL**: **Follow live** on the time log now uses
   push instead of polling.
4. **Start the feed** under WITS0 sends the same data as WITS0. In OpenWITSML, the **WITS0** tab
   receives it into a WITSML log.

**Monitor → Practice layout** in OpenWITSML (and the top of both practice windows) draws what is running on the
PC and how it connects.

## 8. Run it like a rig

- **Monitor**: alert settings send a webhook (Teams, Slack, Google Chat or any JSON endpoint) or an
  email when a job fails, town falls behind, or a feed goes silent.
- **Settings → Users and sign-in**: create the first admin and sign-in turns on for everyone. Roles: viewer, operator,
  editor, admin.
- **Audit**: every write, job start and sign-in is recorded.
- Tray → **Start with Windows** keeps it running after a reboot. For a rig PC that must sync with
  nobody signed in, install the background service as a Windows service: [SERVICE.md](SERVICE.md).

## Connect to your own store

Add it under **Browse** → **+ Add** with the URL, user name and password your data provider gave you.
WITSML 1.4.1.1 and 1.3.1.1 are detected automatically. Behind a company proxy or with a company
certificate authority, see [NETWORK.md](NETWORK.md). If a store refuses the curve list in log-limits
queries, tick **Leave the curve list out of log-limits queries** on that connection.

OpenWITSML only reads until you create a sync job, edit something, or import a file, and every write
is recorded in the audit trail. Try it on a test well first.

Tried it on a store we have not seen yet? Please
[open an issue](https://github.com/RoboIOTers/openwitsml/issues/new/choose) and tell us what worked.

## Where things are kept

| What | Where |
| --- | --- |
| Connections, jobs, checkpoints, audit (passwords sealed) | `%APPDATA%\openwitsml` |
| Background service log | `%LOCALAPPDATA%\org.openwitsml.desktop\logs\daemon.log` |
| The screen in any browser on this PC | `http://127.0.0.1:7391/` |

Uninstalling leaves `%APPDATA%\openwitsml` in place, so a reinstall keeps your connections.

## Updates

OpenWITSML checks this repository's releases 15 seconds after start and every 12 hours. Update files
are signed, and a file that does not match the signature is refused. Choose **ask**, **auto** or
**off**: [INSTALLER.md](INSTALLER.md).

## Next

- The illustrated [field guide](https://roboioters.github.io/openwitsml/TUTORIAL.html): every screen
  and use case.
- [All documentation](README.md).
- Something wrong? [Open an issue](https://github.com/RoboIOTers/openwitsml/issues/new/choose).

If OpenWITSML is useful to you, please ⭐ [star the repository](https://github.com/RoboIOTers/openwitsml).
