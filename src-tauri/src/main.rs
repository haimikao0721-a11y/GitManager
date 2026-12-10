#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs;
use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem},
    tray::TrayIconBuilder,
    Manager, RunEvent, WebviewUrl, WebviewWindowBuilder,
};
use tauri_plugin_autostart::ManagerExt as AutostartManagerExt;
use tauri_plugin_global_shortcut::{
    Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState,
};

struct CoreState(Mutex<Option<Child>>);

fn data_dir(app: &tauri::App) -> PathBuf {
    if let Some(path) = std::env::var_os("GIT_SWITCHER_V2_DATA") {
        return PathBuf::from(path);
    }

    // The portable build keeps its data next to the build output, matching
    // dist/start.ps1. The installed build uses the standard per-user directory.
    if cfg!(debug_assertions) {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
        return root.join("dist").join("data");
    }

    std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .or_else(|| {
            app.path()
                .app_data_dir()
                .ok()
                .and_then(|path| path.parent().map(Path::to_path_buf))
        })
        .unwrap_or_else(|| PathBuf::from("."))
        .join("GitAccountSwitcherV2")
}

fn core_paths(app: &tauri::App) -> Result<(PathBuf, PathBuf), Box<dyn std::error::Error>> {
    if cfg!(debug_assertions) {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
        Ok((
            root.join("dist").join("gitcore.exe"),
            root.join("dist").join("web"),
        ))
    } else {
        let resources = app.path().resource_dir()?;
        Ok((resources.join("gitcore.exe"), resources.join("web")))
    }
}

fn is_port_ready(port: u16) -> bool {
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    TcpStream::connect_timeout(&address, Duration::from_millis(250)).is_ok()
}

fn runtime_info(path: &Path) -> Option<(u16, String)> {
    let text = fs::read_to_string(path).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    let port = value
        .get("port")
        .and_then(|port| port.as_u64())
        .and_then(|port| u16::try_from(port).ok())?;
    let token = value
        .get("launchToken")
        .and_then(|token| token.as_str())
        .unwrap_or_default()
        .to_string();
    Some((port, token))
}

fn new_launch_token() -> String {
    static COUNTER: AtomicUsize = AtomicUsize::new(1);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    format!(
        "{:x}-{:x}-{:x}",
        nanos,
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    )
}

fn core_info(port: u16) -> Option<(String, String)> {
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_millis(500)).ok()?;
    stream
        .set_read_timeout(Some(Duration::from_millis(1000)))
        .ok()?;
    stream
        .set_write_timeout(Some(Duration::from_millis(1000)))
        .ok()?;
    write!(
        stream,
        "GET /api/version HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    )
    .ok()?;

    let mut response = String::new();
    stream.read_to_string(&mut response).ok()?;
    let body = response.split("\r\n\r\n").nth(1)?;
    let value: serde_json::Value = serde_json::from_str(body).ok()?;
    let version = value
        .get("version")
        .and_then(|version| version.as_str())?
        .to_string();
    let token = value
        .get("launchToken")
        .and_then(|token| token.as_str())
        .unwrap_or_default()
        .to_string();
    Some((version, token))
}

fn spawn_fullscreen_sync(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        let last = Arc::new(AtomicBool::new(false));
        loop {
            std::thread::sleep(Duration::from_millis(250));
            if app.get_webview_window("main").is_none() {
                break;
            }

            let app_for_task = app.clone();
            let last_for_task = Arc::clone(&last);
            let _ = app.run_on_main_thread(move || {
                let Some(window) = app_for_task.get_webview_window("main") else {
                    return;
                };
                let window_for_webview = window.clone();
                let last = Arc::clone(&last_for_task);
                let _ = window.with_webview(move |webview| {
                    let controller = webview.controller();
                    let Ok(core) = (unsafe { controller.CoreWebView2() }) else {
                        return;
                    };
                    let mut value = Default::default();
                    if unsafe { core.ContainsFullScreenElement(&mut value) }.is_ok() {
                        let fullscreen = value.as_bool();
                        if last.swap(fullscreen, Ordering::SeqCst) != fullscreen {
                            let _ = window_for_webview.set_fullscreen(fullscreen);
                        }
                    }
                });
            });
        }
    });
}

fn spawn_core_monitor(app: tauri::AppHandle, port: u16) {
    std::thread::spawn(move || {
        let mut failures = 0;
        loop {
            std::thread::sleep(Duration::from_millis(1000));
            if is_port_ready(port) {
                failures = 0;
                continue;
            }
            failures += 1;
            if failures >= 3 {
                // The core was stopped (for example by the in-app quit button),
                // so close the shell instead of leaving an empty window open.
                app.exit(0);
                break;
            }
        }
    });
}

