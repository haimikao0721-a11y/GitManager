# 核心协议（HTTP JSON-RPC）

核心默认只监听 `127.0.0.1`，由同一个进程提供静态 UI 和 API。

## RPC

```http
POST /rpc
Content-Type: application/json

{"id":1,"method":"system.info","params":{}}
```

成功：

```json
{"id":1,"ok":true,"result":{}}
```

失败：

```json
{"id":1,"ok":false,"error":{"code":"method_not_found","message":"..."}}
```

稳定错误码包括 `method_not_found`、`extension_not_found`、`task_not_found`、`repo_invalid`、`invalid_params` 和兜底的 `error`。完整方法清单、推断参数类型和必填项由 `tools/pipeline/rpc_schema.py` 生成，见 [RPC_REFERENCE.generated.md](RPC_REFERENCE.generated.md)；构建会在清单过期时失败。`Dispatch` 会在进入具体处理前校验必填参数和顶层类型。

## 系统 / 配置

| 方法 | 参数 | 返回 |
| --- | --- | --- |
| `system.info` | – | 版本、配置路径、数据目录、Git 信息、平台 |
| `system.clipboard.get` | – | `{text}` 读取纯文本剪切板 |
| `system.clipboard.set` | `{text}` | 写入纯文本剪切板 |
| `system.clipboard.media` | – | `{paths}` 复制的文件路径；若是截屏位图则先存入数据目录 `attachments/` 再返回路径 |
| `system.git` | – | Git 安装状态、版本、路径 |
| `system.clearBinding` | – | 清理 GitHub 凭据、`.git-credentials`、全局身份、Git 代理，返回结果列表 |
| `config.get` | – | `{config, path, dataDir}` |
| `config.save` | `{config}` | 保存后的配置 |
| `app.state.get` | – | `{state, initialized}`：共享客户端状态（终端标签/布局、本地 UI 偏好等 `localStorage` 键值） |
| `app.state.set` | `{patch}` | `{state, initialized}`：合并写入字符串值，值为 `null` 时删除该键；键名白名单字符、单值 2 MB / 总量 8 MB / 最多 64 个键 |

## 账号

| 方法 | 参数 | 返回 |
| --- | --- | --- |
| `accounts.save` | `{account, makeDefault}` | `{account, config}` |
| `accounts.delete` | `{id}` | `{config}` |
| `accounts.setDefault` | `{id}` | `{config}` |

配置 `settings.theme` 取值：`dark`（深色）、`light`（浅色）、`sepia`（护眼暖纸）。

`settings.terminalAppearance` 为全局终端外观，字段如下；颜色为空字符串表示跟随当前主题。终端内容透明度由 `opacity` 单独控制，不继承 `settings.appearance` 的面板透明度、模糊或底图：

```json
{
  "fontFamily": "'Cascadia Code', 'JetBrains Mono', Consolas, monospace",
  "fontSize": 13,
  "lineHeight": 1.2,
  "opacity": 100,
  "foreground": "",
  "background": "",
  "cursor": "",
  "selectionBackground": "",
  "skin": "auto",
  "skinMotion": true
}
```

`fontSize` 范围为 12-48，`lineHeight` 范围为 1.0-2.0，`opacity` 范围为 0-100；空颜色表示跟随当前主题。

`skin` 为终端季节皮肤：`""`（关闭）、`auto`（按日期在圣诞 12/10–1/3、春节与中秋农历窗口、万圣夜 10/24–11/1、樱花 3/20–4/20、星夜 7/10–8/25 之间自动匹配）或固定值 `christmas` / `spring` / `midautumn` / `halloween` / `sakura` / `starry`；未知值归一化为 `auto`。`skinMotion` 控制是否播放动画（默认 `true`，系统开启“减少动态效果”时前端仍会冻结动画）。皮肤激活时会临时接管终端基础配色与 ANSI 调色板，显式的自定义颜色字段仍然优先。

`settings.appearance.backgroundImage` 支持内置 `preset:*`、本地背景文件名（图片/GIF/MP4/WebM/OGV）或 http(s) 远程 URL。远程 URL 带媒体扩展名时按图片/视频处理，否则按可嵌入网页壁纸处理；本地视频上限 100 MB，图片上限 25 MB，`/api/background` 对视频提供 Range 流式读取。

