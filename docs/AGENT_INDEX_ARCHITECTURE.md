# Agent 索引、缓存与调度架构

> 分支：`refactor/opencode-architecture`。本文是进入实现前的设计基线，覆盖 SQLite 索引层、TTL/归档、上下文骨架、节点快照与回溯、全局 grep、跨 Bot 共享状态、多进程宿主模型以及低配机器（8 GB 内存 / 2 GB 显存）的资源治理。

## 实现状态（v1，已落地）

- **核心模块**：`core/src/agent_index.{hpp,cpp}`（SQLite 表/迁移/保留策略/线程-任务-节点-上下文-产物/用量/grep/全局状态/资源档位/并发槽位）、`core/src/host_ipc.{hpp,cpp}`（桌面宿主命名管道代理 + MCP 客户端转发）、`core/src/acp.cpp`（transcript 流式落盘、尾部有界、事件 100ms 合并、子进程 stdout 有界队列/背压/单行上限、任务内存 Watchdog、全局并发槽位与内存准入、任务快照入库）、`core/third_party/sqlite/`（SQLite 3.49.1 amalgamation，WAL + FTS5，`gmsqlite` 静态库同时链接 `gitcore` 与 `GitNative`）。
- **落盘位置**：`<dataDir>/gitmanager.db`、`storage/transcripts/`、`storage/context/`、`storage/evidence/`、`cache/grep/<yyyymmdd>/`、`state/global-state.json`；旧 `agent-tasks.json` 在新库为空时自动导入，`terminal-blocks.json` / `evidence-packs.json` 继续写入兼容旧 MCP 路径并同步索引。
- **已实现行为**：
  - 子代理载荷 30 分钟 / 主代理载荷 48 小时 / 骨架 30 天 / 宽限 10 分钟（RPC 可调，任务级默认按 main/subagent 角色）；thread 仍有运行中任务时不会清理该 thread 的载荷，thread 结束后按角色重新计算载荷到期时间；单任务输出/思考 transcript 受 `maxTranscriptBytes` 硬上限约束；过期清理只删载荷与索引文件，保留 task/node 骨架；归档级联保护，取消归档不复活已删载荷，删除归档需 `force=true`。
  - 任务完成创建 `task_start`/`task_end` 节点、用量原始与日聚合；`agent.node.restore` 以新线程 + `restore` 节点 + `restored_from` 关系 Fork，并克隆最新上下文快照。
  - 24h 强制过期 grep 缓存（单文档/总配额 + 最旧淘汰 + FTS5/contentless；literal/regex 行级扫描、fts 关键词召回）；任务输出、证物袋、终端命令自动入缓存。
  - 源数据索引 `source_assets`：`/app/attachment` 上传与 `agent.asset.index`（MCP `agent_asset_index`）只记录位置/哈希/MIME/大小/归属，不复制内容也不删除源文件；过期或删除只清理索引行。
  - 前端评审/红蓝对抗/赛马历史自动通过 `agent.artifact.sync` 镜像到 `artifacts` 与 `tags`（kind/repo/status/alias/verdict/verify），记录作者别名、模型与验证/门禁标签；`agent.artifact.list` 可查询来源与验证结论。
  - 前端 Git 基线/改动快照通过 `agent.checkpoint.capture` + `agent.checkpoint.sync` 写入 v2 检查点：`snapshot_ref` 保存快照 JSON（带基线/after 捕获、`git diff --cached --binary` 暂存补丁、`git diff --binary` 未暂存补丁、有界 base64 未跟踪文件与警告），`staged_patch_ref`/`dirty_patch_ref` 链接独立补丁内容；`completedAt` 同步自动采集 after 状态。`agent.checkpoint.validate` 校验基线提交、v2 载荷完整性、路径安全与可用性（超限/冲突标记 `restoreAvailable=false`）；`agent.checkpoint.restore` 在新分支/worktree 中真实应用 staged/dirty 补丁与未跟踪文件（失败自动清理）；`agent.checkpoint.rollback` 支持按检查点或任意节点解析关联检查点并安全重建 worktree；`agent.checkpoint.compare` 支持任意两检查点或基线/after/当前工作区对比。全流程不修改原工作区，UI 提供校验、对比、恢复与节点回滚入口。
  - 跨宿主任务事件：任务控制/状态事件写入 `task_events`（不含流式 chunk，载荷有界、30 分钟清理）；桌面宿主后台线程按 `seq` 轮询其它宿主事件并通过 `AgentTaskManager::EmitMirroredEvent` 推送到 WebView2/事件接收端（镜像事件带 owner 宿主标签，可控制时 `controlAvailable=true`），`agent.events.poll` 提供诊断与测试；双宿主测试验证第二个宿主可读取另一宿主任务事件。
  - 跨宿主任务控制：`agent.task.get`/`permission`/`cancel`/`pause`/`rollback` 统一按 `tasks.owner_host_id` 经宿主命名管道代理到任务 owner；`agent.task.list` 对运行中跨宿主任务拉取 owner 的实时快照（含 `pendingPermission`）并返回 `remoteHosts`/`remoteLiveTasks`；owner 离线时 `agent.task.get` 回退 SQLite 索引快照（`ownerOffline=true`、`controlAvailable=false`），控制调用返回 `owner_host_unavailable`。独立 `--mcp-server`（`kind=mcp`）也注册命名管道，桌面端可查看、应答权限与取消 MCP 进程拥有的任务；任务卡/抽屉/索引列表显示宿主徽标并在离线时禁用控制按钮。
  - MCP 安全策略：`gitcore --mcp-server` 支持仓库白名单（`--mcp-allow-repo` / `GITMGR_MCP_ALLOW_REPOS`，覆盖仓库工具、终端同步、索引线程/任务/检查点/全文检索/资产路径）、只读模式（`--mcp-read-only` 阻止任务派发/控制、资产登记与检查点恢复/回滚）、默认密钥脱敏（API key/Token/密码/Bearer/JWT/私钥/URL 凭据）与 JSONL 审计日志 `logs/mcp-audit.log`（记录放行/拒绝/错误，脱敏参数且不记 prompt/正文）；新增 `agent_checkpoints`/`agent_checkpoint_validate`/`agent_checkpoint_compare`/`agent_checkpoint_restore`/`agent_checkpoint_rollback`/`agent_task_pause`/`agent_queue_status`/`mcp_policy_status` 工具及 `gitmgr://agent/checkpoints` 资源。白名单为空时保持历史兼容，详见 MCP 文档。
  - 前端界面：Agent Hub 新增「索引与归档」页签（IndexPanel）展示索引/存储/资源档位/保留策略/宿主，管理会话归档/删除、节点时间线与 Fork 恢复/节点回滚 worktree、检查点校验/对比/恢复（显示校验项、v2 补丁与未跟踪数量、对比差异与恢复 worktree 路径）、任务记录与正文读取（输出/提示词/思考）、产物与源数据的归档/删除以及过期清理；任务记录支持关键词搜索与状态筛选，检查点对比可选任意目标检查点，图标按钮带无障碍标签；「用量与额度」页重构为统一 SQLite 持久化报表：以 `usage_daily` 日聚合保证原始记录过期后计数不缺失，补充按 Agent/模型/日统计、任务状态/上下文用量/成本，并可读取近期任务正文。
  - 统一 Agent 任务读取：`agent.task.list` / `agent.task.get` 合并实时任务管理器与 SQLite 索引历史，并用索引内容补全本地恢复快照中被截断的正文；`agent.task.history` 支持 offset 分页、状态分组、仓库/关键词搜索（`tasks.prompt_preview` 与 summary/error/model/alias/repo/id）并返回 `total/hasMore`；Agent 工作台接入后端分页历史、搜索框、仓库筛选、归档显示切换与“加载更多”，实时任务覆盖在历史结果之上；本地管理器清空或重启后仍可列出历史任务并加载输出/思考尾部与提示词，骨架任务明确标记且显示摘要；任务卡展示归档/骨架状态与内容截断提示并周期刷新（5s），用量页 15s 自动刷新并显示近期任务摘要与正文查看器。
  - 用量分析增强：`agent.usage.report` 支持 repo/alias/model 筛选、facet 列表、按仓库统计、成功率/平均耗时、上一周期汇总；`agent.usage.export` 导出日聚合/任务明细 CSV（UTF-8 BOM，默认写入 `exports/`）；UsagePage 增加筛选器、按仓库表、环比摘要、CSV 导出按钮与本地任务数/成本预算提醒（localStorage `gitmgr.usageBudget.v1`）。
  - 运维与可观测：`agent.index.diagnostics` 汇总 DB/WAL 大小、表计数、待过期数量、最近清理统计、磁盘余量与完整性检查；`agent.index.backup/backups/restore` 使用 SQLite Backup API 做一致备份/恢复（恢复前自动 pre-restore 快照，需 `confirm=true`）；`agent.index.orphans` 先预览再清理生成目录中的孤儿文件与孤立内容索引行，不触碰源数据。IndexPanel 提供保留策略/并发/准入/内存阈值可视化编辑与保存、完整性检查、备份/恢复、孤儿清理和清理统计。
  - 全类别产物索引：评审、红蓝对抗、赛马历史自动镜像为 `artifacts` 并打上模型/别名/门禁/验证标签；证物 Markdown 与终端命令块同步入库。
