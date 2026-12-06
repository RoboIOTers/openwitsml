# Running the daemon as a Windows service

On a rig PC the daemon must run whether or not anyone is logged in, start with the machine, and come
back after a crash. `tools\install-service.ps1` sets that up with [WinSW](https://github.com/winsw/winsw)
(MIT; the .NET Framework build, which every Windows box already satisfies).

```powershell
pnpm build
powershell -ExecutionPolicy Bypass -File tools\install-service.ps1          # Administrator
```

What you get:

| | |
| --- | --- |
| Service | `openwitsml-daemon` ("OpenWITSML Daemon"), start mode Automatic, restart on failure (10 s, then 60 s) |
| Process | `node apps\daemon\dist\index.js` from the repo, working directory = repo root |
| Data | `C:\ProgramData\openwitsml` — `openwitsml.db` (connections, jobs, checkpoints, audit trail, events) and `secret.key` |
| Logs | `C:\ProgramData\openwitsml\service\openwitsml-daemon.out.log` (rolling, 10 MB × 8) |
| Port | `127.0.0.1:7391` (override with `-Port`) |

The service also serves the screen: open **http://127.0.0.1:7391/** in a browser (after `pnpm build`). Sync jobs with `"enabled": true` start automatically with the service. The UI (`pnpm dev:desktop`, or
the static build served from anywhere) talks to the service exactly as it talks to a dev daemon.

## Two data directories

Interactive tools default to `%APPDATA%\openwitsml`; the service uses `C:\ProgramData\openwitsml` so it
works under LocalSystem. To make the CLI / dev daemon share the service's registry, set
`OPENWITSML_DATA_DIR=C:\ProgramData\openwitsml` in that shell.

## Manage

```powershell
C:\ProgramData\openwitsml\service\openwitsml-daemon.exe status | start | stop | restart
powershell -ExecutionPolicy Bypass -File tools\install-service.ps1            # re-run after `pnpm build` to pick up a new daemon build (it refreshes + restarts)
powershell -ExecutionPolicy Bypass -File tools\install-service.ps1 -Uninstall
```

## Hardening notes (not done yet)

- Passwords are sealed with a DPAPI-wrapped key (LocalMachine scope for the service, so any local
  administrator process can unwrap it; it does not travel with a copied data directory). See
  [ARCHITECTURE.md](ARCHITECTURE.md#secrets-at-rest).
- The daemon binds loopback only. Remote administration goes through RDP/SSH, not the API. Turn sign-in on (Users tab) before anyone else uses the PC; see [SECURITY.md](SECURITY.md).
- Consider a dedicated service account with read access to the repo and write access to the data dir
  instead of LocalSystem (`openwitsml-daemon.exe` honours a `<serviceaccount>` block in the XML).
