# Practice Store and Rig Simulator

Two small Windows programs for trying OpenWITSML on a PC with no rig, no vendor store and no
command line. Each has its own installer and its own window. Neither is needed on a real job.

| Program | What it does | Installer |
|---|---|---|
| **OpenWITSML Practice Store** | Installs a local PDS WITSMLstudio Store and looks after it: start, stop, repair, remove, a second store to play town, sample wells. | `OpenWITSML-Practice-Store_<version>_x64-setup.exe` |
| **OpenWITSML Rig Simulator** | A drilling rig model pushed over ETP 1.2, optionally written into a WITSML store, a replay of a stored log, and a WITS0 feed. | `OpenWITSML-Rig-Simulator_<version>_x64-setup.exe` |

The all-in-one setup, `OpenWITSML-All-in-One_<version>_x64-setup.exe`, installs these two and
OpenWITSML itself in one go, with a page to untick what is not wanted ([INSTALLER.md](INSTALLER.md)).

Both install for the current user without administrator rights (about 30 MB each; they carry their own
Node runtime). They are not code-signed yet, so Windows SmartScreen asks: **More info → Run anyway**.

## The picture at the top of both windows

OpenWITSML has the same picture under **Monitor → Practice layout**. There each running box also says whether
its address is already saved as a connection ("Saved here as: ..."), and the count is of the four
practice programs. A store on a real rig or in town is not drawn; the tab is only about this practice
set-up. If OpenWITSML's background service is installed as a Windows service, it runs under another
account and cannot see the simulator's folder, so the two simulator boxes stay grey there.

Both programs open with the same picture, **What is running on this PC**: five boxes (the simulator's
ETP 1.2 rig, its WITS0 feed, the rig store, the town store, OpenWITSML) and the lines between them.

- A box that is running is solid with a pulsing green dot and shows its addresses; click an address
  to copy it. A box that is not running is grey and dashed and says where to start it. An installed
  store that does not answer is amber.
- A line moves when both of its ends are running, so they can reach each other. It does not mean a
  connection or a sync job exists: those are still made inside OpenWITSML. The one exception is
  **writes rows**, which moves only when the rig is running with *Also write the rows into a WITSML
  store* ticked.
- The picture refreshes every few seconds. Each program asks the stores and OpenWITSML
  (`http://127.0.0.1:7391/health`) over HTTP; the simulator's state reaches the Practice Store through
  a small `now.json` the simulator keeps in its settings folder.

## Practice Store

