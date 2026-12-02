#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs;
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::Mutex;
use std::time::Duration;

use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

struct CoreState(Mutex<Option<Child>>);

fn data_dir(app: &tauri::App) -> PathBuf {
    std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            app.path()
                .app_data_dir()
                .unwrap_or_else(|_| PathBuf::from("."))
        })
        .join("GitAccountSwitcherV2")
}

fn core_paths(app: &tauri::App) -> Result<(PathBuf, PathBuf), Box<dyn std::error::Error>> {
    if cfg!(debug_assertions) {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
        Ok((root.join("dist").join("gitcore.exe"), root.join("dist").join("web")))
    } else {
        let resources = app.path().resource_dir()?;
        Ok((resources.join("gitcore.exe"), resources.join("web")))
    }
}

fn is_port_ready(port: u16) -> bool {
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    TcpStream::connect_timeout(&address, Duration::from_millis(250)).is_ok()
}

fn runtime_port(path: &Path) -> Option<u16> {
    let text = fs::read_to_string(path).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    value
        .get("port")
        .and_then(|port| port.as_u64())
        .and_then(|port| u16::try_from(port).ok())
}

fn start_core(app: &tauri::App) -> Result<(u16, Option<Child>), Box<dyn std::error::Error>> {
    let data = data_dir(app);
    fs::create_dir_all(&data)?;
    let runtime = data.join("runtime.json");

    // Reuse an already running core (for example the existing Edge launcher).
    if let Some(port) = runtime_port(&runtime) {
        if is_port_ready(port) {
            return Ok((port, None));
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
        .env("GIT_SWITCHER_V2_DATA", &data);

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }

    let mut child = command.spawn()?;
    for _ in 0..150 {
        std::thread::sleep(Duration::from_millis(100));
        if let Some(port) = runtime_port(&runtime) {
            if is_port_ready(port) {
                return Ok((port, Some(child)));
            }
        }
        if child.try_wait()?.is_some() {
            break;
        }
    }

    Err("本地核心启动超时。".into())
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let (port, child) = start_core(app)?;
            app.manage(CoreState(Mutex::new(child)));
            let url = format!("http://127.0.0.1:{}/", port);
            WebviewWindowBuilder::new(
                app,
                "main",
                WebviewUrl::External(url::Url::parse(&url)?),
            )
            .title("Git管理器")
            .inner_size(1280.0, 820.0)
            .min_inner_size(960.0, 600.0)
            .build()?;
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
