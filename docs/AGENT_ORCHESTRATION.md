# ACP 编排与多端通信

Git管理器把 **Cursor / Grok / Codex / OpenCode / Claude ACP 适配器** 等 CLI 统一接到同一套调度层。桌面 GUI（Cursor Desktop、VS Code、Codex 扩展）**不直接走 ACP**；GUI 用「打开编辑器」，后台任务用 ACP stdio。

## 分层

```text
┌─────────────────────────────────────────────────────────┐
│ Git管理器 UI：Agent Hub / 调度中心 / @Agent 面板          │
│  任务看板 · 方案串行编排 · 大脑协调 · 智能路由 · 用量      │
└──────────────────────────┬──────────────────────────────┘
                           │ HTTP JSON-RPC  (/rpc)
┌──────────────────────────▼──────────────────────────────┐
│ gitcore：AgentTaskManager + AcpSubprocess                │
│  initialize → authenticate → session/new → prompt        │
│  session/update 流式回传 · request_permission 人工/自动   │
└──────────────────────────┬──────────────────────────────┘
                           │ stdin/stdout  newline JSON-RPC
┌──────────────────────────▼──────────────────────────────┐
│ 各 ACP Agent 子进程（本机已登录 CLI）                      │
│  agent --trust acp · grok agent stdio · codex-acp · opencode acp │
└─────────────────────────────────────────────────────────┘

旁路：
- 桌面 GUI：设置 → 编辑器命令（cursor / code）+「在编辑器打开」
- MCP 回环：gitcore --mcp-bridge，让大脑 ACP 再调度其它 ACP
- MCP 反向暴露：gitcore --mcp-server，让外部 Agent / IDE 调用本机仓库与 Agent 能力
```

## 通信约定（打通要点）

1. **协议**：Agent Client Protocol（ACP），stdio 上的 JSON-RPC 2.0，一行一条消息。
2. **握手顺序**（核心已实现）：
   - `initialize`（声明 `auth.terminal` / `fs` / `terminal` 能力）
   - 若 `authMethods` 非空 → `authenticate`（优先 `cached_token` / `cursor_login` / API Key）
   - `session/new` → 可选 `session/set_config_option` → `session/prompt`
3. **流式**：助手文本与工具步骤来自 `session/update`；权限走 `session/request_permission`。
4. **凭据**：不转发编辑器 Token；复用本机 `agent login` / `grok login` / `codex login` 或环境变量（`CURSOR_API_KEY`、`XAI_API_KEY`、`OPENAI_API_KEY`）。

## CLI vs GUI vs Desktop

| 形态 | 用途 | 在本项目中的接法 |
| --- | --- | --- |
| CLI ACP（`agent --trust acp`、`grok agent stdio`、`codex-acp`） | 后台可调度、可编排、可追问 | 扩展页启用 → 调度中心 / `@alias` 派发 |
| CLI 交互 TUI | 人工登录、排障 | 扩展页「终端登录」打开 ConPTY |
| Desktop / IDE GUI | 可视化改代码、diff、多窗口 | 设置 `editor=cursor`（或 `code`）+ 打开仓库；**不**冒充 ACP 会话 |
| Cloud Agent | 远端云端任务 | 走各厂商云产品；本机调度层不替代云端队列 |

## 调度怎么用

主路径在 **Agent 工作台**；在工作区提交图里用 **就地指挥浮层**（`Ctrl+J`）带着当前 commit 直接派发；内置终端也支持行首 `@别名`。

1. **扩展设置**：安装/探测/启用 ACP（Cursor、Grok、Codex…），先完成终端登录。
2. **工作区浮层**：复用已启用/已登录的 Agent，自动附带选中提交；长任务结果进看板。
3. **内置终端**：在 shell 行首输入 `@opencode 帮我改某处` / `@devin …`，回车后拦截并走 ACP 后台任务（不是把 `@opencode` 当 shell 命令）。普通命令不受影响。
4. **工作台**：点选 `@cursor` / `@codex` 等，直接执行并在同页看板监控。
5. **进阶编排 → 方案**：每行一步，例如：
   ```text
   @opencode 梳理仓库架构风险
   @codex 根据 {{previous}} 补测试
   @cursor 修掉失败用例
   ```
