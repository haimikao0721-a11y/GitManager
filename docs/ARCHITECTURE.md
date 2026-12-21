# 架构说明

## 总览

```text
????????
  Git???.exe (Win32 ???)
    ?? GitNative.exe + WebView2 ? React 18 UI?app.local?
         ?? WebMessage JSON-RPC ? ??? C++ ??

????
  Tauri NSIS ? gitmanager-tauri.exe
    ?? ?? gitcore.exe --serve ? React UI?127.0.0.1?

??/???
  gitcore.exe --serve --open ? Edge/Chrome --app ? ??? React UI
  ?WebView2 ???????????????????? Direct2D UI?

gitcore.exe (C++17)
  httplib ???? + JSON-RPC ??
   ?? git.exe (CreateProcessW ?????? shell)
   ?? Windows ????? (CredEnumerate/CredRead/Write)
   ?? WinHTTP (GitHub REST API)
   ?? WinINet (??????)
   ?? ConPTY ???Shell ??? + WSL/Git Bash/??? exe?
   ?? ACP stdio ??? + ???? + ????
   ?? ssh-keygen / ssh / ???????
```

Python 不参与运行时，仅用于构建组装、环境检查、配置迁移与集成测试。

## 核心模块

| 文件 | 职责 |
| --- | --- |
| `core/src/common.hpp` | UTF-8/UTF-16 转换、进程执行、Win32 文件读写、时间、随机 ID |
| `core/src/config.hpp/cpp` | 配置模型、可写数据目录探测、配置备份、默认账号 |
| `core/src/git.hpp/cpp` | URL 解析、账号匹配、Git 命令、仓库扫描、工作区状态/分支/Stash、历史 DAG |
| `core/src/platform.hpp/cpp` | Windows 凭据、Git/系统代理、SSH、GitHub API |
| `core/src/terminal.hpp/cpp` | ConPTY 会话、Shell 白名单、输入输出队列、Job Object 进程树清理 |
| `core/src/main.cpp` | RPC 分发、stdio 模式、HTTP 服务、终端接口、浏览器拉起、单实例与心跳退出 |
| `core/src/acp.hpp` + `acp_probe.cpp` / `acp_task_manager.cpp` / `acp_internal.hpp` | ACP stdio 子进程与握手/附件/权限辅助（`acp_internal.hpp`）、探测/认证（`acp_probe.cpp`）、后台任务调度/持久化/恢复（`acp_task_manager.cpp`） |
| `core/src/mcp_bridge.hpp/cpp` | 命名管道 MCP 桥，供「大脑」ACP 再调度其它 ACP |
| `core/src/mcp_server.hpp/cpp` | `--mcp-server` 标准 MCP over stdio 服务：对外暴露仓库读取、终端同步数据、SQLite 索引与 ACP 编排 |
| `core/src/agent_index.hpp` + `agent_index*.cpp` / `agent_index_internal.hpp` | SQLite 索引与生命周期（`agent_index.cpp`）、检查点 v2 快照/校验/恢复/对比/回滚（`agent_index_checkpoints.cpp`）、用量报表/CSV（`agent_index_usage.cpp`）、线程/任务/事件/节点/正文（`agent_index_tasks.cpp`）、终端/证物/产物/源数据（`agent_index_artifacts.cpp`），共享内部 schema、Impl 与辅助函数在 `agent_index_internal.hpp` |
| `core/src/host_ipc.hpp/cpp` | 桌面宿主命名管道 RPC 代理与 MCP 客户端转发（多进程任务归属路由） |
| `core/third_party/sqlite/` | 静态编译的 SQLite amalgamation 3.49.1（WAL + FTS5，公有领域） |
| `app/.../SchedulerPage.tsx` | 任务看板、方案串行编排、大脑调度、智能路由 |
| `docs/AGENT_ORCHESTRATION.md` | CLI ACP / 桌面 GUI / 调度分层说明 |
| `core/src/launcher.cpp` | Win32 GUI 启动器（打包为 `dist/Git管理器.exe`） |
| `core/src/app.rc` | 内嵌 `assets/app.ico` 应用图标资源 |
| `core/src/httplib.h` | cpp-httplib 单头文件 HTTP 服务器 |
| `app/src/renderer/src/App.tsx` | 根布局、`Ctrl+1~6` / `Ctrl+K` 快捷键、页面调度 |
| `app/src/renderer/src/main.tsx` | 桌面化防护（屏蔽右键查看源码、DevTools 快捷键与元素拖拽） |
| `app/src/renderer/src/components/` | `Sidebar`、`TitleBar`、`CommandPalette`、`HistoryView`、`Toasts`、`ui`；`IndexPanel.tsx` 拆分为 `index/IndexOpsCard.tsx`、`index/IndexThreadsTimelineGrid.tsx`、`index/IndexTaskRecordsCard.tsx`、`index/IndexArtifactsAssetsCards.tsx` 与 `index/indexUtils.ts` |
| `app/src/renderer/src/pages/` | `AccountsPage`、`ReposPage`、`WorkspacePage`、`TerminalPage`、`SettingsPage` |
| `app/src/renderer/src/components/TerminalPane.tsx` | xterm.js 终端实例、输入/缩放/复制粘贴与主题同步 |
| `app/src/renderer/src/store/app.ts` | Zustand 全局状态、主题同步与 RPC 调用 |
| `app/src/renderer/src/lib/httpBridge.ts` | 将 `window.api` 映射到 HTTP 接口 |
| `tools/pipeline/build.py` | CMake + Vite 构建与组装 `dist/` |