fn start_core(app: &tauri::App) -> Result<(u16, Option<Child>), Box<dyn std::error::Error>> {
    let data = data_dir(app);
    fs::create_dir_all(&data)?;
    let runtime = data.join("runtime.json");

    let launch_token = new_launch_token();

    // Reuse an already running core only when its runtime handshake token
    // matches the token it advertises over HTTP. This prevents a stale
    // runtime.json from an older process being reused during an upgrade.
    if let Some((port, runtime_token)) = runtime_info(&runtime) {
        if !runtime_token.is_empty() {
            if let Some((version, remote_token)) = core_info(port) {
                if version == env!("CARGO_PKG_VERSION") && remote_token == runtime_token {
                    return Ok((port, None));
                }
            }
        }
    }

    let (core, web_root) = core_paths(app)?;
    if !core.exists() {
        return Err(format!("找不到核心程序：{}", core.display()).into());
    }
    if !web_root.exists() {
        return Err(format!("找不到界面目录：{}", web_root.display()).into());
    }

    let config = data.join("config.json");
    let mut command = Command::new(core);
    command
        .arg("--serve")
        .arg("--no-open")
        .arg("--web-root")
        .arg(&web_root)
        .arg("--port")
        .arg("17891")
        .arg("--config")
        .arg(&config)
        .env("GIT_SWITCHER_V2_DATA", &data)
        .env("GIT_SWITCHER_V2_LAUNCH_TOKEN", &launch_token);

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }

    let mut child = command.spawn()?;
    for _ in 0..150 {
        std::thread::sleep(Duration::from_millis(100));
        if let Some((port, runtime_token)) = runtime_info(&runtime) {
            if runtime_token == launch_token && is_port_ready(port) {
                if let Some((version, remote_token)) = core_info(port) {
                    if version == env!("CARGO_PKG_VERSION") && remote_token == launch_token {
                        return Ok((port, Some(child)));
                    }
                }
            }
        }
        if child.try_wait()?.is_some() {
            break;
        }
    }

    Err("本地核心启动超时。".into())
}

fn main() {
    let hotkey = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyG);
    let handler_hotkey = hotkey.clone();
    tauri::Builder::default()
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(move |app, shortcut, event| {
                    if shortcut == &handler_hotkey && event.state() == ShortcutState::Pressed {
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.unminimize();
                            let _ = window.set_focus();
                        }
                    }
                })
                .build(),
        )
        .setup(move |app| {
            let _ = app.global_shortcut().register(hotkey.clone());
            let (port, child) = start_core(app)?;
            app.manage(CoreState(Mutex::new(child)));
            let url = format!("http://127.0.0.1:{}/", port);
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url::Url::parse(&url)?))
                .title("Git管理器")
                .inner_size(1280.0, 820.0)
                .min_inner_size(960.0, 600.0)
                .build()?;
            let show = MenuItem::with_id(app, "show", "显示窗口 / Show", true, None::<&str>)?;
            let new_window =
                MenuItem::with_id(app, "new", "新窗口 / New Window", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出 / Quit", true, None::<&str>)?;
            let autostart_enabled = app.autolaunch().is_enabled().unwrap_or(false);
            let autostart = CheckMenuItem::with_id(
                app,
                "autostart",
                "开机自启 / Start with Windows",
                true,
                autostart_enabled,
                None::<&str>,
            )?;
            let menu = Menu::with_items(app, &[&show, &new_window, &autostart, &quit])?;
            let autostart_item = autostart.clone();
            let mut tray_builder = TrayIconBuilder::with_id("main")
                .menu(&menu)
                .show_menu_on_left_click(false);
            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            let tray = tray_builder
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.unminimize();
                            let _ = window.set_focus();
                        }
                    }
                    "new" => {
                        let Some(main) = app.get_webview_window("main") else {
                            return;
                        };
                        let Ok(url) = main.url() else {
                            return;
                        };
                        static WINDOW_COUNTER: AtomicUsize = AtomicUsize::new(1);
                        let label = format!(
                            "gitmanager-window-{}",
                            WINDOW_COUNTER.fetch_add(1, Ordering::Relaxed)
                        );
                        let _ = WebviewWindowBuilder::new(app, label, WebviewUrl::External(url))
                            .title("Git管理器")
                            .inner_size(1280.0, 820.0)
                            .min_inner_size(960.0, 600.0)
                            .build();
                    }
                    "autostart" => {
                        let next = !autostart_item.is_checked().unwrap_or(false);
                        let manager = app.autolaunch();
                        let result = if next {
                            manager.enable()
                        } else {
                            manager.disable()
                        };
                        if result.is_ok() {
                            let _ = autostart_item.set_checked(next);
                        }
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .build(app)?;
            app.manage(tray);
            spawn_core_monitor(app.handle().clone(), port);
            spawn_fullscreen_sync(app.handle().clone());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build Tauri application")
        .run(|app_handle, event| {
            if let RunEvent::Exit = event {
                if let Some(state) = app_handle.try_state::<CoreState>() {
                    if let Ok(mut guard) = state.0.lock() {
                        if let Some(mut child) = guard.take() {
                            let _ = child.kill();
                            let _ = child.wait();
                        }
                    }
                }
            }
        });
}
