[中文](README.md) | [English](README.en.md)

# Git管理器

> Windows 上的多仓库 Git 工作台：账号切换、提交与 Diff、分支图谱、内嵌终端和可定制外观。

当前版本：**v0.1.1** · Windows 10/11 x64 · MIT License

Git管理器是一个本地优先的 Windows 桌面 Git 工具。它把多个 Git 账号、仓库扫描、提交工作台、分支历史、Diff/冲突处理和内嵌终端集中到一个窗口中，适合需要频繁在多个仓库和身份之间切换的开发者。

项目由 C++ 本地核心和 React/TypeScript 界面组成，默认只监听 `127.0.0.1`，不依赖云端服务。

## v0.1.1 更新亮点（对比 v0.1.0-beta.3）

- **环境体检与一键配置向导**：新增本机 `Git` / `winget` / `GitHub CLI (gh)` / `OpenSSH` / 字体状态检测，支持终端一键运行安装指令，并提供 HTTPS (PAT) 与 SSH (Ed25519) 新手一键登录配置与全局 Git 默认项设置。
- **实时文件监听与 SSE 自动推送**：后端通过 `ReadDirectoryChangesW` + `/repo/events` SSE 实时监听工作区修改、提交与分支切换并自动防抖刷新，不再依赖手动或切回窗口刷新。
- **原生启动器与加载加速**：新增原生 `Git管理器.exe`（Edge `--app=` 免 PowerShell 秒级启动）、`std::shared_mutex` 并发 Git 读取、聚合工作区接口与前端懒加载分包。
- **终端多色方案与字体渲染加固**：新增终端多色预设与 6 色 ANSI 调色板、字号安全限位 **`12–24px`**、字间距微调（`-2–4px`）、禁用连字干扰，以及不中断会话的「刷新重绘 / 重置显示」按钮。

完整变更记录见 [更新记录](CHANGELOG.md)（英文见 [CHANGELOG.en.md](CHANGELOG.en.md)）。

## 主要功能

### 多账号与多仓库

- 集中管理多个 Git 账号，支持 HTTPS 与 SSH。
- 全局默认账号切换，也可在当前仓库顶栏单独切换提交身份和协议。
- 按盘符扫描和分组仓库，左侧栏支持搜索、折叠与快速过滤。
- 多仓库视窗页签，支持状态缓存、关闭页签和快捷切换。

### 工作台与历史

- 统一提交区、变更列表、分支、Stash 和彩色分支图谱。
- 可拖拽的右侧详情栏，查看提交详情、文件变更和仓储文件树。
- 工作区变更按「冲突 / 未暂存 / 已暂存」分组。
- 文件级与 hunk 级暂存/取消暂存。
- 提交级、暂存级和工作区级 Diff 查看。

### Diff 与冲突

- 自动 / 上下 / 左右三种 Diff 布局，宽屏自动左右、窄屏自动上下。
- Merge 与 Cherry-pick 冲突解决，支持 Ours、Theirs、两者合并和撤销上一次解决。
- 深色、浅色、护眼主题下都有清晰的红绿 Diff 行底色。
- `index.lock` 并发保护与残留锁诊断/清理。

### 内嵌终端

- 每个仓库独立终端标签，默认最多 4 个，可配置 1–8 个；无仓库时也可打开“全局环境”终端执行配置命令。
- 基于 ConPTY + xterm.js，支持 `git`、`opencode`、`claude` 等交互式 TUI/CLI，顶部提供不中断会话的「刷新重绘 / 重置显示」按钮。
- 自动选择 PowerShell 7 → Windows PowerShell → cmd。
- 终端外观全局生效：字体、12–24px 字号、行高、字间距（-2–4px）、多色方案与 ANSI 调色板、文字/背景/光标/选中颜色。
- 终端背景不透明度独立可调，不跟随全局面板透明度或毛玻璃。
- 关闭终端标签或应用时通过 Job Object 结束进程树。

### 外观与动态背景

- 深色、浅色、护眼三套基础主题，以及可保存的主题配色组合。
- 支持自定义强调色、色板、面板透明度和毛玻璃模糊。
- 背景支持自定义图片、GIF/动态 WebP、MP4/WebM/OGV 短视频。
- 支持远程视频/GIF 直链、X/Twitter 帖子链接自动解析和可嵌入的网页壁纸 URL。
- 背景填充方式、缩放（50–200%）、水平/垂直位置、不透明度、模糊和遮罩均可调节。
- 视频背景支持独立静音开关和音量控制；预览区域始终静音，避免双声道。

支持的链接：

- 图片/GIF：`.png`、`.jpg`、`.jpeg`、`.webp`、`.avif`、`.gif`、`.bmp`、`.svg`
- 视频：`.mp4`、`.m4v`、`.webm`、`.ogv`、`.ogg`
- X/Twitter：包含 `/status/<id>` 的帖子链接，自动解析帖子内 GIF/图片/视频
- 社交/视频页面：Instagram 帖子/Reel、TikTok 视频、YouTube、Vimeo、Bilibili 会自动转换为内嵌播放器
- 网页壁纸：其他 http(s) 地址，按 iframe 加载；目标网站必须允许嵌入

### 本地优先与安全

