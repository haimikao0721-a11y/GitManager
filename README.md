[中文](README.md) | [English](README.en.md)

# Git管理器

> Windows 上的多仓库 Git 工作台：账号切换、提交与 Diff、分支图谱、内嵌终端、Agent Center 与可定制外观。

当前版本：**v0.2.0** · Windows 10/11 x64 · MIT License

Git管理器是一个本地优先的 Windows 桌面 Git 工具。它把多个 Git 账号、仓库扫描、提交工作台、分支历史、Diff/冲突处理和内嵌终端集中到一个窗口中，适合需要频繁在多个仓库和身份之间切换的开发者。

项目由 C++ 本地核心和 React/TypeScript 界面组成，默认只监听 `127.0.0.1`，不依赖云端服务。

## v0.2.0 更新亮点（对比 v0.1.5）

- **Agent × Git 深度闭环**：工作区提交区支持 AI 一键生成 Commit Message；冲突解决弹窗新增「AI 建议合并」与预览/撤销；Agent 任务自动记录任务前 Git 基线并展示改动文件清单，支持一键跳转工作区或 Commit Diff。
- **自定义快捷键系统**：设置页开放全部 14 项全局快捷键可视化录入、实时冲突提示与单项/全部重置，与命令面板联动并通过 `config.json` 跨宿主持久化。
- **终端命令块与 SSH/TUI 优化**：支持 OSC 133/633 命令块追踪、复制输出与失败命令「一键发给 Agent 排错」；自动识别 `ssh.exe` / `vim` / `wsl.exe` / `tmux` 进入直通模式；新增 `term.write` 背压流控与设置页一键 SSH 连接提速/保活配置。
- **终端状态栏与稳定性重构**：状态栏自适应终端配色与磨砂半透明单行排版（常驻显示 `tok/s` 速率与上下文进度条，快捷指令收进弹出面板）；修复全屏左右分屏空白、悬浮顶栏遮挡首行以及选区实色块遮挡文字等问题。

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

### Agent Center 与多智能体