背景布局字段：`backgroundScale` 范围 50-200，`backgroundPositionX` / `backgroundPositionY` 范围 0-100；视频声音字段：`backgroundMuted`（默认 `true`）和 `backgroundVolume`（0-100）。这些字段会随主题组合一起保存和恢复。

`appearance.resolveBackgroundUrl` 可将 X/Twitter 帖子链接解析为帖子中的媒体直链，参数 `{url}`，返回 `{url, kind: "image"|"video", title?}`。仅支持 `x.com` / `twitter.com` 的 `/status/<id>` 链接，解析服务为 fxtwitter / vxtwitter；`/photo/3`、`/video/1` 等后缀会选择对应序号的媒体。其他网页 URL 不会经过该解析接口。

远程媒体类型识别会先检查路径扩展名，再检查 `format`、`fm`、`ext`、`mime`、`type` 查询参数；例如 `https://pbs.twimg.com/media/...?format=jpg` 会按图片背景处理。

前端还会把已知页面链接转换为内嵌播放器：Instagram 帖子/Reel、TikTok 视频、YouTube、Vimeo 和 Bilibili。其他 http(s) URL 仍按普通 iframe 网页壁纸处理，站点允许嵌入是显示前提。

账号字段：

```json
{
  "id": "hex",
  "name": "主账号（MiKaoHai）",
  "githubUser": "haimikao0721-a11y",
  "gitName": "MiKaoHai",
  "email": "...",
  "httpsUser": "...",
  "sshHost": "github.com",
  "sshKey": "",
  "defaultOwner": "...",
  "note": "",
  "authType": "https",
  "isDefault": true
}
```

## 仓库读取

| 方法 | 参数 | 返回 |
| --- | --- | --- |
| `repos.scan` | `{roots?}` | `{repos, count, roots}` |
| `repo.info` | `{path, includeStatus?}` | 仓库摘要 |
| `repo.status` | `{path}` | `{branch, upstream, ahead, behind, files, hasConflicts}`；每个文件含 `hidden` |
| `repo.branches` | `{path}` | `{branches, current, upstream}` |
| `repo.stashes` | `{path}` | `{stashes, count}` |
| `repo.history` | `{path, filter, limit}` | `{rows, count, shown, filterLabel, current, upstream, limit}` |
| `repo.remotes` | `{path}` | `{remotes}` |

### 历史行

```json
{
  "hash": "8f087b1",
  "parents": ["08c0388", "1aeea16"],
  "date": "2026-10-24",
  "author": "MiKaoHai",
  "decorations": "HEAD -> main, tag: v0.1.0, origin/main",
  "subject": "合并 release/v0.1.0-clean",
  "lane": 0,
  "color": 0,
  "nodeFromTop": false,
  "nodeToBottom": true,
  "through": [],
  "incoming": [],
  "outgoing": [{"lane": 1, "color": 1}],
  "maxLane": 1
}
```

## 仓库操作

| 方法 | 参数 |
| --- | --- |
| `repo.switchAccount` | `{path, accountId, protocol}` |
| `repo.fetch` | `{path}` |
| `repo.pull` | `{path}` |
| `repo.push` | `{path}` |
| `repo.stage` | `{path, paths[]}` |
| `repo.unstage` | `{path, paths[]}` |
| `repo.discard` | `{path, files:[{path, untracked}]}` |
| `repo.commit` | `{path, message, amend?}` |
| `repo.stash.push` | `{path, message, includeUntracked}` |
| `repo.stash.apply/pop/drop` | `{path, index}` |
| `repo.branch.create` | `{path, name, base, switch}` |
| `repo.branch.switch` | `{path, name}` |
| `repo.branch.delete` | `{path, name, force}` |
| `repo.checkout` | `{path, target}` |
| `repo.conflict.resolve` | `{path, file, side: "ours"\\|"theirs"}` |
| `repo.conflict.inspect` | `{path, file}`，返回 base / ours / theirs / worktree |
| `repo.conflict.save` | `{path, file, content}`，写入并暂存解决结果 |
| `repo.conflict.undo` | `{path, file}`，恢复为未解决冲突态（merge / cherry-pick 进行中） |
| `repo.init` | `{path, remoteUrl}` |

## 代理

| 方法 | 参数 |
| --- | --- |
| `proxy.git.get` | – |
| `proxy.git.set` | `{url}` |
| `proxy.git.clear` | – |
| `proxy.system.get` | – |
| `proxy.system.set` | `{server}` |
| `proxy.system.clear` | – |

## Git 凭据（Windows 凭据管理器）

