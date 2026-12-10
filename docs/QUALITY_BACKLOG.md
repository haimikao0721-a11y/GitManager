# Quality backlog

Status legend: `[x]` done, `[~]` partially done, `[ ]` open.

## P0

- [x] P0-01 Unified single-instance guard for native and web hosts.
- [~] P0-02 Shared client state: agent task history now persists in the core;
  terminal layout and some local preferences still live in per-host storage.
- [x] P0-03 ACP follow-up snapshot now reads under the task mutex; workers are
  counted and joined during shutdown.
- [x] P0-04 ACP stream reads in 500 ms slices so cancel is responsive.
- [x] P0-05 Reject leading `-` / control characters in checkout, merge, branch
  and worktree arguments.
- [x] P0-06 Cap subprocess output at 32 MB and expose `truncated`.
- [x] P0-07 Retain the newest 30 config backups; rotate logs at 5 MB; cap
  retained tasks and serialized steps.
- [x] P0-08 Queue ACP tasks with a maximum of 4 concurrent runs and surface
  `queued` in the UI.
- [x] P0-09 Add a CSP to Tauri and tighten the document CSP.
- [~] P0-10 `auto` remains the default execution style; the UI explains its
  permission and auto-continue behavior. A first-run confirmation is still open.

## P1

- [~] P1-01 Default runtime no longer falls back to Direct2D; it launches the
  same React UI in Edge/Chrome. Direct2D remains available via `--d2d` until
  the legacy code is deleted.
- [x] P1-02 Generated RPC method contract (C++ whitelist + required/type
  validation, TS `RpcMethod`, parameter reference docs) and runtime validation.
- [ ] P1-03 Remove or unify the legacy core `FollowUpTask` path.
- [~] Terminal state/actions moved into `store/terminalSlice.ts` and agent
  storage helpers into `store/agentStorage.ts`; agent/repo action slices still
  live in `store/app.ts`.
- [~] Terminal search, tab bar and Workspace branch/file components extracted;
  TerminalPane internals and lint/format tooling remain open.
- [~] P1-06 Terminal tabs/layout restore across reloads; shells are recreated
  when the core process is gone. A true daemon for app-close persistence is open.
- [x] P1-07 Terminal search, links, keybindings, WSL/Git Bash profiles and
  configurable scrollback (shell integration and command blocks remain open).
- [~] P1-08 Task/steps retention caps are in place; task list UI virtualization
  remains open.
- [~] P1-09 Auto-continue is bounded and configurable via execution style; turn
  boundaries are still merged into one task output.
- [~] P1-10 Digest/recent turns now keep the tail of long output; explicit
  decision/TODO extraction remains open.
- [~] P1-11 Add OS notifications for completed/failed/permission events; tray
  and background daemon remain open.
- [x] P1-12 Append-only agent audit log with permission and lifecycle events.
- [x] P1-13 Structured RPC error codes for HTTP, stdio and WebView2 transports.
- [x] P1-14 Log rotation.
- [x] P1-15 Architecture/protocol docs updated; contributing/testing guide open.
- [x] P1-16 Data directory remains visible in Settings and documented.
- [x] P1-17 Stop adding `D:\` to the default scan roots.
- [x] P1-18 i18n dictionaries split into `lib/i18n/zh-CN.ts` and `lib/i18n/en.ts`.
- [x] P1-19 Lighthouse accessibility/SEO/best-practices all 1.0 with no
  failures; includes screen-reader terminal mode, live regions, nav state,
  labels and contrast fixes.
- [x] P1-20 Follow-ups use `session/load` when the ACP declares loadSession,
  with automatic `session/new` fallback; completed history survives restarts.
- [~] P1-21 Configurable scrollback; WebGL renderer and list virtualization open.

## P2

- [x] P2-01 CI now runs tests and handles pull requests.
- [~] P2-02 Mock ACP integration coverage added (180 checks); frontend/E2E and
  coverage gates remain open.
- [x] P2-03 CodeQL workflow added.
- [ ] P2-04 Enable signed releases (blocked on SignPath secrets; see
  `docs/RELEASE_BLOCKERS.md`).
- [ ] P2-05 Auto-update (blocked on signing keypair + HTTPS endpoint; see
  `docs/RELEASE_BLOCKERS.md`).
- [~] P2-06 Unhandled exceptions are appended to `logs/crash.log`; minidumps
  and a diagnostics bundle remain open.
- [ ] P2-07 Commercial licensing/brand boundary (MIT code stays public).
- [ ] P2-08 Cross-platform plan.
- [x] P2-09 First-run onboarding dialog (data folder, terminal restore,
  execution styles).
- [~] Tauri tray has show/new-window/quit; portable WebView2 tray has
  show/quit and close-to-tray. Both hosts register Ctrl+Alt+G. Native portable
  multi-window and autostart remain open.
- [x] P2-11 Document ACP data flow to providers.
- [x] P2-12 Document inherited API-key environment variables.
- [ ] P2-13 Installer/upgrade port handshake race.
- [ ] P2-14 Branding (deferred by the owner).