## 主题与窗口外观

- 主题由 `data-theme` 驱动 CSS 变量：`dark`（深色炭黑）、`light`（浅色瓷白）、`sepia`（护眼暖纸）。
- 三套主题采用高对比黑白灰/纸墨配色体系（`--accent` 与 `--accent-fg` 随主题反色），避免高亮蓝色模板感。
- 切换主题时同步更新 `<meta name="theme-color">` 与 `document.documentElement.style.colorScheme`，使 Chrome/Edge `--app` 原生标题栏与页面顶栏无缝衔接。
- `assets/app.ico` 与 `app/src/renderer/public/favicon.ico` 采用 Windows 标准多帧 ICO（`16~128` 为 32 位 BGRA BMP 帧，`256` 为 PNG 帧），同时嵌入 `gitcore.exe` 与 `Git管理器.exe`。

## 进程与生命周期

1. 用户启动 `dist\Git管理器.exe`（或 `start.ps1`）。
2. 默认路径是 `GitNative.exe + WebView2`：React 页面通过 WebMessage 直接调用同进程 C++ 后端，不经过 HTTP 端口。
3. 安装版由 Tauri 启动 `gitcore.exe --serve --no-open`，窗口加载 `127.0.0.1:<port>`；便携版 `start.ps1` 也可回退到 `gitcore --serve --open` + Edge/Chrome `--app`。
4. 所有宿主共享命名互斥量 `Local\GitAccountSwitcherV2`：原生实例持有锁并写入 `runtime.json`（`port=0`），Web 实例检测到已有实例时聚焦已有窗口或打开其端口后退出，避免两个进程同时写配置。
5. 页面每 5 秒发送 `POST /app/heartbeat`；Web 模式下窗口关闭且超过 90 秒无心跳时核心自动退出。

## 配置与数据目录

`Config::DataDir()` 按顺序探测可写目录：

