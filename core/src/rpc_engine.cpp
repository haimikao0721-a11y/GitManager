#include "rpc_engine.hpp"
#include "rpc_methods.generated.hpp"
#include "rpc_params.generated.hpp"
#include "mcp_bridge.hpp"
#include "agent_index.hpp"
#include "host_ipc.hpp"
#include "acp.hpp"
#include "git_arg.hpp"
#include "thread_pool.hpp"
#include "version.hpp"

#include <shlobj.h>
#include <shobjidl.h>
#include <shellapi.h>

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <ctime>
#include <cwctype>
#include <exception>
#include <future>
#include <iostream>
#include <stdexcept>
#include <thread>
#include <unordered_map>
#include <unordered_set>

namespace gs {

Config g_config;
std::mutex g_configMutex;
std::string g_configPath;
std::string g_dataDir;
std::atomic<bool> g_shuttingDown{false};

namespace {
std::string S(const json& params, const std::string& key, const std::string& fallback = {}) {
    if (!params.is_object() || !params.contains(key) || !params[key].is_string()) return fallback;
    return params[key].get<std::string>();
}

int I(const json& params, const std::string& key, int fallback = 0) {
    if (!params.is_object() || !params.contains(key) || !params[key].is_number_integer()) return fallback;
    return params[key].get<int>();
}

bool B(const json& params, const std::string& key, bool fallback = false) {
    if (!params.is_object() || !params.contains(key) || !params[key].is_boolean()) return fallback;
    return params[key].get<bool>();
}

std::vector<std::string> SA(const json& params, const std::string& key) {
    std::vector<std::string> out;
    if (!params.is_object() || !params.contains(key) || !params[key].is_array()) return out;
    for (const auto& item : params[key]) {
        if (item.is_string()) out.push_back(item.get<std::string>());
    }
    return out;
}

void RequireSafeGitArg(const std::string& value, const char* labelZh, const char* labelEn) {
    if (!IsSafeGitArg(value)) {
        throw RpcError("invalid_params",
                       UiText(std::string("非法的") + labelZh + "：" + value,
                              std::string("Invalid ") + labelEn + ": " + value));
    }
}

std::mutex g_terminalActivityMutex;

std::string ActivityString(const json& value, const char* key) {
    if (!value.is_object() || !value.contains(key) || !value[key].is_string()) return {};
    return value[key].get<std::string>();
}

long long ActivityNumber(const json& value, const char* key, long long fallback) {
    if (!value.is_object() || !value.contains(key)) return fallback;
    const json& item = value[key];
    if (item.is_number_unsigned()) return static_cast<long long>(item.get<unsigned long long>());
    if (item.is_number_integer()) return item.get<long long>();
    if (item.is_number_float()) return static_cast<long long>(item.get<double>());
    return fallback;
}

json ActivityNullableNumber(const json& value, const char* key) {
    if (!value.is_object() || !value.contains(key)) return nullptr;
    const json& item = value[key];
    if (item.is_number_unsigned() || item.is_number_integer() || item.is_number_float()) {
        return item;
    }
    return nullptr;
}

void TrimIncompleteUtf8Tail(std::string& text) {
    if (text.empty()) return;
    size_t index = text.size();
    size_t continuation = 0;
    while (index > 0 && continuation < 3) {
        const unsigned char byte = static_cast<unsigned char>(text[index - 1]);
        if ((byte & 0xC0) != 0x80) break;
        index -= 1;
        continuation += 1;
    }
    if (index == 0) {
        text.clear();
        return;
    }
    const unsigned char lead = static_cast<unsigned char>(text[index - 1]);
    size_t expected = 1;
    if ((lead & 0x80) == 0) expected = 1;
    else if ((lead & 0xE0) == 0xC0) expected = 2;
    else if ((lead & 0xF0) == 0xE0) expected = 3;
    else if ((lead & 0xF8) == 0xF0) expected = 4;
    else {
        text.resize(index - 1);
        return;
    }
    if (text.size() - (index - 1) < expected) text.resize(index - 1);
}

std::string ClipActivityText(const std::string& value, size_t maxBytes) {
    std::string out;
    out.reserve(std::min(value.size(), maxBytes));
    for (unsigned char ch : value) {
        if (out.size() >= maxBytes) break;
        if (ch == '\r' || ch == '\n' || ch == '\t') {
            out.push_back(' ');
            continue;
        }
        if (ch < 0x20 || ch == 0x7f) continue;
        out.push_back(static_cast<char>(ch));
    }
    TrimIncompleteUtf8Tail(out);
    return out;
}

long long ActivityNowMs() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               std::chrono::system_clock::now().time_since_epoch())
        .count();
}

}  // namespace

bool IsAllowedImageExt(const std::string& ext) {
    return ext == ".png" || ext == ".jpg" || ext == ".jpeg" || ext == ".webp" ||
           ext == ".gif" || ext == ".bmp" || ext == ".svg" || ext == ".avif";
}

bool IsVideoBackgroundExt(const std::string& ext) {
    return ext == ".mp4" || ext == ".webm" || ext == ".ogv" || ext == ".ogg" ||
           ext == ".m4v";
}

bool IsAllowedBackgroundExt(const std::string& ext) {
    return IsAllowedImageExt(ext) || IsVideoBackgroundExt(ext);
}

size_t BackgroundFileLimit(const std::string& ext) {
    return IsVideoBackgroundExt(ext) ? 100ULL * 1024ULL * 1024ULL
                                     : 25ULL * 1024ULL * 1024ULL;
}

fs::path PruneUnusedBackgroundFiles(const std::string& keepFileName) {
    fs::path dir = PathFromUtf8(g_dataDir) / L"appearance";
    EnsureDirectory(dir);
    auto isReferenced = [&](const std::string& lowerName) {
        if (!keepFileName.empty() && ToLower(keepFileName) == lowerName) return true;
        if (!g_config.settings.appearance.backgroundImage.empty() &&
            ToLower(g_config.settings.appearance.backgroundImage) == lowerName) {
            return true;
        }
        if (!g_config.settings.terminalAppearance.backgroundImage.empty() &&
            ToLower(g_config.settings.terminalAppearance.backgroundImage) == lowerName) {
            return true;
        }
        for (const auto& combo : g_config.settings.themeCombos) {
            if (!combo.appearance.backgroundImage.empty() &&
                ToLower(combo.appearance.backgroundImage) == lowerName) {
                return true;
            }
        }
        return false;
    };
    std::error_code ec;
    for (const auto& entry : fs::directory_iterator(dir, ec)) {
        if (!entry.is_regular_file(ec)) continue;
        std::string name = ToLower(PathToUtf8(entry.path().filename()));
        if (StartsWith(name, "bg_") && !isReferenced(name)) {
            std::error_code rmEc;
            fs::remove(entry.path(), rmEc);
        }
    }
    return dir;
}

std::string MakeBackgroundFileName(const std::string& ext) {
    return "bg_" + TimestampForFile() + "_" + RandomId().substr(0, 6) + ext;
}

void Log(const std::string& message) {
    std::cerr << "[core] " << message << std::endl;
    static std::mutex logMutex;
    std::lock_guard<std::mutex> lock(logMutex);
    try {
        fs::path dir = PathFromUtf8(g_dataDir) / L"logs";
        EnsureDirectory(dir);
        fs::path logPath = dir / L"core.log";
        std::error_code ec;
        constexpr uintmax_t kMaxLogBytes = 5ULL * 1024ULL * 1024ULL;
        if (fs::exists(logPath, ec) && fs::file_size(logPath, ec) > kMaxLogBytes && !ec) {
            fs::path rotated = dir / L"core.1.log";
            std::error_code removeEc;
            fs::remove(rotated, removeEc);
            fs::rename(logPath, rotated, ec);
        }
        std::ofstream file(logPath, std::ios::app);
        if (file) file << IsoNow() << "  " << message << "\n";
    } catch (...) {
    }
}

Config SnapshotConfig() {
    std::lock_guard<std::mutex> lock(g_configMutex);
    return g_config;
}

void SaveConfigLockedOrThrow() {
    g_config.Normalize();
    if (!g_config.Save(g_configPath)) {
        throw std::runtime_error(UiText("保存配置失败：" + g_configPath,
                                        "Failed to save configuration: " + g_configPath));
    }
}


void EnsureRepo(const std::string& path) {
    if (path.empty()) {
        throw RpcError("repo_invalid", UiText("仓库路径为空。", "Repository path is empty."));
    }
    fs::path repo = PathFromUtf8(path);
    std::error_code ec;
    if (!fs::exists(repo, ec) || !fs::is_directory(repo, ec)) {
        throw RpcError("repo_invalid",
                       UiText("仓库路径不存在：" + path,
                              "Repository path does not exist: " + path));
    }
    if (!fs::exists(repo / L".git", ec)) {
        throw RpcError("repo_invalid",
                       UiText("不是 Git 仓库：" + path,
                              "Not a Git repository: " + path));
    }
}

