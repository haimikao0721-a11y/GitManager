# Windows 代码签名（SignPath）

本项目预留了 **SignPath Foundation** 的免费开源代码签名流程。启用后，签名由
GitHub Actions 完成，证书私钥保存在 SignPath 的 HSM 中，仓库里不保存任何
私钥或令牌。

> **当前状态：默认关闭。** 签名发布工作流已经写入仓库，但需要先在 GitHub
> 仓库变量中设置 `SIGNPATH_ENABLED=true` 才会执行。未设置时，打 tag 触发的
> 签名流程会被跳过，不会产生失败记录；未签名构建检查不受影响。

签名后的 Windows 发布者显示为 **SignPath Foundation**，不是个人姓名。
这是免费 OSS 方案的预期结果。

## 签名范围

一次发布会对以下文件签名：

1. `gitmanager-tauri.exe`（Tauri/WebView2 外壳）
2. `gitcore.exe`（C++ 核心 sidecar）
3. `Git管理器_<version>_x64-setup.exe`（NSIS 安装包）

`gitmanager-tauri.exe` 和 `gitcore.exe` 必须**先签名再打包**，否则 NSIS
安装包里的程序仍然是未签名状态。工作流使用
`tauri bundle --no-binary-patching`，避免 Tauri 在打包时改写已签名的主程序。

NSIS 卸载器由 Tauri 在打包时生成，目前没有单独送签。安装包、主程序和核心
程序都有有效签名。

## 申请 SignPath Foundation

申请前确认：

- 仓库是公开的，并且使用 OSI 认可的开源许可证（本项目是 MIT）。
- 项目仍在维护，并且已经以需要签名的形式发布过至少一个版本。
- 项目的下载页面能说明功能和获取方式。
- 没有恶意代码或专有组件。

当前仓库已经有 `v0.1.0-beta.1`、`v0.1.0-beta.2`、`v0.1.0-beta.3` 的
public pre-release，并且 `v0.1.0-beta.3` 附带了便携版 ZIP，已经满足
“已经发布过”的条件。申请时的下载页面填写：

<https://github.com/haimikao0721-a11y/GitManager/releases>

以后申请新版本时，确保对应 tag 有公开 Release 即可。如果审核要求
**Tauri 安装包本身**也已经发布，可以先创建一个 pre-release（例如
`v0.1.0-beta.3-tauri.1`），附上当前未签名的 NSIS 安装包，再提交申请。

然后：

1. 打开 <https://signpath.org/solutions/open-source-community>，选择申请
   免费开源签名。
