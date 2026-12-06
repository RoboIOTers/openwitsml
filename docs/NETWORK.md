# Rig networks: proxies and certificates

Rig PCs rarely reach town directly. Two settings cover the usual cases; both are environment
variables, read when the daemon starts, and apply to every store connection and ETP session.

| Variable | What it does |
|---|---|
| `OPENWITSML_PROXY` | An HTTP proxy for all traffic, e.g. `http://proxy.rig:3128` or `http://user:pass@proxy.rig:3128`. Without it, the usual `HTTPS_PROXY` / `HTTP_PROXY` are honoured. |
| `NO_PROXY` | Hosts reached directly, comma separated: `localhost,127.0.0.1,.rig.local`. The local PDS store and the rig's own EDR belong here. |
| `OPENWITSML_CA_FILE` | A PEM file holding the company's certificate authority (one or more certificates), trusted in addition to the system roots. Use it for a town store or proxy with a corporate certificate instead of ticking "Accept self-signed TLS certificate". |

The daemon's start-up line says what it is using: `network: "proxy http://***@proxy.rig:3128 (direct
for localhost,127.0.0.1), CA file C:\ProgramData\openwitsml\company-ca.pem"`, or `direct`.

## Where to set them

- **Desktop app:** Settings → System → About → Advanced system settings → Environment Variables,
  under *User variables*. Restart OpenWITSML.
- **Windows service:** edit `C:\ProgramData\openwitsml\service\openwitsml-daemon.xml` and add inside
  `<service>`:

  ```xml
  <env name="OPENWITSML_PROXY" value="http://proxy.rig:3128"/>
  <env name="NO_PROXY" value="localhost,127.0.0.1"/>
  <env name="OPENWITSML_CA_FILE" value="C:\ProgramData\openwitsml\company-ca.pem"/>
  ```

  then `openwitsml-daemon.exe restart` from that folder (as administrator).
- **CLI and scripts:** set them in the shell before `pnpm cli …`.

## Firewall

The daemon only makes outbound connections, except for WITS0 feeds that listen (TCP server or UDP):
those bind 127.0.0.1 unless the feed says `0.0.0.0`, and then need an inbound Windows Firewall rule
for `node.exe` on that port, for the sender's address only. See [WITS.md](WITS.md).

## Several PCs on the rig

One rig PC runs the daemon (as the desktop app or the Windows service) and does the copying. Other
PCs on the rig network can use the same data in two ways, and the right one depends on what the
second person needs.

**Open the first PC's screen from another PC.** The daemon serves the whole screen over HTTP, so a
browser on any PC that can reach it shows the same stores, wells, logs, Follow live, jobs and
dashboard, with its own sign-in. Three steps, all on the first PC:

1. Create the first admin (Users tab) so sign-in is required; until an admin exists the daemon
   refuses other machines anyway. Give the other person a viewer or operator account.
2. Set `OPENWITSML_HOST=0.0.0.0` (or the PC's rig-LAN address, which is safer on a PC with more
   than one network). Desktop app: a *User variable* in Windows, then restart OpenWITSML. Service:
   `tools\install-service.ps1 -ListenHost 0.0.0.0`, or add `<env name="OPENWITSML_HOST"
   value="0.0.0.0"/>` to the service XML and restart it.
3. Add a Windows Firewall inbound rule for `node.exe` on port 7391 (TCP), for the rig subnet only.

Then `http://<rig-pc-name-or-ip>:7391/` on the other PC opens the same screen. The traffic is plain
HTTP on the rig LAN; for anything beyond a trusted rig network put a reverse proxy with HTTPS in
front (see [SECURITY.md](SECURITY.md)). Follow live, the Table unit picker and the Inspector work
exactly as on the first PC, because the daemon does the fetching and the push subscriptions.

**Install OpenWITSML on the second PC as well.** The program is a client of the rig's WITSML store
(the EDR's), not a store itself. A second installation pointed at the same EDR store sees the same
wells and logs directly and needs nothing from the first PC. Use this when the second person wants
their own exports, presets and query console, or when the first PC may be switched off. Do not run
the *same sync job* on both: two jobs writing one town log is what the duplicate-target check
refuses, and it is right to refuse.

**What OpenWITSML is not.** It does not replace the EDR. It does not read sensors, and its stores
are the vendors' stores. "Live data" on the second PC is the EDR's live data, read from the EDR's
WITSML store or from a WITS0 feed that OpenWITSML wrote into a store. If the rig has no WITSML
store at all, a WITS0 feed into a store you run (PDS WITSMLstudio, or any vendor store) is the
way to get one, and both PCs can then watch that store.

## Not covered

- **Proxies that want Windows (NTLM/Kerberos) sign-in.** Only Basic proxy credentials are spoken.
  Run a local translating proxy such as [px](https://github.com/genotrance/px) or Cntlm on the rig
  PC and point `OPENWITSML_PROXY` at it (`http://127.0.0.1:3128`).
- **PAC files** (proxy auto-config) are not read. Ask IT for the proxy host and port the PAC resolves
  to for the town store.
- **Per-connection proxies.** One setting serves the whole daemon. A rig that needs different routes
  for different stores can run two daemons on different ports.

Proxy and CA support is tested at the unit level and against a direct connection; it has not yet
been run through a real corporate proxy. Please report what you find.