1. `GIT_SWITCHER_V2_DATA`
2. `%APPDATA%\GitAccountSwitcherV2`
3. `%LOCALAPPDATA%\GitAccountSwitcherV2`
4. 可执行文件同级 `data\`
5. `%USERPROFILE%\GitAccountSwitcherV2`
6. `%TEMP%\GitAccountSwitcherV2`

配置保存采用临时文件写入 + `MoveFileExW(MOVEFILE_REPLACE_EXISTING)` 原子替换，覆盖前将旧配置复制到 `backups/`；备份按时间保留最近 30 份，日志按 5 MB 轮转。

## 工作区与提交历史 DAG

- **工作区合并视图**：工作区统一承载「变更」与「提交历史」两个子视图，并支持顶部下拉切换仓库。
- **分支节点时间线与签出**：单击左侧分支调用 `repo.history`（传 `branch.refName`）在分支右侧展开节点时间线；右键节点支持调用 `repo.checkout`（`git checkout <hash>`）直接签出到该历史状态，或基于该节点哈希创建分支。
- **历史 DAG 布局**：`GetRepoHistory` 使用 `git log --topo-order` 配合 `--` 分隔符提取提交与父关系，按活动泳道分配颜色与连线坐标（`lane`、`through`、`incoming`、`outgoing`），前端 `GraphCell` 使用 SVG 与虚拟滚动渲染。
- **真实提交总数**：通过 `git rev-list --count` 单独统计总数，`--max-count` 仅限制绘图节点数。

## 内嵌终端

- `gitcore.exe` 使用 Windows ConPTY 为每个仓库启动独立 Shell 会话；支持 `pwsh` / `powershell` / `cmd` / `wsl` / `git-bash` 与绝对路径自定义 Shell，工作目录为该仓库路径。
- 前端使用 xterm.js 渲染，回滚缓冲可在终端设置中调整（默认 8000 行）；输出通过 `POST /terminal/read` 长轮询按 Base64 分块取回。
- 每个终端会话有 4 MB 输出缓冲上限；关闭标签、关闭应用或心跳退出时通过 Job Object 结束 Shell 进程树。
- 标签、分屏布局、活动标签和 Shell 选择保存在 `terminalState` localStorage；页面重载时优先复用仍存活的 core 会话，否则按原目录/Shell 重建。core 退出后不会保留进程，真正的 daemon 模式仍待实现。
- 终端快捷键包括 `Ctrl+Shift+T` 新建、`Ctrl+Shift+W` 关闭、`Ctrl+Tab` 切换、`Ctrl+Shift+D` 分屏。
- 终端接口与 `/rpc` 共用本地 token、`Origin`、`Host` 与 `Sec-Fetch-Site` 校验；会话数量有硬上限（16）。

## Agent 任务与审计

- `AgentTaskManager` 最多同时运行 4 个任务，其余进入 `queued`；取消会唤醒排队任务并缩短流读取等待，避免长时间无响应。
- 任务启动、自动权限接管、破坏性权限等待和最终状态写入 `data/logs/agent-audit.log`（5 MB 轮转）。
- `auto` / `unattended` 执行风格会在首条提示注入执行契约，并在确认式收尾时复用同一 ACP 会话自动续跑（2 / 4 轮）。
- 删除、强推、`git reset --hard`、格式化等破坏性权限即使开启自动接管也会等待人工确认。

## 安全边界

- **Agent 索引与资源治理**：`<dataDir>/gitmanager.db`（SQLite WAL + FTS5）只存索引/生命周期元数据，正文按路径写入 `storage/`，grep 热缓存强制 24h 过期并按配额淘汰。载荷过期只清重内容，保留 Fusion 式骨架；归档永久保护。硬件档位（8 GB 内存/2 GB 显存自动 `low`）限制并发、尾部缓冲与任务内存阈值，低档位关闭皮肤动画、背景视频循环与模糊效果。详见 [AGENT_INDEX_ARCHITECTURE.md](AGENT_INDEX_ARCHITECTURE.md)。
- HTTP 服务仅监听 `127.0.0.1`，无外网暴露；Tauri 与 WebView2 均配置 CSP。
- 所有 Git / SSH 进程调用使用 `CreateProcessW` 参数数组，杜绝 shell 注入；分支/签出/合并参数拒绝 leading `-` 和控制字符。
- Git 凭据页面在前端过滤仅显示 Git / 代码托管相关条目，默认遮挡敏感 Token。
- 破坏性操作均需二次确认，修改代理与全局配置前自动备份；配置备份与日志有保留/轮转上限。
- 子进程输出限制为 32 MB，超出时标记 `truncated`，避免超大 diff/日志拖垮内存。
- 未处理异常会追加到 `data/logs/crash.log`（异常码、地址、时间）；尚未生成 minidump。