namespace {

json RunChecked(const std::string& path, const std::vector<std::string>& args,
                bool allowPrompt = false, int timeoutMs = 180000) {
    auto result = RunGit(path, args, allowPrompt, timeoutMs);
    if (!result.ok) {
        std::string message = result.Text();
        if (message.empty()) {
            message = UiText("Git 命令失败（exit " + std::to_string(result.exitCode) + "）",
                             "Git command failed (exit " + std::to_string(result.exitCode) + ")");
        }
        if (IsIndexLockError(message)) {
            json lock = RepoLockStatusJson(path);
            std::string reason;
            if (lock.value("exists", false)) {
                long long ageMs = lock.value("ageMs", 0LL);
                std::string ageSec = std::to_string(ageMs / 1000);
                std::string heldStr = lock.value("held", false) ? "true" : "false";
                std::string activeGitStr = std::to_string(lock.value("activeGit", 0));
                std::string lockPath = lock.value("path", std::string{});
                reason = UiText(
                    "检测到 index.lock（已存在 " + ageSec + " 秒，held=" + heldStr +
                        "，活跃 git 进程 " + activeGitStr + " 个）：\n" + lockPath,
                    "Detected index.lock (age " + ageSec + "s, held=" + heldStr +
                        ", active git processes: " + activeGitStr + "):\n" + lockPath);
            } else {
                reason = UiText(
                    "Git 无法创建 index.lock，但锁文件并不存在。这通常不是 IDE 占用，"
                    "而是 .git 目录只读/权限拒绝或安全软件拦截。",
                    "Git could not create index.lock even though no lock file exists. This is usually "
                    "a read-only/permission issue on .git or interference from security software.");
            }
            message = reason + UiText("\n已自动等待并重试。\n\n", "\nWaited and retried automatically.\n\n") + message;
        }
        throw std::runtime_error(message);
    }
    return json{{"output", result.Text()}};
}

json RepoInfo(const std::string& path, bool includeStatus = true) {
    EnsureRepo(path);
    Config snapshot = SnapshotConfig();
    return RepoInfoJson(path, snapshot, includeStatus);
}

std::string SanitizeKeySlug(const std::string& raw) {
    std::string out;
    for (unsigned char ch : raw) {
        if (std::isalnum(ch) || ch == '-' || ch == '_') {
            out.push_back(static_cast<char>(std::tolower(ch)));
        }
    }
    return out.empty() ? "github" : out;
}

json EnvStatusJson(bool refresh) {
    if (refresh) RefreshProcessPathFromRegistry();

    static std::mutex probeCacheMutex;
    static json cachedWinget;
    static json cachedGh;
    static json cachedSshTool;
    static std::vector<std::string> cachedFonts;
    static bool hasCachedFonts = false;

    json snapshotWinget;
    json snapshotGh;
    json snapshotSshTool;
    std::vector<std::string> snapshotFonts;
    bool useFontsCache = false;
    if (!refresh) {
        std::lock_guard<std::mutex> lock(probeCacheMutex);
        snapshotWinget = cachedWinget;
        snapshotGh = cachedGh;
        snapshotSshTool = cachedSshTool;
        if (hasCachedFonts) {
            snapshotFonts = cachedFonts;
            useFontsCache = true;
        }
    }

    auto gitFuture = std::async(std::launch::async, [refresh]() {
        return CheckGitVersion(refresh);
    });
    auto wingetFuture = std::async(std::launch::async, [snapshotWinget]() {
        if (!snapshotWinget.is_null()) return snapshotWinget;
        return ProbeCommandTool(
            L"winget.exe",
            {L"--version"},
            {L"%LocalAppData%\\Microsoft\\WindowsApps\\winget.exe"},
            4000);
    });
    auto ghFuture = std::async(std::launch::async, [snapshotGh]() {
        if (!snapshotGh.is_null()) return snapshotGh;
        json tool = ProbeCommandTool(
            L"gh.exe",
            {L"--version"},
            {
                L"%ProgramFiles%\\GitHub CLI\\gh.exe",
                L"%LocalAppData%\\Programs\\GitHub CLI\\gh.exe",
            },
            4000);
        if (tool.value("installed", false)) {
            json auth = ProbeGhAuthStatus(Utf8ToWide(tool.value("path", "")));
            tool["authenticated"] = auth.value("authenticated", false);
            tool["account"] = auth.value("account", "");
        } else {
            tool["authenticated"] = false;
            tool["account"] = "";
        }
        return tool;
    });
    auto sshToolFuture = std::async(std::launch::async, [snapshotSshTool]() {
        if (!snapshotSshTool.is_null()) return snapshotSshTool;
        return ProbeCommandTool(
            L"ssh.exe",
            {L"-V"},
            {L"%SystemRoot%\\System32\\OpenSSH\\ssh.exe"},
            4000);
    });

    json git = gitFuture.get();
    json winget = wingetFuture.get();
    json gh = ghFuture.get();
    json sshTool = sshToolFuture.get();

    json gitGlobal = git.value("installed", false)
                         ? GitGlobalEnvStatus()
                         : json{{"userName", ""}, {"userEmail", ""}, {"credentialHelper", ""}, {"defaultBranch", ""}};

    json sshList = SshList();
    int sshKeys = sshList.contains("keys") && sshList["keys"].is_array()
                      ? static_cast<int>(sshList["keys"].size())
                      : 0;
    bool hasSshConfig = !Trim(sshList.value("configText", "")).empty();

    json creds = CredentialsList();
    int githubCredCount = 0;
    if (creds.contains("credentials") && creds["credentials"].is_array()) {
        for (const auto& item : creds["credentials"]) {
            if (item.value("isGitHub", false)) ++githubCredCount;
        }
    }

    const std::vector<std::string> fontTargets{
        "Cascadia Code",
        "Cascadia Mono",
        "JetBrains Mono",
        "Sarasa Mono SC",
        "Consolas",
    };
    std::vector<std::string> installedFonts =
        useFontsCache ? snapshotFonts : CheckInstalledFontFamilies(fontTargets);
    {
        std::lock_guard<std::mutex> lock(probeCacheMutex);
        cachedWinget = winget;
        cachedGh = gh;
        cachedSshTool = sshTool;
        cachedFonts = installedFonts;
        hasCachedFonts = true;
    }
    std::vector<std::string> missingFonts;
    for (const auto& candidate : fontTargets) {
        if (std::find(installedFonts.begin(), installedFonts.end(), candidate) == installedFonts.end()) {
            missingFonts.push_back(candidate);
        }
    }

    Config snapshot = SnapshotConfig();
    bool gitReady = git.value("installed", false);
    bool identityReady = !Trim(gitGlobal.value("userName", "")).empty() &&
                         !Trim(gitGlobal.value("userEmail", "")).empty();
    bool helperReady = !Trim(gitGlobal.value("credentialHelper", "")).empty();
    bool authReady = githubCredCount > 0 || sshKeys > 0 || gh.value("authenticated", false);
    int accountsCount = static_cast<int>(snapshot.accounts.size());

    return json{
        {"git", git},
        {"winget", winget},
        {"gh", gh},
        {"ssh",
         {
             {"installed", sshTool.value("installed", false)},
             {"path", sshTool.value("path", "")},
             {"version", sshTool.value("version", "")},
             {"keyCount", sshKeys},
             {"hasConfig", hasSshConfig},
             {"sshDir", sshList.value("sshDir", "")},
         }},
        {"gitGlobal", gitGlobal},
        {"credentials",
         {
             {"githubCount", githubCredCount},
             {"hasGitHubCredential", githubCredCount > 0},
         }},
        {"fonts",
         {
             {"installed", installedFonts},
             {"missing", missingFonts},
         }},
        {"summary",
         {
             {"gitReady", gitReady},
             {"identityReady", identityReady},
             {"helperReady", helperReady},
             {"authReady", authReady},
             {"accountsCount", accountsCount},
             {"overallReady", gitReady && identityReady && authReady && accountsCount > 0},
         }},
    };
}

json EnvQuickSetupAccountJson(const json& params) {
    std::string authType = ToLower(Trim(S(params, "authType", "https"))) == "ssh" ? "ssh" : "https";
    std::string token = Trim(S(params, "token"));
    bool verifyToken = B(params, "verifyToken", true);
    bool applyGlobal = B(params, "applyGlobal", true);
    bool makeDefault = B(params, "makeDefault", true);

    Account account;
    account.id = Trim(S(params, "id"));
    account.name = Trim(S(params, "name"));
    account.githubUser = Trim(S(params, "githubUser"));
    account.gitName = Trim(S(params, "gitName"));
    account.email = Trim(S(params, "email"));
    account.httpsUser = Trim(S(params, "httpsUser"));
    account.sshHost = Trim(S(params, "sshHost", "github.com"));
    if (account.sshHost.empty()) account.sshHost = "github.com";
    account.sshKey = Trim(S(params, "sshKey"));
    account.defaultOwner = Trim(S(params, "defaultOwner"));
    account.note = Trim(S(params, "note"));
    account.authType = authType;

    std::string verifiedLogin;
    if (authType == "https" && !token.empty() && verifyToken) {
        json ghUser = GitHubTest(token);
        verifiedLogin = Trim(ghUser.value("login", ""));
        std::string ghName = Trim(ghUser.value("name", ""));
        if (account.githubUser.empty()) account.githubUser = verifiedLogin;
        if (account.httpsUser.empty()) account.httpsUser = verifiedLogin;
        if (account.defaultOwner.empty()) account.defaultOwner = verifiedLogin;
        if (account.gitName.empty()) account.gitName = ghName.empty() ? verifiedLogin : ghName;
    }

    if (account.githubUser.empty() && !account.httpsUser.empty()) {
        account.githubUser = account.httpsUser;
    }
    if (account.httpsUser.empty() && !account.githubUser.empty()) {
        account.httpsUser = account.githubUser;
    }
    if (account.defaultOwner.empty() && !account.githubUser.empty()) {
        account.defaultOwner = account.githubUser;
    }
    if (account.gitName.empty()) {
        account.gitName = !account.githubUser.empty() ? account.githubUser : account.name;
    }
    if (account.name.empty()) {
        account.name = !account.githubUser.empty()
                           ? account.githubUser
                           : (!account.gitName.empty() ? account.gitName : UiText("主账号", "Primary Account"));
    }

    if (authType == "https" && account.httpsUser.empty() && account.githubUser.empty() && token.empty()) {
        throw std::runtime_error(UiText("请填写 GitHub 用户名或提供访问令牌 (PAT)。",
                                        "Enter a GitHub username or personal access token."));
    }

    std::string publicKey;
    std::string publicPath;
    if (authType == "https") {
        if (!token.empty()) {
            std::string credUser = !account.httpsUser.empty() ? account.httpsUser : account.githubUser;
            CredentialStore("git:https://github.com", credUser, token, true);
        }
    } else {
        std::string slug = SanitizeKeySlug(!account.githubUser.empty() ? account.githubUser : account.name);
        if (account.sshKey.empty()) {
            account.sshKey = "~/.ssh/id_ed25519_" + slug;
        }
        bool overwriteKey = B(params, "overwriteSshKey", false);
        fs::path resolvedKey = PathFromUtf8(ExpandHome(account.sshKey));
        fs::path resolvedPub = PathFromUtf8(ExpandHome(account.sshKey) + ".pub");
        if (fs::exists(resolvedKey) && !overwriteKey && fs::exists(resolvedPub)) {
            publicKey = Trim(ReadFileUtf8(resolvedPub));
            publicPath = PathToUtf8(resolvedPub);
        } else {
            std::string comment = !account.email.empty()
                                      ? account.email
                                      : (!account.githubUser.empty() ? account.githubUser : "GitAccountSwitcherV2");
            json generated = SshGenerate(account.sshKey, comment, overwriteKey);
            publicKey = generated.value("publicKey", "");
            publicPath = generated.value("publicPath", "");
        }
        SshUpsertConfig(account.sshHost, "github.com", "git", account.sshKey);
    }

    if (account.id.empty()) {
        std::lock_guard<std::mutex> lock(g_configMutex);
        if (makeDefault && g_config.accounts.size() == 1) {
            const Account& only = g_config.accounts.front();
            if (only.githubUser.empty() && only.gitName.empty() && only.email.empty() &&
                only.httpsUser.empty() && only.sshKey.empty()) {
                account.id = only.id;
            }
        }
        if (account.id.empty()) account.id = RandomId();
    }
    Config savedConfig;
    {
        std::lock_guard<std::mutex> lock(g_configMutex);
        if (makeDefault || g_config.accounts.empty()) {
            for (auto& item : g_config.accounts) item.isDefault = false;
            account.isDefault = true;
        }
        Account* existing = g_config.FindAccount(account.id);
        if (existing) {
            *existing = account;
        } else {
            g_config.accounts.push_back(account);
        }
        SaveConfigLockedOrThrow();
        savedConfig = g_config;
    }

    json warnings = json::array();
    json gitGlobal;
    auto git = CheckGitVersion(false);
    if (applyGlobal) {
        if (git.value("installed", false)) {
            json setupParams{
                {"userName", account.EffectiveGitName()},
                {"userEmail", account.email},
                {"credentialHelper", authType == "https" ? "manager" : ""},
                {"applyRecommended", true},
            };
            gitGlobal = EnvSetupGit(setupParams)["gitGlobal"];
        } else {
            warnings.push_back(UiText(
                "账号已保存，但本机尚未安装 Git，全局 user.name/email 将在安装 Git 后再配置。",
                "Account saved, but Git is not installed yet so global user.name/email were skipped."));
        }
    } else if (git.value("installed", false)) {
        gitGlobal = GitGlobalEnvStatus();
    }

    return json{
        {"ok", true},
        {"account", account.ToJson()},
        {"config", savedConfig.ToJson()},
        {"publicKey", publicKey},
        {"publicPath", publicPath},
        {"githubLogin", verifiedLogin},
        {"gitGlobal", gitGlobal},
        {"warnings", warnings},
    };
}

bool IsSensitiveDiagnosticKey(const std::string& key) {
    const std::string lower = ToLower(key);
    return lower.find("token") != std::string::npos ||
           lower.find("secret") != std::string::npos ||
           lower.find("password") != std::string::npos ||
           lower.find("credential") != std::string::npos || lower == "apikey" ||
           lower == "privatekey";
}

json RedactDiagnostics(json value) {
    if (value.is_object()) {
        for (auto& [key, item] : value.items()) {
            if (IsSensitiveDiagnosticKey(key)) {
                item = "[redacted]";
            } else {
                item = RedactDiagnostics(std::move(item));
            }
        }
    } else if (value.is_array()) {
        for (auto& item : value) item = RedactDiagnostics(std::move(item));
    }
    return value;
}

json CreateDiagnosticsBundle() {
    const fs::path dataDir = PathFromUtf8(g_dataDir);
    const fs::path root = dataDir / L"diagnostics";
    EnsureDirectory(root);
    std::time_t now = std::time(nullptr);
    std::tm local{};
    localtime_s(&local, &now);
    char stamp[32]{};
    std::strftime(stamp, sizeof(stamp), "%Y%m%d-%H%M%S", &local);
    const fs::path dir = root / (L"diag-" + Utf8ToWide(std::string(stamp)));
    std::error_code ec;
    fs::create_directories(dir, ec);
    if (ec) {
        throw std::runtime_error(
            UiText("无法创建诊断目录。", "Failed to create the diagnostics directory."));
    }

    const json summary{
        {"version", GITMANAGER_VERSION},
        {"pid", static_cast<long long>(GetCurrentProcessId())},
        {"timestamp", IsoNow()},
        {"dataDir", g_dataDir},
        {"configPath", g_configPath},
        {"cwd", PathToUtf8(fs::current_path())},
        {"git", CheckGitVersion(false)},
    };
    WriteFileUtf8(dir / L"summary.json", summary.dump(2));

    try {
        json config = json::parse(ReadFileUtf8(PathFromUtf8(g_configPath)));
        WriteFileUtf8(dir / L"config.redacted.json",
                      RedactDiagnostics(std::move(config)).dump(2));
    } catch (...) {
        // Config may be missing or temporarily unreadable.
    }

    const fs::path runtimePath = dataDir / L"runtime.json";
    if (fs::exists(runtimePath)) {
        std::error_code copyEc;
        fs::copy_file(runtimePath, dir / L"runtime.json",
                      fs::copy_options::overwrite_existing, copyEc);
    }

    const fs::path logDir = dataDir / L"logs";
    if (fs::exists(logDir)) {
        const fs::path outLogs = dir / L"logs";
        EnsureDirectory(outLogs);
        std::vector<fs::path> logs;
        for (const auto& entry : fs::directory_iterator(logDir)) {
            if (entry.is_regular_file()) logs.push_back(entry.path());
        }
        std::sort(logs.begin(), logs.end(), [](const fs::path& a, const fs::path& b) {
            std::error_code ea;
            std::error_code eb;
            return fs::last_write_time(a, ea) > fs::last_write_time(b, eb);
        });
        constexpr std::uintmax_t kMaxLogBytes = 20ull * 1024 * 1024;
        std::uintmax_t total = 0;
        size_t copied = 0;
        for (const auto& log : logs) {
            if (copied >= 20) break;
            std::error_code sizeEc;
            const auto size = fs::file_size(log, sizeEc);
            if (sizeEc || total + size > kMaxLogBytes) continue;
            std::error_code copyEc;
            fs::copy_file(log, outLogs / log.filename(),
                          fs::copy_options::overwrite_existing, copyEc);
            if (!copyEc) {
                total += size;
                copied += 1;
            }
        }
    }

    try {
        const json tasks = json::parse(ReadFileUtf8(PathToUtf8(dataDir / L"agent-tasks.json")));
        json counts = json::object();
        if (tasks.is_array()) {
            for (const auto& task : tasks) {
                const std::string status = task.value("status", "unknown");
                counts[status] = counts.value(status, 0) + 1;
            }
        }
        WriteFileUtf8(dir / L"agent-tasks-summary.json", counts.dump(2));
    } catch (...) {
        // Task history is optional.
    }

    std::vector<fs::path> bundles;
    for (const auto& entry : fs::directory_iterator(root)) {
        if (entry.is_directory()) bundles.push_back(entry.path());
    }
    std::sort(bundles.begin(), bundles.end(), [](const fs::path& a, const fs::path& b) {
        return a.filename().wstring() > b.filename().wstring();
    });
    for (size_t index = 5; index < bundles.size(); ++index) {
        std::error_code removeEc;
        fs::remove_all(bundles[index], removeEc);
    }

    size_t files = 0;
    for (const auto& entry : fs::recursive_directory_iterator(dir)) {
        if (entry.is_regular_file()) files += 1;
    }
    return json{{"path", PathToUtf8(dir)}, {"files", files}};
}

// Enriches a live/restored manager task with indexed metadata and richer
// bounded content when the local snapshot is missing or truncated.
json MergeIndexedTaskFields(json task, const json& indexed) {
    if (!task.is_object() || !indexed.is_object()) return task;
    for (const char* key : {"summary", "payloadState", "archivedAt", "expiresAt",
                            "payloadExpiresAt", "threadId", "parentId", "role"}) {
        if (!indexed.contains(key) || indexed[key].is_null()) continue;
        const bool missing = !task.contains(key) || task[key].is_null() ||
                             (task[key].is_string() && task[key].get<std::string>().empty());
        if (missing) task[key] = indexed[key];
    }
    for (const char* key : {"outputText", "thoughtText"}) {
        if (!indexed.contains(key) || !indexed[key].is_string()) continue;
        const std::string incoming = indexed[key].get<std::string>();
        const std::string existing =
            task.contains(key) && task[key].is_string() ? task[key].get<std::string>() : std::string();
        if (incoming.size() > existing.size()) {
            task[key] = incoming;
            if (std::string(key) == "outputText" && indexed.contains("outputTruncated")) {
                task["outputTruncated"] = indexed["outputTruncated"];
            }
            if (std::string(key) == "thoughtText" && indexed.contains("thoughtTruncated")) {
                task["thoughtTruncated"] = indexed["thoughtTruncated"];
            }
        }
    }
    if (indexed.contains("prompt") && indexed["prompt"].is_string()) {
        const std::string indexedPrompt = indexed["prompt"].get<std::string>();
        const bool promptMissing =
            !task.contains("prompt") || !task["prompt"].is_string() ||
            task["prompt"].get<std::string>().empty() ||
            task["prompt"].get<std::string>() == task.value("summary", std::string{});
        if (promptMissing && !indexedPrompt.empty()) task["prompt"] = indexedPrompt;
    }
    if (indexed.contains("configValues") && indexed["configValues"].is_object()) {
        if (!task.contains("configValues") || !task["configValues"].is_object()) {
            task["configValues"] = json::object();
        }
        for (auto it = indexed["configValues"].begin(); it != indexed["configValues"].end(); ++it) {
            if (!task["configValues"].contains(it.key())) task["configValues"][it.key()] = it.value();
        }
    }
    if (indexed.contains("usage") && indexed["usage"].is_object()) {
        const long long indexedUsed = indexed["usage"].value("used", 0LL);
        const bool liveMissing = !task.contains("usage") || task["usage"].is_null() ||
                                 task["usage"].value("used", 0LL) == 0;
        if (liveMissing && indexedUsed > 0) task["usage"] = indexed["usage"];
    }
    if (indexed.contains("transcriptAvailable")) {
        if (!task.contains("transcriptAvailable")) {
            task["transcriptAvailable"] = indexed["transcriptAvailable"];
        }
    }
    if (indexed.value("indexed", false)) task["indexed"] = true;
    return task;
}

bool IsTaskControlProxyMethod(const std::string& method) {
    return method == "agent.task.get" || method == "agent.task.permission" ||
           method == "agent.task.cancel" || method == "agent.task.pause" ||
           method == "agent.task.rollback";
}

std::string TaskIdForControl(const std::string& method, const json& params) {
    if (method == "agent.task.permission") return S(params, "taskId", S(params, "id"));
    return S(params, "id", S(params, "taskId"));
}

void ApplyTaskOwnerFields(json& task, const std::string& ownerHostId, const std::string& ownerKind,
                          bool ownerOnline, bool selfOwned, bool proxied, bool canControl) {
    if (!task.is_object()) return;
    task["ownerHostId"] = ownerHostId;
    if (!ownerKind.empty()) task["ownerHostKind"] = ownerKind;
    task["ownerHostOnline"] = ownerOnline;
    task["selfOwned"] = selfOwned;
    task["crossHost"] = !selfOwned && !ownerHostId.empty();
    task["controlAvailable"] = canControl;
    task["proxied"] = proxied;
}

bool BuildIndexedTaskFallback(const std::string& taskId, const std::string& ownerHostId,
                              const std::string& ownerKind, bool ownerOnline, bool ownerOffline,
                              bool proxied, json& resultOut) {
    try {
        if (!AgentIndex::Instance().Ready()) return false;
        json indexed = AgentIndex::Instance().GetTaskForUi(taskId);
        if (!indexed.is_object()) return false;
        ApplyTaskOwnerFields(indexed, ownerHostId, ownerKind, ownerOnline, false, proxied, false);
        indexed["indexedFallback"] = true;
        if (ownerOffline) indexed["ownerOffline"] = true;
        resultOut = json{{"task", indexed},
                         {"ownerHostId", ownerHostId},
                         {"ownerHostKind", ownerKind},
                         {"ownerHostOnline", ownerOnline},
                         {"proxied", proxied},
                         {"indexedFallback", true}};
        return true;
    } catch (...) {
        return false;
    }
}

// Routes cross-host task control calls (get/permission/cancel/pause/rollback)
// to the host that owns the task via its local named-pipe IPC endpoint.
bool TryProxyTaskControl(const std::string& method, const json& params, json& resultOut) {
    if (!IsTaskControlProxyMethod(method)) return false;
    if (!params.is_object()) return false;
    auto& index = AgentIndex::Instance();
    if (!index.Ready()) return false;
    const std::string taskId = TaskIdForControl(method, params);
    if (taskId.empty()) return false;
    std::string ownerHostId;
    if (!index.GetTaskOwnerHost(taskId, ownerHostId)) return false;
    const std::string selfHostId = index.HostId();
    if (ownerHostId.empty() || ownerHostId == selfHostId) return false;

    int depth = 0;
    if (params.contains("__proxyDepth") && params["__proxyDepth"].is_number_integer()) {
        depth = params["__proxyDepth"].get<int>();
    }
    if (depth >= 4) {
        throw RpcError("proxy_loop",
                       UiText("任务控制代理层级过深。", "Task control proxy depth exceeded."));
    }

    std::string metaKind;
    bool metaOnline = false;
    index.HostMeta(ownerHostId, metaKind, metaOnline);
    std::string pipeName, token, ownerKind;
    const bool endpointReady = index.GetHostEndpoint(ownerHostId, pipeName, token, ownerKind);
    if (!ownerKind.empty()) metaKind = ownerKind;
    const bool isGet = method == "agent.task.get";
    auto fallbackGet = [&](bool offline, bool proxiedFlag) {
        if (!isGet) return false;
        return BuildIndexedTaskFallback(taskId, ownerHostId, metaKind, !offline, offline,
                                        proxiedFlag, resultOut);
    };
    if (!endpointReady) {
        if (fallbackGet(true, false)) return true;
        throw RpcError("owner_host_unavailable",
                       UiText("任务所属宿主不可用：" + ownerHostId,
                              "Task owning host is unavailable: " + ownerHostId));
    }

    json forwarded = params;
    forwarded["__proxyDepth"] = depth + 1;
    json response;
    std::string proxyError;
    if (!HostPipeRpc(pipeName, token, method, forwarded, response, proxyError)) {
        if (fallbackGet(true, false)) return true;
        throw RpcError("owner_host_unavailable",
                       proxyError.empty()
                           ? UiText("无法连接任务所属宿主：" + ownerHostId,
                                    "Cannot reach task owning host: " + ownerHostId)
                           : proxyError);
    }
    if (!response.is_object()) {
        if (fallbackGet(true, false)) return true;
        throw RpcError("owner_host_invalid_response", "host proxy returned an invalid response");
    }
    if (!response.value("ok", false)) {
        const json errorObj = response.contains("error") && response["error"].is_object()
                                  ? response["error"]
                                  : json::object();
        const std::string code = errorObj.value("code", "proxy_error");
        const std::string message = errorObj.value("message", "host proxy error");
        if (isGet && code == "task_not_found") {
            if (BuildIndexedTaskFallback(taskId, ownerHostId, metaKind, true, false, true, resultOut)) {
                return true;
            }
        }
        throw RpcError(code, message);
    }
    json payload = response.contains("result") ? response["result"] : json::object();
    if (!payload.is_object()) {
        if (fallbackGet(true, false)) return true;
        throw RpcError("owner_host_invalid_response", "host proxy returned an invalid task result");
    }
    payload["proxied"] = true;
    payload["ownerHostId"] = ownerHostId;
    payload["ownerHostKind"] = metaKind;
    payload["ownerHostOnline"] = true;
    if (payload.contains("task") && payload["task"].is_object()) {
        ApplyTaskOwnerFields(payload["task"], ownerHostId, metaKind, true, false, true, true);
    }
    resultOut = std::move(payload);
    return true;
}

// Separate from any RPC/HTTP worker pool: those callers block on these leaf
// git reads, so sharing one pool would risk starvation or deadlock.
ThreadPool& RepoLeafPool() {
    static ThreadPool pool(8);
    return pool;
}

}  // namespace

