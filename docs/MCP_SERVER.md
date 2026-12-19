# 外部 MCP 服务（`gitcore --mcp-server`）

`gitcore --mcp-server` 把 Git 管理器的本地能力反向暴露为标准 **MCP（Model Context Protocol）** 服务：外部 Agent、IDE 或脚本通过 stdio 调用仓库状态、Diff、提交历史、文件内容、同步的终端命令块/证物袋，以及本地 ACP 任务派发与权限应答。它与内部使用的 `--mcp-bridge`（大脑 ACP → 其它 ACP 的命名管道回环）互不干扰。

## 启动方式

```powershell
gitcore.exe --mcp-server [--config <config.json>] [--repo <仓库路径>]
```

- `--config`：指定 `config.json` 路径（默认与桌面端一致，使用数据目录探测顺序）。核心会以该配置父目录作为数据目录，读取 `terminal-blocks.json`、`evidence-packs.json`，并使用其中的 `scanRoots` 与已启用 ACP 扩展。
- `--repo`：默认仓库路径；多数仓库工具与 `gitmgr://repo/*` 资源在未显式传 `repoPath` 时使用它。
- 未传 `--repo` 且工具参数没有 `repoPath` 时，按顺序解析：参数 `repoPath` → `--repo` → 当前目录向上最近的 `.git` 祖先 → 当前目录。

MCP 客户端配置示例（Claude Desktop / Cursor / Codex / OpenCode 等 stdio MCP）：

```json
{
  "mcpServers": {
    "gitmanager": {
      "command": "C:\\path\\to\\dist\\gitcore.exe",
      "args": [
        "--mcp-server",
        "--config",
        "C:\\Users\\<you>\\AppData\\Roaming\\GitAccountSwitcherV2\\config.json",
        "--repo",
        "E:\\path\\to\\repo"
      ]
    }
  }
}
```

## 协议要点

- 传输：stdin/stdout，按行分隔的 JSON-RPC 2.0（newline-delimited JSON）。`stdout` 仅输出协议消息，诊断日志走 `stderr`。
- 协议版本：默认 `2024-11-05`，客户端请求 `2025-03-26` / `2025-06-18` 时原样协商返回；未知版本回退 `2024-11-05`。
- 能力：`tools`（`listChanged: false`）与 `resources`（`subscribe: false`、`listChanged: false`）。
- 支持方法：`initialize`、`ping`、`tools/list`、`tools/call`、`resources/list`、`resources/templates/list`、`resources/read`、`prompts/list`，以及通知（如 `notifications/initialized`，不返回响应）。
- 错误约定：
  - 未知工具 / 缺少工具名：JSON-RPC 错误 `-32602`；
  - 未知方法：`-32601`；
  - 未知资源或缺省仓库缺失：`-32002`；
  - 解析失败：`-32700`；
  - 工具运行期失败（路径无效、参数缺失等）以 `result.isError: true` 的文本内容返回，方便模型自行纠正。
- 工具成功结果同样包在 `tools/call` 的标准 `content: [{type: "text", text: "<JSON>"}]` 中，文本为格式化 JSON。
- 大输出有字节上限：Diff 默认 160000 字符（`maxChars` 最大 400000）、文件内容最大 500000 字符、任务 `outputText`/`thoughtText` 截断到 60000 字节、证物 Markdown 截断到 65536 字节，并在 UTF-8 边界安全截断。

## 工具列表

仓库读取（只读）：

| 工具 | 参数 | 说明 |
| --- | --- | --- |
| `repo_list` | `{roots?, includeStatus?}` | 按配置 `scanRoots`（或显式 `roots`）扫描仓库；`roots` 不写回配置；`includeStatus` 附带前 30 个仓库的状态 |
| `repo_status` | `{repoPath?}` | 分支、upstream、ahead/behind、变更文件、冲突 |
| `repo_diff` | `{repoPath?, staged?, file?, maxChars?}` | 工作区（或暂存）统一 Diff，可按文件过滤 |
| `repo_history` | `{repoPath?, filter?, limit?}` | 提交历史行；`filter` 默认 `current`（可选 `all` 或分支/引用），`limit` 默认 30、最大 200 |
| `repo_branches` | `{repoPath?}` | 本地与远程分支 |
| `repo_stashes` | `{repoPath?}` | Stash 列表 |
| `repo_worktrees` | `{repoPath?}` | 关联 worktree 列表 |
| `repo_commit_details` | `{repoPath?, hash}` | 提交元数据与逐文件变更统计 |
| `repo_show` | `{repoPath?, hash, file?}` | 提交补丁（Diff 截断上限 160000 字符） |
| `repo_file` | `{repoPath?, file, ref?, maxChars?}` | 读取指定引用（默认 `HEAD`）下的文本文件 |

终端同步数据（来自桌面端终端）：

