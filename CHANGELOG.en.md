# Changelog (English)

[中文更新记录](CHANGELOG.md)

## 0.2.0 - 2026-12-16

**v0.2.0** deepens the **Agent × Git workflow loop** and upgrades **terminal & desktop ergonomics**, alongside key stability and visual polish fixes.

### New Features

- **Agent × Git Workflow Loop**
  - **AI Commit Message Generation**: Generate Conventional Commits messages directly from the workspace commit panel using staged/working diffs and the 5 most recent commit subjects, with multi-ACP selection, cancel support, and permission/timeout guards.
  - **AI-Assisted Conflict Resolution**: Added "AI Resolve" in the conflict comparison dialog with marker detection, inline preview banner, and one-click apply integrated with the existing undo and save-and-stage flow.
  - **Agent Task Git Checkpoints**: Captures a lightweight pre-task Git baseline (`HEAD` / branch / dirty files), computes files changed during the task, and renders clickable diff jumps across Scheduler, Agent Drawer, and Workspace Float (routing committed files straight to Commit Diff).

- **Customizable Keyboard Shortcuts**
  - Added a visual Keyboard Shortcuts editor in Settings with click-to-record, live conflict detection, per-action reset, and reset-all; syncs with global handlers, Command Palette badges, and `config.json` (`settings.shortcuts`) across hosts.

- **Terminal Command Blocks & SSH/TUI Passthrough**
  - Added OSC 133 / OSC 633 command block tracking in the terminal status bar with jump-to-line, copy command + output, and one-click **Ask Agent** diagnostics on non-zero exit codes.
  - Added foreground process-tree detection in `gitcore` to automatically enter **Passthrough Mode** for `ssh.exe`, `vim`, `nvim`, `wsl.exe`, `tmux`, etc., bypassing local interception, ConPTY repaint jitter, and resize deferral.
  - Added one-click **SSH Speedup & Keepalive** (`ssh.config.optimize`) plus optional **Connection Multiplexing (`ControlMaster`)** in Settings with automatic `~/.ssh/config` backup.

### Improvements & Fixes

- **Terminal Status Bar Redesign**: Harmonized with the terminal's own background and frosted translucency, compacted into a single readable row with always-visible `tok/s` speed, context usage bar, shell/branch/folder info, and a collapsible quick-commands popover.
- **Terminal Rendering & Reliability**: Added 64 KB chunked backpressure flow control for `term.write()`; buffered hidden-pane output and fixed initial mount fit-before-flush order; fixed fullscreen split duplicate-leaf race condition leaving the right pane blank, fullscreen floating chrome covering row 0, and opaque selection highlights hiding selected text.

## 0.1.5 - 2026-12-08

Compared to the previous release (`v0.1.1`), **v0.1.5** is a systematic upgrade across the unified Agent Center, ACP multi-agent orchestration, in-terminal agent sessions, Fusion orchestration, and workspace diff/worktree capabilities. Agent work in the terminal is no longer one-shot output: it becomes a persistent session that streams, supports follow-ups, can be switched, and can be cleared.

### New Features (vs. v0.1.1)

- **Unified Agent Center & ACP Orchestration**
  - The Extensions page can detect, install, log in to, and enable ACP CLIs such as Cursor / Grok / Codex / OpenCode / Claude, and load each ACP's models and config options.
  - The Agent workbench combines a task board, per-task model and thinking-level selection, usage/model statistics, history, and serial plan orchestration.
  - Added an MCP loopback bridge (`gitcore --mcp-bridge`) so a brain ACP can dispatch other ACPs; completed the `authenticate` handshake for Cursor / Codex.
  - Added a `Ctrl+J` in-place command float on the workspace commit graph to dispatch a task with the selected commit.