| 方法 | 参数 |
| --- | --- |
| `credentials.list` | – |
| `credentials.get` | `{target}` |
| `credentials.delete` | `{target}` |
| `credentials.clearGithub` | – |
| `credentials.store` | `{target, userName, secret, localMachine?}` |

## Agent 扩展与 ACP 调度

扩展配置保存在 `config.agentExtensions`。内置入口含 `@cursor`（`agent --trust acp`）、`@grok`（`grok agent stdio`）、`@codex`（`codex-acp`）等。握手顺序为 `initialize` → `authenticate`（如有）→ `session/new` → `session/prompt`。编排说明见 [AGENT_ORCHESTRATION.md](./AGENT_ORCHESTRATION.md)。

| 方法 | 参数 | 返回 |
| --- | --- | --- |
| `extensions.list` | – | 当前扩展列表（含启用状态） |
| `extensions.detect` | `{id?}` | `{statuses}` 本机可执行文件与版本探测 |
| `extensions.save` | `{extension}` | 保存后的扩展与配置 |
| `extensions.delete` | `{id}` | 删除自定义扩展 |
| `extensions.probeAcp` | `{id\|alias, cwd?}` | ACP `initialize`/`authenticate` 探测 |
| `extensions.models` | `{id\|alias, cwd?}` | 拉取 `session/new` 的 `configOptions`（模型等） |
| `agent.task.start` | `{alias\|id, prompt, repoPath?, filePath?, attachments?, configValues?, autoApprove?, autonomy?, parentId?, threadId?, displayPrompt?}` | 新建后台 ACP 任务；追问也走这里 |
| `agent.task.list` | `{limit?, repoPath?, threadId?, status?, includeArchived?}` | 合并本地实时任务、SQLite 索引历史与其它活跃宿主拥有的运行中任务（通过 owner 宿主命名管道拉取实时快照）；单行含 `ownerHostId`/`ownerHostKind`/`ownerHostOnline`/`crossHost`/`controlAvailable`，返回 `remoteHosts`/`remoteHostsQueried`/`remoteLiveTasks` |
| `agent.task.get` | `{id}` | 单个任务快照；任务属于其它宿主时按 `owner_host_id` 经命名管道代理到 owner，owner 离线时回退 SQLite 索引快照（`proxied=false`、`indexedFallback=true`、`ownerOffline=true`、`controlAvailable=false`） |
| `agent.task.permission` | `{taskId, outcome, optionId?}` | 回答 `session/request_permission`；跨宿主任务路由到 owner 宿主应答应答 |
| `agent.task.cancel` | `{id}` | 取消任务；跨宿主任务路由到 owner 宿主，owner 离线返回 `owner_host_unavailable` |
| `agent.task.pause` | `{id}` | 暂停运行中任务；跨宿主任务同样路由到 owner 宿主 |
| `agent.task.rollback` | `{id, steps?}` | 回退同一会话后续轮次；跨宿主任务路由到 owner 宿主 |

跨宿主任务控制：`agent.task.get` / `permission` / `cancel` / `pause` / `rollback` 在 `Dispatch` 入口检查 SQLite 中任务的 `owner_host_id`；若 owner 是另一个宿主则通过 `hosts` 表中登记的命名管道与 token 代理调用（带代理深度保护），owner 宿主的本地调用不再二次代理。独立运行的 `gitcore --mcp-server` 的 `kind=mcp` 宿主也会启动命名管道，使桌面端/其它宿主可以查看与控制在 MCP 进程内运行的任务。成功代理的响应附带 `proxied=true` 与 `ownerHostId`/`ownerHostKind`/`ownerHostOnline`；任务对象在跨宿主时标记 `crossHost=true` 与 `controlAvailable`。桌面 UI 的任务卡、抽屉与索引任务列表显示宿主导航徽标，owner 离线时禁用暂停/停止/权限按钮并提示只读索引快照。

追问统一走 `agent.task.start`：调用方把有界上文放进 `prompt`，并传 `parentId`/`threadId`；旧的 `agent.task.followUp` 已移除。追问若命中 `agentCapabilities.loadSession`，会先尝试 `session/load` 复用父任务会话，失败再回退 `session/new`。`attachments` 为绝对路径数组。调度时会根据 ACP `initialize` 返回的 `agentCapabilities.promptCapabilities` 自动转换：图片走 `image` block，音频走 `audio` block，文本/Office Open XML（docx/xlsx/pptx）优先提取文本，其余走 `resource` 或 `resource_link`。未声明的能力会自动降级，不会中断任务。

