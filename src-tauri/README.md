# Tauri desktop shell (experimental)

This directory is an optional Tauri 2 shell for the existing Git管理器 app.

The current Edge App launcher and `dist/` build are intentionally kept as the
stable fallback. The Tauri shell only replaces the desktop host:

- starts the existing `gitcore.exe` with `--serve --no-open`
- opens the existing React UI from the local core in a WebView2 window
- debug builds reuse `dist/data`, matching `dist/start.ps1`; installed builds
  use `%APPDATA%\GitAccountSwitcherV2`
- reuses an already running core on the same runtime port
- closes the shell when the core stops, and terminates a core it started when
  the window exits

The Windows title bar is kept for now. The app toolbar below it is the same
two-level layout used by the Edge App fallback; custom window controls would
require Tauri IPC access for the external localhost page.

To keep the portable profile when switching to an installed build, copy
`dist/data` (config, appearance, backups) to
`%APPDATA%\GitAccountSwitcherV2` before the first launch.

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
call "D:\Microsoft\Common7\Tools\VsDevCmd.bat" -arch=x64
$env:RUSTUP_TOOLCHAIN = 'stable-x86_64-pc-windows-msvc'
$env:CARGO_TARGET_DIR = 'D:\dev\cargo-target\gitmanager-tauri-msvc'
pnpm dlx @tauri-apps/cli@2.13.0 build
```

The installer is written to
`D:\dev\cargo-target\gitmanager-tauri-msvc\release\bundle\nsis\`.
The Tauri bundle includes `dist/gitcore.exe` and `dist/web` as resources. The
original `dist/start.ps1` launcher remains unchanged.

The optional signed release workflow is
`.github/workflows/release-windows.yml`. It stays disabled until SignPath is
configured. See [`docs/code-signing.md`](../docs/code-signing.md) for the
project setup and release flow.
