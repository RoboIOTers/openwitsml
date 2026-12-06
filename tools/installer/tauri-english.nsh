; Installer wording for the OpenWITSML programs built with Tauri (OpenWITSML, Practice Store,
; Rig Simulator). It replaces Tauri's own English text so that a PC with an older version is
; offered an upgrade, not a second install. Wired in through bundle.windows.nsis.customLanguageFiles
; in each tauri.conf.json. Every key Tauri's installer uses must be present.
;
; What "Upgrade" does: the old version's uninstaller runs quietly (program files only), then the
; new version installs. Connections, sync jobs, checkpoints, the audit trail and settings live in
; %APPDATA%\openwitsml and are never touched by an upgrade.

LangString addOrReinstall ${LANG_ENGLISH} "Repair: install ${VERSION} again over itself"
LangString alreadyInstalled ${LANG_ENGLISH} "${PRODUCTNAME} is already on this computer"
LangString alreadyInstalledLong ${LANG_ENGLISH} "${PRODUCTNAME} ${VERSION} is already installed. Choose what to do and click Next. Your data and settings are kept either way."
LangString appRunning ${LANG_ENGLISH} "{{product_name}} is open. Close it (tray icon, Quit) and try again."
LangString appRunningOkKill ${LANG_ENGLISH} "{{product_name}} is open.$\nClick OK to close it and carry on. A sync job running inside it stops until it is opened again."
LangString chooseHowToInstall ${LANG_ENGLISH} "An older ${PRODUCTNAME} was found. Choose how to update it."
LangString chooseMaintenanceOption ${LANG_ENGLISH} "Choose what to do with the installed ${PRODUCTNAME}."
LangString createDesktop ${LANG_ENGLISH} "Create desktop shortcut"
LangString deleteAppData ${LANG_ENGLISH} "Also delete this program's window settings (your connections, jobs and data in %APPDATA%\openwitsml are kept)"
LangString dontUninstall ${LANG_ENGLISH} "Install ${VERSION} over the old version in place, without removing it first"
LangString dontUninstallDowngrade ${LANG_ENGLISH} "Install over it in place (not allowed when going back to an older version)"
LangString failedToKillApp ${LANG_ENGLISH} "Could not close {{product_name}}. Close it yourself (tray icon, Quit) and try again."
LangString newerVersionInstalled ${LANG_ENGLISH} "A newer ${PRODUCTNAME} is already installed. Installing this older ${VERSION} is not recommended. To go back anyway, remove the newer one first; your data and settings are kept."
LangString older ${LANG_ENGLISH} "older"
LangString olderOrUnknownVersionInstalled ${LANG_ENGLISH} "An $R4 version of ${PRODUCTNAME} is installed on this computer. Choose Upgrade to replace it with ${VERSION}. Your connections, sync jobs, checkpoints and settings are kept."
LangString silentDowngrades ${LANG_ENGLISH} "A newer ${PRODUCTNAME} is installed and going back to an older version cannot be done silently. Run this installer without /S to choose.$\n"
LangString unableToUninstall ${LANG_ENGLISH} "The old version could not be removed. Close ${PRODUCTNAME} and try again, or remove it from Windows Settings, Installed apps."
LangString uninstallApp ${LANG_ENGLISH} "Remove ${PRODUCTNAME}"
LangString uninstallBeforeInstalling ${LANG_ENGLISH} "Upgrade to ${VERSION} (recommended): replace the old program, keep your data"
LangString unknown ${LANG_ENGLISH} "unknown"
