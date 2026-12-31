# Quality backlog

Status legend: `[x]` done, `[~]` partially done, `[ ]` open.

## P0

- [x] P0-01 Unified single-instance guard for native and web hosts.
- [x] P0-02 Shared client state: agent task history persists in the core, and
  terminal tabs/layout plus local UI preferences are mirrored through
  `app.state.get` / `app.state.set` into the shared SQLite index so every
  window/host using the same data directory shares them (localStorage remains a
  synchronous cache and first-run migration source).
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
- [x] P0-10 `auto` remains the default execution style; the first-run dialog
  explains it and lets the user keep Auto or switch to Collaborate.

## P1

- [~] P1-01 Default runtime no longer falls back to Direct2D; it launches the
  same React UI in Edge/Chrome. Direct2D remains available via `--d2d` until
  the legacy code is deleted.
- [x] P1-02 Generated RPC method contract (C++ whitelist + required/type
  validation, TS `RpcMethod`, parameter reference docs) and runtime validation.
- [x] P1-03 Removed the legacy `FollowUpTask` RPC path; follow-ups use
  `agent.task.start` with `parentId`/`threadId` and caller-built bounded context.
- [x] Store split into `terminalSlice`, `agentTaskSlice`, `repoSlice`, agent
  storage and repo storage/types; the main store keeps state declarations and
  `repoSlice` is fully typed (no `@ts-nocheck`).
- [x] Terminal search/tab/media bars, clipboard/file-drop handlers, Workspace
  branch/file components and the full agent runtime (commands, tasks, fusion and
  session runners in `lib/terminalAgentRuntime.ts`) extracted. TerminalPane is
  now ~599 lines. ESLint + Prettier tooling added and run by the build.
- [~] P1-06 Terminal tabs/layout restore across reloads; shells are recreated
  when the core process is gone. A true daemon for app-close persistence is open.
- [x] P1-07 Terminal search, links, keybindings, WSL/Git Bash profiles and
  configurable scrollback (shell integration and command blocks remain open).
- [x] P1-08 Task/steps retention caps plus a dynamic virtualized task drawer
  (`@tanstack/react-virtual`).
- [~] P1-09 Auto-continue is bounded and configurable via execution style; turn
  boundaries are still merged into one task output.
- [x] P1-10 Compacted digests keep the output tail and extract TODO/next-step
  signals.
- [~] P1-11 Add OS notifications for completed/failed/permission events; tray
  and background daemon remain open.
- [x] P1-12 Append-only agent audit log with permission and lifecycle events.
- [x] P1-13 Structured RPC error codes for HTTP, stdio and WebView2 transports.
- [x] P1-14 Log rotation.
- [x] P1-15 Architecture/protocol docs updated; contributing/testing guides added
  (`CONTRIBUTING.md`, `docs/TESTING.md`).
- [x] P1-16 Data directory remains visible in Settings and documented.
- [x] P1-17 Stop adding `D:\` to the default scan roots.
- [x] P1-18 i18n dictionaries split into `lib/i18n/zh-CN.ts` and `lib/i18n/en.ts`.
- [x] P1-19 Lighthouse accessibility/SEO/best-practices all 1.0 with no
  failures; includes opt-in screen-reader terminal mode (default off to keep
  CJK IME working), live regions, nav state, labels, contrast fixes and IME
  composition guards on Enter-to-submit handlers.
- [x] P1-20 Follow-ups use `session/load` when the ACP declares loadSession,
  with automatic `session/new` fallback; completed history survives restarts.
- [x] P1-21 Configurable scrollback, WebGL renderer and list virtualization.

## P2

- [x] P2-01 CI now runs tests and handles pull requests.
- [~] P2-02 Test coverage expanded: 377 mock ACP integration checks, core CTest
  unit suite and Vitest frontend unit tests (22 files / 135 tests). Frontend
  E2E and coverage thresholds remain open.
- [x] P2-03 CodeQL workflow added.
- [ ] P2-04 Enable signed releases (blocked on SignPath secrets; see
  `docs/RELEASE_BLOCKERS.md`).
- [ ] P2-05 Auto-update (blocked on signing keypair + HTTPS endpoint; see
  `docs/RELEASE_BLOCKERS.md`).
- [x] P2-06 Unhandled exceptions write `logs/crash.log` plus a
  `crash-*.dmp` minidump; Settings can export a redacted diagnostics bundle
  (`summary.json`, redacted config, runtime, logs and task status counts).
- [ ] P2-07 Commercial licensing/brand boundary (MIT code stays public).
- [ ] P2-08 Cross-platform plan.
- [x] P2-09 First-run onboarding dialog (data folder, terminal restore,
  execution styles).
- [x] Tauri and portable WebView2 trays expose show/new-window/autostart/quit;
  portable windows share the in-process core, broadcast agent events to every
  window and keep per-window close-to-tray state. Both register Ctrl+Alt+G.
- [x] P2-11 Document ACP data flow to providers.
- [x] P2-12 Document inherited API-key environment variables.
- [x] P2-13 Core advertises a per-launch handshake token and pid over
  `/api/version`; Tauri only reuses a core whose token matches runtime.json and
  an older core no longer deletes the newer runtime.json on shutdown.
- [ ] P2-14 Branding (deferred by the owner).
