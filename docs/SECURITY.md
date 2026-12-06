# Sign-in, roles and security

## Sign-in

Sign-in starts **off**. Until the first user exists, programs on this computer can do everything
through 127.0.0.1:7391, as in earlier versions. The screen says "sign-in off" in the header. That
opens the Users tab, where you create the first **admin**. From that moment every request needs a
session.

Two things keep "off" from meaning "open to the world":

- **Other web pages cannot use the daemon.** It answers CORS only for its own screen, for local
  development servers (localhost on any port) and for the desktop shell. Any other page open in a
  browser on the rig PC gets no CORS headers, so the browser refuses its requests, and the preflight
  that every JSON write needs. Add further origins with `OPENWITSML_CORS_ORIGINS=https://a,https://b`.
- **Only this computer, until an admin exists.** If `OPENWITSML_HOST` widens the daemon to a network
  address before sign-in is set up, callers from other machines get 403 on everything except
  `/health` and sign-in itself.

- **Passwords** are hashed with scrypt and a per-user salt, and need at least 8 characters.
- **Sessions** are random tokens, kept only in the daemon's memory. Each expires after 12 h unused.
  A daemon restart signs everyone out. The screen keeps its token in the browser's local storage
  and shows the sign-in page whenever the daemon answers 401.
- **Failed sign-ins:** five in a row for one user name *from one address* pause that pair for 30 s,
  so a stranger guessing at the admin's name from elsewhere slows only themselves down. An address
  with 30 failures in 15 minutes is refused outright for the rest of the window. Every sign-in,
  successful or not, is in the audit trail.
- **Disabled users and password changes:** disabling a user, or resetting their password, ends
  their sessions at once.
- **The last admin** cannot be demoted, disabled or deleted.

## Roles

| Role | Can |
| --- | --- |
| viewer | browse stores, view logs, surveys and mud logs, export, see jobs, feeds, the dashboard and the audit trail; run read queries |
| operator | everything a viewer can, plus start, stop and run-once sync jobs, WITS0 feeds and outputs, and send test alerts |
| editor | everything an operator can, plus write to stores (edit, add, delete), copy wells, create and change sync jobs, WITS0 feeds and outputs, and the mnemonic dictionary |
| admin | everything an editor can, plus store connections, alert settings (reading them too: they hold webhook URLs and SMTP details) and users |

The daemon enforces every rule; the screen only reflects them. A refused request answers 403,
naming the role it needed, and is recorded in the audit trail as `auth.denied`. The rules are in
`apps/daemon/src/auth.ts` (`requiredRole`), with a test per route class.

## What the audit trail records

Store writes, copies, objects created by sync jobs and WITS0 feeds, configuration changes,
sign-ins, refused requests and user administration. Each entry has the signed-in user name (see
[STATE.md](STATE.md)).

## Secrets

Store passwords, SMTP passwords and alert webhook URLs (a Teams or Slack webhook URL lets anyone
post as you) are sealed with a DPAPI-protected key (see
[ARCHITECTURE.md](ARCHITECTURE.md#secrets-at-rest)). The API never returns them; the screen shows
only that one is saved, and the webhook's host. User passwords are hashed and cannot be recovered;
an admin resets them.

## The screen

The daemon serves the screen with a Content-Security-Policy that allows code and requests from its
own origin only, so a script smuggled into a page cannot load code from elsewhere or send the
session token away. The token lives in the browser's local storage so that the screen stays signed
in across reloads; the CSP is what protects it. Internal errors answer with a request id and no
detail; the detail is in the daemon log.

## Limits to know

- **The CLI** (`pnpm cli …`) talks to WITSML stores directly, with the store credentials it is
  given. It is outside the daemon's sign-in and roles. Its writes are still audited, under the
  Windows account. Control it with ordinary Windows permissions on the repository and the data
  directory.
- **Plain HTTP on loopback.** The daemon binds to 127.0.0.1, which never leaves the machine. Before
  exposing it to other computers (`OPENWITSML_HOST`), put it behind HTTPS (a reverse proxy) and turn
  sign-in on; until an admin exists it refuses other machines anyway.
- **WITS0 listeners** (TCP server and UDP feeds) accept data from anyone who can reach them and
  listen on 127.0.0.1 unless a feed says `0.0.0.0`. See [WITS.md](WITS.md).
- **The data directory** holds the database and the key file. Anyone who can read it as the same
  Windows account (or as an administrator, for the service's machine-scoped key) can unseal the
  store passwords. Keep its file permissions tight.