json Dispatch(const std::string& method, const json& params) {
    if (!IsKnownRpcMethod(method)) {
        throw RpcError("method_not_found",
                       UiText("未知方法：" + method, "Unknown method: " + method));
    }
    std::string paramError;
    if (!ValidateRpcParams(method, params, paramError)) {
        throw RpcError("invalid_params", paramError);
    }
    {
        json proxiedResult;
        if (TryProxyTaskControl(method, params, proxiedResult)) return proxiedResult;
    }
    auto bindRepoAccount = [&](const std::string& repoPath, const std::string& accountId) -> Config {
        std::string key = NormalizeRepoKey(repoPath);
        std::lock_guard<std::mutex> lock(g_configMutex);
        if (!key.empty()) {
            if (accountId.empty()) {
                g_config.repoAccountBindings.erase(key);
            } else {
                g_config.repoAccountBindings[key] = accountId;
            }
            SaveConfigLockedOrThrow();
        }
        return g_config;
    };

    // system / config -------------------------------------------------
    if (method == "system.info") {
        return json{
            {"version", GITMANAGER_VERSION},
            {"configPath", g_configPath},
            {"dataDir", g_dataDir},
            {"platform", "windows"},
            {"arch", "x64"},
            {"cwd", PathToUtf8(fs::current_path())},
            {"home", HomeDir()},
            {"git", CheckGitVersion(false)},
            {"resources", ResourceProfileJson()},
        };
    }
    if (method == "app.state.get") {
        return AgentIndex::Instance().GetClientState();
    }
    if (method == "app.state.set") {
        if (!params.contains("patch") || !params["patch"].is_object()) {
            throw RpcError("invalid_params",
                            UiText("缺少 patch 对象。", "Missing patch object."));
        }
        try {
            return AgentIndex::Instance().SetClientState(params["patch"]);
        } catch (const RpcError&) {
            throw;
        } catch (const std::exception& error) {
            throw RpcError("invalid_params", error.what());
        }
    }
    if (method == "system.resources") {
        return json{
            {"profile", ResourceProfileJson()},
            {"retention", AgentIndex::Instance().GetRetention()},
            {"index", AgentIndex::Instance().Status()},
        };
    }
    if (method == "system.diagnostics") {
        return CreateDiagnosticsBundle();
    }
    if (method == "system.clipboard.get") {
        return json{{"text", ClipboardReadText()}};
    }
    if (method == "system.clipboard.set") {
        ClipboardWriteText(S(params, "text"));
        return json{{"ok", true}};
    }
    if (method == "system.clipboard.media") {
        return ClipboardCaptureMedia(g_dataDir);
    }
    if (method == "system.git") return CheckGitVersion(B(params, "refresh", false));
    if (method == "env.status") return EnvStatusJson(B(params, "refresh", false));
    if (method == "env.setupGit") return EnvSetupGit(params);
    if (method == "env.quickSetupAccount") return EnvQuickSetupAccountJson(params);

    if (method == "terminal.saveTextAttachment") {
        std::string name = Trim(S(params, "name"));
        std::string content = S(params, "content");
        if (content.empty()) {
            throw std::runtime_error(UiText("附件内容为空。", "Attachment content is empty."));
        }
        if (name.size() == 0) name = "attachment.txt";
        if (name.size() > 160) name.resize(160);
        std::string ext;
        const size_t dot = name.find_last_of('.');
        if (dot != std::string::npos) ext = name.substr(dot);
        std::string saved = SaveAttachmentFile(g_dataDir, content, ext, name);
        fs::path savedPath = PathFromUtf8(saved);
        return json{
            {"ok", true},
            {"path", saved},
            {"name", PathToUtf8(savedPath.filename())},
        };
    }
    if (method == "terminal.blocks.sync") {
        std::string repoPath = ClipActivityText(Trim(S(params, "repoPath")), 1024);
        std::string tabId = ClipActivityText(Trim(S(params, "tabId")), 120);
        if (repoPath.empty() || tabId.empty()) {
            throw std::runtime_error(UiText("缺少 repoPath 或 tabId。", "Missing repoPath or tabId."));
        }
        json rawBlocks =
            params.contains("blocks") && params["blocks"].is_array() ? params["blocks"] : json::array();
        json blocks = json::array();
        const size_t total = rawBlocks.size();
        const size_t start = total > 20 ? total - 20 : 0;
        for (size_t index = start; index < total; ++index) {
            const json& block = rawBlocks[index];
            if (!block.is_object()) continue;
            blocks.push_back(json{
                {"id", ClipActivityText(ActivityString(block, "id"), 120)},
                {"tabId", tabId},
                {"command", ClipActivityText(ActivityString(block, "command"), 1000)},
                {"exitCode", ActivityNullableNumber(block, "exitCode")},
                {"status", ClipActivityText(ActivityString(block, "status"), 16)},
                {"promptLine", ActivityNumber(block, "promptLine", 0)},
                {"commandLine", ActivityNumber(block, "commandLine", 0)},
                {"outputStartLine", ActivityNumber(block, "outputStartLine", 0)},
                {"endLine", ActivityNumber(block, "endLine", 0)},
                {"startedAt", ActivityNumber(block, "startedAt", 0)},
                {"finishedAt", ActivityNullableNumber(block, "finishedAt")},
                {"durationMs", ActivityNullableNumber(block, "durationMs")},
            });
        }
        std::lock_guard<std::mutex> lock(g_terminalActivityMutex);
        fs::path path = PathFromUtf8(g_dataDir) / L"terminal-blocks.json";
        json existingRepos = json::array();
        const std::string existingText = ReadFileUtf8(path);
        if (!existingText.empty()) {
            try {
                const json parsed = json::parse(existingText);
                if (parsed.is_object() && parsed.contains("repos") && parsed["repos"].is_array()) {
                    existingRepos = parsed["repos"];
                }
            } catch (...) {
            }
        }
        const std::string repoKey = ToLower(repoPath);
        json tabs = json::array();
        json otherRepos = json::array();
        for (const auto& entry : existingRepos) {
            if (!entry.is_object()) continue;
            if (ToLower(ActivityString(entry, "repoPath")) != repoKey) {
                otherRepos.push_back(entry);
                continue;
            }
            if (entry.contains("tabs") && entry["tabs"].is_array()) {
                for (const auto& tab : entry["tabs"]) {
                    if (tab.is_object() && ActivityString(tab, "tabId") != tabId) {
                        tabs.push_back(tab);
                    }
                }
            }
        }
        const long long now = ActivityNowMs();
        tabs.insert(tabs.begin(),
                    json{{"tabId", tabId}, {"updatedAt", now}, {"blocks", blocks}});
        if (tabs.size() > 12) tabs.erase(tabs.begin() + 12, tabs.end());
        json nextRepos = json::array();
        nextRepos.push_back(json{{"repoPath", repoPath}, {"updatedAt", now}, {"tabs", tabs}});
        for (const auto& entry : otherRepos) {
            if (nextRepos.size() >= 40) break;
            nextRepos.push_back(entry);
        }
        json stored{{"version", 1}, {"repos", nextRepos}};
        if (!WriteFileAtomic(path, stored.dump(2))) {
            throw std::runtime_error(
                UiText("写入终端命令块缓存失败。", "Failed to write terminal command cache."));
        }
        AgentIndex::Instance().IndexTerminalBlocks(repoPath, tabId, blocks);
        return json{{"ok", true}, {"reposStored", nextRepos.size()}, {"blocksStored", blocks.size()}};
    }
    if (method == "terminal.evidence.sync") {
        json inputPacks =
            params.contains("packs") && params["packs"].is_array() ? params["packs"] : json::array();
        json packs = json::array();
        for (const auto& raw : inputPacks) {
            if (!raw.is_object() || packs.size() >= 30) continue;
            const std::string id = ClipActivityText(ActivityString(raw, "id"), 120);
            const std::string path = ClipActivityText(ActivityString(raw, "path"), 1024);
            std::string markdown = ActivityString(raw, "markdown");
            if (id.empty() || path.empty() || markdown.empty()) continue;
            if (markdown.size() > 65536) {
                markdown.resize(65536);
                TrimIncompleteUtf8Tail(markdown);
                markdown += "\n… [truncated]";
            }
            const std::string source = ActivityString(raw, "source") == "failure" ? "failure" : "manual";
            packs.push_back(json{
                {"id", id},
                {"path", path},
                {"name", ClipActivityText(ActivityString(raw, "name"), 260)},
                {"command", ClipActivityText(ActivityString(raw, "command"), 1000)},
                {"exitCode", ActivityNullableNumber(raw, "exitCode")},
                {"durationMs", ActivityNullableNumber(raw, "durationMs")},
                {"status", ClipActivityText(ActivityString(raw, "status"), 16)},
                {"branch", ClipActivityText(ActivityString(raw, "branch"), 200)},
                {"repoPath", ClipActivityText(ActivityString(raw, "repoPath"), 1024)},
                {"cwd", ClipActivityText(ActivityString(raw, "cwd"), 1024)},
                {"shell", ClipActivityText(ActivityString(raw, "shell"), 200)},
                {"capturedAt", ActivityNumber(raw, "capturedAt", 0)},
                {"source", source},
                {"blockId", ClipActivityText(ActivityString(raw, "blockId"), 120)},
                {"tabId", ClipActivityText(ActivityString(raw, "tabId"), 120)},
                {"markdown", markdown},
            });
        }
        std::lock_guard<std::mutex> lock(g_terminalActivityMutex);
        fs::path path = PathFromUtf8(g_dataDir) / L"evidence-packs.json";
        if (!WriteFileAtomic(path, packs.dump(2))) {
            throw std::runtime_error(
                UiText("写入证物袋缓存失败。", "Failed to write evidence pack cache."));
        }
        AgentIndex::Instance().IndexEvidencePacks(packs);
        return json{{"ok", true}, {"count", packs.size()}};
    }

    if (method == "config.get") {
        Config snapshot = SnapshotConfig();
        return json{{"config", snapshot.ToJson()}, {"path", g_configPath}, {"dataDir", g_dataDir}};
    }
    if (method == "config.save") {
        if (!params.contains("config") || !params["config"].is_object()) {
            throw std::runtime_error(UiText("缺少 config 参数。", "Missing config parameter."));
        }
        std::lock_guard<std::mutex> lock(g_configMutex);
        g_config = Config::FromJson(params["config"]);
        SaveConfigLockedOrThrow();
        PruneUnusedBackgroundFiles();
        return json{{"config", g_config.ToJson()}};
    }

    if (method == "accounts.save") {
        if (!params.contains("account") || !params["account"].is_object()) {
            throw std::runtime_error(UiText("缺少 account 参数。", "Missing account parameter."));
        }
        Account account = Account::FromJson(params["account"]);
        bool makeDefault = B(params, "makeDefault", false);
        if (account.id.empty()) account.id = RandomId();
        if (account.name.empty()) {
            account.name = account.githubUser.empty()
                               ? UiText("未命名账号", "Unnamed Account")
                               : account.githubUser;
        }
        if (account.sshHost.empty()) account.sshHost = "github.com";

        std::lock_guard<std::mutex> lock(g_configMutex);
        if (makeDefault) {
            for (auto& item : g_config.accounts) item.isDefault = false;
            account.isDefault = true;
        }
        Account* existing = g_config.FindAccount(account.id);
        if (existing) {
            *existing = account;
        } else {
            if (g_config.accounts.empty()) account.isDefault = true;
            g_config.accounts.push_back(account);
        }
        SaveConfigLockedOrThrow();
        return json{{"account", account.ToJson()}, {"config", g_config.ToJson()}};
    }
    if (method == "accounts.delete") {
        std::string id = S(params, "id");
        if (id.empty()) throw std::runtime_error(UiText("缺少账号 id。", "Missing account id."));
        std::lock_guard<std::mutex> lock(g_configMutex);
        auto& accounts = g_config.accounts;
        accounts.erase(std::remove_if(accounts.begin(), accounts.end(),
                                      [&](const Account& account) { return account.id == id; }),
                       accounts.end());
        g_config.Normalize();
        SaveConfigLockedOrThrow();
        return json{{"config", g_config.ToJson()}};
    }
    if (method == "accounts.setDefault") {
        std::string id = S(params, "id");
        std::lock_guard<std::mutex> lock(g_configMutex);
        bool found = false;
        for (auto& account : g_config.accounts) {
            account.isDefault = account.id == id;
            found = found || account.isDefault;
        }
        if (!found) {
            throw std::runtime_error(UiText("账号不存在：" + id, "Account not found: " + id));
        }
        SaveConfigLockedOrThrow();
        return json{{"config", g_config.ToJson()}};
    }

    // repository discovery / read ------------------------------------
    if (method == "repos.scan") {
        auto roots = SA(params, "roots");
        Config snapshot = [&]() {
            std::lock_guard<std::mutex> lock(g_configMutex);
            if (!roots.empty()) {
                g_config.scanRoots = roots;
                SaveConfigLockedOrThrow();
            }
            return g_config;
        }();
        return ScanRepos(snapshot, roots);
    }
    if (method == "repo.info") {
        return RepoInfo(S(params, "path"), B(params, "includeStatus", true));
    }
    if (method == "repo.status") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        return RepoStatusJson(path);
    }
    if (method == "repo.workspaceBundle") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        json status;
        json branches;
        json stashes;
        json worktrees;
        // Leaf git reads run on a process-wide pool that never waits on RPC
        // workers, so a bounded host/HTTP pool cannot deadlock by blocking here.
        auto& leafPool = RepoLeafPool();
        std::future<json> branchesFut;
        std::future<json> stashesFut;
        std::future<json> worktreesFut;
        std::exception_ptr error;
        try {
            branchesFut = leafPool.Submit([path]() { return RepoBranchesJson(path); });
            stashesFut = leafPool.Submit([path]() { return RepoStashesJson(path); });
            worktreesFut = leafPool.Submit([path]() { return RepoWorktreesJson(path); });
        } catch (...) {
            error = std::current_exception();
        }
        try {
            status = RepoStatusJson(path);
        } catch (...) {
            if (!error) error = std::current_exception();
        }
        auto take = [&](std::future<json>& future, json& dest) {
            if (!future.valid()) return;
            try {
                dest = future.get();
            } catch (...) {
                if (!error) error = std::current_exception();
            }
        };
        take(branchesFut, branches);
        take(stashesFut, stashes);
        take(worktreesFut, worktrees);
        if (error) std::rethrow_exception(error);
        return json{
            {"status", std::move(status)},
            {"branches", std::move(branches)},
            {"stashes", std::move(stashes)},
            {"worktrees", worktrees.value("worktrees", json::array())},
        };
    }
    if (method == "repo.diff") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        return RepoDiffJson(path, B(params, "staged", false), S(params, "file"));
    }
    if (method == "repo.show") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        return RepoShowJson(path, Trim(S(params, "hash")), S(params, "file"));
    }
    if (method == "repo.commitDetails") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        return RepoCommitDetailsJson(path, Trim(S(params, "hash", "HEAD")));
    }
    if (method == "repo.tree") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        return RepoTreeJson(path, Trim(S(params, "ref", "HEAD")));
    }
    if (method == "repo.file") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        return RepoFileJson(path, Trim(S(params, "ref", "HEAD")), S(params, "file"));
    }
    if (method == "repo.patch") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        return ApplyPatchJson(path, S(params, "patch"), B(params, "cached", true),
                              B(params, "reverse", false));
    }
    if (method == "repo.lockStatus") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        return RepoLockStatusJson(path);
    }
    if (method == "repo.clearLock") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        return ClearRepoLockJson(path, B(params, "force", false));
    }
    if (method == "repo.branches") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        return RepoBranchesJson(path);
    }
    if (method == "repo.worktrees") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        return RepoWorktreesJson(path);
    }
    if (method == "repo.worktreeAdd") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        std::string branch = Trim(S(params, "branch"));
        std::string baseRef = Trim(S(params, "baseRef"));
        if (!branch.empty()) RequireSafeGitArg(branch, "分支名", "branch name");
        if (!baseRef.empty()) RequireSafeGitArg(baseRef, "基准分支", "base ref");
        Config snapshot = SnapshotConfig();
        json res = WorktreeAddJson(path, params, snapshot);
        std::string boundAcct = res.value("accountId", std::string{});
        std::string createdPath = res.value("path", std::string{});
        if (!createdPath.empty() && !boundAcct.empty()) {
            Config updated = bindRepoAccount(createdPath, boundAcct);
            res["config"] = updated.ToJson();
        }
        return res;
    }
    if (method == "repo.worktreeRemove") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        std::string targetPath = S(params, "targetPath");
        std::string branchName = Trim(S(params, "branchName"));
        if (!branchName.empty()) RequireSafeGitArg(branchName, "分支名", "branch name");
        json res = WorktreeRemoveJson(
            path,
            targetPath,
            B(params, "force", false),
            B(params, "deleteBranch", false),
            branchName);
        std::string removedPath = res.value("removedPath", targetPath);
        if (!removedPath.empty()) {
            Config updated = bindRepoAccount(removedPath, "");
            res["config"] = updated.ToJson();
        }
        return res;
    }
    if (method == "repo.worktreePrune") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        return WorktreePruneJson(path);
    }
    if (method == "repo.splitPatchToWorktree") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        Config snapshot = SnapshotConfig();
        json res = SplitPatchToWorktreeJson(path, params, snapshot);
        std::string boundAcct = res.value("accountId", std::string{});
        std::string createdPath = res.value("path", std::string{});
        if (!createdPath.empty() && !boundAcct.empty()) {
            Config updated = bindRepoAccount(createdPath, boundAcct);
            res["config"] = updated.ToJson();
        }
        return res;
    }
    if (method == "repo.stashes") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        return RepoStashesJson(path);
    }
    if (method == "repo.stash.diff") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        return RepoStashDiffJson(path, I(params, "index", 0));
    }
    if (method == "repo.history") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        Config snapshot = SnapshotConfig();
        int limit = I(params, "limit", snapshot.settings.historyLimit);
        if (limit <= 0) limit = 2000;
        if (limit < 100) limit = 100;
        if (limit > 20000) limit = 20000;
        return RepoHistoryJson(path, S(params, "filter", "current"), limit);
    }
    if (method == "repo.remotes") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        return RepoRemotesJson(path);
    }

    // repository mutations -------------------------------------------
    if (method == "repo.switchAccount") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        std::string accountId = S(params, "accountId");
        Config snapshot = SnapshotConfig();
        const Account* account = snapshot.FindAccount(accountId);
        if (!account) {
            account = snapshot.DefaultAccount();
            if (!account) {
                throw std::runtime_error(UiText("没有可用账号，请先创建账号。",
                                                "No available account. Create an account first."));
            }
        }
        Account selected = *account;
        json result = SwitchRepoAccount(path, selected, S(params, "protocol", ""));
        Config updated = bindRepoAccount(path, selected.id);
        result["repo"] = RepoInfoJson(path, updated, false);
        result["config"] = updated.ToJson();
        return result;
    }
    if (method == "repo.fetch") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        auto result = RunGit(path, {"fetch", "--all", "--prune"}, true, 300000);
        if (!result.ok) throw std::runtime_error(result.Text());
        Config snapshot = SnapshotConfig();
        return json{{"output", result.Text()}, {"repo", RepoInfoJson(path, snapshot, false)}};
    }
    if (method == "repo.pull") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        auto result = RunGit(path, {"pull", "--ff-only"}, true, 300000);
        if (!result.ok) throw std::runtime_error(result.Text());
        return json{{"output", result.Text()}};
    }
    if (method == "repo.push") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        std::string current = Trim(RunGit(path, {"branch", "--show-current"}, false, 15000).output);
        std::vector<std::string> args = {"push"};
        auto upstreamResult = RunGit(path, {"rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"},
                                      false, 15000);
        if (!upstreamResult.ok) {
            args.push_back("-u");
            args.push_back("origin");
            args.push_back(current);
        }
        auto result = RunGit(path, args, true, 300000);
        if (!result.ok) throw std::runtime_error(result.Text());
        return json{{"output", result.Text()}};
    }
    if (method == "repo.stage") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        auto paths = SA(params, "paths");
        std::vector<std::string> args = {"add", "-A"};
        if (!paths.empty()) {
            args.push_back("--");
            for (const auto& item : paths) args.push_back(item);
        }
        return RunChecked(path, args, false, 60000);
    }
    if (method == "repo.unstage") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        auto paths = SA(params, "paths");
        std::vector<std::string> args = {"reset", "--"};
        for (const auto& item : paths) args.push_back(item);
        if (paths.empty()) args = {"reset"};
        return RunChecked(path, args, false, 60000);
    }
    if (method == "repo.discard") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        if (!params.contains("files") || !params["files"].is_array()) {
            throw std::runtime_error(UiText("缺少 files 参数。", "Missing files parameter."));
        }
        json outputs = json::array();
        for (const auto& file : params["files"]) {
            if (!file.is_object()) continue;
            std::string relative = file.value("path", "");
            if (relative.empty()) continue;
            bool untracked = file.value("untracked", false);
            std::vector<std::string> args = untracked
                ? std::vector<std::string>{"clean", "-fd", "--", relative}
                : std::vector<std::string>{"restore", "--", relative};
            auto result = RunGit(path, args, false, 60000);
            outputs.push_back(json{{"path", relative}, {"ok", result.ok}, {"output", result.Text()}});
            if (!result.ok) {
                throw std::runtime_error(UiText("丢弃修改失败：" + relative + "\n" + result.Text(),
                                                "Failed to discard changes: " + relative + "\n" + result.Text()));
            }
        }
        return json{{"results", outputs}};
    }
    if (method == "repo.commit") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        std::string message = S(params, "message");
        if (Trim(message).empty()) {
            throw std::runtime_error(UiText("提交说明不能为空。", "Commit message cannot be empty."));
        }
        std::vector<std::string> args = {"commit", "-m", message};
        if (B(params, "amend", false)) args.push_back("--amend");
        return RunChecked(path, args, true, 60000);
    }
    if (method == "repo.stash.push") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        std::string message = S(params, "message", UiText("Git管理器", "Git Manager"));
        std::vector<std::string> args = {"stash", "push", "-m", message};
        if (B(params, "includeUntracked", false)) args.push_back("--include-untracked");
        return RunChecked(path, args, false, 60000);
    }
    if (method == "repo.stash.apply" || method == "repo.stash.pop" || method == "repo.stash.drop") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        int index = I(params, "index", 0);
        std::string action = method.substr(std::string("repo.stash.").size());
        std::string ref = "stash@{" + std::to_string(index) + "}";
        return RunChecked(path, {"stash", action, ref}, false, 60000);
    }
    if (method == "repo.branch.create") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        std::string name = Trim(S(params, "name"));
        if (name.empty()) {
            throw std::runtime_error(UiText("分支名不能为空。", "Branch name cannot be empty."));
        }
        RequireSafeGitArg(name, "分支名", "branch name");
        std::string base = Trim(S(params, "base"));
        if (!base.empty()) RequireSafeGitArg(base, "基准分支", "base ref");
        bool switchTo = B(params, "switch", true);
        std::vector<std::string> args = switchTo ? std::vector<std::string>{"switch", "-c", name}
                                                 : std::vector<std::string>{"branch", name};
        if (!base.empty()) args.push_back(base);
        return RunChecked(path, args, false, 60000);
    }
    if (method == "repo.branch.switch") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        std::string name = Trim(S(params, "name"));
        if (name.empty()) {
            throw std::runtime_error(UiText("分支名不能为空。", "Branch name cannot be empty."));
        }
        RequireSafeGitArg(name, "分支名", "branch name");
        auto localCheck = RunGit(path, {"show-ref", "--verify", "--quiet", "refs/heads/" + name}, false, 15000);
        if (localCheck.ok) {
            return RunChecked(path, {"switch", name}, false, 60000);
        }
        size_t slash = name.find('/');
        if (slash != std::string::npos) {
            std::string localName = name.substr(slash + 1);
            return RunChecked(path, {"switch", "-c", localName, "--track", name}, false, 60000);
        }
        return RunChecked(path, {"switch", name}, false, 60000);
    }
    if (method == "repo.branch.delete") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        std::string name = Trim(S(params, "name"));
        if (name.empty()) {
            throw std::runtime_error(UiText("分支名不能为空。", "Branch name cannot be empty."));
        }
        RequireSafeGitArg(name, "分支名", "branch name");
        bool force = B(params, "force", false);
        return RunChecked(path, {"branch", force ? "-D" : "-d", name}, false, 60000);
    }
    if (method == "repo.checkout") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        std::string target = Trim(S(params, "target"));
        if (target.empty()) {
            throw std::runtime_error(UiText("缺少签出目标。", "Missing checkout target."));
        }
        RequireSafeGitArg(target, "签出目标", "checkout target");
        return RunChecked(path, {"checkout", target, "--"}, false, 60000);
    }
    if (method == "repo.merge") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        std::string target = Trim(S(params, "target"));
        if (target.empty()) {
            throw std::runtime_error(UiText("缺少合并目标分支。", "Missing merge target branch."));
        }
        RequireSafeGitArg(target, "合并目标", "merge target");
        std::vector<std::string> args = {"merge"};
        if (B(params, "noFf", false)) args.push_back("--no-ff");
        args.push_back(target);
        auto result = RunGit(path, args, false, 120000);
        if (result.ok) {
            return json{{"ok", true}, {"conflicted", false}, {"output", result.Text()}};
        }
        json status = RepoStatusJson(path);
        if (status.value("hasConflicts", false) || status.value("operation", "") == "merge") {
            return json{{"ok", false}, {"conflicted", true}, {"output", result.Text()}};
        }
        throw std::runtime_error(result.Text());
    }
    if (method == "repo.merge.abort") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        return RunChecked(path, {"merge", "--abort"}, false, 60000);
    }
    if (method == "repo.merge.continue") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        return RunChecked(path, {"-c", "core.editor=true", "merge", "--continue"}, false, 60000);
    }
    if (method == "repo.cherryPick") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        std::string target = Trim(S(params, "hash"));
        if (target.empty()) target = Trim(S(params, "target"));
        if (target.empty()) {
            throw std::runtime_error(UiText("缺少 Cherry-pick 目标提交。", "Missing cherry-pick target commit."));
        }
        auto result = RunGit(path, {"cherry-pick", target}, false, 120000);
        if (result.ok) {
            return json{{"ok", true}, {"conflicted", false}, {"output", result.Text()}};
        }
        json status = RepoStatusJson(path);
        if (status.value("hasConflicts", false) || status.value("operation", "") == "cherry-pick") {
            return json{{"ok", false}, {"conflicted", true}, {"output", result.Text()}};
        }
        throw std::runtime_error(result.Text());
    }
    if (method == "repo.cherryPick.abort") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        return RunChecked(path, {"cherry-pick", "--abort"}, false, 60000);
    }
    if (method == "repo.cherryPick.continue") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        return RunChecked(path, {"-c", "core.editor=true", "cherry-pick", "--continue"}, false, 60000);
    }
    if (method == "repo.conflict.inspect") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        return RepoConflictInspectJson(path, S(params, "file"));
    }
    if (method == "repo.conflict.save") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        return SaveConflictResolutionJson(path, S(params, "file"), S(params, "content"));
    }
    if (method == "repo.conflict.resolve") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        std::string file = S(params, "file");
        std::string side = S(params, "side", "ours");
        if (file.empty()) throw std::runtime_error(UiText("缺少文件路径。", "Missing file path."));
        if (side != "ours" && side != "theirs") {
            throw std::runtime_error(UiText("side 只能是 ours 或 theirs。", "side must be ours or theirs."));
        }
        auto checkout = RunGit(path, {"checkout", "--" + side, "--", file}, false, 60000);
        if (!checkout.ok) throw std::runtime_error(checkout.Text());
        return RunChecked(path, {"add", "--", file}, false, 60000);
    }
    if (method == "repo.conflict.undo") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        std::string file = S(params, "file");
        if (file.empty()) throw std::runtime_error(UiText("缺少文件路径。", "Missing file path."));
        // Re-create the unmerged entries from the active merge/cherry-pick state.
        // This works after the file was resolved and added, as long as the
        // operation has not been committed or aborted yet.
        auto result = RunGit(path, {"checkout", "-m", "--", file}, false, 60000);
        if (!result.ok) {
            throw std::runtime_error(UiText("撤销冲突解决失败：" + result.Text(),
                                            "Failed to undo conflict resolution: " + result.Text()));
        }
        return json{{"restored", true}, {"output", result.Text()}};
    }
    if (method == "repo.init") {
        std::string path = S(params, "path");
        if (path.empty()) throw std::runtime_error(UiText("路径不能为空。", "Path cannot be empty."));
        fs::path dir = PathFromUtf8(path);
        EnsureDirectory(dir);
        if (!fs::exists(dir / L".git")) {
            auto init = RunGit(path, {"init", "-b", "main"}, false, 60000);
            if (!init.ok) throw std::runtime_error(init.Text());
        }
        std::string remoteUrl = S(params, "remoteUrl");
        if (!remoteUrl.empty()) {
            auto existing = RunGit(path, {"remote", "get-url", "origin"}, false, 15000);
            if (existing.ok) {
                auto result = RunGit(path, {"remote", "set-url", "origin", remoteUrl}, false, 15000);
                if (!result.ok) throw std::runtime_error(result.Text());
            } else {
                auto result = RunGit(path, {"remote", "add", "origin", remoteUrl}, false, 15000);
                if (!result.ok) throw std::runtime_error(result.Text());
            }
        }
        Config snapshot = SnapshotConfig();
        return RepoInfoJson(path, snapshot, true);
    }

    if (method == "system.clearBinding") {
        json results = json::array();
        fs::path backupDir = PathFromUtf8(g_dataDir) / L"backups";
        if (!EnsureDirectory(backupDir)) {
            throw std::runtime_error(UiText("无法创建备份目录，已中止清理。",
                                            "Failed to create backup directory; cleanup aborted."));
        }
        auto backupFile = [&](const fs::path& source, const std::string& name) {
            if (GetFileAttributesW(source.c_str()) == INVALID_FILE_ATTRIBUTES) return;
            fs::path target = backupDir / PathFromUtf8(name + "-" + TimestampForFile() + source.extension().string());
            if (!CopyFileW(source.c_str(), target.c_str(), FALSE)) {
                throw std::runtime_error(UiText("备份现有文件失败，已中止清理：" + PathToUtf8(source),
                                                "Failed to back up existing file; cleanup aborted: " + PathToUtf8(source)));
            }
        };

        CredentialsClearGitHub();
        results.push_back(UiText("已清除 GitHub 相关 Windows 凭据",
                                 "Cleared GitHub-related Windows credentials"));

        fs::path home = PathFromUtf8(HomeDir());
        fs::path gitCredentials = home / L".git-credentials";
        if (GetFileAttributesW(gitCredentials.c_str()) != INVALID_FILE_ATTRIBUTES) {
            backupFile(gitCredentials, "git-credentials");
            std::string content = ReadFileUtf8(gitCredentials);
            std::vector<std::string> kept;
            for (const auto& line : SplitLines(content)) {
                if (ToLower(line).find("github.com") == std::string::npos) kept.push_back(line);
            }
            std::string next = Join(kept, "\n");
            if (!next.empty()) next += "\n";
            WriteFileUtf8(gitCredentials, next);
            results.push_back(UiText("已清理 ~/.git-credentials 的 GitHub 行",
                                     "Cleaned GitHub entries from ~/.git-credentials"));
        } else {
            results.push_back(UiText("没有 ~/.git-credentials，跳过",
                                     "No ~/.git-credentials found; skipped"));
        }

        fs::path gitConfig = home / L".gitconfig";
        if (GetFileAttributesW(gitConfig.c_str()) != INVALID_FILE_ATTRIBUTES) {
            backupFile(gitConfig, "gitconfig");
        }
        RunGitGlobal({"config", "--global", "--unset-all", "user.name"}, 15000);
        RunGitGlobal({"config", "--global", "--unset-all", "user.email"}, 15000);
        results.push_back(UiText("已清除全局 user.name / user.email",
                                 "Cleared global user.name / user.email"));

        GitProxyClear();
        results.push_back(UiText("已清除全局 Git 代理", "Cleared global Git proxy"));

        return json{{"results", results}};
    }

    // proxy -----------------------------------------------------------
    if (method == "proxy.git.get") return GitProxyGet();
    if (method == "proxy.git.set") {
        GitProxySet(S(params, "url"));
        return GitProxyGet();
    }
    if (method == "proxy.git.clear") {
        GitProxyClear();
        return GitProxyGet();
    }
    if (method == "proxy.system.get") return SystemProxyGet();
    if (method == "proxy.system.set") {
        SystemProxySet(S(params, "server"));
        return SystemProxyGet();
    }
    if (method == "proxy.system.clear") {
        SystemProxyClear();
        return SystemProxyGet();
    }

    // credentials -----------------------------------------------------
    if (method == "credentials.list") return CredentialsList();
    if (method == "credentials.get") return CredentialGet(S(params, "target"));
    if (method == "credentials.delete") {
        CredentialDelete(S(params, "target"));
        return json{{"ok", true}};
    }
    if (method == "credentials.clearGithub") {
        CredentialsClearGitHub();
        return CredentialsList();
    }
    if (method == "credentials.store") {
        CredentialStore(S(params, "target"), S(params, "userName"), S(params, "secret"),
                        B(params, "localMachine", true));
        return json{{"ok", true}};
    }

    // SSH -------------------------------------------------------------
    if (method == "ssh.list") return SshList();
    if (method == "ssh.generate") {
        return SshGenerate(S(params, "keyPath"), S(params, "comment"), B(params, "overwrite", false));
    }
    if (method == "ssh.config.upsert") {
        return SshUpsertConfig(S(params, "host"), S(params, "hostName", "github.com"),
                               S(params, "user", "git"), S(params, "identityFile"));
    }
    if (method == "ssh.config.optimize") {
        return SshOptimizeConfig(B(params, "enabled", true), B(params, "multiplex", false));
    }
    if (method == "ssh.test") return SshTest(S(params, "host", "github.com"));

    // GitHub ----------------------------------------------------------
    if (method == "github.test") return GitHubTest(S(params, "token"));
    if (method == "github.listRepos") return GitHubListRepos(S(params, "token"));
    if (method == "github.createRepo") {
        return GitHubCreateRepo(S(params, "token"), S(params, "name"), B(params, "private", true),
                                S(params, "description"), B(params, "autoInit", false));
    }

    // Appearance ------------------------------------------------------
    if (method == "appearance.resolveBackgroundUrl") {
        std::string url = Trim(S(params, "url"));
        if (url.empty()) throw std::runtime_error(UiText("请填写背景链接。", "Please enter a background URL."));
        if (url.size() > 2048) throw std::runtime_error(UiText("背景链接过长。", "Background URL is too long."));
        return ResolveSocialMediaUrl(url);
    }
    if (method == "appearance.setBackground") {
        std::string sourcePath = Trim(S(params, "sourcePath"));
        if (sourcePath.empty()) sourcePath = Trim(S(params, "path"));
        if (sourcePath.empty()) {
            throw std::runtime_error(UiText("请选择背景图片路径。", "Please select a background media path."));
        }
        fs::path src = PathFromUtf8(sourcePath);
        std::error_code ec;
        if (!fs::exists(src, ec) || !fs::is_regular_file(src, ec)) {
            throw std::runtime_error(UiText("找不到所选图片文件。", "Selected media file was not found."));
        }
        std::string ext = ToLower(PathToUtf8(src.extension()));
        if (!IsAllowedBackgroundExt(ext)) {
            throw std::runtime_error(UiText(
                "仅支持 PNG、JPG、WebP、AVIF、GIF、BMP、SVG、MP4、WebM 或 OGV 背景。",
                "Only PNG, JPG, WebP, AVIF, GIF, BMP, SVG, MP4, WebM, or OGV backgrounds are supported."));
        }
        auto fileSize = fs::file_size(src, ec);
        if (ec || fileSize > BackgroundFileLimit(ext)) {
            throw std::runtime_error(
                IsVideoBackgroundExt(ext)
                    ? UiText("背景视频大小不能超过 100 MB。", "Background video size cannot exceed 100 MB.")
                    : UiText("背景图片大小不能超过 25 MB。", "Background image size cannot exceed 25 MB."));
        }
        fs::path dir = PathFromUtf8(g_dataDir) / L"appearance";
        EnsureDirectory(dir);
        std::string fileName = MakeBackgroundFileName(ext);
        fs::path dst = dir / PathFromUtf8(fileName);
        fs::copy_file(src, dst, fs::copy_options::overwrite_existing, ec);
        if (ec) throw std::runtime_error(UiText("保存背景文件失败。", "Failed to save background file."));
        std::lock_guard<std::mutex> lock(g_configMutex);
        g_config.settings.appearance.backgroundImage = fileName;
        SaveConfigLockedOrThrow();
        PruneUnusedBackgroundFiles(fileName);
        return json{{"config", g_config.ToJson()}, {"fileName", fileName}};
    }
    if (method == "appearance.clearBackground") {
        std::lock_guard<std::mutex> lock(g_configMutex);
        g_config.settings.appearance.backgroundImage.clear();
        SaveConfigLockedOrThrow();
        PruneUnusedBackgroundFiles();
        return json{{"config", g_config.ToJson()}};
    }
    if (method == "appearance.saveCombo") {
        std::lock_guard<std::mutex> lock(g_configMutex);
        ThemeCombo combo;
        if (params.contains("combo") && params["combo"].is_object()) {
            combo = ThemeCombo::FromJson(params["combo"]);
        } else {
            combo.id = S(params, "id");
            combo.name = S(params, "name");
            combo.theme = S(params, "theme", g_config.settings.theme);
            combo.appearance = params.contains("appearance") && params["appearance"].is_object()
                                   ? AppearanceSettings::FromJson(params["appearance"])
                                   : g_config.settings.appearance;
        }
        combo.Normalize();
        if (combo.name.empty()) {
            throw std::runtime_error(UiText("请输入组合名称。", "Please enter a combo name."));
        }
        if (combo.id.empty()) combo.id = RandomId();
        bool updated = false;
        for (auto& existing : g_config.settings.themeCombos) {
            if (existing.id == combo.id) {
                existing = combo;
                updated = true;
                break;
            }
        }
        if (!updated) {
            g_config.settings.themeCombos.insert(g_config.settings.themeCombos.begin(), combo);
        }
        SaveConfigLockedOrThrow();
        PruneUnusedBackgroundFiles();
        return json{{"combo", combo.ToJson()}, {"config", g_config.ToJson()}};
    }
    if (method == "appearance.deleteCombo") {
        std::string id = Trim(S(params, "id"));
        if (id.empty()) throw std::runtime_error(UiText("缺少组合 id。", "Missing combo id."));
        std::lock_guard<std::mutex> lock(g_configMutex);
        auto& combos = g_config.settings.themeCombos;
        combos.erase(std::remove_if(combos.begin(), combos.end(),
                                    [&](const ThemeCombo& item) { return item.id == id; }),
                     combos.end());
        SaveConfigLockedOrThrow();
        PruneUnusedBackgroundFiles();
        return json{{"config", g_config.ToJson()}};
    }

    // agent extensions & ACP background tasks ------------------------
    if (method == "extensions.list") {
        Config snapshot = SnapshotConfig();
        return json{{"extensions", snapshot.ToJson().value("agentExtensions", json::array())}};
    }
    if (method == "extensions.detect") {
        Config snapshot = SnapshotConfig();
        std::string targetId = Trim(S(params, "id"));
        if (!targetId.empty()) {
            for (const auto& ext : snapshot.agentExtensions) {
                if (ext.id == targetId || ext.alias == targetId) {
                    return json{{"statuses", json::array({DetectAgentExtension(ext)})}};
                }
            }
            throw RpcError("extension_not_found",
                           UiText("未找到扩展：" + targetId, "Extension not found: " + targetId));
        }
        return json{{"statuses", DetectAgentExtensions(snapshot)}};
    }
    if (method == "extensions.autoConfigure") {
        const std::string targetId = Trim(S(params, "id"));
        const bool enable = B(params, "enable", true);
        const std::string cwd = S(params, "cwd", g_dataDir);
        const Config snapshot = SnapshotConfig();
        std::vector<AgentExtension> targets;
        for (const auto& ext : snapshot.agentExtensions) {
            if (!targetId.empty() && ext.id != targetId && ext.alias != targetId) continue;
            targets.push_back(ext);
        }
        if (!targetId.empty() && targets.empty()) {
            throw RpcError("extension_not_found",
                           UiText("未找到扩展：" + targetId, "Extension not found: " + targetId));
        }
        struct AutoUpdate {
            std::string id;
            std::string command;
            bool enabled;
        };
        std::vector<AutoUpdate> updates;
        json configured = json::array();
        for (const auto& ext : targets) {
            json result = AutoConfigureAgentExtension(ext, cwd);
            if (!result.value("ok", false)) continue;
            const std::string chosen = result.value("command", ext.command);
            const bool nextEnabled = enable ? true : ext.enabled;
            json probe = result.value("probe", json::object());
            if (chosen != ext.command || !ext.acpConfigured || nextEnabled != ext.enabled) {
                updates.push_back({ext.id, chosen, nextEnabled});
            }
            configured.push_back(json{
                {"id", ext.id},
                {"alias", ext.alias},
                {"command", chosen},
                {"resolvedPath", result.value("resolvedPath", "")},
                {"enabled", nextEnabled},
                {"acpConfigured", true},
                {"agentInfo", probe.value("agentInfo", json::object())},
                {"probe", probe},
            });
        }
        if (!updates.empty()) {
            std::lock_guard<std::mutex> lock(g_configMutex);
            for (const auto& update : updates) {
                for (auto& existing : g_config.agentExtensions) {
                    if (existing.id != update.id) continue;
                    existing.command = update.command;
                    existing.acpConfigured = true;
                    existing.enabled = update.enabled;
                    existing.Normalize();
                    break;
                }
            }
            SaveConfigLockedOrThrow();
        }
        return json{
            {"ok", true},
            {"configured", configured},
            {"config", SnapshotConfig().ToJson()},
        };
    }
    if (method == "extensions.save") {
        if (!params.contains("extension") || !params["extension"].is_object()) {
            throw std::runtime_error(UiText("缺少 extension 参数。", "Missing extension parameter."));
        }
        AgentExtension ext = AgentExtension::FromJson(params["extension"]);
        if (ext.alias.empty()) {
            throw std::runtime_error(UiText("扩展别名不能为空。", "Extension alias cannot be empty."));
        }
        if (ext.command.empty()) {
            throw std::runtime_error(UiText("执行命令不能为空。", "Command cannot be empty."));
        }
        std::lock_guard<std::mutex> lock(g_configMutex);
        bool updated = false;
        for (auto& existing : g_config.agentExtensions) {
            if (existing.id == ext.id) {
                if (existing.builtin) {
                    ext.builtin = true;
                    ext.allowAutoTest = existing.allowAutoTest;
                }
                existing = ext;
                updated = true;
                break;
            }
        }
        if (!updated) g_config.agentExtensions.push_back(ext);
        SaveConfigLockedOrThrow();
        return json{{"extension", ext.ToJson()}, {"config", g_config.ToJson()}};
    }
    if (method == "extensions.delete") {
        std::string id = Trim(S(params, "id"));
        if (id.empty()) throw std::runtime_error(UiText("缺少扩展 id。", "Missing extension id."));
        std::lock_guard<std::mutex> lock(g_configMutex);
        for (const auto& item : g_config.agentExtensions) {
            if (item.id == id && item.builtin) {
                throw std::runtime_error(UiText("内置扩展不可删除，可直接关闭启用。",
                                                "Built-in extensions cannot be deleted; disable it instead."));
            }
        }
        auto& list = g_config.agentExtensions;
        list.erase(std::remove_if(list.begin(), list.end(),
                                  [&](const AgentExtension& item) { return item.id == id; }),
                   list.end());
        SaveConfigLockedOrThrow();
        return json{{"config", g_config.ToJson()}};
    }
    if (method == "extensions.probeAcp") {
        Config snapshot = SnapshotConfig();
        std::string id = Trim(S(params, "id"));
        std::string cwd = S(params, "cwd", g_dataDir);
        for (const auto& ext : snapshot.agentExtensions) {
            if (ext.id == id || ext.alias == id) {
                return ProbeAgentAcp(ext, cwd);
            }
        }
        throw RpcError("extension_not_found",
                       UiText("未找到扩展：" + id, "Extension not found: " + id));
    }
    if (method == "extensions.authenticate") {
        Config snapshot = SnapshotConfig();
        std::string id = Trim(S(params, "id"));
        std::string cwd = S(params, "cwd", g_dataDir);
        std::string methodId = Trim(S(params, "methodId"));
        for (const auto& ext : snapshot.agentExtensions) {
            if (ext.id == id || ext.alias == id) {
                return ProbeAgentAcp(ext, cwd, false, methodId, true);
            }
        }
        throw RpcError("extension_not_found",
                       UiText("未找到扩展：" + id, "Extension not found: " + id));
    }
    if (method == "extensions.models") {
        Config snapshot = SnapshotConfig();
        std::string id = Trim(S(params, "id"));
        std::string cwd = S(params, "cwd", g_dataDir);
        for (const auto& ext : snapshot.agentExtensions) {
            if (ext.id == id || ext.alias == id) {
                return ProbeAgentAcp(ext, cwd, true);
            }
        }
        throw RpcError("extension_not_found",
                       UiText("未找到扩展：" + id, "Extension not found: " + id));
    }
    if (method == "mcp.info") {
        json workerAliases = params.contains("workerAliases") && params["workerAliases"].is_array()
                                 ? params["workerAliases"]
                                 : json::array();
        json workerConfigs = params.contains("workerConfigs") && params["workerConfigs"].is_object()
                                 ? params["workerConfigs"]
                                 : json::object();
        return McpBridge::Instance().Info(S(params, "coordinatorId"), S(params, "repoPath"),
                                          workerAliases, workerConfigs, S(params, "autonomy"));
    }
    if (method == "agent.task.start") {
        Config snapshot = SnapshotConfig();
        std::string idOrAlias = ToLower(Trim(S(params, "alias", S(params, "extensionId"))));
        std::string repoPath = S(params, "repoPath");
        std::string prompt = S(params, "prompt");
        std::string filePath = S(params, "filePath");
        std::string selectedText = S(params, "selectedText");
        std::string displayPrompt = S(params, "displayPrompt");
        json mcpServers = params.contains("mcpServers") && params["mcpServers"].is_array()
                              ? params["mcpServers"]
                              : json::array();
        json configValues = params.contains("configValues") &&
                                    params["configValues"].is_object()
                                ? params["configValues"]
                                : json::object();
        json attachments = params.contains("attachments") && params["attachments"].is_array()
                               ? params["attachments"]
                               : json::array();
        if (!repoPath.empty()) {
            fs::path rp = PathFromUtf8(repoPath);
            std::error_code ec;
            if (!fs::exists(rp, ec) || !fs::is_directory(rp, ec)) {
                throw std::runtime_error(UiText("工作目录不存在：" + repoPath, "Working directory missing: " + repoPath));
            }
        }
        for (const auto& ext : snapshot.agentExtensions) {
            if (IEquals(ext.id, idOrAlias) || IEquals(ext.alias, idOrAlias)) {
                std::string parentId = S(params, "parentId");
                std::string threadId = S(params, "threadId");
                std::string autonomy = S(params, "autonomy");
                std::string taskRole = S(params, "taskRole");
                std::string resumePrompt = S(params, "resumePrompt");
                int contextLimitTokens = I(params, "contextLimitTokens", 0);
                bool autoApprove = B(params, "autoApprove", false);
                json task = AgentTaskManager::Instance().StartTask(
                    ext, repoPath, prompt, filePath, selectedText, parentId, threadId, displayPrompt,
                    mcpServers, configValues, autoApprove, attachments, autonomy, taskRole,
                    resumePrompt, contextLimitTokens);
                return json{{"task", task}};
            }
        }
        throw RpcError("extension_not_found",
                       UiText("未找到扩展 @" + idOrAlias, "Extension not found: @" + idOrAlias));
    }
    if (method == "agent.task.list") {
        auto& index = AgentIndex::Instance();
        const bool ownerOnly = B(params, "_ownerOnly", false);
        json liveTasks = AgentTaskManager::Instance().ListTasks();
        json indexed = json::object();
        json indexedTotal = nullptr;
        std::unordered_map<std::string, json> indexedById;
        const bool indexReady = index.Ready();
        if (indexReady) {
            try {
                json indexParams = json::object();
                if (ownerOnly) {
                    indexParams["limit"] = 400;
                    indexParams["includeArchived"] = true;
                } else if (params.is_object()) {
                    indexParams = params;
                    if (!indexParams.contains("limit")) indexParams["limit"] = 160;
                }
                indexed = index.TasksForUi(indexParams);
                indexedTotal = indexed.value("total", json(nullptr));
                if (indexed.is_object() && indexed.contains("tasks") && indexed["tasks"].is_array()) {
                    for (const auto& entry : indexed["tasks"]) {
                        if (entry.is_object()) {
                            const std::string id = entry.value("id", std::string{});
                            if (!id.empty()) indexedById[id] = entry;
                        }
                    }
                }
            } catch (...) {
            }
        }
        const std::string selfHostId = indexReady ? index.HostId() : std::string{};
        const std::string selfHostKind = indexReady ? index.HostKind() : std::string{};
        std::unordered_set<std::string> localLiveIds;
        json merged = json::array();
        if (liveTasks.is_array()) {
            for (const auto& task : liveTasks) {
                if (!task.is_object()) continue;
                const std::string id = task.value("id", std::string{});
                json enriched = task;
                bool awaitRemoteOwner = false;
                auto found = !id.empty() ? indexedById.find(id) : indexedById.end();
                if (found != indexedById.end()) {
                    const std::string indexedOwner = found->second.value("ownerHostId", std::string{});
                    if (!indexedOwner.empty() && !selfHostId.empty() && indexedOwner != selfHostId) {
                        // Shared agent-tasks.json restoration may load another
                        // host's task into this manager; the index row is
                        // authoritative unless the remote host returns a live snapshot.
                        awaitRemoteOwner = true;
                    } else {
                        enriched = MergeIndexedTaskFields(std::move(enriched), found->second);
                    }
                }
                if (awaitRemoteOwner) continue;
                if (!selfHostId.empty()) {
                    ApplyTaskOwnerFields(enriched, selfHostId, selfHostKind, true, true, false, true);
                }
                if (!id.empty()) localLiveIds.insert(id);
                merged.push_back(std::move(enriched));
            }
        }
        if (!ownerOnly) {
            std::unordered_set<std::string> seen(localLiveIds.begin(), localLiveIds.end());
            for (const auto& [id, task] : indexedById) {
                if (seen.count(id)) continue;
                seen.insert(id);
                merged.push_back(task);
            }
        }
        json remoteHosts = json::array();
        int remoteHostsQueried = 0;
        int remoteLiveTasks = 0;
        if (!ownerOnly && indexReady) {
            try {
                const std::vector<std::string> remoteOwnerHosts = index.ActiveTaskOwnerHosts(12);
                for (const auto& hostId : remoteOwnerHosts) {
                    json status{{"hostId", hostId}, {"ok", false}, {"online", false}};
                    auto markRemoteHostOffline = [&](const std::string& error) {
                        for (auto& row : merged) {
                            if (row.is_object() &&
                                row.value("ownerHostId", std::string{}) == hostId) {
                                row["ownerHostOnline"] = false;
                                row["controlAvailable"] = false;
                                row["liveRemote"] = false;
                            }
                        }
                        status["error"] = error;
                    };
                    std::string pipe, token, kind, metaKind;
                    bool metaOnline = false;
                    index.HostMeta(hostId, metaKind, metaOnline);
                    if (!index.GetHostEndpoint(hostId, pipe, token, kind)) {
                        if (!metaKind.empty()) status["kind"] = metaKind;
                        markRemoteHostOffline("host endpoint unavailable");
                        remoteHosts.push_back(status);
                        continue;
                    }
                    status["kind"] = kind;
                    json response;
                    std::string err;
                    const json remoteParams{{"_ownerOnly", true}, {"limit", 400}};
                    if (!HostPipeRpc(pipe, token, "agent.task.list", remoteParams, response, err)) {
                        markRemoteHostOffline(err.empty() ? "host pipe unavailable" : err);
                        remoteHosts.push_back(status);
                        continue;
                    }
                    if (!response.is_object() || !response.value("ok", false)) {
                        std::string message = "host list failed";
                        if (response.is_object() && response.contains("error") &&
                            response["error"].is_object()) {
                            message = response["error"].value("message", message);
                        }
                        markRemoteHostOffline(message);
                        remoteHosts.push_back(status);
                        continue;
                    }
                    status["ok"] = true;
                    status["online"] = true;
                    ++remoteHostsQueried;
                    const json result = response.value("result", json::object());
                    if (result.is_object() && result.contains("tasks") &&
                        result["tasks"].is_array()) {
                        for (const auto& remoteTask : result["tasks"]) {
                            if (!remoteTask.is_object()) continue;
                            const std::string id = remoteTask.value("id", std::string{});
                            if (id.empty()) continue;
                            json enriched = remoteTask;
                            ApplyTaskOwnerFields(enriched, hostId, kind, true, false, true, true);
                            enriched["liveRemote"] = true;
                            bool replaced = false;
                            for (auto& existing : merged) {
                                if (existing.is_object() &&
                                    existing.value("id", std::string{}) == id) {
                                    existing = enriched;
                                    replaced = true;
                                    break;
                                }
                            }
                            if (!replaced) merged.push_back(enriched);
                            ++remoteLiveTasks;
                        }
                    }
                    remoteHosts.push_back(status);
                }
            } catch (...) {
            }
        }
        std::sort(merged.begin(), merged.end(), [](const json& left, const json& right) {
            const std::string lt = left.value("updatedAt", std::string{});
            const std::string rt = right.value("updatedAt", std::string{});
            if (lt != rt) return lt > rt;
            return left.value("id", std::string{}) > right.value("id", std::string{});
        });
        json result{{"tasks", merged}};
        if (!indexedTotal.is_null()) result["indexedTotal"] = indexedTotal;
        if (ownerOnly) {
            result["ownerOnly"] = true;
        } else {
            result["remoteHosts"] = remoteHosts;
            result["remoteHostsQueried"] = remoteHostsQueried;
            result["remoteLiveTasks"] = remoteLiveTasks;
        }
        return result;
    }
    if (method == "agent.task.history") {
        if (!AgentIndex::Instance().Ready()) {
            return json{{"tasks", json::array()}, {"total", 0}, {"shown", 0}, {"offset", 0}, {"limit", 0}, {"hasMore", false}};
        }
        return AgentIndex::Instance().TasksForUi(params);
    }
    if (method == "agent.task.clear") {
        std::string repoPath = S(params, "repoPath");
        size_t removed = AgentTaskManager::Instance().ClearFinishedTasks(repoPath);
        return json{{"ok", true}, {"removed", removed}};
    }
    if (method == "agent.task.get") {
        std::string id = S(params, "id");
        json task = AgentTaskManager::Instance().GetTask(id);
        if (task.is_null()) {
            try {
                if (AgentIndex::Instance().Ready()) task = AgentIndex::Instance().GetTaskForUi(id);
            } catch (...) {
                task = nullptr;
            }
            if (task.is_object()) {
                task["indexedFallback"] = true;
                task["localLive"] = false;
                task["controlAvailable"] = false;
            }
        } else {
            try {
                if (AgentIndex::Instance().Ready()) {
                    const json indexed = AgentIndex::Instance().GetTaskForUi(id);
                    if (indexed.is_object()) task = MergeIndexedTaskFields(task, indexed);
                }
            } catch (...) {
            }
        }
        if (task.is_null()) throw RpcError("task_not_found", UiText("任务不存在。", "Task not found."));
        return json{{"task", task}};
    }
    if (method == "agent.task.permission") {
        std::string taskId = S(params, "taskId");
        std::string outcome = S(params, "outcome", "cancelled");
        std::string optionId = S(params, "optionId");
        bool ok = AgentTaskManager::Instance().RespondPermission(taskId, outcome, optionId);
        return json{{"ok", ok}};
    }
    if (method == "agent.task.cancel") {
        std::string id = S(params, "id");
        return json{{"ok", AgentTaskManager::Instance().CancelTask(id)}};
    }
    if (method == "agent.task.pause") {
        std::string id = S(params, "id");
        if (id.empty()) throw std::runtime_error(UiText("缺少任务 id。", "Missing task id."));
        return json{{"ok", AgentTaskManager::Instance().PauseTask(id)}};
    }
    if (method == "agent.task.rollback") {
        std::string id = S(params, "id");
        if (id.empty()) throw std::runtime_error(UiText("缺少任务 id。", "Missing task id."));
        int steps = params.contains("steps") && params["steps"].is_number_integer()
                        ? params["steps"].get<int>()
                        : 1;
        std::string error;
        json result = AgentTaskManager::Instance().RollbackTask(id, steps, error);
        if (result.is_null()) {
            throw std::runtime_error(error.empty() ? UiText("任务回退失败。", "Task rollback failed.") : error);
        }
        return result;
    }

    // Agent index / retention / timeline / grep / shared state -------------
    auto readLongLong = [&](const char* key, long long fallback) -> long long {
        if (!params.contains(key)) return fallback;
        const json& value = params[key];
        if (value.is_number_unsigned()) return static_cast<long long>(value.get<unsigned long long>());
        if (value.is_number_integer()) return value.get<long long>();
        if (value.is_number_float()) return static_cast<long long>(value.get<double>());
        return fallback;
    };
    if (method == "agent.index.status") {
        return AgentIndex::Instance().Status();
    }
    if (method == "agent.index.diagnostics") {
        return AgentIndex::Instance().Diagnostics(B(params, "deep", false));
    }
    if (method == "agent.index.backup") {
        std::string error;
        json result = AgentIndex::Instance().BackupDatabase(S(params, "path"), &error);
        if (!result.value("ok", false)) {
            throw std::runtime_error(error.empty() ? "database backup failed" : error);
        }
        return result;
    }
    if (method == "agent.index.backups") {
        return json{{"ok", true}, {"backups", AgentIndex::Instance().ListBackups()}};
    }
    if (method == "agent.index.restore") {
        std::string path = Trim(S(params, "path", S(params, "name")));
        if (path.empty()) throw std::runtime_error(UiText("缺少备份路径。", "Missing backup path."));
        std::string error;
        json result = AgentIndex::Instance().RestoreDatabase(path, B(params, "confirm", false), &error);
        if (!result.value("ok", false)) {
            throw std::runtime_error(error.empty() ? "database restore failed" : error);
        }
        return result;
    }
    if (method == "agent.index.orphans") {
        return AgentIndex::Instance().CleanupOrphans(B(params, "apply", false));
    }
    if (method == "agent.host.status") {
        return json{{"index", AgentIndex::Instance().Status()},
                    {"hosts", AgentIndex::Instance().Hosts()}};
    }
    if (method == "agent.hosts.list") {
        return json{{"hosts", AgentIndex::Instance().Hosts()}};
    }
    if (method == "agent.retention.get") {
        return json{{"retention", AgentIndex::Instance().GetRetention()}};
    }
    if (method == "agent.retention.set") {
        json patch = params;
        if (params.contains("patch") && params["patch"].is_object()) patch = params["patch"];
        return json{{"retention", AgentIndex::Instance().SetRetention(patch)}};
    }
    if (method == "agent.index.sweep") {
        long long now = readLongLong("now", 0);
        const bool includeGrep = B(params, "includeGrep", true);
        return json{{"ok", true}, {"result", AgentIndex::Instance().Sweep(now, includeGrep)}};
    }
    if (method == "agent.context.sync") {
        return AgentIndex::Instance().SyncContext(params);
    }
    if (method == "agent.context.get") {
        std::string threadId = Trim(S(params, "threadId"));
        if (threadId.empty()) throw std::runtime_error(UiText("缺少 threadId。", "Missing threadId."));
        return AgentIndex::Instance().GetContext(threadId);
    }
    if (method == "agent.compaction.record") {
        return AgentIndex::Instance().RecordCompaction(params);
    }
    if (method == "agent.checkpoint.sync") {
        return AgentIndex::Instance().SyncCheckpoint(params);
    }
    if (method == "agent.checkpoint.capture") {
        std::string repoPath = Trim(S(params, "repoPath"));
        if (repoPath.empty()) throw std::runtime_error(UiText("缺少 repoPath。", "Missing repoPath."));
        std::string phase = S(params, "phase", "baseline");
        json forwarded = params;
        forwarded["repoPath"] = repoPath;
        forwarded["phase"] = phase;
        return AgentIndex::Instance().CaptureCheckpoint(forwarded);
    }
    if (method == "agent.checkpoint.compare") {
        std::string fromCheckpointId = Trim(S(params, "fromCheckpointId"));
        std::string fromNodeId = Trim(S(params, "fromNodeId"));
        std::string toCheckpointId = Trim(S(params, "toCheckpointId"));
        std::string toNodeId = Trim(S(params, "toNodeId"));
        std::string mode = Trim(S(params, "mode"));
        if (fromCheckpointId.empty() && fromNodeId.empty()) {
            throw std::runtime_error(UiText("缺少 fromCheckpointId 或 fromNodeId。",
                                            "Missing fromCheckpointId or fromNodeId."));
        }
        json forwarded = params;
        forwarded["fromCheckpointId"] = fromCheckpointId;
        forwarded["fromNodeId"] = fromNodeId;
        forwarded["toCheckpointId"] = toCheckpointId;
        forwarded["toNodeId"] = toNodeId;
        forwarded["mode"] = mode;
        return AgentIndex::Instance().CompareCheckpoints(forwarded);
    }
    if (method == "agent.checkpoint.rollback") {
        std::string checkpointId = Trim(S(params, "checkpointId"));
        std::string nodeId = Trim(S(params, "nodeId"));
        if (checkpointId.empty() && nodeId.empty()) {
            throw std::runtime_error(UiText("缺少 checkpointId 或 nodeId。",
                                            "Missing checkpointId or nodeId."));
        }
        json forwarded = params;
        forwarded["checkpointId"] = checkpointId;
        forwarded["nodeId"] = nodeId;
        return AgentIndex::Instance().RollbackCheckpoint(forwarded);
    }
    if (method == "agent.checkpoint.validate") {
        std::string checkpointId = Trim(S(params, "checkpointId"));
        if (checkpointId.empty()) throw std::runtime_error(UiText("缺少 checkpointId。", "Missing checkpointId."));
        return AgentIndex::Instance().ValidateCheckpoint(checkpointId);
    }
    if (method == "agent.checkpoint.restore") {
        std::string checkpointId = Trim(S(params, "checkpointId"));
        if (checkpointId.empty()) throw std::runtime_error(UiText("缺少 checkpointId。", "Missing checkpointId."));
        return AgentIndex::Instance().RestoreCheckpoint(checkpointId, params);
    }
    if (method == "agent.usage.report") {
        return AgentIndex::Instance().UsageReport(params);
    }
    if (method == "agent.usage.export") {
        return AgentIndex::Instance().ExportUsageCsv(params);
    }
    if (method == "agent.events.poll") {
        const long long afterSeq = readLongLong("afterSeq", 0);
        const int limit = static_cast<int>(std::clamp<long long>(readLongLong("limit", 50), 1, 200));
        const bool includeSelf = B(params, "includeSelf", true);
        json result = AgentIndex::Instance().FetchTaskEventsAfter(afterSeq, limit, includeSelf);
        result["latestSeq"] = AgentIndex::Instance().LatestTaskEventSeq();
        return result;
    }
    if (method == "agent.thread.list") {
        return AgentIndex::Instance().ListThreads(params);
    }
    if (method == "agent.thread.get") {
        std::string id = Trim(S(params, "id"));
        if (id.empty()) throw std::runtime_error(UiText("缺少会话 id。", "Missing thread id."));
        return AgentIndex::Instance().GetThread(id);
    }
    if (method == "agent.thread.timeline") {
        std::string id = Trim(S(params, "id"));
        if (id.empty()) throw std::runtime_error(UiText("缺少会话 id。", "Missing thread id."));
        const int limit = static_cast<int>(std::clamp<long long>(readLongLong("limit", 200), 1, 1000));
        return AgentIndex::Instance().Timeline(id, limit);
    }
    if (method == "agent.thread.archive") {
        std::string id = Trim(S(params, "id"));
        if (id.empty()) throw std::runtime_error(UiText("缺少会话 id。", "Missing thread id."));
        std::string error;
        if (!AgentIndex::Instance().ArchiveEntity("thread", id, true, &error)) {
            throw std::runtime_error(error);
        }
        return json{{"ok", true}, {"thread", AgentIndex::Instance().GetThread(id)}};
    }
    if (method == "agent.thread.unarchive") {
        std::string id = Trim(S(params, "id"));
        if (id.empty()) throw std::runtime_error(UiText("缺少会话 id。", "Missing thread id."));
        std::string error;
        if (!AgentIndex::Instance().ArchiveEntity("thread", id, false, &error)) {
            throw std::runtime_error(error);
        }
        return json{{"ok", true}, {"thread", AgentIndex::Instance().GetThread(id)}};
    }
    if (method == "agent.thread.delete") {
        std::string id = Trim(S(params, "id"));
        if (id.empty()) throw std::runtime_error(UiText("缺少会话 id。", "Missing thread id."));
        std::string error;
        if (!AgentIndex::Instance().DeleteThread(id, B(params, "force", false), &error)) {
            throw std::runtime_error(error);
        }
        return json{{"ok", true}};
    }
    if (method == "agent.task.records") {
        return AgentIndex::Instance().ListTasks(params);
    }
    if (method == "agent.task.archive") {
        std::string id = Trim(S(params, "id"));
        if (id.empty()) throw std::runtime_error(UiText("缺少任务 id。", "Missing task id."));
        std::string error;
        if (!AgentIndex::Instance().ArchiveEntity("task", id, true, &error)) {
            throw std::runtime_error(error);
        }
        return json{{"ok", true}};
    }
    if (method == "agent.task.unarchive") {
        std::string id = Trim(S(params, "id"));
        if (id.empty()) throw std::runtime_error(UiText("缺少任务 id。", "Missing task id."));
        std::string error;
        if (!AgentIndex::Instance().ArchiveEntity("task", id, false, &error)) {
            throw std::runtime_error(error);
        }
        return json{{"ok", true}};
    }
    if (method == "agent.task.delete") {
        std::string id = Trim(S(params, "id"));
        if (id.empty()) throw std::runtime_error(UiText("缺少任务 id。", "Missing task id."));
        std::string error;
        if (!AgentIndex::Instance().DeleteEntity("task", id, B(params, "force", false), &error)) {
            throw std::runtime_error(error);
        }
        return json{{"ok", true}};
    }
    if (method == "agent.task.transcript") {
        std::string taskId = Trim(S(params, "taskId"));
        if (taskId.empty()) throw std::runtime_error(UiText("缺少 taskId。", "Missing taskId."));
        const std::string kind = Trim(S(params, "kind", "output"));
        const long long offset = std::max<long long>(0, readLongLong("offset", 0));
        const long long limit = readLongLong("limit", 16000);
        return AgentIndex::Instance().ReadTranscript(taskId, kind, offset, limit);
    }
    if (method == "agent.node.list") {
        return AgentIndex::Instance().ListNodes(params);
    }
    if (method == "agent.node.restore") {
        std::string nodeId = Trim(S(params, "nodeId"));
        if (nodeId.empty()) nodeId = Trim(S(params, "id"));
        if (nodeId.empty()) throw std::runtime_error(UiText("缺少节点 id。", "Missing node id."));
        return AgentIndex::Instance().RestoreNode(nodeId, params);
    }
    if (method == "agent.artifact.list") {
        return AgentIndex::Instance().ListArtifacts(params);
    }
    if (method == "agent.artifact.sync") {
        return AgentIndex::Instance().SyncFrontendArtifacts(params);
    }
    if (method == "agent.artifact.archive") {
        std::string id = Trim(S(params, "id"));
        if (id.empty()) throw std::runtime_error(UiText("缺少产物 id。", "Missing artifact id."));
        std::string error;
        if (!AgentIndex::Instance().ArchiveEntity("artifact", id, true, &error)) {
            throw std::runtime_error(error);
        }
        return json{{"ok", true}};
    }
    if (method == "agent.artifact.unarchive") {
        std::string id = Trim(S(params, "id"));
        if (id.empty()) throw std::runtime_error(UiText("缺少产物 id。", "Missing artifact id."));
        std::string error;
        if (!AgentIndex::Instance().ArchiveEntity("artifact", id, false, &error)) {
            throw std::runtime_error(error);
        }
        return json{{"ok", true}};
    }
    if (method == "agent.artifact.delete") {
        std::string id = Trim(S(params, "id"));
        if (id.empty()) throw std::runtime_error(UiText("缺少产物 id。", "Missing artifact id."));
        std::string error;
        if (!AgentIndex::Instance().DeleteEntity("artifact", id, B(params, "force", false), &error)) {
            throw std::runtime_error(error);
        }
        return json{{"ok", true}};
    }
    if (method == "agent.record.archive") {
        std::string entityType = Trim(S(params, "entityType"));
        std::string id = Trim(S(params, "id"));
        if (entityType.empty() || id.empty()) {
            throw std::runtime_error(UiText("缺少 entityType 或 id。", "Missing entityType or id."));
        }
        std::string error;
        if (!AgentIndex::Instance().ArchiveEntity(entityType, id, B(params, "archived", true), &error)) {
            throw std::runtime_error(error);
        }
        return json{{"ok", true}};
    }
    if (method == "agent.record.delete") {
        std::string entityType = Trim(S(params, "entityType"));
        std::string id = Trim(S(params, "id"));
        if (entityType.empty() || id.empty()) {
            throw std::runtime_error(UiText("缺少 entityType 或 id。", "Missing entityType or id."));
        }
        std::string error;
        if (!AgentIndex::Instance().DeleteEntity(entityType, id, B(params, "force", false), &error)) {
            throw std::runtime_error(error);
        }
        return json{{"ok", true}};
    }
    if (method == "agent.grep.index") {
        std::string sourceType = Trim(S(params, "sourceType", "manual"));
        std::string sourceId = Trim(S(params, "sourceId"));
        std::string title = Trim(S(params, "title"));
        std::string text = S(params, "text");
        if (text.empty()) throw std::runtime_error(UiText("缺少 text。", "Missing text."));
        std::string mime = Trim(S(params, "mime", "text/plain"));
        return AgentIndex::Instance().GrepIndex(sourceType, sourceId, title, text, mime);
    }
    if (method == "agent.grep.search") {
        std::string query = S(params, "query");
        if (query.empty()) throw std::runtime_error(UiText("缺少 query。", "Missing query."));
        std::string mode = S(params, "mode", "literal");
        const int limit = static_cast<int>(std::clamp<long long>(readLongLong("limit", 20), 1, 100));
        std::string sourceType = Trim(S(params, "sourceType"));
        return AgentIndex::Instance().GrepSearch(query, mode, limit, sourceType);
    }
    if (method == "agent.grep.stats") {
        return AgentIndex::Instance().GrepStats();
    }
    if (method == "agent.asset.index") {
        std::string path = Trim(S(params, "path"));
        if (path.empty()) throw std::runtime_error(UiText("缺少 path。", "Missing path."));
        return AgentIndex::Instance().IndexSourceAsset(
            path, S(params, "ownerType", "attachment"), S(params, "ownerId"),
            S(params, "kind"), S(params, "authorAlias"), S(params, "authorModel"));
    }
    if (method == "agent.asset.list") {
        return AgentIndex::Instance().ListSourceAssets(params);
    }
    if (method == "agent.globalState.get") {
        return AgentIndex::Instance().GlobalState();
    }

    throw RpcError("method_not_found",
                   UiText("未知方法：" + method, "Unknown method: " + method));
}

