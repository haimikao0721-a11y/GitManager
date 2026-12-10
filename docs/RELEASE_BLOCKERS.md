# Release blockers

These productization items are intentionally gated on external resources or
larger host work. They are not code-complete blockers for the portable build.

## Code signing (P2-04)

- `.github/workflows/release-windows.yml` is guarded by the repository variable
  `SIGNPATH_ENABLED=true`.
- Required secrets/variables: `SIGNPATH_API_TOKEN`,
  `SIGNPATH_ORGANIZATION_ID`, `SIGNPATH_PROJECT_SLUG`,
  `SIGNPATH_SIGNING_POLICY_SLUG`,
  `SIGNPATH_INNER_ARTIFACT_CONFIGURATION_SLUG`,
  `SIGNPATH_INSTALLER_ARTIFACT_CONFIGURATION_SLUG`.
- Until these are configured, portable builds are unsigned and Windows
  SmartScreen may warn.

## Auto-update (P2-05)

- Tauri updater requires a signing keypair, a public key in
  `src-tauri/tauri.conf.json`, and an HTTPS endpoint serving `latest.json`.
- Enabling it before code signing would ship updates that cannot be verified.
- No updater plugin/endpoint is configured in this repository yet.

## Tray / multi-window (P2-10)

- The Tauri installed build and the portable `GitNative.exe` WebView2 host both
  have a tray icon with Show/Quit; closing the portable window hides it to the
  tray.
- The Tauri tray and the portable WebView2 tray can open additional windows.
  Portable windows share the in-process core, use per-window WebView2 profiles,
  receive broadcast agent events, and keep per-window close-to-tray state.
- Both desktop hosts register the global hotkey Ctrl+Alt+G to show/focus the
  main window.
- Both hosts expose a tray toggle for Windows autostart
  (`HKCU\...\Run\GitManager` for the portable host).

## Platform scope (P2-08)

- The core is Windows-only (ConPTY, Win32 dialogs, Windows credential manager,
  WinHTTP/WinINet). Cross-platform is a separate migration project.
