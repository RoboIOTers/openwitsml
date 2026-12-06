// Window host for the two OpenWITSML lab programs (Practice Store, Rig Simulator).
//
// Both programs are a small Node server with a web screen (apps/lab/src). This host is the same for
// both: it starts resources/node/node.exe resources/app/server.mjs on a free local port with a random
// token, waits for it, and shows its screen in a native window. Closing the window ends the program:
// the server notices its stdin closing and stops what it started.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::hash_map::RandomState;
use std::fs::{self, OpenOptions};
use std::hash::{BuildHasher, Hasher};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager, RunEvent, Url};

struct Host {
    server: Mutex<Option<Child>>,
}

/// A port nobody is using right now, picked by Windows.
fn free_port() -> Result<u16, String> {
    let l = TcpListener::bind(("127.0.0.1", 0)).map_err(|e| format!("no free local port: {e}"))?;
    Ok(l.local_addr().map_err(|e| e.to_string())?.port())
}

/// 128 random bits as hex. RandomState is seeded from the operating system's random source.
fn token() -> String {
    let word = || RandomState::new().build_hasher().finish();
    format!("{:016x}{:016x}", word(), word())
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

fn log_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_log_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| format!("could not create {}: {e}", dir.display()))?;
    let path = dir.join("server.log");
    // Start each run with a fresh log once the old one is large.
    if fs::metadata(&path).map(|m| m.len() > 2 * 1024 * 1024).unwrap_or(false) {
        let _ = fs::rename(&path, dir.join("server.log.1"));
    }
    Ok(path)
}

fn spawn_server(app: &AppHandle, port: u16, token: &str) -> Result<Child, String> {
    let res = plain(app.path().resource_dir().map_err(|e| e.to_string())?).join("resources");
    let node = res.join("node").join(if cfg!(windows) { "node.exe" } else { "node" });
    let script = res.join("app").join("server.mjs");
    if !node.exists() || !script.exists() {
        return Err(format!("Files of this program are missing under {}.\nInstall it again.", res.display()));
    }
    let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let log = OpenOptions::new().create(true).append(true).open(log_path(app)?).map_err(|e| e.to_string())?;
    let mut cmd = Command::new(&node);
    cmd.arg(&script)
        .current_dir(res.join("app"))
        .env("LAB_PORT", port.to_string())
        .env("LAB_TOKEN", token)
        .env("LAB_DATA_DIR", data)
        .env("LAB_EXIT_WITH_STDIN", "1")
        .stdin(Stdio::piped())
        .stdout(log.try_clone().map_err(|e| e.to_string())?)
        .stderr(log);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd.spawn().map_err(|e| format!("could not start {}: {e}", node.display()))
}

fn listening(port: u16) -> bool {
    TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], port)), Duration::from_millis(300)).is_ok()
}

/// Shows the message on the splash page.
fn fail(app: &AppHandle, message: &str) {
    thread::sleep(Duration::from_millis(600));
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.eval(&format!("window.showError({:?})", message));
    }
}

fn connect(app: AppHandle) {
    let started = free_port().and_then(|port| {
        let token = token();
        spawn_server(&app, port, &token).map(|child| (port, token, child))
    });
    let (port, token, child) = match started {
        Ok(v) => v,
        Err(e) => return fail(&app, &e),
    };
    *app.state::<Host>().server.lock().unwrap() = Some(child);
    let log = log_path(&app).map(|p| p.display().to_string()).unwrap_or_default();
    let deadline = Instant::now() + Duration::from_secs(30);
    while !listening(port) {
        let exited = {
            let host = app.state::<Host>();
            let mut server = host.server.lock().unwrap();
            match server.as_mut().map(|c| c.try_wait()) {
                Some(Ok(Some(status))) => {
                    server.take();
                    Some(status)
                }
                _ => None,
            }
        };
        if let Some(status) = exited {
            return fail(&app, &format!("The program's background part stopped ({status}).\nDetails: {log}"));
        }
        if Instant::now() > deadline {
            return fail(&app, &format!("The program's background part did not start within 30 s.\nDetails: {log}"));
        }
        thread::sleep(Duration::from_millis(150));
    }
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.navigate(Url::parse(&format!("http://127.0.0.1:{port}/?t={token}")).expect("valid url"));
    }
}

fn stop_server(app: &AppHandle) {
    let Some(mut child) = app.state::<Host>().server.lock().unwrap().take() else {
        return;
    };
    // Closing stdin asks the server to stop what it started and leave.
    drop(child.stdin.take());
    let deadline = Instant::now() + Duration::from_secs(6);
    while Instant::now() < deadline {
        if let Ok(Some(_)) = child.try_wait() {
            return;
        }
        thread::sleep(Duration::from_millis(100));
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn main() {
    tauri::Builder::default()
        .manage(Host { server: Mutex::new(None) })
        .setup(|app| {
            let handle = app.handle().clone();
            thread::spawn(move || connect(handle));
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building the OpenWITSML lab host")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                stop_server(app);
            }
        });
}