6. **进阶编排 → 大脑 / 路由**：协调 ACP 或按任务轻重选模型；日常不必打开。也可以直接在终端用 `/brain` 查看或切换 Fusion 大脑（如 `/brain @codex`、`/brain heavy @cursor`），在 Fusion 提示符下 `/models`、`/effort` 默认作用于当前大脑。

## 内置 ACP 入口（默认）

| Alias | 命令 | 说明 |
| --- | --- | --- |
| `@cursor` | `agent --trust acp` | Cursor 官方 CLI ACP（`--trust` 避免新项目文件夹被工作区信任检查阻塞） |
| `@grok` | `grok agent stdio` | Grok / xAI CLI ACP |
| `@codex` | `codex-acp` | Codex ACP 适配器 |
| `@opencode` | `opencode acp` | OpenCode |
| `@claude` | `claude-agent-acp` | Claude Code ACP 适配（默认不自动探测） |
| `@kimi` | `kimi acp` | Kimi Code CLI 官方 ACP |
| `@minimax` | `mcode acp` | MiniMax Code CLI 官方 ACP |
| `@agy` / `@dsh` / `@devin` | 各官方 CLI | 见扩展页描述 |

扩展页的「自动检测并配置」会按目录依次尝试候选命令（例如 Cursor 的 `agent` / `cursor-agent`），通过一次真实 ACP 握手后写入命令并启用；不会读取或转发桌面端凭据，也不会代替用户登录。桌面端 GUI 不是 ACP 入口，需要先安装对应 CLI/适配器并完成官方登录。

在 Fusion 运行中，终端状态栏会显示「子代理」列表（主脑 + 各 worker），点击任一子代理即可打开实时详情，查看发给它的完整输入、流式回答、思考过程、工具步骤与权限请求；详情窗口不影响 Fusion 调度，并可通过「在独立窗口打开」在新窗口（`#task=<taskId>`）中继续实时查看。

Fusion 大脑也可以在终端直接调整，无需进入 Agent 页面：

- `/brain`：查看当前档位的大脑与可用 ACP
- `/brain @codex`：把当前档位（未在 Fusion 中时为 `standard`）的大脑切换为 `@codex`
- `/brain heavy @cursor`：指定档位切换
- `/fusion -brain @alias`：同上
- `/fusion -model ...`：调整大脑模型
- Fusion 提示符下的 `/models`、`/effort` 未写 `@别名` 时默认调整当前大脑
- 路由保存在 `gitmanager.agentRouter.v1`（会随共享客户端状态同步到核心），下次运行生效

## 会话上下文与压缩

每次 ACP 任务都是独立子进程 + `session/new`，因此「会话」在本项目里是**同一 `threadId` 的任务链**，而不是某个 ACP 进程内的长连接。追问、跨 ACP 交接时由客户端合成一次有界上下文再注入，避免无限累加：