- **后续可选增强**：FTS 清理限速细化（当前按小批次在 sweep 中执行）、MCP 对外暴露检查点恢复/对比/回滚工具、更多跨宿主事件订阅策略；当前设计闭环项均已实现并通过测试。

## 1. 目标与非目标

### 目标

- SQLite 只做**索引、元数据和生命周期**，不保存大正文/多媒体内容；正文留在文件系统，索引记录位置、哈希、归属与保留状态。
- 子代理与主代理的重内容有 TTL；到期只删载荷，**保留 Fusion 式内容骨架**和关键节点，不丢身份、摘要、关系与回溯线索。
- 归档记录永久保留（直到手动删除）；取消归档回到缓存策略；支持按会话、任务、节点、文件单独管理。
- 支撑多 ACP 子代理协作：节点/检查点可追踪，可恢复上下文、Git 基线与 fork 新分支；不假装能回滚外部副作用。
- 全局 grep 索引，强制 24 小时过期并带配额，防止膨胀。
- 评审、红蓝对抗、赛马、证物袋、终端命令等全部纳入同一索引与来源/验证标签体系。
- 生成有界、只读的全局状态文件，供 `@bot` 切换和外部 Agent 理解上下文、按需检索。
- 外部 MCP 服务（`gitcore --mcp-server`）在桌面宿主存在时优先代理任务控制，同时具备独立运行与数据库队列兜底能力。
- 在 8 GB 内存、2 GB 显存级别的机器上保持流畅、可预期，不因长任务/多 Agent/大输出打满内存造成系统卡死。

### 非目标

- 不把 `config.json`、账号、扩展配置、Windows 凭据、UI 偏好（主题/布局/快捷键/打开的页签/本地语言）迁移进数据库。
- 不在库里存图片、视频、音频、完整附件、完整 Diff 或方法正文 BLOB。
- 不做分布式调度器、跨机同步、优先级抢占、自动重放有副作用的中断任务。
- 不承诺回滚外部 ACP provider 的内部会话状态或已发生的副作用（push、删文件、网络请求、外部进程）。
- 不控制第三方 ACP CLI 自身的内存占用，只通过并发预算、准入控制、监控与取消保护整机。

## 2. 数据分层与位置

