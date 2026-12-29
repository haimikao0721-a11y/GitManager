# 参与贡献（Contributing）

欢迎提交 issue 或 pull request。以下约定用于保持构建、测试和数据安全一致。

## 开发环境

- Windows 10/11（核心依赖 ConPTY、Win32 对话框、Windows 凭据管理器、WinHTTP/WinINet）
- CMake 3.20+、Ninja、MinGW-w64 g++（C++17）
- Node.js 20+、pnpm 11
- Python 3.10+
- Git

## 分支命名

分支统一使用：

```text
目的/工具-目标
```

例如：

- `feat/opencode-prompt-injection-guardrails`
- `fix/opencode-fusion-reliability`
- `test/opencode-tooling-ci`
- `refactor/opencode-module-split`

其中：
- **目的**：`feat`、`fix`、`test`、`refactor`、`perf`、`docs` 等；
- **工具**：本项目主要使用 `opencode`（外部工具集成时使用其名称，如 `antigravity`）；
- **目标**：简短的英文 kebab-case 目标描述。

请从最新的 `main` 切出分支，完成后通过 `--no-ff` 合并，保持历史清晰。

## 构建与测试

```powershell
pnpm --dir app install
python tools/pipeline/build.py
```

生成的可运行目录在 `dist\`。测试分层与全部命令见 [`docs/TESTING.md`](docs/TESTING.md)，常用的快速组合：

```powershell
python tools/pipeline/rpc_schema.py --check
python tools/pipeline/test_tooling.py
ctest --test-dir core/build --output-on-failure
pnpm --dir app test
pnpm --dir app typecheck
pnpm --dir app lint --quiet
python tools/pipeline/build.py --skip-install
```

## 代码约定

- C++ 核心位于 `core/src/`，前端位于 `app/src/renderer/src/`，构建与测试脚本位于 `tools/pipeline/`。
- UI 文案必须同时更新 `app/src/renderer/src/lib/i18n/zh-CN.ts` 与 `en.ts`，保证 key 和占位符一致（Vitest 会检查）。
- 新增或修改 RPC 方法后运行 `python tools/pipeline/rpc_schema.py --check`，并提交生成文件。
- 不要在测试中读写 `dist/data`（真实用户数据）；使用临时目录。
- 安全相关行为集中管理：
  - 权限风险分类：`core/src/permission_policy.hpp`
  - 不可信内容边界：`core/src/agent_guardrails.hpp`
  - 前端对应的不可信数据包装：`app/src/renderer/src/lib/agentFusion.ts`
- 涉及不可信内容（仓库文件、工具输出、MCP 返回、worker 输出）时，不要自动批准越界路径、外网/远程修改、凭据或危险命令。

## 提交 Pull Request 前

- [ ] 目标分支基于最新 `main`，分支名符合 `目的/工具-目标`
- [ ] 新增/修改行为有对应回归测试
- [ ] `python tools/pipeline/build.py --skip-install` 全部通过
- [ ] 中英文文案同步
- [ ] 未提交 `dist/data`、日志、密钥或本地配置

提交 PR 时请说明：改了什么、为什么、如何验证（命令与结果）。