- **统一会话**：同一线程的所有轮次归到同一 `threadId`；`/session` 切换就是切换线程。
- **有界注入**：注入内容 = 稳定事实（仓库/ACP/模型/涉及文件） + 较早轮次的压缩摘要 + 最近若干轮原文 + 本次用户请求（始终原文保留）。
- **自动压缩**：当 ACP 通过 `session/update` 的 `usage_update` 报告 `used / size ≥ 80%`（阈值 `AUTO_COMPACT_RATIO`），或未压缩轮次超过上限时，在下一轮开始前折叠较早轮次为摘要。`size` 由各模型自带，因此不同 ACP/模型自动适配各自窗口。
- **会话恢复**：如果 ACP 在 `initialize` 声明 `agentCapabilities.loadSession`，追问会在新进程里先尝试 `session/load`，成功则复用原会话并只发送本次原始追问（`resumePrompt`，避免和合成摘要重复）；失败再回退 `session/new` 并注入有界上下文。
- **手动压缩**：`/compact` 立即折叠较早轮次并打印摘要规模；`/compact clear` 清除该线程摘要。
- **持久化**：压缩摘要按 `threadId` 存于本地，历史任务被裁剪后仍可继续；切换 ACP 或重启后仍保持正确上下文。
- **跨 ACP 交接**：`/session <序号> @别名` 用同一套有界上下文生成接管提示，目标 ACP 不必重复原文。
- **MCP 复核回合**：如果大脑在 worker 仍运行时提前 `end_turn`（部分 ACP 在等待 MCP 工具时会出现），Fusion 会先等待该线程所有 worker 结束，再把有界的 worker 结果（`<untrusted_data>`）交回同一大脑做复核：补充缺失、重新派发未完成 worker 或给出最终总结；最多复核 `maxRounds` 次（1–3 轮），避免无限循环。
- **Fusion 子代理隔离**：Fusion 的每个 worker 都是新任务/新进程/新 ACP 会话（`taskRole=subagent`，`parentId` 为空，不继承主脑会话），只通过 `threadId=runId` 做分组；因此不会把 A 子代理的上下文带进 B 子代理。任务内自动续跑才复用同一会话。
- **保留与清理**：worker 载荷在 Fusion 运行期间不会被清理，运行结束后按“子代理载荷 TTL”（默认 30 分钟，可在「索引与归档」调整）计时；主脑沿用主代理载荷 TTL（默认 48 小时），骨架保留 30 天。`maxTranscriptBytes`（低配 64 MB / 均衡 128 MB / 高配 256 MB，可在保留策略中覆盖）会强制限制单任务输出/思考 transcript 文件；空 transcript 由清理器移除；`agent-tasks.json` 中已过期或已删除的任务在启动恢复时会被剔除，不再无限堆积。
- **OpenCode 输出上限**：OpenCode 默认把单次模型请求的 output（包括 reasoning、回答和工具调用）限制为 32,000 tokens；`deepseek-v4.1-flash` 在 high/max 下可能把 32k 全部用于 reasoning 并以 `finish=length` 结束、没有输出。
现在启动 OpenCode ACP 时默认注入 `OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX=131072`（可在「索引与归档」调整 `openCodeOutputTokenMax`，或外部设置同名环境变量优先），实测可让 flash high 完成原本失败的项目任务。
- **Fusion 子代理上下文上限**：Fusion worker 默认通过 `OPENCODE_CONFIG_CONTENT` 把所选模型的 `limit.context`/`limit.input` 限制为 256,000 tokens（`subagentContextTokens`，可在「索引与归档」调整，例如 500,000；`0` 表示默认 256,000）。
单模型模式不注入该限制，继续使用模型自身窗口（OpenCode Go DeepSeek 为 1,000,000）。
实测子代理 ACP 上报 `usage.size=256000`，单模型仍为 `1000000`。

## 执行风格与自动续跑

ACP 客户端无法改写各 CLI 内置的 system prompt，但可以通过会话模式、权限策略和任务边界显著减少“做到一半反问”。工作台/派发面板提供三档执行风格，并通过本地偏好应用到所有入口：

| 风格 | 执行契约 | 自动接管权限 | 自动续跑上限 |
| --- | --- | --- | --- |
| 协作 | 无 | 否 | 0 |
| 自动 | 有 | 是 | 2 |
| 无人值守 | 强化 | 是 | 4 |

- **会话模式**：`session/new` 返回 `modes` 时自动避开 `ask`/`plan`，优先选择 `build`/`code`/`agent`；`unattended` 才允许 `bypassPermissions`/`full-access`。
- **权限优先 always**：自动接管时优先选 `allow_always`，避免同一工具反复弹窗；命中删除、强推、`git reset --hard`、格式化等破坏性模式时仍会弹窗。
- **自动续跑**：当一轮以 `end_turn` 结束且最后一句是确认/提问（问号、`would you like`、`需要我` 等）或明确的下一步声明（如 `Next I'll add the tests…`）时，复用同一 ACP 会话再发一条“继续执行”指令；多句状态汇报不会仅因首句是 `I'll start…` 而误触发，存在未完成的工具步骤时也不会自动续跑；缺凭据、删除/覆盖/强推等破坏性请求不会被自动确认。终端会显示“自动续跑第 N 轮”步骤。
- **可观察**：任务快照新增 `autonomy`、`autoContinues`、`maxAutoContinues`，任务卡会显示自动续跑次数。

