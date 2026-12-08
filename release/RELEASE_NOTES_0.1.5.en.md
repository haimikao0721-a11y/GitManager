# Git Manager v0.1.5

Release date: 2026-12-08

Compared to the previous release `v0.1.1`, **v0.1.5** brings agent capabilities into the terminal and workspace for real: a **unified Agent Center, ACP multi-agent orchestration, persistent in-terminal agent sessions with follow-ups, Fusion orchestration, identity worktrees, and enhanced diffs**.

- Archive: `GitCore-v0.1.5-win-x64.zip`
- Version: `v0.1.5`

## What improved over the previous release

`v0.1.1` focused on startup, environment setup, real-time repository watching, and terminal appearance. `v0.1.5` extends agent orchestration from the workbench into the terminal and workspace, and makes agent sessions persistent:

- Previously, an in-terminal agent task was one-shot output. Now you get streamed output, tool steps, the reasoning chain, permission requests, and usage, and you can keep asking follow-ups when it finishes.
- Previously, fullscreen, page switches, or repository switches could wipe the output of a running task. Now Agent/Fusion sessions stay mounted and output keeps streaming.
- Previously, there was no way to manage historical agent sessions. Now `/session` lists, switches, hands off across ACPs, and `/session clear` cleans up.
- Previously, multi-agent work had to be dispatched one by one. Now `/fusion` automatically selects the brain/workers, models, and thinking levels and coordinates 1/2/3 rounds.

## New features

### Unified Agent Center & ACP orchestration

- The Extensions page detects, installs, logs in to, and enables ACP CLIs such as Cursor / Grok / Codex / OpenCode / Claude, and reads their models and config options.
- The Agent workbench combines a task board, per-task model/thinking selection, usage and model statistics, history, and serial plan orchestration.
- Added an MCP loopback bridge (`gitcore --mcp-bridge`) so a brain ACP can dispatch other ACPs; completed the `authenticate` handshake for Cursor / Codex.
- Added a `Ctrl+J` in-place command float on the workspace commit graph to dispatch with the selected commit.

### In-terminal agent sessions (`@alias`)

- `@cursor` / `@opencode` at the start of a line are intercepted as ACP tasks instead of being sent to the shell.
- Output, tool steps, permission requests, final status, duration, and token usage stream into the terminal.
- Markdown-to-ANSI rendering makes headings, lists, code blocks, and inline styles readable in the terminal.
- The reasoning chain is collapsed by default and toggled with `/think`.
- After a task ends, the `@alias ›` prompt remains, so you can keep asking follow-ups in a multi-turn session.

### Session management (`/session`)

- `/session` lists recent sessions for the current repository, grouping turns by thread.
- `/session <number|ID>` switches to and continues a session.
- `/session <number> @alias` hands the context to another enabled ACP as text for cross-ACP continuation.
- `/session new` starts a new session.
- `/session clear` removes finished history for the current repository; `/session clear all` removes it for all repositories. Running tasks are kept.
- Sessions are scoped by repository. Fusion runs appear as their own sessions; brain/worker tasks no longer flood the normal list.

### Fusion orchestration (`/fusion`)

- Run `/fusion [lite|standard|heavy] <goal>` directly at the shell prompt or an agent prompt.
- Automatically selects one brain and multiple workers and matches models and thinking levels.
- lite / standard / heavy map to 1 / 2 / 3 coordination rounds.
- Applies each worker's model and thinking configuration through the JSON coordinator path.
- The terminal shows rounds, worker progress, and brain summaries live; the next goal can follow immediately.

### Workspace & diff

- Identity worktrees: isolated worktrees per Git identity.
- Diff chunk staging/extraction, synchronized diff scrolling, and fullscreen diff.
- The commit-graph command float, history, and details are linked.

## Optimizations

- **No more clearing on fullscreen/switches**: PTY resize is frozen during Agent/Fusion mode, so F11, Ctrl+Shift+F, page switches, and repository switches no longer trigger a ConPTY redraw/clear.
- **Terminal stays mounted**: terminal tabs remain mounted across pages and repositories; background task and Fusion stream subscriptions stay alive.
- **Input stability**: focus-report escapes are filtered; Esc no longer breaks `@` dispatch or global shortcuts; local line buffering improves shell-level `/fusion` and `/session` detection.
- **Loading and rendering**: a cache-busting parameter on the WebView2 startup URL avoids stale pages; terminal output updates only the active task stream.
- **Persistence**: task history, Fusion history (up to 20 runs), model cache, routing, and usage data persist locally and remain available after restart.
- **Performance**: Fusion history compacts rounds and summaries automatically; the session list groups by thread to avoid slowdown from many task entries.

## Fixes

- Fixed broken copy/paste in the embedded terminal via the native Win32 clipboard bridge.
- Fixed `@alias` dispatch and shortcuts failing after the terminal gains focus.
- Fixed `/fusion` and `/session` at the shell prompt being executed by PowerShell.
- Fixed `/session` including other repositories, disabled ACPs, and Fusion-internal tasks.
- Fixed Fusion records staying "running" after an abnormal exit; they are now marked interrupted on restart.
- Fixed active agent output disappearing after fullscreen or repository switches.

## What is included

- Native launcher `Git管理器.exe`, core `gitcore.exe`, and WebView2 host `GitNative.exe`.
- Full Web UI, embedded terminal, Agent Center, Extensions page, Usage page, and workspace diff/worktree capabilities.
- Chinese and English README, CHANGELOG, and these release notes.
- Version available via `gitcore.exe --version` or the in-app About dialog.

## Install

1. Download and extract `GitCore-v0.1.5-win-x64.zip`.
2. Double-click `Git管理器.exe` in the extracted folder (recommended), or use `GitManager.cmd` / `start.ps1` as a fallback.
3. On first use, install/log in to the ACP CLIs on the Extensions page, and verify Git identity and credentials on the Environment page.

## Notes

- The app only listens on `127.0.0.1` and is not exposed to the network.
- `/fusion` needs at least two enabled ACPs (one brain + at least one worker).
- Cross-ACP session handoff passes textual context; it does not migrate native ACP sessions.
- The release archive does not include `dist/data` (local config, browser profile, and backups).
