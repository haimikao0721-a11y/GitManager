# Git管理器 v0.1.5

发布日期：2026-12-08

对比上一版 `v0.1.1`，`v0.1.5` 的重点是把 Agent 能力真正做进终端和工作区：**统一 Agent Center、ACP 多智能体调度、可追问的终端 Agent 会话、Fusion 融合编排、工作区身份 Worktree 与 Diff 增强**。

- 发布包：`GitCore-v0.1.5-win-x64.zip`
- 版本号：`v0.1.5`

## 比上一版进步在哪

`v0.1.1` 主要解决了启动、环境配置、仓库实时监听和终端外观；`v0.1.5` 则把「Agent 调度」从工作台扩展到终端和工作区，并让 Agent 会话具备持续性：

- 以前终端里的 Agent 任务只有一次性输出；现在可以看流式输出、工具步骤、思考链、权限请求和用量，并在结束后直接追问。
- 以前切换全屏、页面或仓库可能让正在运行的任务输出消失；现在 Agent/Fusion 会话保持挂载，输出不中断。
- 以前无法管理历史 Agent 会话；现在可以 `/session` 列出、切换、跨 ACP 交接，以及 `/session clear` 清理。
- 以前多 Agent 只能手动逐个派发；现在 `/fusion` 可以自动选择 brain/worker、模型和思考等级，按 1/2/3 轮协调。

## 新增功能

### 统一 Agent Center 与 ACP 编排

- 扩展页支持探测、安装、登录、启用 Cursor / Grok / Codex / OpenCode / Claude 等 ACP CLI，读取模型与配置项。
- Agent 工作台整合任务看板、按任务选择模型/思考等级、用量与模型统计、历史记录、方案串行编排。
- 支持 MCP 环回桥（`gitcore --mcp-bridge`），让大脑 ACP 继续调度其他 ACP；补齐 Cursor / Codex 的 `authenticate` 握手。
- 工作区提交图新增 `Ctrl+J` 就地指挥浮层，可带着当前 commit 直接派发任务。

### 终端 Agent 会话（`@别名`）

- 行首 `@cursor` / `@opencode` 等自动拦截为 ACP 任务，不再发送给 Shell。
- 输出、工具步骤、权限请求、最终状态、耗时与 Token 用量流式写入终端。
- Markdown → ANSI 渲染：标题、列表、代码块、行内样式在终端中可读。
- 思考链默认折叠，`/think` 展开/收起。
- 任务结束后保留 `@别名 ›` 提示符，可直接继续追问，形成多轮会话。

### 会话管理（`/session`）

- `/session` 列出当前仓库最近会话，按线程合并多轮任务。
- `/session <序号|ID>` 切换并继续会话。
- `/session <序号> @别名` 把上下文以文本方式交给另一个已启用 ACP，实现跨 ACP 续聊。
- `/session new` 新建会话。
- `/session clear` 清理当前仓库已结束的历史会话；`/session clear all` 清理全部仓库。运行中的任务保留。
- 会话按仓库隔离，Fusion 运行作为独立会话展示，brain/worker 任务不会混入普通列表。

### Fusion 融合编排（`/fusion`）

- Shell 提示符或 Agent 提示符下直接输入：`/fusion [lite|standard|heavy] <目标>`。
- 自动选择 brain 与多个 worker，并匹配模型和思考等级。
- lite / standard / heavy 分别对应 1 / 2 / 3 轮协调。
- 通过 JSON 协调器路径下发每个 worker 的模型与思考配置。
- 终端实时展示轮次、worker 进度与 brain 总结；结束后可继续下一轮目标。

### 工作区与 Diff

- 身份 Worktree：按 Git 身份隔离工作树。
- Diff 分块暂存/提取、Diff 同步滚动、全屏 Diff。
- 提交图就地 Agent 浮层，历史与详情联动。

## 优化了什么

- **全屏/切换不清屏**：Agent/Fusion 模式期间冻结 PTY resize，F11、Ctrl+Shift+F、切页面、切仓库不再触发 ConPTY 重绘清屏。
- **终端常驻**：终端标签跨页面、跨仓库保持挂载，后台任务和 Fusion 流订阅不中断。
- **输入稳定性**：过滤焦点上报转义；Esc 不再破坏 `@` 调度和全局快捷键；本地行缓冲提高 Shell 行首 `/fusion`、`/session` 识别率。
- **加载与渲染**：WebView2 启动 URL 增加缓存击穿参数，避免旧页面缓存；终端输出只更新当前任务流。
- **持久化**：任务历史、Fusion 历史（最多 20 条）、模型缓存、路由与用量本地持久化，重启后仍可查看。
- **性能**：Fusion 历史自动压缩轮次与总结；会话列表按线程聚合，避免大量任务条目拖慢界面。

## 修复

- 修复内置终端复制/粘贴失效（原生 Win32 剪贴板桥）。
- 修复终端获得焦点后 `@别名` 无法派发、快捷键失效。
- 修复 Shell 提示符下 `/fusion`、`/session` 被 PowerShell 执行。
- 修复 `/session` 混入其他仓库、未启用 ACP 和 Fusion 内部任务。
- 修复应用异常退出后 Fusion 记录一直显示“运行中”，重启后标记为中断。
- 修复全屏、切换仓库导致运行中的 Agent 输出丢失。

## 提供了什么

- 原生启动器 `Git管理器.exe`、核心 `gitcore.exe`、WebView2 宿主 `GitNative.exe`。
- 完整 Web UI、内置终端、Agent Center、扩展页、用量页和工作区 Diff/Worktree 能力。
- 中英文 README、CHANGELOG 与本发布说明。
- 版本信息可通过 `gitcore.exe --version` 或应用内「关于」查看。

## 安装

1. 下载并解压 `GitCore-v0.1.5-win-x64.zip`。
2. 双击解压目录中的 `Git管理器.exe`（推荐），或运行 `GitManager.cmd` / `start.ps1` 作为回退。
3. 首次使用请在「扩展」页完成 ACP CLI 的安装/登录，并在「环境」页确认 Git 身份与凭据。

## 说明

- 仅监听 `127.0.0.1`，不对外网暴露。
- `/fusion` 需要至少两个已启用 ACP（一个 brain + 至少一个 worker）。
- 跨 ACP 会话交接使用文本上下文，不迁移 ACP 原生会话。
- 发布包不包含 `dist/data`（本地配置、浏览器资料与备份）。
