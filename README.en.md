[中文](README.md) | [English](README.en.md)

# Git Manager

> A Windows multi-repository Git workbench with account switching, commits and diffs, branch graphs, embedded terminals, and customizable appearance.

Current version: **v0.1.5** · Windows 10/11 x64 · MIT License

Git Manager is a local-first Windows desktop Git tool. It brings multiple Git accounts, repository scanning, a commit workbench, branch history, diff/conflict resolution, and embedded terminals into one window. It is built for developers who frequently switch between repositories and identities.

The app combines a C++ local core with a React/TypeScript UI. The core listens only on `127.0.0.1` and does not require a cloud service.

## What's New in v0.1.5 (vs. v0.1.0-beta.3)

- **Environment Doctor & One-Click Setup Wizard**: Detects local `Git`, `winget`, `GitHub CLI (gh)`, `OpenSSH`, global Git config, Windows credentials, and monospace terminal fonts; provides one-click terminal install presets (`Git.Git`, `GitHub.cli`, `gh auth login`, `ssh -T`) plus guided HTTPS (PAT) & SSH (Ed25519) onboarding.
- **Real-Time Repository Watcher & SSE Push**: Background `ReadDirectoryChangesW` monitoring paired with an authenticated `/repo/events` SSE stream refreshes workspace changes, commits, and branch switches automatically.
- **Native Win32 Launcher & Faster Loading**: Replaced PowerShell startup overhead with native `Git管理器.exe` (`/api/version` probe, 20ms polling, Edge-first `--app=` launch), concurrent per-repo Git reads, `repo.workspaceBundle`, and lazy-loaded UI chunks.
- **Terminal Color Schemes & Font Rendering Stability**: Added preset terminal color schemes and 6 customizable ANSI syntax colors, bounded font sizes to **`12–24px`**, added **`Letter spacing` (`-2–4px`)** and ligature-free CSS, and added non-destructive **Refresh & Redraw** / **Reset State** actions.

See [Changelog (English)](CHANGELOG.en.md) or [更新记录 (中文)](CHANGELOG.md) for full details.

## Key Features

### Accounts and Repositories

- Manage multiple Git accounts over HTTPS and SSH.
- Switch the global default account, or override the commit identity and protocol for the current repository from the workspace header.
- Scan and group repositories by drive, with sidebar search, collapse, and filtering.
- Multi-repository workspace tabs with cached state snapshots and quick switching.

### Workbench and History

- Unified commit composer, grouped changes, branches, stashes, and a colored commit graph.
- Resizable right inspector for commit details, file changes, and the repository tree.
- Changes grouped by conflicted, unstaged, and staged.
- File-level and hunk-level stage/unstage.
- Commit, index, and working-tree diff views.

### Diff and Conflicts

- Automatic, stacked, and side-by-side diff layouts.
- Merge and cherry-pick conflict resolution with Ours, Theirs, both, and undo of the previous resolution.
- Clear red/green diff rows across Dark, Light, and Sepia themes.
- Serialized Git execution with `index.lock` diagnostics and stale-lock recovery.

### Embedded Terminals

- Independent terminal tabs per repository, 4 by default and configurable from 1 to 8; also supports a Global Env terminal when no repository is open.
- Built on ConPTY + xterm.js for `git`, `opencode`, `claude`, and other interactive TUI/CLI tools, with non-destructive Refresh & Redraw / Reset State toolbar actions.
- Automatic shell selection: PowerShell 7 → Windows PowerShell → cmd.
- Global terminal appearance: font family, 12–24px size, line height, letter spacing (-2–4px), preset color schemes, ANSI palette, and text/background/cursor/selection colors.
- Independent terminal background opacity, separate from global panel opacity and glass blur.
- Terminal process trees are cleaned up through Job Objects.

### Appearance and Dynamic Backgrounds

- Dark, Light, and Sepia base themes, plus saved theme/appearance combinations.
- Custom accent colors, palettes, panel opacity, and glass blur.
- Backgrounds can be images, animated GIF/WebP, or local MP4/WebM/OGV short videos.
- Remote video/GIF URLs, automatic X/Twitter post media resolution, and embeddable web wallpapers are supported.
- Background fit, scale (50–200%), horizontal/vertical position, opacity, blur, and overlay are adjustable.
- Video backgrounds have independent mute and volume controls; the preview is always muted to avoid double audio.

Supported links:

- Images/GIF: `.png`, `.jpg`, `.jpeg`, `.webp`, `.avif`, `.gif`, `.bmp`, `.svg`
- Video: `.mp4`, `.m4v`, `.webm`, `.ogv`, `.ogg`
- X/Twitter: post URLs containing `/status/<id>`; media is resolved automatically
- Social/video pages: Instagram posts/Reels, TikTok videos, YouTube, Vimeo, and Bilibili are converted to embedded players
- Web wallpaper: any other http(s) URL, loaded in an iframe; the site must allow embedding

### Local-first and Security

