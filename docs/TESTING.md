# 测试指南（Testing Guide）

本文说明 Git管理器 各层测试的职责、运行方式，以及新增功能时应该把回归测试放在哪里。
测试一律使用临时数据目录，不会读写 `dist/data` 里的真实用户数据。

## 快速命令

| 目标 | 命令 |
| --- | --- |
| RPC 契约同步检查 | `python tools/pipeline/rpc_schema.py --check` |
| Python 工具链测试（mock ACP 协议） | `python tools/pipeline/test_tooling.py` |
| C++ 单元测试（CTest） | `ctest --test-dir core/build --output-on-failure` |
| 核心自检 | `core\build\gitcore.exe --selftest`（设置临时 `GIT_SWITCHER_V2_DATA`） |
| 完整核心集成测试 | `python tools/pipeline/test_core.py --core core/build/gitcore.exe --web app/out/renderer` |
| 前端单元测试（Vitest） | `pnpm --dir app test` |
| 前端类型检查 / Lint / 构建 | `pnpm --dir app typecheck` / `pnpm --dir app lint --quiet` / `pnpm --dir app build` |
| 一键全量构建 + 全部测试 + 生成 `dist/` | `python tools/pipeline/build.py --skip-install` |

## 测试分层

### 1. RPC 契约

- 由 `tools/pipeline/rpc_schema.py` 从 `core/src/rpc_engine.cpp` 的 `Dispatch` 生成：
  - C++ 方法白名单与参数校验：`core/src/rpc_methods.generated.hpp`、`core/src/rpc_params.generated.hpp`
  - TypeScript `RpcMethod`：`app/src/renderer/src/types/rpc-methods.generated.ts`
  - 参数文档：`docs/RPC_REFERENCE.generated.md`
- 新增/删除 RPC 方法或必填参数后必须重新生成并提交生成文件，否则 `--check` 失败。
- 当前契约：161 个 RPC 方法（含共享客户端状态 `app.state.get` / `app.state.set` 与 ACP 自动配置 `extensions.autoConfigure`）。

### 2. Python 工具链测试

- 文件：`tools/pipeline/test_tooling.py`
- 覆盖：
  - 所有 `tools/pipeline/*.py` 可编译；
  - RPC schema 收集与生成文件同步；
  - `tools/pipeline/mock_acp.py` 的权限、步骤、认证回退协议流；
  - `build.py` CLI 参数。
- 新增 mock ACP 模式时，在 `mock_acp.py` 增加分支，并在 `test_tooling.py` 或 `test_core.py` 增加检查。

### 3. C++ 单元测试（CTest）

- 文件：`core/tests/unit_tests.cpp`，CMake 目标 `gitcore_unit_tests`，注册为 CTest 测试 `gitcore_unit_tests`。
- 覆盖纯逻辑与安全策略：
  - `ThreadPool` / `ParallelInvoke`：有界并发、异常传播、关闭时排空、析构 join；
  - `IsSafeGitArg`（`core/src/git_arg.hpp`）；
  - RPC schema 参数校验；
  - `LooksDestructivePermission` 与 `ClassifyPermissionRisk`（`core/src/permission_policy.hpp`）：Write 文件内容不误判、危险命令、仓库外路径、网络/远程命令、凭据命令；
  - 资源档位默认值（`ApplyResourceProfileTier`）；
  - 不可信数据边界包装（`core/src/agent_guardrails.hpp`）；
  - 共享客户端状态校验（`core/src/client_state.hpp`）；
  - ACP 目录与候选命令/版本归属判断（`core/src/agent_catalog.hpp`）；
  - 原生独立窗口路由校验（`core/src/window_route.hpp`）。
- 新增纯 C++ 策略函数时优先放到独立头文件，便于直接加入该测试目标。

### 4. 核心自检与集成测试

- `gitcore.exe --selftest`：核心基本自检。
- `tools/pipeline/test_core.py`：启动真实 `gitcore.exe` HTTP 服务，使用临时仓库和 mock ACP，端到端验证 RPC、终端、Git、ACP 任务、Fusion 协调、MCP bridge、SQLite 索引/保留策略、跨主机控制、UTF-8 恢复等。
- 当前检查数：373 项；全部通过时输出 `ALL CORE INTEGRATION TESTS PASSED (373)`。
- 常用回归点：
  - ACP 权限/自动批准/危险与护栏拦截：搜索 `test_core.py` 中的 `permission` / `guardrail`；
  - ACP 目录/候选命令/自动配置：搜索 `ACP catalog` / `autoConfigure`；
  - 任务自动续跑：`mock_acp.py` 的 `incomplete` 模式；
  - 任务角色/保留策略/transcript 上限/空文件清理：搜索 `taskRole`、`maxTranscriptBytes`、`silent`、`hold`；
  - Fusion brain/worker 工具桥：`acp_list_agents` / `acp_dispatch` / `acp_wait`；
  - 索引/保留策略/TTL：搜索 `agent.index` / `retention`；
  - 数据恢复：末尾的 legacy UTF-8 截断与损坏行启动用例。