int SelfTest() {
    int failures = 0;
    auto git = CheckGitVersion();
    std::cout << "GIT: " << git.dump() << "\n";
    if (!git.value("installed", false)) {
        std::cout << "FAIL git not found\n";
        ++failures;
    }
    if (g_config.accounts.empty()) {
        std::cout << "FAIL config has no accounts\n";
        ++failures;
    } else {
        std::cout << "PASS config accounts: " << g_config.accounts.size() << "\n";
    }
    if (g_config.scanRoots.empty()) {
        std::cout << "FAIL config has no scan roots\n";
        ++failures;
    } else {
        std::cout << "PASS config scan roots: " << g_config.scanRoots.size() << "\n";
    }
    json configJson = g_config.ToJson();
    Config roundtrip = Config::FromJson(configJson);
    if (roundtrip.accounts.size() != g_config.accounts.size() ||
        roundtrip.agentExtensions.size() != g_config.agentExtensions.size() ||
        roundtrip.agentExtensions.empty()) {
        std::cout << "FAIL config roundtrip\n";
        ++failures;
    } else {
        std::cout << "PASS config roundtrip\n";
    }
    RemoteInfo info = ParseRemoteUrl("git@github.com:owner/repo.git");
    if (info.owner != "owner" || info.repo != "repo" || info.protocol != "ssh") {
        std::cout << "FAIL remote parse\n";
        ++failures;
    } else {
        std::cout << "PASS remote parse\n";
    }
    struct CredCase {
        std::wstring target;
        bool expected;
    };
    const CredCase credCases[] = {
        {L"git:https://github.com", true},
        {L"git:https://api.github.com", true},
        {L"gh:github.com", true},
        {L"GitAccountSwitcherV2:github:demo", true},
        {L"git:https://gitlab.com", false},
        {L"git:https://gitee.com", false},
        {L"git:https://bitbucket.org", false},
        {L"git:https://notgithub.com", false},
    };
    bool credOk = true;
    for (const auto& c : credCases) {
        if (IsGitHubCredential(c.target, L"user") != c.expected) {
            std::cout << "FAIL IsGitHubCredential for " << WideToUtf8(c.target) << "\n";
            credOk = false;
            ++failures;
        }
    }
    if (credOk) std::cout << "PASS IsGitHubCredential host scope\n";

    struct WatchCase {
        std::string path;
        bool ignore;
        RepoEventKind kind;
        bool headChanged;
    };
    const WatchCase watchCases[] = {
        {"src/main.cpp", false, RepoEventKind::Worktree, false},
        {"node_modules/pkg/index.js", true, RepoEventKind::Worktree, false},
        {"app/node_modules/vite/dist/index.js", true, RepoEventKind::Worktree, false},
        {".git", true, RepoEventKind::Worktree, false},
        {".git/objects/aa/bbcc", true, RepoEventKind::Worktree, false},
        {".git/logs/HEAD", true, RepoEventKind::Worktree, false},
        {".git/index.lock", true, RepoEventKind::Worktree, false},
        {".git/index", false, RepoEventKind::Git, false},
        {".git/MERGE_HEAD", false, RepoEventKind::Git, false},
        {".git/CHERRY_PICK_HEAD", false, RepoEventKind::Git, false},
        {".git/refs/remotes/origin/main", false, RepoEventKind::Git, false},
        {".git/refs/heads/main", false, RepoEventKind::Head, true},
        {".git/HEAD", false, RepoEventKind::Head, true},
    };
    bool watchOk = true;
    for (const auto& c : watchCases) {
        auto got = ClassifyWatchedRelativePath(c.path);
        if (got.ignore != c.ignore || (!c.ignore && (got.kind != c.kind || got.headChanged != c.headChanged))) {
            std::cout << "FAIL ClassifyWatchedRelativePath for " << c.path << "\n";
            watchOk = false;
            ++failures;
        }
    }
    if (watchOk) std::cout << "PASS RepoWatcher path classification\n";

    Account acctSample = Account::FromJson(json{
        {"id", "w1"},
        {"name", "Work"},
        {"worktreeRoot", "D:\\Worktrees"},
        {"branchPrefix", "feat/"},
        {"quickMode", "fast"},
    });
    Account acctFallback = Account::FromJson(json{{"id", "w2"}, {"quickMode", "unknown"}});
    if (acctSample.worktreeRoot != "D:\\Worktrees" || acctSample.branchPrefix != "feat/" ||
        acctSample.quickMode != "fast" || acctFallback.quickMode != "safe") {
        std::cout << "FAIL Account workflow presets\n";
        ++failures;
    } else {
        std::cout << "PASS Account workflow presets\n";
    }

    if (NormalizeRepoKey("C:/Users/Demo/Repo///") != "c:\\users\\demo\\repo") {
        std::cout << "FAIL NormalizeRepoKey\n";
        ++failures;
    } else {
        std::cout << "PASS NormalizeRepoKey\n";
    }

    std::cout << (failures == 0 ? "SELFTEST PASSED" : "SELFTEST FAILED") << "\n";
    return failures == 0 ? 0 : 1;
}