## 反向 MCP 服务（外部 Agent / IDE → Git管理器）

与「MCP 回环」（核心里的 ACP 大脑通过命名管道 `--mcp-bridge` 再调度其它 ACP worker）方向相反，`gitcore --mcp-server` 把核心能力通过 **标准 MCP over stdio** 暴露给外部客户：

```text
外部 Agent / IDE ── stdio (MCP JSON-RPC) ──▶ gitcore.exe --mcp-server
                                                 ├─ 仓库读取：状态 / Diff / 历史 / 分支 / Stash / Worktree / 提交 / 文件
                                                 ├─ 终端同步：命令块 / 证物袋（来自桌面端 terminal.blocks.sync / terminal.evidence.sync）
                                                 └─ ACP 编排：agents_list / agent_dispatch / agent_wait / agent_task_get / agent_permission / agent_cancel
```

- **默认仓库**：`--repo <path>`；工具参数 `repoPath` 可覆盖。未提供时按参数 → `--repo` → 当前目录最近 `.git` 祖先解析。
- **资源**：`gitmgr://repos`、`gitmgr://terminal/commands`、`gitmgr://terminal/evidence`、`gitmgr://terminal/evidence/<id>`，以及 `--repo` 存在时的 `gitmgr://repo/status|diff|history|branches`。
- **任务派发**：`agent_dispatch` 默认 `autonomy=collaborate`（不自动批准权限），遇到 `waiting_permission` 会提前返回 `needsPermission`，由调用方用 `agent_permission` 应答；`agent_wait` 可继续等待。自动续跑、破坏性权限保护与桌面端任务共用同一 `AgentTaskManager` 和审计日志。
- **终端同步**：前端把最近命令块与证物袋尽力同步到数据目录的 `terminal-blocks.json` / `evidence-packs.json`（对应 RPC `terminal.blocks.sync` / `terminal.evidence.sync`），MCP 服务直接读取这些文件；`localStorage` 仍是前端权威数据源。
- **协议**：换行分隔 JSON-RPC 2.0，协议版本 `2024-11-05`（可协商 `2025-03-26` / `2025-06-18`），`stdout` 只输出协议帧。

完整工具/资源列表、客户端配置示例与安全说明见 [MCP_SERVER.md](./MCP_SERVER.md)。

## 数据边界

- ACP 任务会把提示词、附件内容以及必要的仓库上下文发送给对应 provider（Cursor / Codex / Claude / OpenCode 等）。是否上传仓库文件由各 CLI 自身的工具策略决定；本应用不额外代理或转存这些请求。
- ACP 子进程继承当前进程环境变量，包括 `OPENAI_API_KEY`、`CURSOR_API_KEY`、`XAI_API_KEY` 等。请只配置需要使用的凭据；推荐使用各 CLI 自己的登录态。
- `data/logs/agent-audit.log` 只记录任务 id、别名、仓库、执行风格、权限选项和最终状态，不记录完整提示词或输出；日志按 5 MB 轮转。
- 自动接管对删除、强推、重置、格式化等破坏性模式保持人工确认；关闭自动接管可在扩展页把权限模式设为 `ask`。

## RPC 入口（摘要）

| 方法 | 作用 |
| --- | --- |
| `extensions.list` / `detect` / `probeAcp` / `models` | 扩展与模型发现 |
| `agent.task.start` / `followUp` / `list` / `get` | 任务生命周期 |
| `agent.task.permission` / `cancel` | 权限与取消 |

详见 [PROTOCOL.md](./PROTOCOL.md)。