The store is the open-source [PDS WITSMLstudio Store](https://witsml.pds.technology/): WITSML 1.3.1.1
and 1.4.1.1 over SOAP, ETP 1.1 for live push, on Windows' own web server (IIS) with a MongoDB
database. The program does not contain the store; **Install the store** downloads it from PDS.

1. Start **OpenWITSML Practice Store** and press **Install the store**. Windows asks for administrator
   permission once. The log on the screen shows each step: Windows features, MongoDB 4.4.30 and the IIS
   URL Rewrite module (through winget), the store's files, the web site on port 8085. It takes about
   ten minutes, mostly downloads.
2. If the screen says Windows needs a restart, restart, open the program and press **Install** again.
3. When the pill says **Running**, the card shows the two addresses to paste into OpenWITSML:
   `http://localhost:8085/WitsmlStore.svc` (Store URL) and `ws://localhost:8085/api/etp` (ETP URL). The
   store takes any user name and password.
4. A new store is empty. Under **What is in the store**, tick a sample and press **Load the ticked
   samples**, or make an empty well of your own.

Other buttons:

| Button | What happens |
|---|---|
| Start / Stop / Restart | The store's web site and app pool. Start also starts MongoDB. Each asks for administrator permission. |
| Repair | Runs the install again over what is there. Safe to repeat. |
| Add the town store | A second, independent store on port 8086 with its own database. Use it as the target of a sync job; stop it to rehearse a lost link. |
| Remove… | Takes the web site, app pool and folder away. You choose whether its wells (the MongoDB database) go too. MongoDB, IIS and URL Rewrite stay installed. |
| Port | Changeable before the store is installed. |

What needs administrator rights runs as a PowerShell script shipped with the program
(`setup-pds-store.ps1`, `add-pds-town-site.ps1`, `store-control.ps1`, `remove-pds-store.ps1`,
`fix-mongodb-for-pds.ps1`); the program itself never runs elevated. The store only works with MongoDB
4.4: if a newer one is installed, the screen says so and offers to replace it.

## Rig Simulator

Press **Start the rig**. The right-hand card shows the rig drilling: hole and bit depth, ROP, weight on
bit, pump pressure, gas, how many programs are connected. The card below gives the address to paste
into OpenWITSML.

| Setting | Meaning |
|---|---|
| Data comes from | The rig model (invented drilling: 28.5 m stands, connections, formation changes, lagged gas, 19 curves), or a replay of a log read from a WITSML store. |
| ETP port | Where ETP 1.2 clients connect: `ws://127.0.0.1:7412/` by default. |
| Well, wellbore, log uid | How the data is addressed. |
| Names and curves | Opens the editor below. |
| Also write the rows into a WITSML store | The same rows go into a SOAP store (the Practice Store, for instance), so the well appears in the store's tree and a sync job has something to copy. **Test the store address** checks it first. |
| More settings | WITSML 1.4 or 2.1 style addresses, a user name and password on the ETP socket, and whether other PCs may connect. |

**Names and curves** (rig model only; a replay sends the curves of the log it replays):

- **Well, wellbore and log name**: what a tree shows. Blank means the uid is the name.
- **Each of the 19 rig curves** can be switched off, renamed, and sent in another unit from a list.
  The numbers are converted: depth in m or ft; forces in kN, klbf, kdaN or tonf; torque in kN.m,
  kft.lbf or N.m; ROP in m/h or ft/h; pressure in kPa, psi, bar or MPa; flow in L/min, galUS/min or
  m3/min; density in g/cm3, lbm/galUS or kg/m3; volume in m3 or bbl; gas in % or ppm; temperature in
  degC or degF.
- **Add a curve** makes one of your own: a name, any unit text, a value it holds and a swing it
  wanders within. Up to 60 curves in all.
- Changes apply the next time the rig is started. A log already written into a store keeps the curves
  it was made with: after changing the list, give the log a new uid (the program says so if you
  forget) or leave *Also write the rows into a WITSML store* unticked.

The lines of the picture are named after the protocol they use: **WITSML** (the simulator writing
rows into the store, OpenWITSML browsing it, sync jobs), **ETP 1.2** (live rows from the simulator),
**WITS0** (raw items). WITS0 has no well, log or units, so it cannot go into a store by itself: a feed
on OpenWITSML's WITS0 tab turns it into curves and writes those in over WITSML.

The **WITS0 feed** card is separate: record 1 once a second over TCP (either side connecting) or UDP,
for the WITS0 tab of OpenWITSML.

Closing the window stops the simulators. Settings are remembered in
`%APPDATA%\org.openwitsml.rigsimulator`.

## The three together

1. Practice Store: install the store, load the sample well.
2. Rig Simulator: tick **Also write the rows into a WITSML store**, keep the address
   `http://localhost:8085/WitsmlStore.svc`, press **Start the rig**.
3. OpenWITSML: Browse → **+ Add** → Store URL `http://localhost:8085/WitsmlStore.svc`, ETP URL
   `ws://127.0.0.1:7412/` → **Save & connect** → `Noor-SIM-1` → `Noor-SIM-1-WB1` → `TIME-SIM` → **Follow live**.

## Building the installers

```
pnpm package:lab            # both; or: node tools/bundle-lab.mjs store | sim
```

Needs the same toolchain as the desktop app ([INSTALLER.md](INSTALLER.md)). The two installers land in
`release/lab-<version>/`. From source, without packaging: `pnpm --filter @openwitsml/lab dev:store`
or `dev:sim`, then open the address it prints.

How they are made: `apps/lab/src` holds one small Node server per program (plain `node:http`, bound to
127.0.0.1, every call carrying a random token the window host generates), `apps/lab/ui` their screens
(plain HTML; `layout.js` draws the picture from `GET /api/layout`, which `src/peers.mjs` answers),
`apps/lab/src-tauri` one window host built twice with different names and icons. The
simulators themselves are `tools/etp12-sim.mjs` and `tools/wits-sim.mjs`, bundled into one file each.

## Limits

- Windows 10 and 11 only (the store needs IIS).
- Installing the store needs internet (winget, the PDS download) and administrator rights.
- The Practice Store's install, start, stop and remove paths run with administrator rights and were
  written against one PC; report anything that differs on yours.
- PDS WITSMLstudio Store is a separate open-source project; this program only installs and starts it.