| 层 | 存储 | 生命周期 |
| --- | --- | --- |
| 配置与 UI 偏好 | `config.json`、localStorage | 不参与本次过期机制 |
| 源数据索引 `source_assets` | SQLite 元数据（路径、sha256、MIME、尺寸/时长、归属） | 跟随任务/会话策略；归档保护；**不删除用户原始源文件** |
| 内容索引 `content_index` + `content_links` | SQLite 元数据；正文文件放文件系统 | 载荷按 TTL；被归档引用时受保护 |
| 全局 grep 热缓存 | SQLite FTS + `data/cache/grep/` 文本副本 | **强制 24 小时**，不可归档/续期 |
| 领域索引 | `threads` / `tasks` / `nodes` / `checkpoints` / `context_snapshots` / `compaction_records` / `artifacts` / `usage_*` | 载荷与骨架分离，归档永久 |
| 归档正文 | 数据目录归档区（受 `content_links` 保护） | 永久，手动删除 |
| 全局状态视图 | `data/state/global-state.json` | 由 DB 生成、原子替换、只读、有界 |
| 会话实时事件 | `task_events` | 控制事件 + 合并后的增量批次，终态后快速清理，不是历史真源 |

数据目录默认 `%APPDATA%\GitAccountSwitcherV2\`（继续沿用现有探测顺序），新增：

```text
data/
  gitmanager.db                  SQLite 主库（WAL）
  storage/objects/<xx>/<sha256>   app 生成载荷（transcript/diff/patch/context 等）
  cache/grep/<yyyymmdd>/          24h grep 文本副本
  state/global-state.json         只读全局状态视图
  archive/                        归档正文（可由 objects/ 就地保护，不强制搬家）
  logs/                           现有日志
  attachments/                    现有附件目录
