// Auto-update.
//
// The shell asks an update feed (a latest.json, see docs/INSTALLER.md) whether a newer release exists,
// 15 s after start and then every 12 h. Every installer in the feed is signed with the release key;
// the updater checks that signature, and the version it was signed for, against the public key built
// into this app before running anything, so a feed can only offer genuine, newer OpenWITSML builds.
//
// Settings come from <data dir>/update.json, next to the daemon's own state:
//   { "mode": "ask" | "auto" | "off", "url": "https://.../latest.json" }
// "ask" (the default) shows a dialog, "auto" installs without asking (unattended rig PCs), "off" only
// checks when "Check for updates" is picked in the tray menu. Without "url" the feed built into the
// app is used. OPENWITSML_UPDATE_MODE and OPENWITSML_UPDATE_URL override the file.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::Value;
use tauri::{AppHandle, Manager, Url};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_updater::UpdaterExt;

const FIRST_CHECK: Duration = Duration::from_secs(15);
const EVERY: Duration = Duration::from_secs(12 * 60 * 60);

#[derive(Clone, Copy, PartialEq, Debug)]
enum Mode {
    Ask,
    Auto,
    Off,
}

struct Settings {
    mode: Mode,
    url: Option<Url>,
}

/// The daemon's data directory: OPENWITSML_DATA_DIR, else %APPDATA%\openwitsml.
fn data_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("OPENWITSML_DATA_DIR") {
        return PathBuf::from(dir);
    }
    PathBuf::from(std::env::var("APPDATA").unwrap_or_else(|_| ".".into())).join("openwitsml")
}

fn parse_mode(s: &str) -> Option<Mode> {
    match s {
        "ask" => Some(Mode::Ask),
        "auto" => Some(Mode::Auto),
        "off" => Some(Mode::Off),
        _ => None,
    }
}

impl Settings {
    fn load(app: &AppHandle) -> Settings {
        let mut s = Settings { mode: Mode::Ask, url: None };
        let file = data_dir().join("update.json");
        if let Ok(text) = fs::read_to_string(&file) {
            match serde_json::from_str::<Value>(&text) {
                Ok(v) => {
                    if let Some(m) = v["mode"].as_str().and_then(parse_mode) {
                        s.mode = m;
                    }
                    if let Some(u) = v["url"].as_str() {
                        match Url::parse(u) {
                            Ok(url) => s.url = Some(url),
                            Err(e) => note(app, &format!("{}: ignoring url {u:?}: {e}", file.display())),
                        }
                    }
                }
                Err(e) => note(app, &format!("{}: not valid JSON ({e}); using defaults", file.display())),
            }
        }
        if let Some(m) = std::env::var("OPENWITSML_UPDATE_MODE").ok().as_deref().and_then(parse_mode) {
            s.mode = m;
        }
        if let Some(url) = std::env::var("OPENWITSML_UPDATE_URL").ok().and_then(|u| Url::parse(&u).ok()) {
            s.url = Some(url);
        }
        s
    }
}

/// Appends a line to <app log dir>/shell.log.
pub fn note(app: &AppHandle, message: &str) {
    let Ok(dir) = app.path().app_log_dir() else { return };
    let _ = fs::create_dir_all(&dir);
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(dir.join("shell.log")) {
        let secs = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        let _ = writeln!(f, "{secs} {message}");
    }
}

/// Checks in the background: shortly after start, then every 12 h.
pub fn schedule(app: AppHandle) {
    thread::spawn(move || {
        thread::sleep(FIRST_CHECK);
        loop {
            check(&app, false);
            thread::sleep(EVERY);
        }
    });
}

/// One check. `manual` (from the tray menu) always asks and always reports the outcome.
pub fn check(app: &AppHandle, manual: bool) {
    let settings = Settings::load(app);
    if settings.mode == Mode::Off && !manual {
        return;
    }
    if let Err(e) = tauri::async_runtime::block_on(run(app, &settings, manual)) {
        note(app, &format!("update failed: {e}"));
        if manual {
            message(app, MessageDialogKind::Error, &format!("Could not check for updates.\n\n{e}"));
        }
    }
}

fn message(app: &AppHandle, kind: MessageDialogKind, text: &str) {
    app.dialog().message(text).title("OpenWITSML updates").kind(kind).blocking_show();
}

async fn run(app: &AppHandle, settings: &Settings, manual: bool) -> Result<(), String> {
    let mut builder = app.updater_builder();
    if let Some(url) = &settings.url {
        builder = builder.endpoints(vec![url.clone()]).map_err(|e| e.to_string())?;
    }
    // The installer replaces resources\node\node.exe, so the daemon this shell runs must stop first.
    let handle = app.clone();
    builder = builder.on_before_exit(move || {
        note(&handle, "stopping the daemon to install the update");
        crate::stop_daemon(&handle);
    });
    let updater = builder.build().map_err(|e| e.to_string())?;
    let Some(update) = updater.check().await.map_err(|e| e.to_string())? else {
        note(app, &format!("up to date ({})", app.package_info().version));
        if manual {
            message(app, MessageDialogKind::Info, &format!("OpenWITSML {} is the latest version.", app.package_info().version));
        }
        return Ok(());
    };
    note(app, &format!("update {} available (running {}, mode {:?})", update.version, update.current_version, settings.mode));

    let install = (settings.mode == Mode::Auto && !manual) || {
        let notes = update.body.clone().filter(|b| !b.trim().is_empty()).map(|b| format!("{b}\n\n")).unwrap_or_default();
        app.dialog()
            .message(format!(
                "OpenWITSML {} is available (you have {}).\n\n{notes}Installing restarts OpenWITSML. Sync jobs pause for about a minute and resume where they left off.",
                update.version, update.current_version
            ))
            .title("Update available")
            .kind(MessageDialogKind::Info)
            .buttons(MessageDialogButtons::OkCancelCustom("Install now".into(), "Later".into()))
            .blocking_show()
    };
    if !install {
        note(app, "update postponed");
        return Ok(());
    }
    note(app, &format!("downloading {}", update.version));
    update.download_and_install(|_, _| {}, || {}).await.map_err(|e| e.to_string())?;
    // On Windows the installer has taken over and this process has already exited.
    app.restart();
}
