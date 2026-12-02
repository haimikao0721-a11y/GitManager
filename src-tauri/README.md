# Tauri desktop shell (experimental)

This directory is an optional Tauri 2 shell for the existing Git管理器 app.

The current Edge App launcher and `dist/` build are intentionally kept as the
stable fallback. The Tauri shell only replaces the desktop host:

- starts the existing `gitcore.exe` with `--serve --no-open`
- opens the existing React UI from the local core in a WebView2 window
- reuses the existing `%APPDATA%\GitAccountSwitcherV2` data
- terminates the core process it started when the window exits

## Prerequisites

- Visual Studio Build Tools with the **Desktop development with C++** workload
- Rust MSVC toolchain:
  `rustup toolchain install stable-x86_64-pc-windows-msvc`
- WebView2 Runtime (included with Windows 10/11)

This machine installs the VS Build Tools to:

`D:\Microsoft`

## Debug run

Build the existing core and UI first:

```powershell
python tools/pipeline/build.py --skip-install --skip-tests
```

Run the Tauri shell from a Visual Studio developer command prompt:

```powershell
call "D:\Microsoft\Common7\Tools\VsDevCmd.bat" -arch=x64
$env:RUSTUP_TOOLCHAIN = 'stable-x86_64-pc-windows-msvc'
cargo run --manifest-path src-tauri/Cargo.toml
```

## Release bundle

```powershell
pnpm dlx @tauri-apps/cli@2.13.0 build --config src-tauri/tauri.conf.json
```

The Tauri bundle includes `dist/gitcore.exe` and `dist/web` as resources. The
original `dist/启动.ps1` launcher remains unchanged.