- **In-Terminal Agent Sessions (`@alias`)**
  - `@cursor` / `@opencode` at the start of a line is intercepted as an ACP task instead of being sent to the shell; normal commands are unaffected.
  - Task output, tool steps, permission requests, final status, duration, and token usage stream into the terminal, with Markdown-to-ANSI rendering (headings, lists, code blocks, emphasis).
  - The reasoning chain is collapsed by default and toggled with `/think`; after a task ends, the `@alias ›` prompt stays, so you can keep asking follow-up questions in the same multi-turn session.

- **Session Management (`/session`)**
  - `/session` lists recent sessions for the current repository (turns grouped by thread); `/session <number|ID>` switches to and continues one.
  - `/session <number> @alias` hands the current session context to another enabled ACP as text, enabling cross-ACP continuation.
  - `/session new` starts a new session; `/session clear` / `/session clear all` removes finished history while keeping running tasks.
  - Sessions are scoped to the current repository but shareable across enabled ACPs within it; Fusion runs appear as their own session entries, and brain/worker tasks no longer flood the normal session list.

- **Fusion Multi-Agent Orchestration (`/fusion`)**
  - Run `/fusion [lite|standard|heavy] <goal>` directly at the shell prompt or an agent prompt.
  - Automatically selects one brain and multiple workers, matching models and thinking levels; lite / standard / heavy map to 1 / 2 / 3 coordination rounds.
  - Applies each worker's model and thinking configuration through the JSON coordinator path; the terminal shows rounds, worker progress, and brain summaries live, and the next Fusion goal can follow immediately.

- **Workspace & Diff**
  - Added identity worktrees (isolated worktrees per Git identity), diff chunk staging/extraction, synchronized diff scrolling, and fullscreen diff.
  - The commit-graph command float, history, and details are now linked for a more complete workspace workflow.

### Optimizations (vs. v0.1.1)

- **Fullscreen and view switches no longer wipe agent output**: PTY resize is frozen during Agent/Fusion mode, so F11, Ctrl+Shift+F, page switches, and repository switches only change the local xterm viewport and no longer trigger a ConPTY redraw/clear.
- **Terminal pages stay mounted**: terminal tabs remain mounted across page and repository switches, background task and Fusion stream subscriptions stay alive, and returning to a repository restores its session and output.
- **Input stability**: focus-report escape sequences are filtered; Esc and similar keys no longer break `@` dispatch or global shortcuts; local line buffering prevents shell-level `/fusion` and `/session` from being missed.
- **Loading and rendering**: a cache-busting query parameter on the WebView2 startup URL avoids stale `index.html`; terminal output updates only the active task stream, with Markdown rendering and ANSI sanitization in one pipeline.
- **Persistence**: task history, Fusion history (up to 20 runs with compacted rounds/summaries), model cache, routing, and usage data persist locally and remain readable after restart.

### Fixes (vs. v0.1.1)

- Fixed broken copy/paste in the embedded terminal by routing through the native Win32 clipboard bridge.
- Fixed `@alias` dispatch and app shortcuts failing after the terminal gains focus.
- Fixed `/fusion` and `/session` at the shell prompt being executed by PowerShell.
- Fixed `/session` including other repositories, disabled ACPs, and Fusion-internal tasks.
- Fixed Fusion records staying "running" after an abnormal app exit; they are now marked interrupted on restart.
- Fixed active agent output disappearing after fullscreen or repository switches.

### Version & Packaging

- Version unified at **`v0.1.5`** (VERSION, package.json, Tauri, Cargo, core `--version`).
- Release archive: `GitCore-v0.1.5-win-x64.zip`, containing the native launcher `Git管理器.exe`, `gitcore.exe`, Web UI, and docs.

## 0.1.1 - 2026-12-03

Compared to `0.1.0-beta.3`, **v0.1.1** delivers major improvements across native startup & loading performance, real-time repository watching, one-click environment/account onboarding, and embedded terminal color schemes & font rendering stability.

### New Features (vs. v0.1.0-beta.3)

