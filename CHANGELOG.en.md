# Changelog (English)

[中文更新记录](CHANGELOG.md)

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