bool LaunchDetached(const std::wstring& exe, const std::vector<std::wstring>& args,
                    const std::wstring& cwd, bool hidden) {
    std::wstring command = BuildCommandLine(exe, args);
    STARTUPINFOW si{};
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESHOWWINDOW;
    si.wShowWindow = hidden ? SW_HIDE : SW_SHOWNORMAL;
    PROCESS_INFORMATION pi{};
    DWORD flags = CREATE_UNICODE_ENVIRONMENT | (hidden ? CREATE_NO_WINDOW : 0);
    BOOL created = CreateProcessW(nullptr, command.data(), nullptr, nullptr, FALSE, flags,
                                  nullptr, cwd.empty() ? nullptr : cwd.c_str(), &si, &pi);
    if (!created) return false;
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return true;
}

std::string PickPath(bool folder, bool imageOnly) {
    HRESULT init = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
    bool initialized = SUCCEEDED(init);

    std::string result;
    IFileOpenDialog* dialog = nullptr;
    HRESULT hr = CoCreateInstance(CLSID_FileOpenDialog, nullptr, CLSCTX_INPROC_SERVER,
                                  IID_IFileOpenDialog, reinterpret_cast<void**>(&dialog));
    if (SUCCEEDED(hr) && dialog) {
        DWORD options = 0;
        dialog->GetOptions(&options);
        options |= FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST;
        options |= folder ? FOS_PICKFOLDERS : FOS_FILEMUSTEXIST;
        dialog->SetOptions(options);
        if (!folder && imageOnly) {
            static const COMDLG_FILTERSPEC kImageFiltersZh[] = {
                {L"背景媒体 (*.png;*.jpg;*.jpeg;*.webp;*.avif;*.gif;*.bmp;*.svg;*.mp4;*.webm;*.ogv;*.m4v)",
                 L"*.png;*.jpg;*.jpeg;*.webp;*.avif;*.gif;*.bmp;*.svg;*.mp4;*.webm;*.ogv;*.m4v"},
                {L"所有文件 (*.*)", L"*.*"},
            };
            static const COMDLG_FILTERSPEC kImageFiltersEn[] = {
                {L"Background Media (*.png;*.jpg;*.jpeg;*.webp;*.avif;*.gif;*.bmp;*.svg;*.mp4;*.webm;*.ogv;*.m4v)",
                 L"*.png;*.jpg;*.jpeg;*.webp;*.avif;*.gif;*.bmp;*.svg;*.mp4;*.webm;*.ogv;*.m4v"},
                {L"All Files (*.*)", L"*.*"},
            };
            dialog->SetFileTypes(2, IsEnglishUi() ? kImageFiltersEn : kImageFiltersZh);
            dialog->SetFileTypeIndex(1);
        }

        hr = dialog->Show(GetForegroundWindow());
        if (SUCCEEDED(hr)) {
            IShellItem* item = nullptr;
            if (SUCCEEDED(dialog->GetResult(&item)) && item) {
                PWSTR value = nullptr;
                if (SUCCEEDED(item->GetDisplayName(SIGDN_FILESYSPATH, &value)) && value) {
                    result = WideToUtf8(value);
                    CoTaskMemFree(value);
                }
                item->Release();
            }
        }
        dialog->Release();
    }

    if (initialized) CoUninitialize();
    return result;
}

