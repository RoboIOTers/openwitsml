# Security policy

## Reporting a vulnerability

Please report security problems privately through **GitHub → Security → Report a vulnerability** on
this repository, not in a public issue. Include what you found, how to reproduce it, and the version
(`GET /health` or Help → About). You will get an acknowledgement within 7 days and a fix or a
mitigation plan within 30 days for anything that lets a stranger read or change rig data, run code,
or take over the daemon.

## Supported versions

The latest release on the `main` branch. Fixes are not back-ported to earlier releases; the desktop
app updates itself from the latest release.

## What the daemon assumes

How sign-in, roles, secrets at rest, CORS, the update feed and the network boundary work is in
[docs/SECURITY.md](docs/SECURITY.md) and [docs/NETWORK.md](docs/NETWORK.md). In short: the daemon
listens on 127.0.0.1, answers CORS only for its own screen, seals passwords and webhook URLs with a
DPAPI-protected key, and signs every desktop update with a key that is not in this repository.

## Out of scope

A WITSML store's own security, the rig network, and anything that needs an account on the daemon
PC itself are outside what the daemon can defend. A report about those is still welcome as a doc
improvement.