`autonomy` 为 `collaborate`（默认）/ `auto` / `unattended`。`auto` 会在首条指令前注入执行契约，并允许最多 2 次“确认式收尾”后的自动续跑；`unattended` 使用更强的自主契约，最多 4 次。自动续跑复用同一 ACP 会话继续 `session/prompt`，不会新建进程。`autoApprove=true` 时权限请求优先选择 `allow_always`（其次 `allow_once`），并对该任务后续请求持续生效；包含删除、强推、`git reset --hard` 等破坏性模式的请求仍会等待人工确认。若 ACP 在 `session/new` 返回 `modes`，客户端会自动避开 `ask`/`plan`，优先 `build`/`code`/`agent`。

任务状态：`queued` / `starting` / `running` / `waiting_permission` / `completed` / `failed` / `cancelled`。同一次最多运行 4 个任务，其余保持 `queued`；取消排队任务会立即转为 `cancelled`。桌面 GUI（Cursor Desktop 等）请用 `POST /app/openEditor`，不要当作 ACP 会话。

任务生命周期、自动权限接管与破坏性权限等待会写入 `data/logs/agent-audit.log`。子进程输出上限 32 MB，超出时相关结果会带 `truncated=true`。

## SSH

| 方法 | 参数 |
| --- | --- |
| `ssh.list` | – |
| `ssh.generate` | `{keyPath, comment, overwrite}` |
| `ssh.config.upsert` | `{host, hostName, user, identityFile}` |
| `ssh.test` | `{host}` |

## GitHub

| 方法 | 参数 |
| --- | --- |
| `github.test` | `{token}` |
| `github.listRepos` | `{token}` |
| `github.createRepo` | `{token, name, private, description, autoInit}` |

## 内嵌终端

终端接口不使用 `/rpc`，但同样需要 `X-GitCore-Token`。

| 接口 | 参数 | 说明 |
| --- | --- | --- |
| `POST /terminal/start` | `{cwd, shell?, cols, rows}` | 创建 ConPTY 会话，返回 `{terminal}` |
| `POST /terminal/input` | `{id, data}` | 写入键盘输入 |
| `POST /terminal/resize` | `{id, cols, rows}` | 调整终端尺寸 |
| `POST /terminal/read` | `{id, timeoutMs?}` | 长轮询读取输出，返回 Base64 `data` 与 `closed` |
| `POST /terminal/close` | `{id}` | 结束 Shell 并清理进程树 |
| `GET /terminal/list` | – | 当前会话列表 |
| `GET /terminal/stream?id=...` | – | 兼容的 chunked 输出流 |

Shell 只接受 `auto / pwsh / powershell / cmd`；每个仓库由前端限制终端数量（默认 4，可在设置调整）。

### 终端活动同步（供外部 MCP 服务读取）

| 方法 | 参数 | 说明 |
| --- | --- | --- |
| `terminal.blocks.sync` | `{repoPath, tabId, blocks:[…]}` | 把某标签页最近命令块合并写入数据目录 `terminal-blocks.json`（每标签页保留最近 20 条、每仓库 12 个标签页、最多 40 个仓库，最近更新的仓库排最前） |
| `terminal.evidence.sync` | `{packs:[…]}` | 整体写入 `evidence-packs.json`（最多 30 个证物袋，Markdown 超 65536 字节按 UTF-8 边界截断） |

两个方法均由前端即发即忘调用，失败不影响终端功能；`localStorage` 仍是前端权威数据源。读取方为 `gitcore --mcp-server`（详见 [MCP_SERVER.md](./MCP_SERVER.md)）。

上述同步现在同时写入 SQLite 索引（`artifacts` 的 `terminal_command` / `evidence_pack`、标签、证物 Markdown 内容文件与 24h grep 缓存），供 `agent.artifact.list`、`agent.grep.search` 与 MCP 新工具使用。

## Agent 索引、保留策略与全局 grep

SQLite 主库位于 `<dataDir>/gitmanager.db`（WAL 模式）；大型正文/附件留在文件系统，由 `content_index` / `content_links` 索引并在过期后按引用清理。完整设计见 [AGENT_INDEX_ARCHITECTURE.md](./AGENT_INDEX_ARCHITECTURE.md)，全部方法签名见 [RPC_REFERENCE.generated.md](./RPC_REFERENCE.generated.md)。

