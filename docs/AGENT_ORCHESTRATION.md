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
│  agent acp · grok agent stdio · codex-acp · opencode acp │
└─────────────────────────────────────────────────────────┘

旁路：
- 桌面 GUI：设置 → 编辑器命令（cursor / code）+「在编辑器打开」
- MCP 回环：gitcore --mcp-bridge，让大脑 ACP 再调度其它 ACP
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
| CLI ACP（`agent acp`、`grok agent stdio`、`codex-acp`） | 后台可调度、可编排、可追问 | 扩展页启用 → 调度中心 / `@alias` 派发 |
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
6. **进阶编排 → 大脑 / 路由**：协调 ACP 或按任务轻重选模型；日常不必打开。

## 内置 ACP 入口（默认）

| Alias | 命令 | 说明 |
| --- | --- | --- |
| `@cursor` | `agent acp` | Cursor 官方 CLI ACP |
| `@grok` | `grok agent stdio` | Grok / xAI CLI ACP |
| `@codex` | `codex-acp` | Codex ACP 适配器 |
| `@opencode` | `opencode acp` | OpenCode |
| `@claude` | `claude-agent-acp` | Claude Code ACP 适配（默认不自动探测） |
| `@agy` / `@dsh` / `@devin` | 各官方 CLI | 见扩展页描述 |

## RPC 入口（摘要）

| 方法 | 作用 |
| --- | --- |
| `extensions.list` / `detect` / `probeAcp` / `models` | 扩展与模型发现 |
| `agent.task.start` / `followUp` / `list` / `get` | 任务生命周期 |
| `agent.task.permission` / `cancel` | 权限与取消 |

详见 [PROTOCOL.md](./PROTOCOL.md)。