std::vector<std::string> PickPaths(bool imageOnly) {
    HRESULT init = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
    bool initialized = SUCCEEDED(init);

    std::vector<std::string> result;
    IFileOpenDialog* dialog = nullptr;
    HRESULT hr = CoCreateInstance(CLSID_FileOpenDialog, nullptr, CLSCTX_INPROC_SERVER,
                                  IID_IFileOpenDialog, reinterpret_cast<void**>(&dialog));
    if (SUCCEEDED(hr) && dialog) {
        DWORD options = 0;
        dialog->GetOptions(&options);
        options |= FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_FILEMUSTEXIST |
                   FOS_ALLOWMULTISELECT;
        dialog->SetOptions(options);
        if (imageOnly) {
            static const COMDLG_FILTERSPEC kImageFiltersZh[] = {
                {L"图片 (*.png;*.jpg;*.jpeg;*.webp;*.avif;*.gif;*.bmp;*.svg)",
                 L"*.png;*.jpg;*.jpeg;*.webp;*.avif;*.gif;*.bmp;*.svg"},
                {L"所有文件 (*.*)", L"*.*"},
            };
            static const COMDLG_FILTERSPEC kImageFiltersEn[] = {
                {L"Images (*.png;*.jpg;*.jpeg;*.webp;*.avif;*.gif;*.bmp;*.svg)",
                 L"*.png;*.jpg;*.jpeg;*.webp;*.avif;*.gif;*.bmp;*.svg"},
                {L"All Files (*.*)", L"*.*"},
            };
            dialog->SetFileTypes(2, IsEnglishUi() ? kImageFiltersEn : kImageFiltersZh);
            dialog->SetFileTypeIndex(1);
        }

        hr = dialog->Show(GetForegroundWindow());
        if (SUCCEEDED(hr)) {
            IShellItemArray* items = nullptr;
            if (SUCCEEDED(dialog->GetResults(&items)) && items) {
                DWORD count = 0;
                items->GetCount(&count);
                for (DWORD i = 0; i < count; ++i) {
                    IShellItem* item = nullptr;
                    if (FAILED(items->GetItemAt(i, &item)) || !item) continue;
                    PWSTR value = nullptr;
                    if (SUCCEEDED(item->GetDisplayName(SIGDN_FILESYSPATH, &value)) && value) {
                        result.push_back(WideToUtf8(value));
                        CoTaskMemFree(value);
                    }
                    item->Release();
                }
                items->Release();
            }
        }
        dialog->Release();
    }

    if (initialized) CoUninitialize();
    return result;
}