- 核心只监听 `127.0.0.1`，接口使用随机本地令牌。
- RPC 校验 Origin/Host，终端 Shell 使用白名单。
- 配置与仓库数据默认保存在本地，发布包不包含用户 `data` 目录。
- Git 凭据、SSH 密钥和代理配置集中在设置页管理。

## 下载与启动

1. 下载并解压 `GitCore-v0.1.1-win-x64.zip`。
2. 直接双击解压目录中的原生启动器 **`Git管理器.exe`**（或运行备用入口 `GitManager.cmd` / `start.ps1`）。
3. 程序会快速拉起本地核心，并打开 Edge 的 `Git管理器` 独立窗口。

本地开发环境也可以双击桌面快捷方式 `Git管理器`，它会优先调用 `dist\Git管理器.exe`（找不到时回退 `dist\start.ps1`）。如果快捷方式丢失，运行 `tools\pipeline\create_shortcut.ps1` 重建。

首次启动后：

1. 若本机尚未安装 Git 或未配置账号，可直接点顶部「一键配置向导」安装环境与完成 GitHub 登录。
2. 在「设置 → 扫描目录」添加你的代码根目录。
3. 扫描仓库，或在「仓库」页手动添加。
4. 在「账户」页添加 Git 账号并设为默认账号。

## 常用快捷键

| 快捷键 | 作用 |
| --- | --- |
| `Ctrl+K` | 打开快速跳转命令面板 |
| ``Ctrl+` `` | 打开当前仓库的内嵌终端 |
| `Ctrl+B` | 收起 / 展开左侧仓库栏 |
| `Ctrl+Shift+B` | 收起 / 展开右侧详情栏 |
| `Alt+[` / `Alt+]` | 切换前后仓库视窗 |
| `Ctrl+PageUp` / `Ctrl+PageDown` | 备用仓库视窗切换 |
| `Ctrl+1` – `Ctrl+6` | 跳转仓库 / 工作区 / 账户 / 外观 / 设置 / 终端 |
| `Ctrl+Enter` | 提交暂存内容 |
| `Ctrl+S` | 在冲突解决窗口中保存并暂存 |
| `F11` | 进入 / 退出全屏 |

当前 Beta 的快捷键为固定组合，自定义快捷键将在后续版本开放。

## 技术栈

- **核心**：C++17、Windows ConPTY、WinHTTP/本地 HTTP 服务、Job Object。
- **界面**：React 18、TypeScript、Vite、Tailwind CSS、xterm.js。
- **桥接**：本地 HTTP RPC + 随机 token，浏览器以 Edge App 模式打开。
- **构建**：CMake + Ninja + MinGW-w64 g++，pnpm 构建前端。

## 从源码构建

### 环境要求

- Windows 10/11 x64
- CMake 3.20+
- Ninja
- MinGW-w64 g++（支持 C++17）
- Node.js 20+ 与 pnpm
- Python 3.10+
- Git

### 一键构建与测试

```powershell
pnpm --dir app install
python tools/pipeline/build.py
```

生成的便携目录位于 `dist\`，可用 `dist\start.ps1` 启动。

### 单独构建

```powershell
cmake -S core -B core/build -G Ninja -DCMAKE_BUILD_TYPE=Release -DCMAKE_CXX_COMPILER=g++
cmake --build core/build --parallel

pnpm --dir app install
pnpm --dir app typecheck
pnpm --dir app build
```

### 打包发布 ZIP

```powershell
python tools/pipeline/build.py --skip-install --package
```

发布包会生成到 `release\GitCore-v<版本>-win-x64.zip`，不会包含 `dist\data` 用户数据。

### Windows 安装包与代码签名（预留）

Tauri NSIS 安装包由未签名构建工作流生成；SignPath 签名发布工作流已经预留，
默认关闭。启用和配置步骤见 [`docs/code-signing.md`](docs/code-signing.md)。

## 项目结构

```text
core/                 C++ 本地核心：配置、Git、终端、HTTP RPC
app/                  React/TypeScript 前端
  src/renderer/       页面、组件、样式与前端逻辑
tools/pipeline/       构建与核心集成测试
docs/                 架构与协议文档
dist/                 本地构建产物（不提交 Git）
release/              发布 ZIP（不提交 Git）
```

更多文档：

- [架构说明](docs/ARCHITECTURE.md)
- [本地协议](docs/PROTOCOL.md)
- [更新记录（中文）](CHANGELOG.md)
- [Changelog (English)](CHANGELOG.en.md)

## 数据位置

配置和运行数据默认保存在：

```text
%APPDATA%\GitAccountSwitcherV2\
```

背景媒体文件位于其中的 `appearance\` 目录。若该目录不可写，程序会回退到本地应用数据目录、程序目录下的 `data\` 或用户目录。

## Beta 说明

- 当前为 `0.1.1`，建议在重要仓库上先确认提交/冲突操作流程。
- 动态网页壁纸需要目标网站允许被 iframe 嵌入。
- 视频背景能否播放取决于浏览器支持的编码，推荐 MP4（H.264）或 WebM。
- 目前仅支持 Windows；后续会继续完善快捷键自定义、稳定性和大仓库性能。

## 反馈与贡献

- 提交 Issue 时请附上 Windows 版本、`VERSION`、复现步骤和相关日志。
- 代码改动建议从 `main` 新开功能分支，并在合并前运行完整构建与集成测试。
- 欢迎提交 PR，但请保持现有代码风格和模块边界。

## License

[MIT](LICENSE)
