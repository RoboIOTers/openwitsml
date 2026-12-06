# The daemon on Linux and in Docker

The daemon, the CLI and the screen run on Linux without change; only the desktop installer and the
Windows service are Windows-only. Differences from Windows:

- **Secrets**: there is no DPAPI, so the data key `secret.key` is a plain file (mode 0600) in the
  data directory. Whoever can read it can unseal the store passwords; keep the directory private to
  the service account.
- **Serial WITS0 feeds** need the service user in the `dialout` group (the unit file adds it).
- **Data directory**: `$XDG_CONFIG_HOME/openwitsml` or `~/.config/openwitsml`, or `OPENWITSML_DATA_DIR`.

## Bare metal with systemd

```bash
# Node 22.13 or newer and pnpm
sudo useradd --system --home /opt/openwitsml --shell /usr/sbin/nologin openwitsml
sudo git clone https://github.com/RoboIOTers/openwitsml /opt/openwitsml
cd /opt/openwitsml && sudo corepack enable && sudo -u openwitsml pnpm install --frozen-lockfile && sudo -u openwitsml pnpm build
sudo mkdir -p /var/lib/openwitsml && sudo chown openwitsml:openwitsml /var/lib/openwitsml
sudo cp deploy/openwitsml.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now openwitsml
journalctl -u openwitsml -f
```

The daemon listens on `127.0.0.1:7391` and serves the screen at `http://127.0.0.1:7391/`. To reach
it from another machine, create the first admin first (from the host: `node tools/first-admin.mjs
admin 'password'`), then set `OPENWITSML_HOST=0.0.0.0` in the unit and put TLS in front (a reverse
proxy such as Caddy or nginx): the daemon speaks plain HTTP.

## Docker

```bash
docker compose -f deploy/docker-compose.yml up -d --build
docker exec openwitsml node tools/first-admin.mjs admin 'a-good-password'
```

The image binds `0.0.0.0` inside the container and refuses other machines until that admin exists.
Data lives in the `openwitsml-data` volume (`/data`): back it up as a whole, `secret.key` included.
Environment variables for proxies, CA files and retention are listed in the compose file.

## Not on Linux

- The desktop installer, tray app and auto-update (Windows).
- The Windows service installer; use the unit file.
- The PDS test store (`docs/TEST-SERVER.md`) is .NET Framework and needs Windows; point the daemon
  at any WITSML store instead.

Verified: `pnpm build && pnpm -r test` pass on Ubuntu in CI. A full rig deployment on Linux has
not been drilled yet; please report what you find.