bool ShellOpen(const std::string& target) {
    if (target.empty()) return false;
    HINSTANCE result = ShellExecuteW(nullptr, L"open", Utf8ToWide(target).c_str(),
                                     nullptr, nullptr, SW_SHOWNORMAL);
    return reinterpret_cast<INT_PTR>(result) > 32;
}

bool HasControlOrNull(const std::string& value) {
    for (unsigned char ch : value) {
        if (ch < 0x20 || ch == 0x7f) return true;
    }
    return false;
}

bool HasShellMeta(const std::string& value) {
    for (char ch : value) {
        if (std::string("&|<>^%!\"\r\n").find(ch) != std::string::npos) return true;
    }
    return false;
}

bool IsUncPath(const std::string& path) {
    return (path.size() >= 2 &&
            ((path[0] == '\\' && path[1] == '\\') || (path[0] == '/' && path[1] == '/')));
}

bool IsBlockedExecutableExtension(const std::string& extLower) {
    static const char* const kBlocked[] = {
        ".exe", ".bat", ".cmd", ".com", ".msi", ".msp", ".ps1", ".psm1", ".psd1",
        ".vbs", ".vbe", ".js",  ".jse", ".wsf", ".wsh", ".scr", ".pif",  ".cpl",
        ".hta", ".lnk", ".url", ".reg", ".inf", ".scf",
    };
    for (const char* item : kBlocked) {
        if (extLower == item) return true;
    }
    return false;
}

