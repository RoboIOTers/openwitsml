---
name: Bug report
about: Something does not do what the docs say
labels: bug
---

**What happened**

**What you expected**

**How to reproduce**
1.
2.

**Environment**
- OpenWITSML version (Help → About, or `GET /health`):
- Installed how: setup.exe / MSI / Windows service / `pnpm dev:daemon` / Docker:
- Windows / Linux version:
- WITSML store(s) involved (product and version):

**Logs**
Attach the relevant part of the daemon log (`%LOCALAPPDATA%\org.openwitsml.desktop\logs\daemon.log`,
`C:\ProgramData\openwitsml\service\*.log`, or the console). Remove passwords and webhook URLs; the
daemon never logs them, but a SOAP capture might carry them.