| 方法 | 参数 | 说明 |
| --- | --- | --- |
| `system.resources` | – | 当前硬件档位（`low` / `balanced` / `high`）、内存/显存检测、并发/尾部缓冲预算与索引状态 |
| `agent.index.status` | – | 索引就绪状态、库路径、宿主、计数、内存与占用配置 |
| `agent.index.diagnostics` | `{deep?}` | 运维诊断：DB/WAL/SHM 大小、页数/空闲页、表计数、存储占用、待过期数量、最近清理结果、备份列表、磁盘剩余与 SQLite `quick_check` / `integrity_check` |
| `agent.index.backup` | `{path?}` | 通过 SQLite Backup API 生成一致快照；默认写入 `dataDir/backups/gitmanager-<时间>-<随机>.db` |
| `agent.index.backups` | – | 列出最近备份（名称、路径、大小、修改时间） |
| `agent.index.restore` | `{path\|name, confirm}` | 校验备份后先自动保存 `pre-restore-*.db`，再通过 SQLite Backup API 恢复主库并重建全局状态；必须 `confirm=true` |
| `agent.index.orphans` | `{apply?}` | 扫描/清理 `storage/transcripts|evidence|context|checkpoints` 与 `cache/grep` 下未被索引引用的孤儿文件及无引用 `content_index` 行；`apply=false` 为预览，绝不触碰源数据与原始附件 |
| `agent.retention.get` / `set` | `set`: `{subagentPayloadMs?, mainPayloadMs?, skeletonMs?, graceMs?, grepMaxDocBytes?, grepQuotaBytes?, maxConcurrentAgents?, admissionMinFreeMb?, taskMemoryLimitMb?, profileOverride?}` | 读取/调整保留策略；grep TTL 固定 24h 不可改 |
| `agent.index.sweep` | `{now?, includeGrep?}` | 执行过期清理：载荷 TTL → 骨架、过期骨架/产物/上下文删除、内容文件 GC、24h grep 清理；`now` 用于测试虚拟时钟 |
| `agent.context.sync` | `{snapshots:[{threadId, pinned?, digest?, coveredIds?, turns?, tokenEstimate?, createdAt?}]}` | 同步前端线程上下文快照（`agentContext.ts` 自动镜像）；支持跨 Bot 交接 |
| `agent.context.get` | `{threadId}` | 读取线程上下文快照（含 pinned/digest 正文与覆盖节点） |
| `agent.compaction.record` | `{threadId, fromNodeId?, toNodeId?, foldedNodeIds?, digest?, tokensBefore?, tokensAfter?}` | 单独记录上下文压缩事件与摘要 |
| `agent.checkpoint.capture` | `{repoPath, phase?, maxFileBytes?, maxTotalBytes?, maxPatchBytes?}` | v2 真实工作区快照：采集 `git diff --cached --binary`（暂存补丁）、`git diff --binary`（未暂存补丁）、未跟踪文件（base64 有界，单文件 2 MB / 合计 8 MB 默认，超限标记 `truncated` 与 `restoreAvailable=false`）、文件状态与警告，写入 `storage/checkpoints/captures/<captureId>.json` 并返回轻量摘要（不把大补丁回传前端） |
| `agent.checkpoint.sync` | `{taskId, threadId?, repoPath?, baselineCaptureId?, afterCaptureId?, baselineCapture?, afterCapture?, baseHeadOid?, baseBranch?, baseDirtyPaths?, baseFileSnapshots?, afterHeadOid?, headMoved?, changedFiles?, capturedAt?, completedAt?}` | 写入检查点 v2 快照（`snapshot_ref` 指向 `storage/checkpoints/<task>.json`，基线 staged/dirty 补丁分别链接 `staged_patch_ref`/`dirty_patch_ref`）；带 `completedAt` 时自动采集 after 状态（当前工作区补丁/未跟踪文件）供对比与回滚；兼容旧版字面量 `baseFileSnapshots` |
| `agent.checkpoint.validate` | `{checkpointId}` | 校验仓储、基线提交、v2 基线补丁/未跟踪快照、路径安全、载荷可用性（`restoreAvailable`）与可选 after 状态，返回逐项 `checks`、`valid`、快照版本/字节数/未跟踪数量/警告 |
| `agent.checkpoint.restore` | `{checkpointId, state?: "baseline"\|"after", branch?, targetPath?, accountId?, applySnapshots?}` | 从基线提交（`state=after` 使用 after 头部提交）新建分支/worktree；按序 `git apply --binary --index` 暂存补丁、`git apply --binary` 未暂存补丁、写入有界未跟踪文件（含二进制），兼容旧版 `baseFileSnapshots`；失败时清理新 worktree；绝不改动原工作区 |
| `agent.checkpoint.rollback` | `{checkpointId?\|nodeId?, state?, branch?, targetPath?, accountId?, applySnapshots?}` | 任意节点/检查点安全回滚：解析节点关联检查点（直接 `checkpoint_id` → 同任务检查点 → 节点创建前最近检查点 → 线程最新检查点），在新分支/worktree 重建目标状态并返回 `rollback=true`/`sourceNodeId`，不改动原工作区 |
| `agent.checkpoint.compare` | `{fromCheckpointId?\|fromNodeId?, toCheckpointId?\|toNodeId?, mode?: "after"\|"current"\|"checkpoint"}` | 对比两个检查点，或默认对比基线 vs after 快照（无 after 时实时采集当前工作区）；返回 HEAD/补丁变化、文件级 `diffs`（added/removed/modified，含未跟踪哈希与状态）与计数 |
| `agent.usage.report` | `{days?, fromMs?, repoPath?, alias?, model?}` | 统一用量报表：以 `usage_daily` 长期日聚合为主、`usage_records` 补充近期明细/上下文峰值，支持按仓库/Agent/模型筛选；返回 `totals`（含成功率/平均耗时）、`previousTotals`、`facets`、`byAgent`/`byModel`/`byRepo`、`daily`、`recent`（含 `payloadState`/`summary`/`transcriptAvailable`）以及 `activeTasks`/`indexedTasks` |
| `agent.usage.export` | `{mode: "daily"\|"tasks", days?, fromMs?, repoPath?, alias?, model?, path?}` | 导出 UTF-8 BOM CSV（日聚合或任务明细），默认写入 `dataDir/exports/usage-<mode>-<时间>-<随机>.csv` |
| `agent.events.poll` | `{afterSeq?, limit?, includeSelf?}` | 轮询跨进程任务事件表（默认只返回其它宿主事件，用于跨宿主实时镜像与诊断） |
| `agent.thread.list` / `get` / `timeline` | `list`: `{repoPath?, includeArchived?, limit?}`；`get`/`timeline`: `{id, limit?}` | 线程列表、详情与节点时间线（节点/任务/产物/检查点/上下文/压缩） |
| `agent.thread.archive` / `unarchive` / `delete` | `{id}`；`delete`: `{id, force?}` | 线程归档/取消归档/删除；归档级联保护子树；删除归档需 `force=true` |
| `agent.task.records` | `{threadId?, repoPath?, status?, includeArchived?, limit?}` | 索引中的任务记录列表 |
| `agent.task.archive` / `unarchive` / `delete` | `{id}`；`delete`: `{id, force?}` | 单任务归档/取消归档/删除 |
| `agent.task.list` | `{limit?, repoPath?, threadId?, status?, includeArchived?}` | 合并本地实时任务、SQLite 索引历史与其它活跃宿主拥有的任务实时快照；`indexed` 任务自动加载输出/思考尾部与提示词，骨架任务带 `payloadState`/`summary`/`archivedAt`；返回 `tasks`、`indexedTotal`、`remoteHosts`、`remoteHostsQueried`、`remoteLiveTasks` 与 owner 状态字段 |
| `agent.task.get` | `{id}` | 优先实时任务快照并按 owner 宿主代理；管理器清空/重启或 owner 离线时回退 SQLite 索引读取历史任务与可读正文 |
| `agent.task.history` | `{query?, repoPath?, threadId?, status?: ""\|"running"\|"completed"\|"failed"\|<status>, includeArchived?, limit?, offset?}` | SQLite 索引任务的分页/搜索历史：`query` 匹配 id/别名/仓库/模型/摘要/错误/提示词预览；返回 `tasks`（含有界正文/摘要/归档/骨架状态）、`total`、`shown`、`offset`、`limit`、`hasMore` |
| `agent.task.transcript` | `{taskId, kind?, offset?, limit?}` | 窗口读取流式 transcript（`output` / `prompt` / `thought`） |
| `agent.task.records` | `{threadId?, repoPath?, status?, includeArchived?, limit?}` | 索引中的任务记录原始列表（含 `payloadState`、`summary`、`outputRef` 等） |
| `agent.node.list` / `restore` | `restore`: `{nodeId, restoreWorktree?, branch?, targetPath?, accountId?, state?}` | 节点列表；从节点 Fork 新线程与 `restore` 节点并克隆上下文/检查点引用；`restoreWorktree=true` 时解析节点关联检查点并重建新 worktree |
| `agent.artifact.list` / `sync` / `archive` / `unarchive` / `delete` | `list`: `{kind?, threadId?, taskId?, includeArchived?, limit?}`；`sync`: `{artifacts:[{id, kind, title, summary, status, verdict, authorAlias?, authorExtensionId?, authorModel?, repoPath?, tags?:[{namespace,value}]}]}` | 产物（评审/红蓝对抗/赛马/证物/终端命令等）列表、前端历史镜像与生命周期管理；来源模型、验证结果写入标签 |
| `agent.record.archive` / `delete` | `{entityType, id, archived? / force?}` | 通用实体归档/删除（`thread` / `task` / `node` / `artifact` / `context_snapshot` / `checkpoint` / `compaction_record`） |
| `agent.grep.index` | `{sourceType?, sourceId?, title?, text, mime?}` | 写入全局 grep 热缓存（单文档上限与总配额，强制 24h 过期） |
| `agent.grep.search` | `{query, mode?: "literal"\|"regex"\|"fts", sourceType?, limit?}` | 搜索 grep 缓存；literal 为大小写不敏感字面匹配，regex 为行级正则，fts 为关键词召回 |
| `agent.grep.stats` | – | grep 缓存数量、字节数、配额、TTL 与过期数量 |
| `agent.globalState.get` | – | 生成并返回 `data/state/global-state.json` 共享全局状态 |
| `agent.asset.index` | `{path, ownerType?, ownerId?, kind?, authorAlias?, authorModel?}` | 索引媒体/文档等源数据文件：只记录位置、大小、哈希、MIME 等元数据，不复制内容、不删除源文件；`/app/attachment` 上传的附件会自动索引 |
| `agent.asset.list` | `{kind?, ownerType?, ownerId?, includeArchived?, limit?}` | 列出源数据索引（`image` / `video` / `audio` / `document` / `file`） |
| `agent.hosts.list` / `agent.host.status` | – | 活跃宿主/代理通道与完整索引状态 |