2. 填写仓库地址、下载页面、项目说明和许可证。
3. 安装并授权 [SignPath GitHub App](https://github.com/apps/signpath)，
   允许它访问本仓库。
4. 等待审核。项目较新或没有下载/使用记录时，审核可能要求先发布几个版本；
   如果被拒，可以改用 Certum Open Source 等低价 OSS 证书。

## 配置 SignPath 项目

审核通过后，在 SignPath 中完成：

1. 在组织设置里启用预定义的 **GitHub.com** Trusted Build System，并链接到
   本项目。
2. 创建项目，项目 slug 例如 `gitmanager`。
3. 创建签名策略（Signing Policy），slug 例如 `release-signing`。
4. 创建两个 Artifact Configuration，分别粘贴
   [`signpath/inner-binaries.xml`](../signpath/inner-binaries.xml) 和
   [`signpath/nsis-installer.xml`](../signpath/nsis-installer.xml) 的内容。
   建议 slug：
   - `inner-binaries`
   - `nsis-installer`
5. 创建 API token：使用有该项目 submitter 权限的账号，在用户设置中创建，
   保存为下一步的 `SIGNPATH_API_TOKEN`。
6. 记录 Organization ID（组织设置中的 UUID）。

## 配置 GitHub 仓库

在仓库 **Settings → Secrets and variables → Actions** 中添加：

### Secret

| 名称 | 内容 |
|---|---|
| `SIGNPATH_API_TOKEN` | SignPath API token |

### Variables

| 名称 | 示例 |
|---|---|
| `SIGNPATH_ENABLED` | `true`（配置完成前不要设置） |
| `SIGNPATH_ORGANIZATION_ID` | `00000000-0000-0000-0000-000000000000` |
| `SIGNPATH_PROJECT_SLUG` | `gitmanager` |
| `SIGNPATH_SIGNING_POLICY_SLUG` | `release-signing` |
| `SIGNPATH_INNER_ARTIFACT_CONFIGURATION_SLUG` | `inner-binaries` |
| `SIGNPATH_INSTALLER_ARTIFACT_CONFIGURATION_SLUG` | `nsis-installer` |

`SIGNPATH_ENABLED` 不是 `true` 时，签名发布任务会直接跳过；未签名构建检查
仍然正常。配置完成后，工作流在构建前会检查其余 SignPath 值，缺少任意一项
会直接失败并提示缺少的名称。

## 未签名构建检查

在 SignPath 审核期间，可以先运行 **Build Windows (unsigned)** 工作流。它会
用与签名发布相同的工具链构建核心、UI 和 NSIS 安装包，并把未签名安装包作为
Actions artifact 上传，用于确认 CI 构建正常。

## 启用并发布签名版

所有 SignPath 配置完成后，在仓库变量中设置：

```text
SIGNPATH_ENABLED=true
```

然后升级版本号。推荐用脚本统一升级：

```powershell
python tools/pipeline/bump_version.py 0.1.0-beta.4
```

脚本会更新 `VERSION`、`app/package.json`、`src-tauri/tauri.conf.json`、
`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`、核心的版本字符串、UI 的
fallback 版本、测试期望值和 README。`CHANGELOG.md` 需要手动补一条新版本
记录。

不要只改四个包版本：`core/src/main.cpp` 和
`app/src/renderer/src/store/app.ts` 也有版本字符串。发布工作流会在构建后
执行 `gitcore.exe --version`，如果和 `VERSION` 不一致会直接失败。

然后二选一：

### 推送标签

```powershell
git tag v0.1.0-beta.4
git push origin v0.1.0-beta.4
```

### 手动运行

在 GitHub Actions 中选择 **Release Windows (signed)**，从 `main` 分支运行，
输入与 `VERSION` 一致的标签，例如 `v0.1.0-beta.4`。

工作流会：

1. 构建 C++ 核心、React UI 和 `dist`。
2. 构建 Tauri 主程序（不打包）。
3. 把两个 exe 上传到 SignPath，等待人工批准并下载签名后的文件。
4. 用签名后的文件打包 NSIS 安装包。
5. 把安装包上传到 SignPath，等待批准并下载签名后的安装包。
6. 创建 **draft** GitHub Release，包含签名安装包和 `SHA256SUMS.txt`。

SignPath 每次发布需要人工批准。工作流默认等待 1 小时；请在收到请求后到
SignPath 页面批准。签名请求 URL 会写入 GitHub Actions 的 Step Summary。

## 验证签名

```powershell
Get-AuthenticodeSignature '.\Git管理器_0.1.0-beta.4_x64-setup.exe' |
  Format-List Status, StatusMessage, SignerCertificate, TimeStamperCertificate

signtool verify /pa /v '.\Git管理器_0.1.0-beta.4_x64-setup.exe'
```

安装后也可以检查主程序和核心：

```powershell
Get-AuthenticodeSignature '<安装目录>\gitmanager-tauri.exe'
Get-AuthenticodeSignature '<安装目录>\gitcore.exe'
```

`Status` 应为 `Valid`，`SignerCertificate.Subject` 应包含
`SignPath Foundation`。确认无误后，在 GitHub 上把 draft release 发布。

## 注意事项

- **SmartScreen 不会立刻消失。** 新证书、新文件仍可能提示“未知发布者”；
  持续使用同一张证书签名、积累下载量，并可以向 Microsoft 提交文件审核。
- SignPath Foundation 证书的发布者是 `SignPath Foundation`，不是个人或
  项目名。
- 不要提交私钥、API token 或签名后的临时文件。工作流只使用 GitHub
  Secrets/Variables。
- SignPath OSS 要求构建在 GitHub 托管的 runner 上运行；当前工作流只使用
  `windows-latest`，不要改成自托管 runner。
- 如果签名后的主程序在打包后失效，检查是否误用了普通的
  `tauri build`/`tauri bundle`。必须保留 `--no-binary-patching`，并且不要在
  签名后重新编译主程序。
- 当前只发布 NSIS。以后如果增加 MSI，需要分别处理每种 bundle 的主程序
  签名和 updater 兼容性。
- 这个流程只签 Tauri 安装包及其内部的 `gitmanager-tauri.exe` / `gitcore.exe`。
  便携版 ZIP 和 Edge fallback 不在流程内，仍然是未签名文件。