- 统一 Agent 工作台：探测/安装/登录 ACP 扩展，任务看板、模型与思考等级、用量/模型统计、历史记录和方案串行编排。
- Agent 评审团：终端 `/review [@别名…] [--staged|--unstaged]` 或工作区「评审团」按钮，让最多 3 个已启用 ACP 并行只读评审当前 diff；结果解析为结构化 findings、跨评审去重并投票，点击 `文件:行` 直接跳到对应 DiffView；`/review open|list|cancel` 管理历史与运行中的评审。
- 红蓝对抗：终端 `/redteam [@红队…] [vs @蓝队] [--staged|--unstaged]` 或评审面板「红蓝对抗」按钮，红队针对当前 diff 设计具体攻击测试/边界输入，蓝队逐条判定成立/误报/存疑并给出修复建议；系统按未解决的严重/重要攻击给出合并门禁（通过 / 有条件通过 / 拦截），支持点击 `文件:行` 跳转 Diff 与 `/redteam open|list|cancel` 管理历史。
- Worktree 赛马：终端 `/race [@别名…] <任务>` 或工作区「赛马」按钮（面板内输入任务），把同一任务分发给多个 ACP 在各自独立的 `race/*` 分支与 worktree 中并行实现；完成后并排对比改动文件与 Diff，支持在赛道工作区/终端里验证、选择冠军并一键将冠军补丁以未提交改动应用到主工作区、清理赛道 worktree 与分支，并累计模型胜率榜。
- 终端行首 `@别名` 直接派发 ACP 任务，支持流式输出、Markdown、工具步骤、权限请求、思考链和任务后追问。
- `/session` 管理当前仓库会话，支持切换、跨 ACP 交接、新建和清理；`/fusion [lite|standard|heavy]` 自动协调 brain / worker；`/brain [档位] @别名` 直接在终端调整大脑，`/models`、`/effort` 在 Fusion 下默认作用于当前大脑。
- 工作区 `Ctrl+J` 就地指挥浮层，可携带当前 commit 直接派发任务。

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
- 季节皮肤：圣诞（雪夜松林 + 彩灯雪花）、春节（朱砂灯笼 + 金色火花 + 福印）、中秋（明月浮云 + 天灯）、万圣夜（南瓜灯 + 蝙蝠 + 雾气）、樱花（落樱 + 光斑）、星夜（极光 + 星空流星），支持按节日自动切换与关闭动态效果。
- 关闭终端标签或应用时通过 Job Object 结束进程树。
- 命令块证物袋：任意已完成命令块可一键打包为 Markdown 证物（命令、退出码、耗时、分支、目录、Shell 与输出尾部），保存到附件目录并加入待发送附件；`/evidence` 可列表、附加或复制，失败命令的「发给 Agent 排错」会自动附带证物。
- 终端宏：`/macro rec <名称>` 录制命令块序列（`/macro stop` 保存），`/macro save <名称> [步数]` 从最近命令块快速生成；`/macro run <序号|名称>` 逐条回放并等待上一条完成，失败即停（`--keep-going` 可忽略失败继续），支持 `list / copy / del / cancel`。
- 本地 SQLite Agent 索引：`<dataDir>/gitmanager.db` 索引线程/任务/节点/上下文/产物/用量/证物/终端命令与来源标签，图片/视频等多媒体源数据只记录路径/哈希/MIME 不复制内容；输出流式写 transcript，内存只留尾部。子代理载荷默认 30 分钟、主代理 48 小时后清重内容并保留 Fusion 式骨架与关键节点，归档永久保护；全局 grep 热缓存强制 24 小时过期并带配额；`/compact` 上下文快照镜像入库，支持从节点 Fork 恢复；任务完成输出/证物/命令同步进入 24h grep。
- 低配资源治理：自动检测内存/显存档位（8 GB 内存/低显存进入 `low`），限制全局并发（默认 2）、输出尾部与单任务内存阈值，启动前检查可用内存；低档位停用皮肤动画、背景视频循环与模糊效果。跨进程任务由桌面宿主代理执行，独立 MCP 模式可本地兜底。
- 跨宿主任务控制：`agent.task.get/list/permission/cancel/pause/rollback` 按任务 owner 宿主统一路由，`agent.task.list` 合并其它活跃宿主运行中的任务实时快照（含权限选项）；独立 MCP 宿主也注册命名管道，桌面端可查看、暂停、取消或应答 MCP 拥有的任务；任务卡/抽屉/索引列表显示宿主徽标，owner 离线时回退索引快照并禁用控制。
- 全类别产物索引：评审、红蓝对抗、赛马历史自动镜像为 `artifacts` 并打上模型/别名/门禁/验证标签；证物 Markdown 与终端命令块同步入库；前端 Git 基线/改动快照同步为 v2 检查点（真实暂存/未暂存二进制补丁 + 有界未跟踪文件快照），支持校验、检查点对比、按检查点或任意节点安全回滚至新 worktree/分支，不修改原工作区。
- Agent 工作台历史增强：支持后端分页加载更多、关键词/仓库/状态筛选、归档显示切换，并保留实时任务覆盖与骨架/归档状态提示。
- 用量分析增强：用量页支持按仓库/Agent/模型筛选，展示按仓库成功率/平均耗时/成本统计、上一周期对比与本地预算提醒，并支持导出日汇总或任务明细 CSV。
- 运维与可观测：索引页新增诊断/完整性检查、一致备份与恢复（恢复前自动快照）、孤儿文件预览/清理，以及保留策略/并发/内存准入阈值的可视化编辑保存。
- 管理与报表界面：Agent Hub「索引与归档」页签可视化管理会话/产物/源数据归档、节点时间线与 Fork、检查点校验/恢复/对比（支持选择任意对比目标检查点）及过期清理，并可搜索/筛选任务记录读取输出/提示词/思考正文；任务列表融合 SQLite 历史，重启/管理器清空后仍可读取；用量页统一展示 SQLite 日聚合与明细（7 天/30 天/1 年、按 Agent/模型/日、上下文/成本）并支持查看近期任务正文；跨宿主任务事件通过 `task_events` 实时镜像。图标按钮补齐 `title`/`aria-label` 无障碍提示。

