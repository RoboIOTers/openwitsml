// OpenWITSML desktop shell.
//
// The daemon owns every store connection and sync job; this shell only gives it a native window.
// On start it looks for a daemon already answering on 127.0.0.1:7391 (the Windows service, or
// `pnpm dev:daemon`) and uses it. If none is running it starts the bundled one (resources/node +
// resources/daemon) and keeps it alive while the shell runs: closing the window hides it to the tray
// so sync keeps going, and "Quit" in the tray menu stops the daemon cleanly.
//
// "Start with Windows" (tray menu) registers the shell to run at sign-in with `--hidden`: the daemon
// comes up in the tray without a window, so sync runs on a PC where nobody may install a service.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod update;

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use tauri::menu::{CheckMenuItem, Menu, MenuItem};
use tauri::tray::{MouseButton, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, RunEvent, Url, WindowEvent};
use tauri_plugin_autostart::ManagerExt;

/// The daemon's log is rotated once it passes this size; one older copy is kept.
const LOG_ROTATE_BYTES: u64 = 10 * 1024 * 1024;

struct Shell {
    port: u16,
    /// The daemon this shell started; None when it found one already running (or none started yet).
    daemon: Mutex<Option<Child>>,
}

fn port() -> u16 {
    std::env::var("OPENWITSML_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(7391)
}

/// True when an OpenWITSML daemon answers GET /health on the port.
fn daemon_up(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(400)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    if stream.write_all(b"GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n").is_err() {
        return false;
    }
    let mut reply = String::new();
    let _ = stream.read_to_string(&mut reply);
    reply.contains("openwitsml-daemon")
}

fn log_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_log_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| format!("could not create {}: {e}", dir.display()))?;
    Ok(dir.join("daemon.log"))
}

/// Opens the daemon log for appending, moving it aside as daemon.log.1 once it is big.
fn open_log(path: &PathBuf) -> Result<File, String> {
    if let Ok(meta) = fs::metadata(path) {
        if meta.len() > LOG_ROTATE_BYTES {
            let old = path.with_extension("log.1");
            let _ = fs::remove_file(&old);
            let _ = fs::rename(path, &old);
        }
    }
    OpenOptions::new().create(true).append(true).open(path).map_err(|e| format!("could not open {}: {e}", path.display()))
}

/// Drops the `\\?\` prefix Tauri's resource path carries on Windows: Node cannot run a script from it.
fn plain(path: PathBuf) -> PathBuf {
    let s = path.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        path
    }
}

/// Starts resources/node/node.exe resources/daemon/daemon.mjs with no console window. The daemon
/// stops itself when its stdin closes, i.e. when this shell quits or crashes.
fn spawn_daemon(app: &AppHandle, port: u16) -> Result<Child, String> {
    let res = plain(app.path().resource_dir().map_err(|e| e.to_string())?).join("resources");
    let node = res.join("node").join(if cfg!(windows) { "node.exe" } else { "node" });
    let script = res.join("daemon").join("daemon.mjs");
    if !node.exists() || !script.exists() {
        return Err(format!("The bundled daemon is missing under {}.\nReinstall OpenWITSML.", res.display()));
    }
    let path = log_path(app)?;
    let log = open_log(&path)?;
    let mut cmd = Command::new(&node);
    cmd.arg(&script)
        .current_dir(res.join("daemon"))
        .env("OPENWITSML_PORT", port.to_string())
        .env("OPENWITSML_UI_DIR", res.join("ui"))
        .env("OPENWITSML_EXIT_WITH_STDIN", "1")
        // A leak must fail fast and be restarted, not grow until the rig PC swaps. 768 MB is several
        // times the biggest reply the daemon accepts; an installed NODE_OPTIONS wins.
        .env("NODE_OPTIONS", std::env::var_os("NODE_OPTIONS").unwrap_or_else(|| "--max-old-space-size=768".into()))
        .stdin(Stdio::piped())
        .stdout(log.try_clone().map_err(|e| e.to_string())?)
        .stderr(log);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd.spawn().map_err(|e| format!("Could not start {}: {e}", node.display()))
}