### 5. 前端单元测试（Vitest）

- 配置：`app/vitest.config.ts`（`environment: 'node'`，别名 `@` 指向 `src/renderer/src`，匹配 `src/renderer/src/**/*.test.ts`）。
- 运行：`pnpm --dir app test`（watch：`pnpm --dir app test:watch`）。
- 当前共 22 个测试文件 / 135 个测试，覆盖：
  - `lib/agentFusion.ts`：目标校验、`@alias` 预选与合并、worker 解析、不可信数据包装；
  - `lib/shortcuts.ts`：快捷键解析、归一化、冲突检测、本地覆盖读写；
  - `lib/terminalAgentDispatch.ts`：`@alias` 行匹配、命令解析、转义序列、本地输入路由；
  - `lib/terminalBlocks.ts`：OSC 133/633 解析、命令块跟踪；
  - `lib/terminalMacros.ts`：宏名/命令清洗、容量限制、增删改查；
  - `lib/agentContext.ts`：token 估算、线程任务收集、上下文压缩、follow-up 上下文；
  - `lib/agentConfig.ts`：认证方式、配置项展开/查找/合并、模型标签；
  - `lib/agentAttachments.ts`：MIME/类型推断、去重合并、大小格式化；
  - `lib/i18n.test.ts`：中英字典 key/占位符一致性、插值、状态标签；
  - `lib/terminalLayout.ts`：布局校验、拆分/移动/删除、矩形计算；
  - `lib/terminalMarkdown.ts`：ANSI 清洗、流式 Markdown 渲染；
  - `lib/terminalMetrics.ts`：模型上下文窗口、任务指标、token/百分比格式化；
  - `lib/agentReview.ts`、`lib/redTeam.ts`：结构化 JSON 提取、发现/攻击聚合、合并门禁；
  - `lib/race.ts`：diff 统计、排行榜、race prompt；
  - `lib/terminalAppearance.ts`、`lib/terminalSkins.ts`：外观归一化、主题解析、季节性皮肤；
  - `lib/terminalEvidence.ts`：证据包 Markdown 与查找；
  - `lib/utils.ts`、`store/agentStorage.ts`：通用工具与本地存储迁移；
  - `lib/clientState.ts`：共享客户端状态的首次迁移、远端覆盖、过期键删除、批量回写与失败重试；
  - `lib/fusionWorkers.ts`：Fusion 大脑/子代理任务分组、`?task=` / `#task=` 深链解析、等待整条 Fusion 线程任务全部终态、worker 结果复核提示词。
- 共享客户端状态（`app.state.get` / `app.state.set`）把白名单内的 localStorage 键（终端标签/布局、打开的仓库、Fusion 路由、快捷键、语言、自主模式、diff 布局、宏、证物袋、race/review 历史等）镜像到核心 SQLite 的 `index_settings`（`client_state:` 前缀），每个键值上限 2 MB、最多 64 个键、总量上限 8 MB。
- 测试辅助：`app/src/renderer/src/test/helpers.ts`（内存 `localStorage`、mock `window`、`makeTask` / `makeExtension`）。
- 注意：测试运行在 Node 环境，没有浏览器 `window`；需要存储时用 `vi.stubGlobal('window', createMockWindow())`，并在 `afterEach` 调用 `vi.unstubAllGlobals()`。
- 依赖 store 初始化顺序的测试（如 `agentStorage.test.ts`）需先 `import '@/store/app'`，与浏览器中的模块初始化顺序保持一致。

### 6. 前端构建检查

- `pnpm --dir app typecheck`：`tsc --noEmit -p tsconfig.web.json`，测试文件也在检查范围内。
- `pnpm --dir app lint --quiet`：ESLint 仅输出 error。
- `pnpm --dir app build`：Vite 生产构建到 `app/out/renderer`。

## 持续集成

- `.github/workflows/tooling-verify.yml`：RPC schema 检查、Python 工具链测试、`pnpm install --frozen-lockfile`、前端 typecheck / lint / Vitest。
- `.github/workflows/build-windows.yml`：运行完整 `python tools/pipeline/build.py`（包含 CTest、核心自检、373 项核心集成测试、前端检查与 `dist/` 组装）。

## 新增测试的建议

1. **修 bug**：先在 `test_core.py` 或 `core/tests/unit_tests.cpp` 增加能复现根因的回归检查，再修代码。
2. **新增 RPC**：更新 `rpc_schema.py` 契约生成文件，并在 `test_core.py` 增加端到端检查。
3. **新增纯前端逻辑**：放到 `app/src/renderer/src/lib/*.ts` 并配套 `*.test.ts`，避免在单元测试里依赖 DOM 或真实网络。
4. **Fusion / ACP 行为**：优先扩展 `mock_acp.py` 的模式（例如 `permission_content`、`permission_outside`、`permission_network`、`incomplete`、`slow`），再在 `test_core.py` 断言任务终态、权限、审计日志和 MCP 输出。
5. **涉及存储/索引**：使用 `Core(..., work)` 的临时目录；不要修改 `dist/data`。