bool ShellOpenLocalPathSafe(const std::string& targetRaw) {
    std::string target = Trim(targetRaw);
    if (target.empty() || HasControlOrNull(target) || IsUncPath(target)) return false;
    if (target.find("://") != std::string::npos) return false;
    fs::path path = PathFromUtf8(target);
    std::error_code ec;
    if (!path.is_absolute() || !fs::exists(path, ec)) return false;
    if (!fs::is_directory(path, ec)) {
        if (!fs::is_regular_file(path, ec)) return false;
        if (IsBlockedExecutableExtension(ToLower(PathToUtf8(path.extension())))) return false;
    }
    HINSTANCE result = ShellExecuteW(nullptr, L"open", path.wstring().c_str(),
                                     nullptr, nullptr, SW_SHOWNORMAL);
    return reinterpret_cast<INT_PTR>(result) > 32;
}

bool ShellOpenExternalHttpUrl(const std::string& urlRaw) {
    std::string url = Trim(urlRaw);
    if (url.empty() || HasControlOrNull(url)) return false;
    for (unsigned char ch : url) {
        if (std::isspace(ch) || ch == '"' || ch == '\'' || ch == '<' || ch == '>') return false;
    }
    std::string lower = ToLower(url);
    size_t hostStart = 0;
    if (lower.rfind("https://", 0) == 0) {
        hostStart = 8;
    } else if (lower.rfind("http://", 0) == 0) {
        hostStart = 7;
    } else {
        return false;
    }
    if (hostStart >= url.size() || url[hostStart] == '/') return false;
    return ShellOpen(url);
}


bool ShowInFolderSafe(const std::string& targetRaw) {
    std::string target = Trim(targetRaw);
    if (target.empty() || HasControlOrNull(target) || IsUncPath(target)) return false;
    fs::path path = PathFromUtf8(target);
    std::error_code ec;
    if (!path.is_absolute() || !fs::exists(path, ec)) return false;
    return LaunchDetached(L"explorer.exe", {L"/select,", path.wstring()}, L"", false);
}

bool OpenTerminalSafe(const std::string& targetRaw) {
    std::string target = Trim(targetRaw);
    if (target.empty()) target = g_dataDir;
    if (target.empty() || HasControlOrNull(target) || IsUncPath(target)) return false;
    fs::path dir = PathFromUtf8(target);
    std::error_code ec;
    if (!dir.is_absolute() || !fs::exists(dir, ec) || !fs::is_directory(dir, ec)) return false;
    if (LaunchDetached(L"wt.exe", {L"-d", dir.wstring()}, dir.wstring(), false)) return true;
    return LaunchDetached(L"cmd.exe", {L"/K"}, dir.wstring(), false);
}

bool IsAllowedEditorName(const std::string& baseLower) {
    static const char* const kEditors[] = {
        "code",      "code-insiders", "cursor",   "windsurf",    "trae",
        "antigravity", "codium",     "zed",      "subl",        "sublime_text",
        "notepad",   "notepad++",    "idea64",   "pycharm64",   "webstorm64",
        "clion64",   "goland64",     "rider64",  "devenv",
    };
    for (const char* item : kEditors) {
        if (baseLower == item) return true;
    }
    return false;
}

std::wstring FindOnPath(const std::wstring& fileName) {
    wchar_t buffer[MAX_PATH * 4]{};
    DWORD len = SearchPathW(nullptr, fileName.c_str(), nullptr, MAX_PATH * 4, buffer, nullptr);
    if (len == 0 || len >= MAX_PATH * 4) return L"";
    return std::wstring(buffer, len);
}

bool OpenEditorSafe(const std::string& targetRaw, const std::string& editorRaw) {
    std::string target = Trim(targetRaw);
    if (target.empty() || HasControlOrNull(target) || IsUncPath(target)) return false;
    fs::path targetPath = PathFromUtf8(target);
    std::error_code ec;
    if (!targetPath.is_absolute() || !fs::exists(targetPath, ec)) return false;

    std::string editor = Trim(editorRaw);
    if (editor.empty()) editor = "code";
    if (HasControlOrNull(editor) || HasShellMeta(editor) || IsUncPath(editor)) return false;

    if (editor.find('\\') != std::string::npos || editor.find('/') != std::string::npos ||
        editor.find(':') != std::string::npos) {
        fs::path editorPath = PathFromUtf8(editor);
        if (!editorPath.is_absolute() || !fs::exists(editorPath, ec) ||
            !fs::is_regular_file(editorPath, ec)) {
            return false;
        }
        if (ToLower(PathToUtf8(editorPath.extension())) != ".exe") return false;
        return LaunchDetached(editorPath.wstring(), {targetPath.wstring()}, L"", false);
    }

    if (editor.find(' ') != std::string::npos) return false;
    std::string base = ToLower(editor);
    if (base.size() > 4 && (base.rfind(".exe") == base.size() - 4 || base.rfind(".cmd") == base.size() - 4)) {
        base = base.substr(0, base.size() - 4);
    }
    if (!IsAllowedEditorName(base)) return false;

    std::wstring baseWide = Utf8ToWide(base);
    std::wstring exePath = FindOnPath(baseWide + L".exe");
    if (!exePath.empty()) {
        return LaunchDetached(exePath, {targetPath.wstring()}, L"", false);
    }
    std::wstring cmdPath = FindOnPath(baseWide + L".cmd");
    if (!cmdPath.empty() && !HasShellMeta(target)) {
        return LaunchDetached(L"cmd.exe", {L"/d", L"/s", L"/c", cmdPath, targetPath.wstring()},
                              L"", true);
    }
    return false;
}


void InitBackendState(const std::string& configPathOverride, const std::string& hostKind) {
    if (!configPathOverride.empty()) g_configPath = configPathOverride;
    if (g_configPath.empty()) g_configPath = GetEnvUtf8("GIT_SWITCHER_V2_CONFIG");
    if (g_configPath.empty()) g_configPath = Config::DefaultConfigPath();
    g_dataDir = PathToUtf8(PathFromUtf8(g_configPath).parent_path());
    EnsureDirectory(PathFromUtf8(g_dataDir));
    EnsureDirectory(PathFromUtf8(g_dataDir) / L"logs");
    InstallCrashHandler(g_dataDir);

    bool existed = fs::exists(PathFromUtf8(g_configPath));
    g_config = Config::Load(g_configPath);
    if (!existed) g_config.Save(g_configPath);
    Log("core started, config=" + g_configPath);
    AgentIndex::Instance().Init(hostKind.empty() ? "core" : hostKind);
    StartHostIpcService();
    AgentTaskManager::Instance().RestoreTasks(
        PathToUtf8(PathFromUtf8(g_dataDir) / L"agent-tasks.json"), g_config);
    McpBridge::Instance().Start();
}

json SaveAppearanceAsset(const std::string& bytes, const std::string& extRaw, bool isTerminal) {
    if (bytes.empty()) {
        throw std::runtime_error(UiText("背景内容为空。", "Background payload is empty."));
    }
    std::string ext = ToLower(Trim(extRaw));
    if (ext.empty()) ext = ".png";
    if (ext.front() != '.') ext = "." + ext;
    if (isTerminal) {
        if (!IsAllowedImageExt(ext)) {
            throw std::runtime_error(UiText(
                "终端底图仅支持 PNG、JPG、WebP、AVIF、GIF、BMP 或 SVG。",
                "Terminal background only supports PNG, JPG, WebP, AVIF, GIF, BMP, or SVG."));
        }
    } else if (!IsAllowedBackgroundExt(ext)) {
        throw std::runtime_error(UiText("不支持的背景格式。", "Unsupported background format."));
    }
    if (bytes.size() > BackgroundFileLimit(ext)) {
        throw std::runtime_error(
            IsVideoBackgroundExt(ext)
                ? UiText("背景视频大小不能超过 100 MB。", "Background video size cannot exceed 100 MB.")
                : UiText("背景图片大小不能超过 25 MB。", "Background image size cannot exceed 25 MB."));
    }
    fs::path dir = PathFromUtf8(g_dataDir) / L"appearance";
    EnsureDirectory(dir);
    std::string fileName = MakeBackgroundFileName(ext);
    fs::path dst = dir / PathFromUtf8(fileName);
    std::ofstream out(dst, std::ios::binary | std::ios::trunc);
    if (!out) throw std::runtime_error(UiText("写入背景文件失败。", "Failed to write background file."));
    out.write(bytes.data(), static_cast<std::streamsize>(bytes.size()));
    out.close();
    if (!out) throw std::runtime_error(UiText("写入背景文件失败。", "Failed to write background file."));
    std::lock_guard<std::mutex> lock(g_configMutex);
    if (isTerminal) g_config.settings.terminalAppearance.backgroundImage = fileName;
    else g_config.settings.appearance.backgroundImage = fileName;
    SaveConfigLockedOrThrow();
    PruneUnusedBackgroundFiles(fileName);
    return json{{"ok", true}, {"config", g_config.ToJson()}, {"fileName", fileName}};
}

}  // namespace gs