### 外部 MCP 服务

- `gitcore --mcp-server [--config <config.json>] [--repo <仓库>]` 以标准 MCP over stdio 对外部 Agent / IDE 暴露能力：仓库状态、Diff、历史、分支、Stash、Worktree、提交详情、文件读取等只读工具（`repo_*`），同步自桌面端终端的最近命令块与证物袋（`terminal_*`），以及本地 ACP 任务派发、等待、查询、权限应答与取消（`agent_*`）。
- 同时提供 `gitmgr://repos`、`gitmgr://terminal/commands`、`gitmgr://terminal/evidence[/<id>]` 与默认仓库的 `gitmgr://repo/status|diff|history|branches` 资源；默认协议版本 `2024-11-05`，支持协商至 `2025-06-18`。
- 外部 MCP 安全：`gitcore --mcp-server` 支持仓库白名单（`--mcp-allow-repo` / `GITMGR_MCP_ALLOW_REPOS`）、只读模式（`--mcp-read-only`）、默认密钥脱敏与 `logs/mcp-audit.log` 审计日志，并新增检查点查询/校验/对比/恢复/回滚、任务暂停、队列状态与策略状态工具；详见 [MCP 服务文档](docs/MCP_SERVER.md)。
- 桌面端通过 `terminal.blocks.sync` / `terminal.evidence.sync` 把命令块与证物袋尽力同步到数据目录供 MCP 服务读取；详见 [MCP 服务文档](docs/MCP_SERVER.md)。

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

1. **安装版**：下载 `Git._0.2.0_x64-setup.exe` 并安装，从开始菜单或桌面启动 **`Git管理器`**。
2. **便携版**：下载并解压 `GitCore-v0.2.0-win-x64.zip`，双击解压目录中的原生启动器 **`Git管理器.exe`**（或运行备用入口 `GitManager.cmd` / `start.ps1`）。
3. 两种方式都会启动本地核心并打开 `Git管理器` 窗口，不需要单独安装 Node.js 或数据库。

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

可在「设置 → 快捷键」中自定义全部全局快捷键、检测冲突或恢复默认。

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

生成的便携目录位于 `dist\`，可用 `dist\start.ps1` 启动。一键构建会先运行 RPC 契约校验、工具链单元测试（`tools/pipeline/test_tooling.py`，覆盖 mock ACP 权限/步骤/认证回退与生成文件同步），再运行 C++ 单元测试（CTest）、核心自检、完整集成测试和前端 typecheck/lint/Vitest 单元测试/build；CI 另通过 `.github/workflows/tooling-verify.yml` 提供快速 schema/工具/前端检查。详细测试分层与命令见 [`docs/TESTING.md`](docs/TESTING.md)，贡献与分支命名约定见 [`CONTRIBUTING.md`](CONTRIBUTING.md)。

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
- [Agent 索引与调度架构](docs/AGENT_INDEX_ARCHITECTURE.md)
- [MCP 服务（gitcore --mcp-server）](docs/MCP_SERVER.md)
- [更新记录（中文）](CHANGELOG.md)
- [Changelog (English)](CHANGELOG.en.md)

## 数据位置

配置和运行数据默认保存在：

```text
%APPDATA%\GitAccountSwitcherV2\
```

背景媒体文件位于其中的 `appearance\` 目录。若该目录不可写，程序会回退到本地应用数据目录、程序目录下的 `data\` 或用户目录。

## 版本说明

- 当前为 `0.2.0`，建议在重要仓库上先确认提交/冲突操作流程。
- 动态网页壁纸需要目标网站允许被 iframe 嵌入。
- 视频背景能否播放取决于浏览器支持的编码，推荐 MP4（H.264）或 WebM。
- 目前仅支持 Windows；后续会继续完善快捷键自定义、稳定性和大仓库性能。

## 反馈与贡献

- 提交 Issue 时请附上 Windows 版本、`VERSION`、复现步骤和相关日志。
- 代码改动建议从 `main` 新开功能分支，并在合并前运行完整构建与集成测试。
- 欢迎提交 PR，但请保持现有代码风格和模块边界。

## License

[MIT](LICENSE)