| 工具 | 参数 | 说明 |
| --- | --- | --- |
| `terminal_recent_commands` | `{repoPath?, limit?}` | 最近的终端命令块（命令、退出码、耗时、起止时间）；`limit` 默认 20、最大 60；省略仓库过滤时返回所有仓库 |
| `terminal_evidence` | `{repoPath?, limit?, evidenceId?, includeMarkdown?}` | 证物袋列表或按 `evidenceId` 读取完整 Markdown；默认只返回元数据 |

本地 ACP 编排：

| 工具 | 参数 | 说明 |
| --- | --- | --- |
| `agents_list` | – | 已启用的 ACP 扩展（别名、名称、描述、是否已配置 ACP） |
| `agent_dispatch` | `{alias, prompt, repoPath?, autonomy?, autoApprove?, wait?, timeoutMs?, configValues?}` | 通过核心派发任务；`autonomy` 默认 `collaborate`，`autoApprove` 默认 `autonomy != collaborate`；`wait` 默认 `true`，等待完成/请求权限/超时（`timeoutMs` 默认 120000、最大 600000）；遇到 `waiting_permission` 提前返回 |
| `agent_wait` | `{taskId, timeoutMs?}` | 等待已有任务结束或请求权限 |
| `agent_task_get` | `{taskId}` | 任务快照（状态、步骤、输出文本） |
| `agent_permission` | `{taskId, outcome?, optionId?}` | 应答待处理权限；`outcome` 为 `selected`（默认，需 `optionId`）/ `cancelled` / `auto` |
| `agent_cancel` | `{taskId}` | 取消任务 |

权限请求返回示例：`agent_dispatch` / `agent_wait` 会返回 `needsPermission: true`，此时检查 `task.pendingPermission.options`，再用 `agent_permission` 传入选中的 `optionId`。`auto` 结果会把该任务后续权限设为自动同意（破坏性请求仍可能继续等待）。

## 资源列表

| URI | MIME | 说明 |
| --- | --- | --- |
| `gitmgr://repos` | `application/json` | 按配置扫描根找到的仓库列表 |
| `gitmgr://terminal/commands` | `application/json` | 最近 50 条同步的终端命令块 |
| `gitmgr://terminal/evidence` | `application/json` | 最多 30 个证物袋的元数据（不含 Markdown） |
| `gitmgr://terminal/evidence/<id>` | `text/markdown` | 指定证物袋的 Markdown 内容 |
| `gitmgr://repo/status` | `application/json` | 默认仓库状态（需配置 `--repo` 或当前目录可解析仓库） |
| `gitmgr://repo/diff` | `application/json` | 默认仓库未暂存 Diff |
| `gitmgr://repo/history` | `application/json` | 默认仓库最近 40 条提交 |
| `gitmgr://repo/branches` | `application/json` | 默认仓库分支 |

带 `--repo` 时 `resources/list` 会额外列出 `gitmgr://repo/*` 资源；`gitmgr://terminal/evidence/<id>` 会按当前已同步证物袋动态生成。

## 桌面端同步（终端命令块与证物袋）

终端命令块与证物袋原本只保存在前端 `localStorage`。为了让外部 MCP 服务能读取，桌面端通过两个轻量 RPC 尽力同步到配置同目录：

| RPC | 参数 | 落盘文件 |
| --- | --- | --- |
| `terminal.blocks.sync` | `{repoPath, tabId, blocks:[…]}` | `terminal-blocks.json` |
| `terminal.evidence.sync` | `{packs:[…]}` | `evidence-packs.json` |

- `terminal.blocks.sync`：前端按 `repoPath + tabId` 防抖 250ms 合并发送，只保留最近 20 个命令块；核心按仓库保留最近 12 个标签页、最多 40 个仓库，最近更新的仓库排在前面，原子写入文件。
- `terminal.evidence.sync`：每次证物袋列表变化时整体同步（最多 30 个），单个 Markdown 超过 65536 字节会在 UTF-8 边界截断并追加 `… [truncated]`。
- 同步是即发即忘（`catch` 忽略失败），前端 `localStorage` 仍是权威数据源；若同步失败不会影响终端功能。

## 安全说明

- 只读仓库工具不会修改工作区、分支或配置；`repo_list` 的 `roots` 参数也不会写入 `scanRoots`。
- `agent_dispatch` 会真正启动本机已启用的 ACP CLI 子进程并把提示词发送给对应 provider；默认 `collaborate` 风格不自动批准权限请求。`auto` / `unattended` 或显式 `autoApprove` 会按既有策略自动批准非破坏性权限，破坏性操作仍需权限应答。
- 服务本身仅通过 stdio 与宿主通信，不监听网络端口；日志和审计仍写入数据目录 `logs/`（5 MB 轮转）。

## 相关文档

- [Agent 编排与多端通信](AGENT_ORCHESTRATION.md)
- [核心协议（HTTP JSON-RPC）](PROTOCOL.md)
- [RPC 参考（自动生成）](RPC_REFERENCE.generated.md)