/// Closes the daemon's stdin so it shuts down cleanly, then kills it if it has not exited in 10 s.
pub fn stop_daemon(app: &AppHandle) {
    let Some(mut child) = app.state::<Shell>().daemon.lock().unwrap().take() else {
        return;
    };
    drop(child.stdin.take());
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if let Ok(Some(_)) = child.try_wait() {
            return;
        }
        thread::sleep(Duration::from_millis(100));
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// Shows the message on the splash page (and the window, if it was hidden).
fn fail(app: &AppHandle, message: &str) {
    // The splash page may still be loading when start-up fails fast.
    thread::sleep(Duration::from_millis(600));
    show_main(app);
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.eval(&format!("window.showError({:?})", message));
    }
}

/// Finds or starts the daemon, then points the window at its screen.
fn connect(app: AppHandle) {
    let port = app.state::<Shell>().port;
    if !daemon_up(port) {
        match spawn_daemon(&app, port) {
            Ok(child) => *app.state::<Shell>().daemon.lock().unwrap() = Some(child),
            Err(e) => return fail(&app, &e),
        }
        let log = log_path(&app).map(|p| p.display().to_string()).unwrap_or_default();
        let deadline = Instant::now() + Duration::from_secs(45);
        while !daemon_up(port) {
            let exited = {
                let shell = app.state::<Shell>();
                let mut daemon = shell.daemon.lock().unwrap();
                match daemon.as_mut().map(|c| c.try_wait()) {
                    Some(Ok(Some(status))) => {
                        daemon.take();
                        Some(status)
                    }
                    _ => None,
                }
            };
            if let Some(status) = exited {
                return fail(&app, &format!("The daemon stopped ({status}).\nIs another program using port {port}?\nDetails: {log}"));
            }
            if Instant::now() > deadline {
                return fail(&app, &format!("The daemon did not answer on port {port} within 45 s.\nDetails: {log}"));
            }
            thread::sleep(Duration::from_millis(250));
        }
    }
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.navigate(Url::parse(&format!("http://127.0.0.1:{port}/")).expect("valid url"));
    }
}

fn main() {
    // Started with --hidden (from the sign-in autostart entry): no window until the tray asks.
    let hidden = std::env::args().any(|a| a == "--hidden");
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_autostart::Builder::new().arg("--hidden").build())
        .manage(Shell { port: port(), daemon: Mutex::new(None) })
        .setup(move |app| {
            let autostart_on = app.autolaunch().is_enabled().unwrap_or(false);
            let open = MenuItem::with_id(app, "open", "Open OpenWITSML", true, None::<&str>)?;
            let autostart = CheckMenuItem::with_id(app, "autostart", "Start with Windows (in the tray)", true, autostart_on, None::<&str>)?;
            let updates = MenuItem::with_id(app, "updates", "Check for updates", true, None::<&str>)?;
            let help = MenuItem::with_id(app, "help", "Help and About", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit (stops syncing)", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &autostart, &updates, &help, &quit])?;
            let autostart_item = autostart.clone();
            TrayIconBuilder::with_id("main")
                .icon(app.default_window_icon().expect("bundled icon").clone())
                .tooltip("OpenWITSML")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "open" => show_main(app),
                    "autostart" => {
                        let al = app.autolaunch();
                        let on = al.is_enabled().unwrap_or(false);
                        let result = if on { al.disable() } else { al.enable() };
                        match result {
                            Ok(()) => {
                                let _ = autostart_item.set_checked(!on);
                                update::note(app, if on { "autostart off" } else { "autostart on" });
                            }
                            Err(e) => {
                                let _ = autostart_item.set_checked(on);
                                update::note(app, &format!("autostart change failed: {e}"));
                            }
                        }
                    }
                    "updates" => {
                        let app = app.clone();
                        thread::spawn(move || update::check(&app, true));
                    }
                    "help" => {
                        // The screen opens its Help tab on `#help` (user guide, About, terms of use).
                        show_main(app);
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.eval("location.hash = '#help'");
                        }
                    }
                    "quit" => {
                        stop_daemon(app);
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, .. } = event {
                        show_main(tray.app_handle());
                    }
                })
                .build(app)?;
            if !hidden {
                show_main(app.handle());
            }
            let handle = app.handle().clone();
            thread::spawn(move || connect(handle));
            // Independent of the daemon, so a broken install can still update itself.
            update::schedule(app.handle().clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            // While this shell runs the daemon, closing the window keeps sync running in the tray.
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.state::<Shell>().daemon.lock().unwrap().is_some() {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building the OpenWITSML shell")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                stop_daemon(app);
            }
        });
}