- The core listens only on `127.0.0.1` and uses a random local token.
- RPC validates Origin/Host, and terminal shells are restricted by a whitelist.
- Configuration and repository data stay local; release packages do not include user `data`.
- Git credentials, SSH keys, and proxy settings are managed in Settings.

## Download and Launch

1. Download and extract `GitCore-v0.1.5-win-x64.zip`.
2. Double-click the native launcher **`Git管理器.exe`** in the extracted folder (or use the fallback `GitManager.cmd` / `start.ps1`).
3. The launcher starts the local core and opens a standalone Edge `Git管理器` window.

For local builds, the desktop shortcut `Git管理器` targets `dist\Git管理器.exe` directly (falling back to `dist\start.ps1`). If the shortcut is missing, run `tools\pipeline\create_shortcut.ps1` to recreate it.

On first launch:

1. If Git or an account is not configured yet, open the **Quick Setup Wizard** from the banner or Accounts page to install tools and sign in.
2. Add your code roots in Settings → Scan Roots.
3. Scan repositories, or add one manually from the Repositories page.
4. Add a Git account on the Accounts page and make it the default.

## Shortcuts

| Shortcut | Action |
| --- | --- |
| `Ctrl+K` | Open the command palette |
| ``Ctrl+` `` | Open the terminal for the current repository |
| `Ctrl+B` | Toggle the left sidebar |
| `Ctrl+Shift+B` | Toggle the right inspector |
| `Alt+[` / `Alt+]` | Switch to the previous/next repository tab |
| `Ctrl+PageUp` / `Ctrl+PageDown` | Alternate repository tab switching |
| `Ctrl+1` – `Ctrl+6` | Repositories / Workspace / Accounts / Appearance / Settings / Terminal |
| `Ctrl+Enter` | Commit staged changes |
| `Ctrl+S` | Save and stage in the conflict dialog |
| `F11` | Enter / exit fullscreen |

Shortcuts are fixed in this beta. Custom shortcut bindings are planned for a later release.

## Tech Stack

- **Core**: C++17, Windows ConPTY, local HTTP server, WinHTTP, Job Objects.
- **UI**: React 18, TypeScript, Vite, Tailwind CSS, xterm.js.
- **Bridge**: local HTTP RPC with a random token; the UI opens in Edge app mode.
- **Build**: CMake + Ninja + MinGW-w64 g++, pnpm for the frontend.

## Build from Source

### Requirements

- Windows 10/11 x64
- CMake 3.20+
- Ninja
- MinGW-w64 g++ with C++17 support
- Node.js 20+ and pnpm
- Python 3.10+
- Git

### Full build and tests

```powershell
pnpm --dir app install
python tools/pipeline/build.py
```

The portable build is written to `dist\`; launch it with `dist\start.ps1`.

### Build components separately

```powershell
cmake -S core -B core/build -G Ninja -DCMAKE_BUILD_TYPE=Release -DCMAKE_CXX_COMPILER=g++
cmake --build core/build --parallel

pnpm --dir app install
pnpm --dir app typecheck
pnpm --dir app build
```

### Package a release ZIP

```powershell
python tools/pipeline/build.py --skip-install --package
```

The archive is written to `release\GitCore-v<version>-win-x64.zip` and excludes `dist\data`.

### Windows installer and code signing (optional)

The Tauri NSIS installer is built by the unsigned workflow. The SignPath signed
release workflow is included but disabled by default. See
[`docs/code-signing.md`](docs/code-signing.md) for setup and release steps.

## Project Layout

```text
core/                 C++ core: configuration, Git, terminals, HTTP RPC
app/                  React/TypeScript frontend
  src/renderer/       Pages, components, styles, and UI logic
tools/pipeline/       Build and core integration tests
docs/                 Architecture and protocol docs
dist/                 Local build output (ignored by Git)
release/              Release ZIPs (ignored by Git)
```

More documentation:

- [Architecture](docs/ARCHITECTURE.md)
- [Local protocol](docs/PROTOCOL.md)
- [Changelog (English)](CHANGELOG.en.md)
- [更新记录 (中文)](CHANGELOG.md)

## Data Location

Configuration and runtime data are stored by default in:

```text
%APPDATA%\GitAccountSwitcherV2\
```

Background media lives in its `appearance\` directory. If that location is not writable, the app falls back to the local app data directory, `data\` next to the executable, or the user home directory.

## Beta Notes

- This is `0.1.5`. Verify commit and conflict workflows on important repositories first.
- Dynamic web wallpapers require the target site to allow iframe embedding.
- Video playback depends on browser codec support; MP4 (H.264) or WebM are recommended.
- Windows only for now. Custom shortcuts, stability, and large-repository performance will continue to improve.

## Feedback and Contributions

- Include your Windows version, `VERSION`, reproduction steps, and relevant logs in issues.
- Create feature branches from `main` and run the full build and integration tests before merging.
- Pull requests are welcome; please follow the existing code style and module boundaries.

## License

[MIT](LICENSE)