保留策略默认值：子代理载荷 30 分钟、主代理载荷 48 小时、骨架 30 天、宽限期 10 分钟、grep 强制 24 小时；单任务输出/思考 transcript 上限默认按档位为 64 / 128 / 256 MB（可用 `maxTranscriptBytes` 覆盖）；OpenCode ACP 的输出 token 上限默认 131072（可用 `openCodeOutputTokenMax` 或环境变量 `OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX` 覆盖，用于避免 OpenCode 默认 32000 输出上限被 reasoning 占满）；Fusion 子代理的模型上下文窗口默认限制为 256000 tokens（可用 `subagentContextTokens` 覆盖，单模型任务不受此限制）；并发与尾部缓冲按硬件档位自动选择（≤8 GB 内存默认 `low`：并发 2、输出尾部 128 KB、思考尾部 32 KB、内存步骤 200、单任务内存阈值 2 GB、SQLite 缓存 8 MB）。`low` 档/低显存会自动通知前端停用皮肤动画、背景视频循环、模糊等高成本效果。

## 应用辅助接口

| 接口 | 说明 |
| --- | --- |
| `POST /dialog/folder` | 原生选择文件夹，返回 `{path}` |
| `POST /dialog/file` | 原生选择文件，返回 `{path}` |
| `POST /app/attachment` | 原始字节。请求头 `X-File-Ext`、`X-File-Name`（百分号编码）。写入 `attachments/`，返回 `{ok, path, name}`。图片约 30 MB，音频/文档约 25 MB，视频约 100 MB |
| `POST /app/openPath` | `{target}` |
| `POST /app/openExternal` | `{url}` |
| `POST /app/showInFolder` | `{target}` |
| `POST /app/openTerminal` | `{target}` |
| `POST /app/openEditor` | `{target, editor}` |
| `POST /app/heartbeat` | 页面心跳 |
| `POST /app/quit` | 停止核心并关闭窗口 |
| `GET /api/version` | 版本 |
| `GET /static` | `web/` 下的静态文件 |