- **Environment Doctor, One-Click Install Commands & Account Quick Setup**:
  - Added backend `env.status` (including live registry `PATH` refresh so newly installed tools are detected without restarting `gitcore.exe`), `env.setupGit`, and `env.quickSetupAccount` RPCs to check `Git`, `winget`, `GitHub CLI (gh)`, `OpenSSH`, global Git identity, `credential.helper`, Windows credentials, and monospace terminal fonts.
  - Added the **Environment & One-Click Setup** dialog and a non-intrusive onboarding banner when Git or a configured GitHub account is missing: supports **HTTPS PAT verification + Windows Credential storage + global defaults**, **SSH Ed25519 key generation + `~/.ssh/config` setup + connection testing**, and one-click `credential.helper=manager` / `init.defaultBranch=main`.
  - Added curated one-click install/auth presets (`winget install Git.Git`, `winget install GitHub.cli`, `gh auth login`, `ssh -T git@github.com`) runnable directly inside the embedded terminal, plus global-environment terminal fallback even when zero repositories are open.
- **Real-Time Repository Watcher & SSE Auto-Refresh**:
  - Added an overlapped Win32 `ReadDirectoryChangesW` watcher (`RepoWatcher`) with 180ms burst debouncing and noise filtering (`.git/objects/`, `.git/*.lock`, `node_modules/`), exposed over an authenticated `GET /repo/events` Server-Sent Events stream.
  - File edits, commits, and branch switches update the workspace and commit history automatically in real time rather than waiting for window focus.
- **Terminal Color Schemes & Customizable ANSI Palette**:
  - Added built-in terminal color scheme presets and 6 customizable ANSI palette colors (Red/Green/Yellow/Blue/Magenta/Cyan) with live preview, plus `CLICOLOR=1` for CLI output.
- **Non-Destructive Terminal Display Refresh & Reset**:
  - Added **Refresh & Redraw** (recalibrates font metrics, refits split panes, and sends a ConPTY resize pulse) and **Reset Terminal State** (clears corrupted VT/alt-screen modes without terminating running CLI sessions) in the terminal toolbar.

### Performance & Architecture (vs. v0.1.0-beta.3)

- **Native Win32 Launcher (`Git管理器.exe`)**: Upgraded `launcher.cpp` and bundled `Git管理器.exe` in `dist/` and release packages, featuring `/api/version` loopback validation, 20ms readiness polling, and Edge-first `--app=` startup without `--user-data-dir` or PowerShell console flicker (`start.ps1` preserved as fallback).
- **Faster Backend & UI Loading**:
  - Added per-repo `std::shared_mutex` read concurrency, single-process `git status --porcelain=v2 --branch -z`, `repo.workspaceBundle` aggregation, in-memory static asset caching with `immutable` headers, UI route lazy loading with `manualChunks`, and inspector tree LRU caching.

### Fixes & Polish (vs. v0.1.0-beta.3)

- **Terminal Font Bounds & Spacing Calibration**: Restricted terminal font size to **`12px–24px`**, added **`Letter spacing` (`-2px–4px`)** fine-tuning, enforced ligature-free monospace rendering CSS, normalized custom font-family stacks, fixed hidden-mount `letter-spacing` inflation, and synced split-pane ConPTY resize behavior.
- **Visual & Launcher Fixes**: Fixed `@xterm/xterm@6` transparent theme background fallback, added overscan handling for background image positioning, added `F11` fullscreen toggle, and standardized the fallback launcher script name to `start.ps1`.

## 0.1.0-beta.3 - 2026-12-01

- Patch release adding query-parameter media type detection (`?format=webp`, `?fm=mp4`, etc.) and X/Twitter `/photo/<n>` & `/video/<n>` multi-media targeting.

## 0.1.0-beta.2 - 2026-12-01

- Fixed initial ConPTY size sync, enabled xterm `windowsPty` ConPTY handling, added X/Twitter & social video wallpaper embeds, independent background audio controls, and background scale/position sliders.

## 0.1.0-beta.1 - 2026-12-01

- First Beta introducing ConPTY + xterm.js embedded terminals, customizable terminal appearance, animated/video/web wallpapers, side-by-side diffs, and undoable conflict resolution.