```

`storage_roots` 表记录每个根目录的绝对路径、类型和用途；`content_index`/`source_assets` 存 `root_id + rel_path`，不依赖单一绝对路径。

## 3. SQLite 数据模型

使用 SQLite amalgamation 静态编入 `gitcore`/`gitnative` 共享核心库，WAL 模式、`foreign_keys=ON`、`busy_timeout`、`PRAGMA user_version` 迁移。公共生命周期列：`created_at`、`updated_at`、`expires_at`（NULL 表示永不过期）、`archived_at`（NULL 表示未归档）、`retention_override_ms`（仅覆盖所需层级）。

### 3.1 宿主与运行锁

- `hosts(host_id PK, kind, pid, pipe_name, started_at, heartbeat_at, lease_expires_at)`
- `runtime_locks(name PK, owner_host_id, epoch, expires_at)`：sweeper 租约等单实例任务。

### 3.2 会话、任务与用量

- `threads(id PK, repo_path, title, status, summary, created_at, updated_at, last_activity_at, expires_at, archived_at)`
  - 逻辑会话链（对应现有 `threadId`），跨 follow-up / 跨 ACP 交接。
- `tasks(id PK, thread_id FK, parent_task_id, root_task_id, role, alias, extension_id, model, repo_path, worktree_path, branch, status, stop_reason, error, prompt_ref, output_ref, thought_ref, summary, payload_state, autonomy, auto_approve, created_at, started_at, finished_at, duration_ms, expires_at, retention_override_ms, archived_at)`
  - `role`: `main` | `subagent`；`payload_state`: `full` | `skeleton`；`summary` 为有界结构化摘要。
  - 仅保存有界摘要和引用，不保存完整输出正文。
- `usage_records(id PK, task_id, thread_id, alias, extension_id, model, repo_path, status, duration_ms, input_tokens, output_tokens, total_tokens, context_size, cost_amount, currency, created_at, expires_at)`：原始调用记录，跟随 TTL/归档。
- `usage_daily(day, alias, extension_id, model, repo_path, tasks, failed, duration_ms, input_tokens, output_tokens, total_tokens, cost_amount, currency, PK(day, alias, extension_id, model, repo_path))`：长期聚合，不随载荷 TTL 删除。

### 3.3 节点、检查点与上下文

- `nodes(id PK, thread_id, task_id, parent_node_id, seq, depth, kind, status, title, summary, actor_type, role, alias, extension_id, model, content_ref, input_ref, output_ref, diff_ref, checkpoint_id, context_snapshot_id, created_at, updated_at, expires_at, archived_at)`
  - `kind`: `session_start` / `task_start` / `prompt` / `context_inject` / `tool_step` / `permission` / `compaction` / `handoff` / `spawn_subagent` / `checkpoint` / `restore` / `review` / `validation` / `race` / `task_end`。
  - 主链追加树（`parent_node_id` + `seq`），不允许回写成环。
- `node_relations(src_node_id, dst_node_id, relation, created_at, PK(src_node_id, dst_node_id, relation))`
  - 跨节点关系：`spawned` / `handoff_to` / `restored_from` / `derived_from` / `validates` / `refutes`。
- `checkpoints(id PK, node_id, thread_id, task_id, git_head_oid, git_branch, worktree_path, snapshot_ref, dirty_patch_ref, staged_patch_ref, context_snapshot_id, restore_available, created_at, expires_at, archived_at)`
  - 稀疏创建：任务起止、跨 ACP 交接、压缩、危险操作前、显式 `/checkpoint`；不逐工具步骤打补丁。
- `context_snapshots(id PK, thread_id, node_id, pinned_ref, digest_ref, turns, token_estimate, created_at, expires_at, archived_at)`
  - `covered_node_ids` 通过关联表或紧凑 JSON 记录被折叠节点；摘要文本可保存在有界列或内容文件引用。
- `compaction_records(id PK, thread_id, from_node_id, to_node_id, folded_node_ids, digest_ref, tokens_before, tokens_after, created_at, expires_at)`
  - 独立清理策略；不影响原始节点与归档记录。

### 3.4 内容与附件

- `storage_roots(id PK, kind, label, root_path, created_at)`
- `content_index(id PK, sha256, root_id, rel_path, kind, mime, size_bytes, created_at, last_accessed_at)`
  - `kind`: `prompt` / `output` / `thought` / `transcript` / `diff` / `patch` / `context` / `evidence` / `artifact`。
  - 正文文件按任务/轮次合并存储并分段（如 4–8 MB/段），避免每节点、每 chunk 一个文件。
- `content_links(content_id, owner_type, owner_id, role, expires_at, archived, PK(content_id, owner_type, owner_id, role))`
  - 支持多引用；载荷过期只清除链接中非归档的正文引用，内容文件在所有有效引用清零后才物理删除。
- `source_assets(id PK, sha256, root_id, rel_path, kind, mime, size_bytes, width, height, duration_ms, owner_type, owner_id, author_alias, author_model, tags_summary, created_at, expires_at, archived_at)`
  - 图片、视频、音频、文档等源数据只做索引；`speech`/缩略图等缓存属另层，不改变源文件。

### 3.5 通用产物、标签与关系

- `artifacts(id PK, kind, thread_id, task_id, node_id, title, summary, status, verdict, author_type, author_alias, author_extension_id, author_model, source_task_id, created_at, updated_at, expires_at, archived_at)`
  - 统一纳入：`review`、`redteam`、`race`、`evidence_pack`、`terminal_command`、`diff`、`claim`、`terminal_output` 等。
  - 详细内容/原始输出走 `content_refs`，骨架保留摘要、结论、来源和标签。
- `tags(entity_type, entity_id, namespace, value, PK(entity_type, entity_id, namespace, value))`
  - 固定命名空间：`kind`、`model`、`alias`、`extension`、`verdict`、`verify`、`repo`；自由标签后续再开。归档状态以 `archived_at` 为准，查询时派生 `archive` 过滤，不双写。
- `entity_relations(src_type, src_id, relation, dst_type, dst_id, created_at, PK(...))`
  - `authored_by` / `claims` / `validates` / `refutes` / `derived_from` / `spawned` / `restored_from` / `supersedes`。
  - 验证信息区分「模型声明」和真实依据：记录作者、验证者、方式（测试/人工/模型评审）、结果与证据引用；不把模型自述当作事实。

### 3.6 Grep 热缓存

- `grep_docs(id PK, source_type, source_id, root_id, rel_path, sha256, bytes, line_count, mime, created_at, expires_at)`
  - `expires_at = created_at + 24h`，**强制且不可延长期限/归档**。
- `grep_fts`：FTS5 虚表（关键词召回用）；字面 grep/正则/中文子串按 `grep_docs.rel_path` 的行级扫描确认，避免把 FTS 当 grep。
  - 有单文档上限、总配额和 LRU 淘汰；超过配额先删旧/低价值文档。过期由 sweeper 同步删 FTS 行与文本文件。

### 3.7 实时事件

- `task_events(seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id, owner_host_id, event, payload, payload_ref, created_at, expires_at)`
  - 控制事件（created/status/permission/usage/completed 等）与合并后的增量文本批次（单行有界，如 ≤16 KB）。
  - 仅用于跨进程/前端同步与 `agent_wait`，不是历史真源；终态后按短期（如 10 分钟或最长 24 小时）清理；完整文本在 transcript 文件。
- 索引：`task_events(seq)`、`(task_id, seq)`。

## 4. 生命周期、TTL、骨架与归档

### 4.1 三层状态

- `full`（完整载荷 + 骨架）→ 载荷 TTL 到期 → `skeleton`（仅骨架，正文引用按引用计数清理）→ 骨架保留期结束/手动删除 → 物理删除。
- 归档：`archived_at` 非空即永久（`expires_at = NULL`，清理器跳过），保护其引用的正文文件；取消归档回到载荷/骨架策略，TTL 从取消时刻重算。归档后骨架不丢；若归档前载荷已过期，只能保留骨架并标记 `payload_state=skeleton`。

### 4.2 默认时间参数（可配置、任务级可覆盖）

| 项 | 默认值 | 说明 |
| --- | --- | --- |
| 子代理载荷 TTL | 30 分钟 | 从 `finished_at`/`last_activity_at` 计算；仅清重载荷，保留骨架 |
| 主代理载荷 TTL | 24–48 小时（默认 48 小时） | 任务级覆盖可调长；归档永久 |
| 会话/骨架 TTL | 30 天（可配置；归档永久） | 防止骨架无界增长；低配配置可缩短 |
| 压缩/折叠原始正文 | 随所属载荷 TTL | `compaction_records` 自身独立清理；digest 保留 |
| grep 热缓存 | 强制 24 小时 | 不可归档、不可续期 |
| 过期宽限窗口 | 如 10 分钟（可配置） | 到期先标记待清理，期间可归档/读取；之后物理删除 |
| 原始 usage 记录 | 随任务/会话 TTL | 日聚合长期保留 |

### 4.3 骨架保留（Fusion 式）

- 会话：标题、仓库、状态、参与 Bot/模型、父子与交接关系、摘要与关键决策。
- 任务：身份、别名、extension、模型、角色（main/subagent）、状态、停止原因、时间与耗时、tokens/成本、最终结果摘要（有界）、标签与验证结论。
- 节点：保留关键节点及轻量工具步骤索引（标题/状态/计数），高频流式事件与载荷删除。
- 上下文：保留 `digest`、固定事实、被折叠节点列表；原始 prompt/transcript 删除。
- 检查点：保留元数据；补丁载荷过期后置 `restore_available=false`，UI 明确提示无法完整恢复。
- 产物：保留摘要、结论、来源、验证关系、关键路径；原始输出/日志过期。

### 4.4 计时与保护规则

- 运行中（queued/starting/running/waiting_permission）任务永久钉住，不参与过期。
- 只在非运行态计算载荷 TTL；运行中长任务不因超过创建时间被清理。
- 清理前按引用保护：只要任一链接/祖先记录已归档或仍在保留期，不删共享正文文件。
- 用户原始源文件（仓库/附件中的图片、视频等）**不因索引过期而删除**。
- 计时统一走可注入时钟接口，测试使用虚拟时间。

## 5. 全局状态文件与跨 Bot 上下文

- `data/state/global-state.json` 由 DB 生成（去抖批量、临时文件 + 原子替换），**只读**，agent/前端不可直接改；内容有硬上限。
- 内容：schema 版本、`generated_at`/`state_epoch`、索引与目录位置（DB、objects、grep、archive）、保留策略、可用 ACP 列表及模型、活跃线程摘要、每线程最新检查点/上下文快照引用、最近关键节点与未解决阻塞（权限等待等）、归档/标签统计。
- `@bot` 切换注入预算：固定事实 + `context_snapshot` 摘要 + 子代理骨架摘要 + 最近关键节点 + 可用按需检索入口；详细节点/原文通过索引工具或 MCP 查询，不整文件塞入 prompt。
- 引用读取时校验 `state_epoch`/存在性；过期引用返回明确提示并可按需重建 grep/读取文件。
- 压缩记录单独清理；关键节点、检查点和归档不被压缩逻辑删除。

## 6. 多进程宿主模型（桌面 / MCP 混合）

### 6.1 角色

- **数据面**：所有进程直接读 SQLite（WAL）与文件；读取不代理。
- **执行面**：每个运行任务有唯一 `owner_host_id` + `owner_epoch`；只有 owner 能更新该任务状态/发送权限响应。
- **宿主发现**：桌面（`GitNative.exe` 或 `gitcore --serve`）以及需要独立执行任务的 `gitcore --mcp-server` 启动后在数据目录注册 `hosts` 记录与带当前用户 ACL 的命名管道（含随机 token）。Native 模式无 HTTP 端口，因此不依赖 loopback HTTP 做代理。

### 6.2 路由规则

1. 新建 `agent_dispatch`：
   - 桌面宿主存活且管道可达 → 代理给桌面宿主执行（owner = desktop）；
   - 否则由 `--mcp-server` 自己作为 owner 执行；
   - 代理调用失败时用 `clientTaskId` 幂等键查 DB 确认未创建，再本地兜底，避免重复任务。
2. 任务控制（`agent.task.get` / `permission` / `cancel` / `pause` / `rollback`）：所有宿主 RPC 与 MCP 控制工具统一按 `owner_host_id` 路由到 owner 进程（本地或命名管道，带代理深度保护与本地 owner 自检）；owner 失联时控制调用返回 `owner_host_unavailable`，`agent.task.get` 回退索引快照并标记 `ownerOffline`。
3. `agent.task.list`：本地实时任务 + SQLite 索引历史 + 对 `ActiveTaskOwnerHosts` 中运行中跨宿主任务拉取 owner 实时快照（含授权选项）合并；owner 宿主的 `_ownerOnly` 内部响应只返回本进程实时任务，避免递归代理。
4. `agent_wait`/`agent_task_get`/`agent_permission`/`agent_cancel`：MCP 工具经统一控制路由到 owner，不依赖代理连接存活；前端实时事件按 `task_events.seq` 尾随其它宿主拥有的任务事件并补充 owner 标签。
   - 若 MCP 独立宿主先启动、桌面后启动：已有 MCP 任务继续由 MCP 跑完，桌面负责新任务，桌面/UI 通过管道应答权限、暂停或取消 MCP 拥有的任务，owner 离线时展示只读索引快照。
5. 清理器：通过 `runtime_locks('sweeper')` 租约选出唯一进程执行；事务内认领，文件按引用检查删除；小批次限速。

### 6.3 租约与故障语义

- 心跳约 5 秒，租约约 20 秒；更新语句带 `owner_host_id`/`owner_epoch` 条件防旧宿主覆盖。
- owner 失联：其它宿主发现租约过期后，把其 queued/running/waiting_permission 任务标记为中断失败（错误原因：宿主失联），保留 transcript/骨架，不自动重跑。
- 固定配额：全局并发槽位在 DB 中登记并受租约保护，防止桌面 + MCP 叠加突破并发上限。

## 7. 节点状态索引与回溯

- **追踪**：按 `parent_node_id` / `seq` 查看线程时间线，读取节点摘要与内容引用；工具步骤保留轻量索引。
- **上下文恢复**：从目标节点或之前最近 `context_snapshot` + 后续节点摘要重建有界上下文，生成 `kind=restore` 节点（parent=目标节点），即 Fork；原历史不改。
- **工作区恢复**：从 `checkpoints` 读取 `git_head_oid`/分支/worktree/dirty+staged patch 引用，在新 worktree/分支上重建并应用补丁；不修改原分支和工作区。补丁已过期或不可靠时明确失败。
- 检查点范围与限制：主要覆盖 tracked + staged + 可选 untracked 文本；忽略大二进制、忽略文件、子模块等超出范围内容并记录警告；超限截断并标记 `restore_available=false`。
- 能力边界：外部 provider 会话状态、shell/网络副作用无法回滚；UI 不展示「完整时间倒流」措辞。

## 8. 资源治理与性能预算（8 GB RAM / 2 GB VRAM）

### 8.1 目标与实际约束

- 目标：在 8 GB 内存 Windows 10/11、2 GB 显存或核显机器上，功能完整、交互流畅，不因索引/流式输出/多 Agent 调度拖垮系统。
- 事实：ACP CLI 是外部进程（Node/Python 等，单个可达数百 MB 至 1 GB+），无法让它变小；**不承诺 8 GB 上同时跑 4 个重 Agent 仍不卡**。策略是保守默认并发 + 全局预算 + 压力降级 + 失控取消，确保整机不进入页面文件抖动/卡死。
- 2 GB 显存只影响 WebView2/动态壁纸/模糊与皮肤动画渲染；本应用不做本地模型推理。低显存时自动降级非必要视觉效果，功能与清晰度不降级。

### 8.2 自动配置档

按物理内存、CPU 核数、显卡显存/类型、电源状态自动选档（用户可改，修改需提示风险）：

| 档位 | 典型硬件 | 并发 ACP 任务（全局） | 其他 |
| --- | --- | --- | --- |
| `low` | ≤ 8 GB RAM 或 ≤ 2 GB 显存/核显 | 默认 2（可调 1–4；重任务可降至 1） | 静态/简化视觉效果；短尾部缓冲；SQLite 缓存 8 MB；滚动缓冲 4000 行 |
| `balanced` | 12–24 GB RAM | 默认 3（可调 1–6） | 标准缓冲；SQLite 缓存 16 MB；保留动画 |
| `high` | ≥ 32 GB RAM 且独显 | 默认 4（可调 1–8） | 可选更高缓冲/配额；仍受硬上限约束 |

所有并发/缓冲均为全局生效（DB 槽位 + 宿主规则），Review、Redteam、Race、Fusion 不再各自开池。

### 8.3 内存预算（本应用自身进程，不含第三方 ACP 子进程）

建议初始目标，实测校准并写入验收测试：

- 核心空闲工作集 ≤ 150 MB；2 个任务流式输出 50 MB mock 载荷时核心 ≤ 300 MB，且不随输出字节线性上涨（正文在磁盘）。
- UI/WebView2 子系统空闲 ≤ 350 MB；长日志查看（窗口化/虚拟列表）下 ≤ 500 MB。
- 本应用自身总占用（核心 + UI + Native 外壳）稳态 ≤ 800 MB。
- 每任务内存态：输出尾部 ≤ 256 KB（`low` 档 128 KB）、思考尾部 ≤ 64 KB（`low` 32 KB）、内存步骤 ≤ 80 条；完整 transcript 在文件；附件只存元数据，发送前读取、发送后释放。
- 附件内嵌单任务总量设上限（`low` 档建议 ≤ 8 MB；大文件走路径/资源链接）；图片/音频单文件沿现有安全上限并增加总预算。
- 终端保留现有每会话 4 MB 硬上限；低配默认回滚行数降低、终端标签更少。

### 8.4 内存准入与失控保护

- 派发/启动前检查 `GlobalMemoryStatusEx` 的可用物理内存与提交余量（`ullAvailPhys`、`ullAvailPageFile`）以及本应用当前占用：
  - 保留安全垫（如至少 1–1.5 GB 可用物理内存与提交余量）；不足时任务留在队列并显示等待原因，不强行启动。
  - 使用 `CreateMemoryResourceNotification(LowMemoryResourceNotification)` 监听系统低内存，进入低内存模式：暂停新启动、暂停后台 grep/FTS/清理/扫描、降低事件频率与视觉效果、非紧急写入减批。
- 每个 ACP 任务加入 Job Object（已有进程树清理基础）：统计进程树工作集/提交；软阈值告警，硬阈值（如按可用内存比例，默认可在 1.5–2 GB 范围）触发取消并标记 `resource_exceeded`，保留 transcript 与骨架；最后可用 Job 内存上限兜底，避免单个 CLI 拖死整机。
- 运行中任务超输出上限（如单任务 transcript 64–128 MB，可配置）进入截断/提示/自动取消；支持空闲超时或最长时长（默认宽松/不自动杀，用户可按任务设置），保留自动续跑上限。

### 8.5 流式管线与背压

- ACP 子进程 stdout：
  - `AcpSubprocess` 队列限制字节/行数（如 `low` 档 4 MB、标准 8 MB），高水位暂停读取，让 Windows 管道反压子进程；
  - 单行最大长度（如 8–16 MB），超限丢弃并上报错误事件，禁止无界 `carry`。
- 任务状态：完整输出/思考直接写入 transcript 文件（分段追加，不每 chunk 一文件）；内存仅保留有界尾部与用量/步骤摘要；`turnOutput` 只保留检测确认式收尾所需的有界尾部。
- 事件：增量 delta 优先，80–150 ms 或 8–16 KB 合并一批；完整快照只在状态转换/权限/完成/usage 时发，且快照内文本有界；慢客户端合并丢弃中间增量；不再每次 chunk 序列化完整任务。
- 桌面/Web 模式统一事件机制：去掉 Web 模式 1.2 秒拉全量带正文任务列表的做法，改增量事件或摘要轮询，详情窗口化拉取。
- 固定 worker 池消费队列，禁止每任务一线程；队列上限（如 32–64）超出直接报错或保留排队记录。

### 8.6 GPU / 显存与 UI 流畅度（2 GB 显存目标）

- 自动检测：核心通过 DXGI 枚举适配器专用显存/共享显存/软件渲染；前端结合 `navigator.deviceMemory`、硬件并发、窗口可见性、电源状态与运行时帧时间。
- `low` 档视觉降级（不降功能）：
  - 关闭视频壁纸自动播放，改为静态封面/首帧；用户可在设置中手动开启并收到提示；
  - 关闭/暂停终端季节皮肤动画与粒子（保留静态主题效果）；
  - 关闭大面积毛玻璃/模糊与高成本阴影/滤镜，降低面板透明度叠加成本；
  - 动画限制在约 30 FPS 或纯 CSS transform/opacity；窗口最小化/失焦/不可见时暂停所有动画和壁纸解码；
  - 长文本/日志用虚拟列表或窗口化渲染，限制 Markdown 渲染长度；终端滚动缓冲减半、减少同时打开的终端实例。
- 运行时不卡原则：所有重活（FTS、grep 索引、清理、摘要、JSON 大对象处理）在后台线程分片执行，低优先级、可取消；UI 线程只收合并后的增量与分页结果；RPC 响应限制大小，大 Diff/文件/历史流式或窗口化返回。

### 8.7 SQLite 低内存约束

- 连接池小而固定（单写连接串行化 + 少量读连接），禁止 24 个 HTTP 线程各持连接。
- `PRAGMA cache_size` 限制（`low` 8 MB、标准 16 MB 级）；`temp_store=FILE`；限制 WAL 与 mmap；`journal_size_limit`、自动 checkpoint 阈值合理设置。
- 不把流式 chunk 全文、完整 Diff、大附件写入库；`task_events` 合并有界；列表查询只返回摘要并分页；grep/FTS 按块流式建立，清理小批次执行。
- DB 损坏/迁移失败/打不开时允许降级启动（临时内存模式或旧 JSON 只读），不得阻塞应用启动。

## 9. RPC / MCP 接口（规划）

### 新增/扩展 RPC

- `agent.thread.list/get/timeline/archive/unarchive/delete`
- `agent.task.transcript`（分页/按行窗口读取）、`agent.task.summary`、`agent.task.archive/unarchive/delete`
- `agent.node.list/get/restoreContext/restoreWorktree`（Fusion/Fork 语义）
- `agent.artifact.list/get/archive/delete`
- `agent.grep.search/reindex`、`agent.globalState.get`
- `agent.retention.get/set`（策略、任务级覆盖、预览将被清理项）
- `agent.host.status`（宿主、内存/显存、档位、队列）
- `terminal.blocks.sync` / `terminal.evidence.sync` 保留兼容，迁移后写入索引/文件；`terminal.saveTextAttachment` 仍落附件目录并建索引。
- 旧 `agent.task.list` 保留但默认只返回摘要与有界尾部；新增 `includeBodies` 仅按需/分页。

### MCP 工具/资源

- 在现有 `gitcore --mcp-server` 基础上增加：线程/节点时间线、任务 transcript（窗口化）、全局 grep、全局状态文件资源、归档/删除/清理（受权限控制）、内存/队列状态查询。
- 现有 18 个工具与资源保持兼容；代理/独立模式自动切换，工具参数与返回不变（新增字段向后兼容）。

## 10. 迁移、兼容与分阶段实施

### 迁移

- 启动时 `PRAGMA user_version` 迁移；每次迁移前复制 DB 备份（或 `VACUUM INTO`）。
- 首次导入：`agent-tasks.json`（截断任务按可用字段生成 skeleton + 输出 JSON 文件索引）；前端 localStorage 中的 taskHistory/usage/context/review/race/evidence/macro 通过一次性 RPC 导入（避免只导入核心侧数据）；保留旧 JSON 读取回退一个版本周期。
- 旧 JSON 文件在迁移验证后保留只读备份，不立即删除；测试环境继续支持隔离 `--config` 路径。

### 分期

1. **第一阶段**：SQLite 基础设施与迁移框架；threads/tasks/nodes/context/checkpoints/compaction/content/content_refs/tags/relations/usage；先接通任务与流式管线有界化（transcript 文件、尾部缓冲、合并增量事件、子进程背压、固定 worker 池、全局并发槽位、内存准入/Job 监控、低配档位）。MCP 只读工具直读 DB；任务控制走 owner 宿主代理 + DB 队列兜底。
2. **第二阶段**：source_assets、grep 24h 缓存 + FTS/配额、artifacts 全类别迁移（review/redteam/race/evidence/terminal）、归档/取消归档/删除管理、全局状态文件、前端按需 transcript/归档 UI。
3. **第三阶段**：检查点稀疏化与上下文/工作区恢复、Fusion 式骨架摘要生成、线程交接上下文预算、用量聚合、清理租约与观测面板。

### 验收项（必须自动化或可复现）

- Schema 迁移、旧数据导入、事务/崩溃恢复；WAL 多进程并发读写与 owner 租约防覆盖。
- TTL 虚拟时钟：子代理 30 分钟载荷过期保骨架、主代理 1–2 天、归档永久、取消归档重算、共享引用不误删、宽限窗口。
- grep 强制 24 小时过期 + 配额淘汰 + 文件/索引同步删除；FTS 与字面 grep 结果一致性。
- 回溯：上下文 Fork 节点链正确；检查点恢复在 tracked/staged patch 场景成功，过期/超限明确失败。
- 多进程：桌面运行 + `--mcp-server` 同时派发不超全局并发、不双写任务；owner 退出后任务标记中断；桌面 UI 能看到 MCP 任务状态。
- 8 GB / 2 GB 档位压测（mock ACP）：流式输出大载荷、并发上限、排队上限、附件上限、低内存准入与 `resource_exceeded`；测量核心/UI 工作集并验证不随输出线性增长；低显存档关闭视频/模糊/动画且功能完整。
- 既有 242 项核心集成测试继续通过（或随接口迁移更新等价覆盖），MCP 18 个工具兼容。

## 附录 A：核心表初版 DDL（示意，实现时以迁移脚本为准）

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA synchronous = NORMAL;

CREATE TABLE hosts (
  host_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  pid INTEGER NOT NULL,
  pipe_name TEXT NOT NULL DEFAULT '',
  started_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL,
  lease_expires_at INTEGER NOT NULL
);

CREATE TABLE runtime_locks (
  name TEXT PRIMARY KEY,
  owner_host_id TEXT NOT NULL,
  epoch INTEGER NOT NULL DEFAULT 1,
  expires_at INTEGER NOT NULL
);

CREATE TABLE storage_roots (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  label TEXT NOT NULL,
  root_path TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE content_index (
  id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL DEFAULT '',
  root_id TEXT NOT NULL REFERENCES storage_roots(id),
  rel_path TEXT NOT NULL,
  kind TEXT NOT NULL,
  mime TEXT NOT NULL DEFAULT '',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_accessed_at INTEGER NOT NULL
);
CREATE INDEX idx_content_sha ON content_index(sha256);

CREATE TABLE content_links (
  content_id TEXT NOT NULL REFERENCES content_index(id),
  owner_type TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  role TEXT NOT NULL,
  expires_at INTEGER,
  archived INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (content_id, owner_type, owner_id, role)
);
CREATE INDEX idx_content_links_owner ON content_links(owner_type, owner_id);
CREATE INDEX idx_content_links_expiry ON content_links(expires_at);

CREATE TABLE source_assets (
  id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL DEFAULT '',
  root_id TEXT NOT NULL REFERENCES storage_roots(id),
  rel_path TEXT NOT NULL,
  kind TEXT NOT NULL,
  mime TEXT NOT NULL DEFAULT '',
  size_bytes INTEGER NOT NULL DEFAULT 0,
  width INTEGER,
  height INTEGER,
  duration_ms INTEGER,
  owner_type TEXT NOT NULL DEFAULT '',
  owner_id TEXT NOT NULL DEFAULT '',
  author_alias TEXT NOT NULL DEFAULT '',
  author_model TEXT NOT NULL DEFAULT '',
  tags_summary TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  archived_at INTEGER
);
CREATE INDEX idx_source_assets_owner ON source_assets(owner_type, owner_id);
CREATE INDEX idx_source_assets_expiry ON source_assets(expires_at);

CREATE TABLE threads (
  id TEXT PRIMARY KEY,
  repo_path TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  summary TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL,
  expires_at INTEGER,
  archived_at INTEGER
);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  parent_task_id TEXT NOT NULL DEFAULT '',
  root_task_id TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'subagent',
  alias TEXT NOT NULL DEFAULT '',
  extension_id TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  repo_path TEXT NOT NULL DEFAULT '',
  worktree_path TEXT NOT NULL DEFAULT '',
  branch TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued',
  stop_reason TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  prompt_ref TEXT,
  output_ref TEXT,
  thought_ref TEXT,
  summary TEXT NOT NULL DEFAULT '',
  payload_state TEXT NOT NULL DEFAULT 'full',
  autonomy TEXT NOT NULL DEFAULT 'collaborate',
  auto_approve INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  retention_override_ms INTEGER,
  archived_at INTEGER
);
CREATE INDEX idx_tasks_thread ON tasks(thread_id, created_at);
CREATE INDEX idx_tasks_expiry ON tasks(expires_at);

CREATE TABLE nodes (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  task_id TEXT NOT NULL DEFAULT '',
  parent_node_id TEXT NOT NULL DEFAULT '',
  seq INTEGER NOT NULL,
  depth INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'completed',
  title TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  actor_type TEXT NOT NULL DEFAULT 'agent',
  role TEXT NOT NULL DEFAULT '',
  alias TEXT NOT NULL DEFAULT '',
  extension_id TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  content_ref TEXT,
  input_ref TEXT,
  output_ref TEXT,
  diff_ref TEXT,
  checkpoint_id TEXT,
  context_snapshot_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER,
  archived_at INTEGER
);
CREATE INDEX idx_nodes_thread ON nodes(thread_id, seq);
CREATE INDEX idx_nodes_parent ON nodes(parent_node_id);
CREATE INDEX idx_nodes_task ON nodes(task_id);
CREATE INDEX idx_nodes_expiry ON nodes(expires_at);

CREATE TABLE node_relations (
  src_node_id TEXT NOT NULL REFERENCES nodes(id),
  dst_node_id TEXT NOT NULL REFERENCES nodes(id),
  relation TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (src_node_id, dst_node_id, relation)
);

CREATE TABLE checkpoints (
  id TEXT PRIMARY KEY,
  node_id TEXT NOT NULL REFERENCES nodes(id),
  thread_id TEXT NOT NULL,
  task_id TEXT NOT NULL DEFAULT '',
  git_head_oid TEXT NOT NULL DEFAULT '',
  git_branch TEXT NOT NULL DEFAULT '',
  worktree_path TEXT NOT NULL DEFAULT '',
  snapshot_ref TEXT,
  dirty_patch_ref TEXT,
  staged_patch_ref TEXT,
  context_snapshot_id TEXT,
  restore_available INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  archived_at INTEGER
);

CREATE TABLE context_snapshots (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  node_id TEXT NOT NULL DEFAULT '',
  pinned_ref TEXT,
  digest_ref TEXT,
  turns INTEGER NOT NULL DEFAULT 0,
  token_estimate INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  archived_at INTEGER
);

CREATE TABLE compaction_records (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  from_node_id TEXT NOT NULL DEFAULT '',
  to_node_id TEXT NOT NULL DEFAULT '',
  folded_node_ids TEXT NOT NULL DEFAULT '[]',
  digest_ref TEXT,
  tokens_before INTEGER NOT NULL DEFAULT 0,
  tokens_after INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER
);

CREATE TABLE artifacts (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  thread_id TEXT NOT NULL DEFAULT '',
  task_id TEXT NOT NULL DEFAULT '',
  node_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT '',
  verdict TEXT NOT NULL DEFAULT '',
  author_type TEXT NOT NULL DEFAULT '',
  author_alias TEXT NOT NULL DEFAULT '',
  author_extension_id TEXT NOT NULL DEFAULT '',
  author_model TEXT NOT NULL DEFAULT '',
  source_task_id TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER,
  archived_at INTEGER
);
CREATE INDEX idx_artifacts_owner ON artifacts(thread_id, task_id);
CREATE INDEX idx_artifacts_expiry ON artifacts(expires_at);

CREATE TABLE tags (
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  namespace TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (entity_type, entity_id, namespace, value)
);
CREATE INDEX idx_tags_lookup ON tags(namespace, value);

CREATE TABLE entity_relations (
  src_type TEXT NOT NULL,
  src_id TEXT NOT NULL,
  relation TEXT NOT NULL,
  dst_type TEXT NOT NULL,
  dst_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (src_type, src_id, relation, dst_type, dst_id)
);

CREATE TABLE usage_records (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL DEFAULT '',
  thread_id TEXT NOT NULL DEFAULT '',
  alias TEXT NOT NULL DEFAULT '',
  extension_id TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  repo_path TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  context_size INTEGER NOT NULL DEFAULT 0,
  cost_amount REAL NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  expires_at INTEGER
);

CREATE TABLE usage_daily (
  day TEXT NOT NULL,
  alias TEXT NOT NULL DEFAULT '',
  extension_id TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  repo_path TEXT NOT NULL DEFAULT '',
  tasks INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  cost_amount REAL NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (day, alias, extension_id, model, repo_path)
);

CREATE TABLE grep_docs (
  id TEXT PRIMARY KEY,
  source_type TEXT NOT NULL,
  source_id TEXT NOT NULL DEFAULT '',
  root_id TEXT NOT NULL DEFAULT '',
  rel_path TEXT NOT NULL,
  sha256 TEXT NOT NULL DEFAULT '',
  bytes INTEGER NOT NULL DEFAULT 0,
  line_count INTEGER NOT NULL DEFAULT 0,
  mime TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_grep_docs_expiry ON grep_docs(expires_at);
CREATE INDEX idx_grep_docs_source ON grep_docs(source_type, source_id);

CREATE TABLE task_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  owner_host_id TEXT NOT NULL DEFAULT '',
  event TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  payload_ref TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER
);
CREATE INDEX idx_task_events_task ON task_events(task_id, seq);
CREATE INDEX idx_task_events_expiry ON task_events(expires_at);

CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT ''
);
```

FTS5 虚表、触发同步与配额/LRU 辅助表在实现阶段补充到迁移脚本；所有正文写入采用临时文件 + 原子替换，DB 事务与文件写入的补偿由启动扫描与清理器处理。
