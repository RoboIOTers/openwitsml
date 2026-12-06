# Desktop app and Windows installer

`apps/shell` is a small [Tauri 2](https://tauri.app) app that turns OpenWITSML into one normal Windows
program: a Start-menu entry, a window, a tray icon, and an installer. All the work still happens in the
daemon; the shell only starts it and shows its screen.

## What the installer contains

| Part | Where it comes from | Installed as |
|---|---|---|
| Shell (`OpenWITSML.exe`, ~6 MB) | `apps/shell/src-tauri` (Rust) | install folder |
| Node runtime | the `node.exe` the build ran on (Node 22.5+ for `node:sqlite`) | `resources\node\node.exe` |
| Daemon | `apps/daemon` and every workspace package, bundled into one file by esbuild | `resources\daemon\daemon.mjs` |
| serialport | copied with its dependencies (it loads a native addon, so it is not bundled) | `resources\daemon\node_modules` |
| Screen | `apps/desktop/dist` | `resources\ui` |

WebView2 ships with Windows 10 (since 21H2) and 11. If it is missing, the installer downloads Microsoft's
bootstrapper.

Two installers are built:

- `OpenWITSML_<version>_x64-setup.exe` (NSIS, ~25 MB, ~100 MB installed): installs for the current user. **No admin rights needed.**
  This is the one to hand to the rig.
- `OpenWITSML_<version>_x64_en-US.msi` (WiX): a per-machine install for IT departments that deploy
  MSI packages.

## How it behaves

1. On start, the shell asks `http://127.0.0.1:7391/health` whether a daemon is already running: the
   Windows service (`tools/install-service.ps1`) or `pnpm dev:daemon`. If one is, the window just shows it.
2. Otherwise it starts the bundled daemon with no console window, waits for it, and shows its screen.
   The daemon's log goes to `%LOCALAPPDATA%\org.openwitsml.desktop\logs\daemon.log`.
3. While the shell owns the daemon, **closing the window hides it to the tray** so sync jobs and WITS0
   feeds keep running. Click the tray icon to bring it back; **Quit (stops syncing)** in the tray menu
   stops the daemon cleanly (it gets up to 10 s to finish the batch it is writing).
4. If the shell crashes, the daemon notices that its stdin has closed and stops itself
   (`OPENWITSML_EXIT_WITH_STDIN=1`), so no orphan keeps the port.
5. **Start with Windows (in the tray)**, in the tray menu, registers the app to run at sign-in with
   `--hidden`: the daemon comes up in the tray with no window, so sync and WITS0 feeds run from the
   moment someone signs in, on a PC where nobody may install a service. It is a per-user Run entry
   (no admin needed) and stops when that user signs out; for 24/7 regardless of sign-in, install the
   service.
6. `daemon.log` is appended across starts and moved to `daemon.log.1` once it passes 10 MB, so the
   evidence of a crash survives the restart.
7. **Help and About** in the tray menu opens the screen's Help tab: user guide, the full tutorial
   (shipped with the app, works offline), version, maintainer and the terms of use.

Data lives where the daemon always keeps it: `%APPDATA%\openwitsml` (connections, sealed passwords,
jobs, checkpoints, audit). Uninstalling the app does not delete it.

**For 24/7 sync on a rig PC, install the Windows service as well** (`tools/install-service.ps1`, needs
admin). The service then runs whether anyone is signed in or not, and the desktop app is just a window
onto it. Set `OPENWITSML_PORT` to use a port other than 7391; the shell reads it too.

## Upgrading an older version

Run the new setup file over the old one; nothing has to be removed first.

- **OpenWITSML, Practice Store, Rig Simulator (their own setup files):** when an older version is
  found, the first page offers **Upgrade to <version> (recommended): replace the old program, keep
  your data**, or installing over it in place. The same version offers **Repair** or **Remove**. A
  newer version installed is flagged, and going back silently is refused. The wording lives in
  `tools/installer/tauri-english.nsh` (wired in through `bundle.windows.nsis.customLanguageFiles`).
- **All-in-one setup:** reads each program's installed version, says on the welcome page that it
  will upgrade, labels every program *upgrade x to y*, *repair* or *newer installed: skipped*, and
  its button reads **Upgrade**. Each program's own installer then replaces it in place.
- **MSI:** Windows Installer upgrades in place on its own (same upgrade code).
- **Unattended** (`/S`): an older version is upgraded in place.

What an upgrade keeps: connections, sealed passwords, sync jobs, checkpoints, the audit trail, users
and dictionaries live in `%APPDATA%\openwitsml`, apart from the program, and are never removed by an
upgrade or an uninstall. An open program is closed first; a sync job running inside OpenWITSML
continues from its checkpoint when it is opened again (a Windows service install is not affected).

## Building

Needs, on top of the normal toolchain: Rust (stable, `x86_64-pc-windows-msvc`), the Visual Studio 2022
Build Tools with the C++ workload and a Windows SDK. The first build downloads WiX and NSIS (Tauri does
this itself) and compiles Tauri, which takes a few minutes; later builds take well under a minute.

```powershell
pnpm install
pnpm build              # daemon, packages and screen
pnpm package:desktop    # stages resources (tools/bundle-daemon.mjs), then tauri build
```

The installers land in `apps/shell/src-tauri/target/release/bundle/{nsis,msi}/`.

Useful pieces on their own:

- `node tools/bundle-daemon.mjs` stages `apps/shell/src-tauri/resources/`. You can run the staged daemon
  directly: `resources\node\node.exe resources\daemon\daemon.mjs`.
- `pnpm --filter @openwitsml/shell icons` regenerates the icons from `apps/shell/icon.svg`.
- `pnpm --filter @openwitsml/shell dev` runs the shell in debug mode against whatever daemon is up.

## Updates

The app updates itself from an **update feed**: a `latest.json` naming the newest version, with a download
link and a signature for each installer. It checks 15 s after start and then every 12 hours, and
**Check for updates** in the tray menu checks at once.

### Settings on each PC

`update.json` in the data folder (`%APPDATA%\openwitsml\update.json`, next to the daemon's state):

```json
{ "mode": "ask", "url": "https://files.example.com/openwitsml/latest.json" }
```

| `mode` | What happens when a newer version is found |
|---|---|
| `ask` (default) | A dialog shows the new version and its notes: **Install now** or **Later**. |
| `auto` | Installs without asking. For unattended rig PCs. |
| `off` | Nothing, until someone picks **Check for updates** in the tray. |

Leave out `url` to use the feed built into the app: the latest GitHub release of this repo
(`releases/latest/download/latest.json`). That only answers once the repository is public. Until
then, or on a rig with no internet, point `url` at a company server or file share served over HTTP(S).
`OPENWITSML_UPDATE_MODE` and `OPENWITSML_UPDATE_URL` override the file.

Installing an update stops the daemon cleanly, runs the new installer with a progress bar and no
questions, and restarts the app. Sync jobs pick up from their checkpoints, so nothing is lost. The data
folder is left alone. When the app is only a window onto the Windows service, the update replaces the
app, not the service; update the service from the repo as before.

### Why a feed cannot push bad code

Every installer is signed with the **release key** (minisign, via `tauri signer`). The public half is
built into the app (`plugins.updater.pubkey` in `tauri.conf.json`). Before running anything the app
checks two things:

- the installer's signature matches the public key, so a changed or substituted file is refused;
- the version inside the signature matches the version the feed announces (`requireSignedVersion`),
  so a feed cannot relabel an old genuine build as new to force a downgrade.

Because of those checks, plain HTTP feeds are allowed (`dangerousInsecureTransportProtocol`): rig
networks often have only an internal HTTP file server. Someone on the network could still withhold
updates or read which version you run, but could not install anything. Use HTTPS where you can.

Both refusals were drilled: a feed announcing 0.1.2 with the real 0.1.1 package was rejected with
"signed for version 0.1.1 but the update endpoint announced version 0.1.2", and a feed serving the
0.1.0 installer under 0.1.1's signature was rejected with "signature verification failed". In both
cases the app kept running the old version.

### Making a release

```powershell
pnpm release:desktop --version 0.2.0 --notes "What changed, in one or two lines"
```

`tools/release-desktop.mjs` sets the version in `tauri.conf.json`, `Cargo.toml` and
`apps/shell/package.json`, builds, signs both installers and writes everything to `release/0.2.0/`:
the two installers, their `.sig` files and `latest.json`. Nothing is uploaded. Then either:

- **GitHub:** `gh release create v0.2.0 release/0.2.0/* --title "OpenWITSML 0.2.0"`. The default feed
  follows the latest release, so installed apps see it right away.
- **Company server:** build with `--base-url https://server/openwitsml/0.2.0`, copy the folder there, and
  point the PCs' `url` at a `latest.json` you replace with each release.

### One setup for all three

```powershell
pnpm package:all        # after release:desktop and package:lab
```

`tools/bundle-all.mjs` wraps the three installers already in `release/` (the desktop setup.exe and the
two from [LAB.md](LAB.md)) into `release/<version>/OpenWITSML-All-in-One_<version>_x64-setup.exe`,
about 75 MB. Its second page lists the three programs, all ticked; the user unticks what they do not
want. It installs nothing of its own: each ticked program is installed by its own installer, run
silently, so each has its own entry in Installed apps, its own uninstaller, and OpenWITSML still
updates itself from the feed. No administrator rights. If a program is open, the setup says it will be
closed and asks first.

| Command line | Effect |
|---|---|
| `setup.exe` | Pages shown, everything ticked. |
| `setup.exe /S` | No pages, all three. |
| `setup.exe /S /COMPONENTS=app` | No pages, only the named ones: `app`, `store`, `sim`, comma-separated. |

The exit code is 0 when every chosen program installed, 1 when one did not, 2 for a bad
`/COMPONENTS=`. A program installed before is updated in the folder it is already in. The script is
`tools/installer/all-in-one.nsi`; it is compiled with the NSIS that Tauri downloads
(`%LOCALAPPDATA%\tauri\NSIS`). The all-in-one setup is not in `latest.json` and is not signed with the
release key: the updater keeps using the desktop installer.

The **release key** is `%USERPROFILE%\.openwitsml-release\updater.key` (override with
`OPENWITSML_UPDATER_KEY`). It is not in the repository. **Back it up somewhere safe.** If it is lost,
installed apps will refuse every future update and each PC has to be reinstalled by hand with a build
carrying a new public key. If it leaks, whoever has it can sign updates; rotate the key and reinstall.

The updater was drilled end to end on this machine: 0.1.0 installed, a signed 0.1.1 published to a
local feed, and 0.1.0 found, downloaded and installed it, then restarted as 0.1.1 with its daemon back
up, all without a click in `auto` mode. The `ask` dialog was checked too. Updating an MSI install
uses the same mechanism (the feed has an entry per installer type) but has not been drilled yet.

## Not done yet

- **Code signing.** The installers are unsigned, so Windows SmartScreen warns on first run ("More info",
  then "Run anyway"). Signing needs a code-signing certificate; Tauri signs during the build once
  `bundle.windows.certificateThumbprint` is set. (This is separate from the update signature above,
  which is already in place.)
- **Service from the installer.** The installer does not register the Windows service; that stays a
  separate, deliberate admin step.
