#include <winsock2.h>
#include <ws2tcpip.h>

#include "config.hpp"
#include "git.hpp"
#include "platform.hpp"
#include "terminal.hpp"
#include "watcher.hpp"
#include "httplib.h"

#include <shlobj.h>
#include <shobjidl.h>
#include <shellapi.h>

#include <atomic>
#include <chrono>
#include <cwctype>
#include <future>
#include <iostream>
#include <mutex>
#include <stdexcept>
#include <thread>

namespace gs {

namespace {

Config g_config;
std::mutex g_configMutex;
std::string g_configPath;
std::string g_dataDir;
std::atomic<bool> g_shuttingDown{false};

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

fs::path PruneUnusedBackgroundFiles(const std::string& keepFileName = {}) {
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
    try {
        fs::path dir = PathFromUtf8(g_dataDir) / L"logs";
        EnsureDirectory(dir);
        std::ofstream file(dir / L"core.log", std::ios::app);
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
    if (path.empty()) throw std::runtime_error(UiText("仓库路径为空。", "Repository path is empty."));
    fs::path repo = PathFromUtf8(path);
    std::error_code ec;
    if (!fs::exists(repo, ec) || !fs::is_directory(repo, ec)) {
        throw std::runtime_error(UiText("仓库路径不存在：" + path,
                                        "Repository path does not exist: " + path));
    }
    if (!fs::exists(repo / L".git", ec)) {
        throw std::runtime_error(UiText("不是 Git 仓库：" + path,
                                        "Not a Git repository: " + path));
    }
}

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

    auto gitFuture = std::async(std::launch::async, [refresh]() {
        return CheckGitVersion(refresh);
    });
    auto wingetFuture = std::async(std::launch::async, []() {
        return ProbeCommandTool(
            L"winget.exe",
            {L"--version"},
            {L"%LocalAppData%\\Microsoft\\WindowsApps\\winget.exe"},
            4000);
    });
    auto ghFuture = std::async(std::launch::async, []() {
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
    auto sshToolFuture = std::async(std::launch::async, []() {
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
    std::vector<std::string> installedFonts = CheckInstalledFontFamilies(fontTargets);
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

json Dispatch(const std::string& method, const json& params) {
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
            {"version", "0.1.1"},
            {"configPath", g_configPath},
            {"dataDir", g_dataDir},
            {"platform", "windows"},
            {"arch", "x64"},
            {"cwd", PathToUtf8(fs::current_path())},
            {"home", HomeDir()},
            {"git", CheckGitVersion(false)},
        };
    }
    if (method == "system.git") return CheckGitVersion(B(params, "refresh", false));
    if (method == "env.status") return EnvStatusJson(B(params, "refresh", false));
    if (method == "env.setupGit") return EnvSetupGit(params);
    if (method == "env.quickSetupAccount") return EnvQuickSetupAccountJson(params);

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
        std::thread branchesThread([&]() { branches = RepoBranchesJson(path); });
        std::thread stashesThread([&]() { stashes = RepoStashesJson(path); });
        std::thread worktreesThread([&]() { worktrees = RepoWorktreesJson(path); });
        status = RepoStatusJson(path);
        branchesThread.join();
        stashesThread.join();
        worktreesThread.join();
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
        json res = WorktreeRemoveJson(
            path,
            targetPath,
            B(params, "force", false),
            B(params, "deleteBranch", false),
            S(params, "branchName"));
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
        std::string base = Trim(S(params, "base"));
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
        return RunChecked(path, {"checkout", target}, false, 60000);
    }
    if (method == "repo.merge") {
        std::string path = S(params, "path");
        EnsureRepo(path);
        std::string target = Trim(S(params, "target"));
        if (target.empty()) {
            throw std::runtime_error(UiText("缺少合并目标分支。", "Missing merge target branch."));
        }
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

    throw std::runtime_error(UiText("未知方法：" + method, "Unknown method: " + method));
}

void WriteResponse(const json& response) {
    std::cout << JsonDump(response) << "\n";
    std::cout.flush();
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
    if (roundtrip.accounts.size() != g_config.accounts.size()) {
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

// ------------------------------------------------------------
// Browser app mode (C++ HTTP server + Chrome/Edge --app window)
// ------------------------------------------------------------

long long NowMs() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               std::chrono::steady_clock::now().time_since_epoch())
        .count();
}

json ParseBody(const httplib::Request& req) {
    if (req.body.empty()) return json::object();
    return json::parse(req.body);
}

void JsonReply(httplib::Response& res, const json& value, int status = 200) {
    res.status = status;
    res.set_content(JsonDump(value), "application/json; charset=utf-8");
}

json TerminalInfoJson(const TerminalInfo& info) {
    return json{
        {"id", info.id},
        {"shell", info.shell},
        {"cwd", info.cwd},
        {"cols", info.cols},
        {"rows", info.rows},
        {"running", info.running},
    };
}

std::string MimeType(const fs::path& path) {
    std::string ext = ToLower(PathToUtf8(path.extension()));
    if (ext == ".html" || ext == ".htm") return "text/html; charset=utf-8";
    if (ext == ".js" || ext == ".mjs") return "application/javascript; charset=utf-8";
    if (ext == ".css") return "text/css; charset=utf-8";
    if (ext == ".json") return "application/json; charset=utf-8";
    if (ext == ".svg") return "image/svg+xml";
    if (ext == ".png") return "image/png";
    if (ext == ".jpg" || ext == ".jpeg") return "image/jpeg";
    if (ext == ".webp") return "image/webp";
    if (ext == ".avif") return "image/avif";
    if (ext == ".bmp") return "image/bmp";
    if (ext == ".gif") return "image/gif";
    if (ext == ".mp4" || ext == ".m4v") return "video/mp4";
    if (ext == ".webm") return "video/webm";
    if (ext == ".ogv" || ext == ".ogg") return "video/ogg";
    if (ext == ".ico") return "image/x-icon";
    if (ext == ".woff") return "font/woff";
    if (ext == ".woff2") return "font/woff2";
    if (ext == ".ttf") return "font/ttf";
    if (ext == ".map") return "application/json";
    return "application/octet-stream";
}

std::string InjectTokenMeta(std::string html, const std::string& authToken) {
    std::string meta = "<meta name=\"gitcore-token\" content=\"" + authToken + "\">";
    std::string lower = ToLower(html);
    size_t pos = lower.find("</head>");
    if (pos != std::string::npos) {
        html.insert(pos, meta);
        return html;
    }
    pos = lower.find("<body");
    if (pos != std::string::npos) {
        html.insert(pos, meta);
        return html;
    }
    return meta + html;
}

void ServeStaticFile(const fs::path& root, const httplib::Request& req, httplib::Response& res,
                     const std::string& authToken) {
    std::string path = req.path;
    if (path.empty() || path == "/") path = "/index.html";
    if (path.find("..") != std::string::npos || path.find('\\') != std::string::npos ||
        path.find('\0') != std::string::npos) {
        res.status = 403;
        res.set_content("Forbidden", "text/plain; charset=utf-8");
        return;
    }

    struct CachedStaticAsset {
        std::string body;
        std::string mime;
    };
    static std::mutex staticCacheMutex;
    static std::unordered_map<std::string, std::string> canonicalRootCache;
    static std::unordered_map<std::string, CachedStaticAsset> assetCache;

    std::string rawRootKey = PathToUtf8(root);
    std::string rootStr;
    {
        std::lock_guard<std::mutex> lock(staticCacheMutex);
        auto it = canonicalRootCache.find(rawRootKey);
        if (it != canonicalRootCache.end()) rootStr = it->second;
    }
    std::error_code ec;
    if (rootStr.empty()) {
        fs::path canonicalRoot = fs::weakly_canonical(root, ec);
        rootStr = ToLower(PathToUtf8(canonicalRoot));
        if (!rootStr.empty() && rootStr.back() != '\\' && rootStr.back() != '/') rootStr.push_back('\\');
        std::lock_guard<std::mutex> lock(staticCacheMutex);
        canonicalRootCache[rawRootKey] = rootStr;
    }

    const bool isImmutableAsset = StartsWith(path, "/assets/");
    if (isImmutableAsset) {
        std::lock_guard<std::mutex> lock(staticCacheMutex);
        auto cachedIt = assetCache.find(rawRootKey + "|" + path);
        if (cachedIt != assetCache.end()) {
            res.set_content(cachedIt->second.body, cachedIt->second.mime);
            res.set_header("Cache-Control", "public, max-age=31536000, immutable");
            res.set_header("X-Content-Type-Options", "nosniff");
            res.set_header("X-Frame-Options", "DENY");
            return;
        }
    }

    fs::path file = root / PathFromUtf8(path.substr(1));
    if (!fs::exists(file, ec) || !fs::is_regular_file(file, ec)) {
        if (path.find('.') == std::string::npos) {
            file = root / L"index.html";
        } else {
            res.status = 404;
            res.set_content("Not Found", "text/plain; charset=utf-8");
            return;
        }
    }

    fs::path canonicalFile = fs::weakly_canonical(file, ec);
    std::string fileStr = ToLower(PathToUtf8(canonicalFile));
    if (fileStr.rfind(rootStr, 0) != 0) {
        res.status = 403;
        res.set_content("Forbidden", "text/plain; charset=utf-8");
        return;
    }

    std::ifstream stream(file, std::ios::binary);
    if (!stream) {
        res.status = 404;
        res.set_content("Not Found", "text/plain; charset=utf-8");
        return;
    }
    std::ostringstream buffer;
    buffer << stream.rdbuf();
    std::string body = buffer.str();
    std::string mime = MimeType(file);
    std::string ext = ToLower(PathToUtf8(file.extension()));
    const bool isHtml = (ext == ".html" || ext == ".htm");
    if (isHtml) {
        body = InjectTokenMeta(std::move(body), authToken);
    } else if (isImmutableAsset && body.size() <= 8 * 1024 * 1024) {
        std::lock_guard<std::mutex> lock(staticCacheMutex);
        assetCache[rawRootKey + "|" + path] = CachedStaticAsset{body, mime};
    }
    res.set_content(body, mime);
    res.set_header("Cache-Control", isImmutableAsset ? "public, max-age=31536000, immutable" : "no-store");
    res.set_header("X-Content-Type-Options", "nosniff");
    res.set_header("X-Frame-Options", "DENY");
}

std::string PickPath(bool folder, bool imageOnly = false) {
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

bool LaunchDetached(const std::wstring& exe, const std::vector<std::wstring>& args,
                    const std::wstring& cwd, bool hidden);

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

bool ConstantTimeEquals(const std::string& a, const std::string& b) {
    if (a.size() != b.size()) return false;
    unsigned char diff = 0;
    for (size_t i = 0; i < a.size(); ++i) {
        diff |= static_cast<unsigned char>(a[i]) ^ static_cast<unsigned char>(b[i]);
    }
    return diff == 0;
}

bool IsAllowedHost(const std::string& hostHeader, int port) {
    std::string host = ToLower(Trim(hostHeader));
    if (host.empty()) return false;
    std::string p = std::to_string(port);
    return host == ("127.0.0.1:" + p) || host == ("localhost:" + p) || host == ("[::1]:" + p);
}

bool IsAllowedOrigin(const std::string& originHeader, int port) {
    std::string origin = ToLower(Trim(originHeader));
    if (origin.empty()) return true;
    std::string p = std::to_string(port);
    return origin == ("http://127.0.0.1:" + p) || origin == ("http://localhost:" + p) ||
           origin == ("http://[::1]:" + p);
}

bool IsJsonContentType(const std::string& contentType) {
    size_t semi = contentType.find(';');
    std::string media = ToLower(Trim(semi == std::string::npos ? contentType : contentType.substr(0, semi)));
    return media == "application/json";
}

bool AuthorizeRequest(const httplib::Request& req, httplib::Response& res, int port,
                      const std::string& authToken, bool requireToken, bool requireJson,
                      bool allowQueryToken = false) {
    if (!IsAllowedHost(req.get_header_value("Host"), port)) {
        JsonReply(res, json{{"ok", false}, {"error", "Forbidden host."}}, 403);
        return false;
    }
    if (!IsAllowedOrigin(req.get_header_value("Origin"), port)) {
        JsonReply(res, json{{"ok", false}, {"error", "Forbidden origin."}}, 403);
        return false;
    }
    if (ToLower(Trim(req.get_header_value("Sec-Fetch-Site"))) == "cross-site") {
        JsonReply(res, json{{"ok", false}, {"error", "Forbidden cross-site request."}}, 403);
        return false;
    }
    if (requireJson && !IsJsonContentType(req.get_header_value("Content-Type"))) {
        JsonReply(res, json{{"ok", false}, {"error", "Content-Type must be application/json."}}, 415);
        return false;
    }
    if (requireToken) {
        std::string token = req.get_header_value("X-GitCore-Token");
        if (token.empty() && allowQueryToken && req.has_param("token")) {
            token = req.get_param_value("token");
        }
        if (!ConstantTimeEquals(token, authToken)) {
            JsonReply(res, json{{"ok", false}, {"error", "Unauthorized."}}, 401);
            return false;
        }
    }
    return true;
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

std::string FindBrowser() {
    std::string forced = GetEnvUtf8("GIT_SWITCHER_BROWSER");
    if (!forced.empty() && fs::exists(PathFromUtf8(forced))) return forced;

    std::vector<std::string> candidates;
    auto add = [&](const std::string& base, const std::string& suffix) {
        if (!base.empty()) candidates.push_back(base + "\\" + suffix);
    };
    add(GetEnvUtf8("PROGRAMFILES"), "Google\\Chrome\\Application\\chrome.exe");
    add(GetEnvUtf8("PROGRAMFILES(X86)"), "Google\\Chrome\\Application\\chrome.exe");
    add(GetEnvUtf8("LOCALAPPDATA"), "Google\\Chrome\\Application\\chrome.exe");
    add(GetEnvUtf8("PROGRAMFILES"), "Microsoft\\Edge\\Application\\msedge.exe");
    add(GetEnvUtf8("PROGRAMFILES(X86)"), "Microsoft\\Edge\\Application\\msedge.exe");

    for (const auto& candidate : candidates) {
        if (fs::exists(PathFromUtf8(candidate))) return candidate;
    }

    auto where = RunProcess(L"where.exe", {L"chrome.exe"}, L"", 10000);
    if (where.launched && where.exitCode == 0) {
        auto lines = SplitLines(where.output);
        if (!lines.empty()) return lines.front();
    }
    return {};
}

bool LaunchBrowser(int port, DWORD& processId, HANDLE& processHandle) {
    std::string browser = FindBrowser();
    std::string url = "http://127.0.0.1:" + std::to_string(port) + "/";
    if (browser.empty()) {
        Log("browser not found, opening default browser");
        ShellOpen(url);
        return false;
    }

    fs::path profile = PathFromUtf8(g_dataDir) / L"browser-profile";
    EnsureDirectory(profile);

    std::vector<std::wstring> args{
        L"--app=" + Utf8ToWide(url),
        L"--user-data-dir=" + profile.wstring(),
        L"--window-size=1460,940",
        L"--window-position=80,40",
        L"--no-first-run",
        L"--no-default-browser-check",
        L"--disable-background-mode",
        L"--disable-component-update",
        L"--disable-sync",
        L"--disable-extensions",
        L"--disable-default-apps",
        L"--disable-features=Translate,MediaRouter",
        L"--metrics-recording-only",
        L"--no-service-autorun",
        L"--hide-crash-restore-bubble",
    };

    std::wstring parameters;
    for (size_t i = 0; i < args.size(); ++i) {
        if (i) parameters.push_back(L' ');
        parameters += QuoteArg(args[i]);
    }

    std::wstring browserWide = Utf8ToWide(browser);
    SHELLEXECUTEINFOW execute{};
    execute.cbSize = sizeof(execute);
    execute.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_FLAG_NO_UI;
    execute.lpVerb = L"open";
    execute.lpFile = browserWide.c_str();
    execute.lpParameters = parameters.c_str();
    execute.nShow = SW_SHOWNORMAL;
    if (!ShellExecuteExW(&execute)) {
        DWORD error = GetLastError();
        Log("browser launch failed, error=" + std::to_string(error));
        ShellOpen(url);
        return false;
    }

    processHandle = execute.hProcess;
    processId = processHandle ? GetProcessId(processHandle) : 0;
    Log("browser launched: " + browser + " pid=" + std::to_string(processId));
    return true;
}

BOOL CALLBACK CloseAppWindowProc(HWND hwnd, LPARAM) {
    if (!IsWindowVisible(hwnd)) return TRUE;
    wchar_t title[512] = {};
    GetWindowTextW(hwnd, title, 512);
    std::wstring text(title);
    if (text.find(L"Git管理器") != std::wstring::npos ||
        text.find(L"Git Manager") != std::wstring::npos ||
        text.find(L"Git 账户切换器") != std::wstring::npos ||
        text.find(L"Git Account Switcher") != std::wstring::npos) {
        DWORD pid = 0;
        GetWindowThreadProcessId(hwnd, &pid);
        wchar_t processPath[MAX_PATH] = {};
        HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        if (process) {
            DWORD size = MAX_PATH;
            QueryFullProcessImageNameW(process, 0, processPath, &size);
            CloseHandle(process);
            std::wstring executable(processPath);
            std::wstring lower = executable;
            std::transform(lower.begin(), lower.end(), lower.begin(), ::towlower);
            if (lower.find(L"chrome.exe") != std::wstring::npos ||
                lower.find(L"msedge.exe") != std::wstring::npos) {
                PostMessageW(hwnd, WM_CLOSE, 0, 0);
            }
        }
    }
    return TRUE;
}

BOOL CALLBACK TerminateAppWindowProc(HWND hwnd, LPARAM) {
    if (!IsWindowVisible(hwnd)) return TRUE;
    wchar_t title[512] = {};
    GetWindowTextW(hwnd, title, 512);
    std::wstring text(title);
    if (text.find(L"Git管理器") == std::wstring::npos &&
        text.find(L"Git Manager") == std::wstring::npos &&
        text.find(L"Git 账户切换器") == std::wstring::npos &&
        text.find(L"Git Account Switcher") == std::wstring::npos) {
        return TRUE;
    }

    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    HANDLE process = OpenProcess(PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process) return TRUE;
    wchar_t processPath[MAX_PATH] = {};
    DWORD size = MAX_PATH;
    if (QueryFullProcessImageNameW(process, 0, processPath, &size)) {
        std::wstring lower(processPath);
        std::transform(lower.begin(), lower.end(), lower.begin(), ::towlower);
        if (lower.find(L"chrome.exe") != std::wstring::npos ||
            lower.find(L"msedge.exe") != std::wstring::npos) {
            TerminateProcess(process, 0);
        }
    }
    CloseHandle(process);
    return TRUE;
}

void CloseAppWindows() {
    EnumWindows(CloseAppWindowProc, 0);
    std::this_thread::sleep_for(std::chrono::milliseconds(500));
    EnumWindows(TerminateAppWindowProc, 0);
    std::this_thread::sleep_for(std::chrono::milliseconds(200));
}

int RunWebMode(const std::string& webRoot, int preferredPort, bool openBrowser) {
    fs::path root = PathFromUtf8(webRoot);
    if (!fs::exists(root)) {
        Log("web root not found: " + webRoot);
        return 2;
    }



    std::wstring mutexName = L"Local\\GitAccountSwitcherV2";
    std::string instance = GetEnvUtf8("GIT_SWITCHER_V2_INSTANCE");
    if (!instance.empty()) mutexName += L"_" + Utf8ToWide(instance);
    HANDLE mutex = CreateMutexW(nullptr, TRUE, mutexName.c_str());
    bool alreadyRunning = mutex && GetLastError() == ERROR_ALREADY_EXISTS;
    fs::path runtimePath = PathFromUtf8(g_dataDir) / L"runtime.json";

    if (alreadyRunning) {
        int port = 0;
        try {
            json runtime = json::parse(ReadFileUtf8(runtimePath));
            port = runtime.value("port", 0);
        } catch (...) {
        }
        Log("existing instance detected, runtime port=" + std::to_string(port));
        if (port > 0) {
            DWORD pid = 0;
            HANDLE handle = nullptr;
            LaunchBrowser(port, pid, handle);
            if (handle) CloseHandle(handle);
        }
        CloseHandle(mutex);
        return 0;
    }

    httplib::Server server;
    server.set_read_timeout(60, 0);
    server.set_write_timeout(60, 0);
    server.set_payload_max_length(30 * 1024 * 1024);
    server.set_keep_alive_max_count(100);

    auto lastHeartbeat = std::make_shared<std::atomic<long long>>(0);
    auto stopRequested = std::make_shared<std::atomic<bool>>(false);
    const std::string authToken = RandomHexToken(16);
    int port = 0;

    server.Post("/rpc", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        json id = nullptr;
        try {
            json request = ParseBody(req);
            if (!request.is_object()) {
                throw std::runtime_error(UiText("请求必须是 JSON 对象。", "Request must be a JSON object."));
            }
            if (request.contains("id")) id = request["id"];
            std::string method = request.value("method", "");
            if (method.empty()) throw std::runtime_error(UiText("缺少 method。", "Missing method."));
            json params = request.value("params", json::object());
            json result = Dispatch(method, params);
            JsonReply(res, json{{"id", id}, {"ok", true}, {"result", result}});
        } catch (const std::exception& error) {
            JsonReply(res, json{{"id", id}, {"ok", false},
                                {"error", json{{"code", "error"}, {"message", error.what()}}}});
        }
    });

    server.Post("/dialog/folder", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        JsonReply(res, json{{"path", PickPath(true)}});
    });
    server.Post("/dialog/file", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        bool imageOnly = false;
        try {
            json body = ParseBody(req);
            imageOnly = body.value("imageOnly", false);
        } catch (...) {
        }
        JsonReply(res, json{{"path", PickPath(false, imageOnly)}});
    });
    server.Post("/app/background", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, false)) return;
        try {
            if (req.body.empty()) throw std::runtime_error(UiText("背景内容为空。", "Background payload is empty."));
            std::string ext = ToLower(Trim(req.get_header_value("X-Image-Ext")));
            if (ext.empty()) ext = ".png";
            if (ext.front() != '.') ext = "." + ext;
            if (!IsAllowedBackgroundExt(ext)) {
                throw std::runtime_error(UiText("不支持的背景格式。", "Unsupported background format."));
            }
            if (req.body.size() > BackgroundFileLimit(ext)) {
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
            out.write(req.body.data(), static_cast<std::streamsize>(req.body.size()));
            out.close();
            if (!out) throw std::runtime_error(UiText("写入背景文件失败。", "Failed to write background file."));
            std::lock_guard<std::mutex> lock(g_configMutex);
            g_config.settings.appearance.backgroundImage = fileName;
            SaveConfigLockedOrThrow();
            PruneUnusedBackgroundFiles(fileName);
            JsonReply(res, json{{"ok", true}, {"config", g_config.ToJson()}, {"fileName", fileName}});
        } catch (const std::exception& error) {
            JsonReply(res, json{{"ok", false}, {"error", error.what()}}, 400);
        }
    });
    server.Post("/app/terminal-background", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, false)) return;
        try {
            if (req.body.empty()) {
                throw std::runtime_error(UiText("终端底图内容为空。", "Terminal background image content is empty."));
            }
            std::string ext = ToLower(Trim(req.get_header_value("X-Image-Ext")));
            if (ext.empty()) ext = ".png";
            if (ext.front() != '.') ext = "." + ext;
            if (!IsAllowedImageExt(ext)) {
                throw std::runtime_error(UiText(
                    "终端底图仅支持 PNG、JPG、WebP、AVIF、GIF、BMP 或 SVG。",
                    "Terminal background only supports PNG, JPG, WebP, AVIF, GIF, BMP, or SVG."));
            }
            if (req.body.size() > BackgroundFileLimit(ext)) {
                throw std::runtime_error(UiText(
                    "终端底图大小不能超过 25 MB。",
                    "Terminal background size cannot exceed 25 MB."));
            }
            fs::path dir = PathFromUtf8(g_dataDir) / L"appearance";
            EnsureDirectory(dir);
            std::string fileName = MakeBackgroundFileName(ext);
            fs::path dst = dir / PathFromUtf8(fileName);
            std::ofstream out(dst, std::ios::binary | std::ios::trunc);
            if (!out) {
                throw std::runtime_error(UiText("写入终端底图文件失败。", "Failed to write terminal background file."));
            }
            out.write(req.body.data(), static_cast<std::streamsize>(req.body.size()));
            out.close();
            if (!out) {
                throw std::runtime_error(UiText("写入终端底图文件失败。", "Failed to write terminal background file."));
            }
            std::lock_guard<std::mutex> lock(g_configMutex);
            g_config.settings.terminalAppearance.backgroundImage = fileName;
            SaveConfigLockedOrThrow();
            PruneUnusedBackgroundFiles(fileName);
            JsonReply(res, json{{"ok", true}, {"config", g_config.ToJson()}, {"fileName", fileName}});
        } catch (const std::exception& error) {
            JsonReply(res, json{{"ok", false}, {"error", error.what()}}, 400);
        }
    });
    server.Post("/app/openPath", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        try {
            json body = ParseBody(req);
            bool ok = ShellOpenLocalPathSafe(body.value("target", ""));
            JsonReply(res, json{{"ok", ok}}, ok ? 200 : 400);
        } catch (const std::exception& error) {
            JsonReply(res, json{{"ok", false}, {"error", error.what()}}, 400);
        }
    });
    server.Post("/app/openExternal", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        try {
            json body = ParseBody(req);
            bool ok = ShellOpenExternalHttpUrl(body.value("url", ""));
            JsonReply(res, json{{"ok", ok}}, ok ? 200 : 400);
        } catch (const std::exception& error) {
            JsonReply(res, json{{"ok", false}, {"error", error.what()}}, 400);
        }
    });
    server.Post("/app/showInFolder", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        try {
            json body = ParseBody(req);
            bool ok = ShowInFolderSafe(body.value("target", ""));
            JsonReply(res, json{{"ok", ok}}, ok ? 200 : 400);
        } catch (const std::exception& error) {
            JsonReply(res, json{{"ok", false}, {"error", error.what()}}, 400);
        }
    });
    server.Post("/app/openTerminal", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        try {
            json body = ParseBody(req);
            JsonReply(res, json{{"ok", OpenTerminalSafe(body.value("target", g_dataDir))}});
        } catch (const std::exception& error) {
            JsonReply(res, json{{"ok", false}, {"error", error.what()}}, 400);
        }
    });
    server.Post("/app/openEditor", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        try {
            json body = ParseBody(req);
            std::string target = body.value("target", "");
            std::string editor = body.value("editor", "code");
            JsonReply(res, json{{"ok", OpenEditorSafe(target, editor)}});
        } catch (const std::exception& error) {
            JsonReply(res, json{{"ok", false}, {"error", error.what()}}, 400);
        }
    });
    server.Post("/app/heartbeat", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        lastHeartbeat->store(NowMs());
        JsonReply(res, json{{"ok", true}});
    });
    server.Post("/app/quit", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        g_shuttingDown.store(true);
        stopRequested->store(true);
        RepoWatcherManager::Instance().Shutdown();
        JsonReply(res, json{{"ok", true}});
        std::thread([]() {
            std::this_thread::sleep_for(std::chrono::milliseconds(400));
            TerminalManager::Instance().CloseAll();
            CloseAppWindows();
            std::this_thread::sleep_for(std::chrono::milliseconds(400));
            ExitProcess(0);
        }).detach();
    });

    server.Post("/terminal/start", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        try {
            json body = ParseBody(req);
            TerminalLaunchOptions options;
            options.cwd = body.value("cwd", g_dataDir);
            options.shell = body.value("shell", "auto");
            options.cols = body.value("cols", 120);
            options.rows = body.value("rows", 32);
            std::string error;
            auto session = TerminalManager::Instance().Start(options, error);
            if (!session) {
                JsonReply(res, json{{"ok", false}, {"error", error}}, 400);
                return;
            }
            JsonReply(res, json{{"ok", true}, {"terminal", TerminalInfoJson(session->Info())}});
        } catch (const std::exception& error) {
            JsonReply(res, json{{"ok", false}, {"error", error.what()}}, 400);
        }
    });
    server.Post("/terminal/input", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        try {
            json body = ParseBody(req);
            std::string id = body.value("id", "");
            std::string data = body.value("data", "");
            auto session = TerminalManager::Instance().Find(id);
            if (!session) {
                JsonReply(res, json{{"ok", false}, {"error", UiText("终端不存在。", "Terminal not found.")}}, 404);
                return;
            }
            if (!session->Write(data)) {
                JsonReply(res, json{{"ok", false}, {"error", UiText("终端已退出。", "Terminal has exited.")}}, 409);
                return;
            }
            JsonReply(res, json{{"ok", true}});
        } catch (const std::exception& error) {
            JsonReply(res, json{{"ok", false}, {"error", error.what()}}, 400);
        }
    });
    server.Post("/terminal/resize", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        try {
            json body = ParseBody(req);
            std::string id = body.value("id", "");
            int cols = body.value("cols", 0);
            int rows = body.value("rows", 0);
            auto session = TerminalManager::Instance().Find(id);
            if (!session) {
                JsonReply(res, json{{"ok", false}, {"error", UiText("终端不存在。", "Terminal not found.")}}, 404);
                return;
            }
            if (!session->Resize(cols, rows)) {
                JsonReply(res, json{{"ok", false}, {"error", UiText("调整终端尺寸失败。", "Failed to resize terminal.")}}, 409);
                return;
            }
            JsonReply(res, json{{"ok", true}});
        } catch (const std::exception& error) {
            JsonReply(res, json{{"ok", false}, {"error", error.what()}}, 400);
        }
    });
    server.Post("/terminal/close", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        try {
            json body = ParseBody(req);
            std::string id = body.value("id", "");
            TerminalManager::Instance().Close(id);
            JsonReply(res, json{{"ok", true}});
        } catch (const std::exception& error) {
            JsonReply(res, json{{"ok", false}, {"error", error.what()}}, 400);
        }
    });
    server.Get("/terminal/list", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, false)) return;
        json terminals = json::array();
        for (const auto& terminal : TerminalManager::Instance().List()) {
            terminals.push_back(TerminalInfoJson(terminal));
        }
        JsonReply(res, json{{"ok", true}, {"terminals", terminals}});
    });
    server.Post("/terminal/read", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        try {
            json body = ParseBody(req);
            std::string id = body.value("id", "");
            int timeoutMs = body.value("timeoutMs", 25000);
            if (timeoutMs < 100) timeoutMs = 100;
            if (timeoutMs > 30000) timeoutMs = 30000;
            auto session = TerminalManager::Instance().Find(id);
            if (!session) {
                JsonReply(res, json{{"ok", false}, {"error", UiText("终端不存在。", "Terminal not found.")}}, 404);
                return;
            }
            std::string data;
            bool open = session->Read(data, timeoutMs);
            std::vector<unsigned char> bytes(data.begin(), data.end());
            JsonReply(res, json{
                {"ok", true},
                {"data", Base64Encode(bytes)},
                {"closed", !open},
            });
        } catch (const std::exception& error) {
            JsonReply(res, json{{"ok", false}, {"error", error.what()}}, 400);
        }
    });
    server.Get("/terminal/stream", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, false)) return;
        std::string id = Trim(req.get_param_value("id"));
        auto session = TerminalManager::Instance().Find(id);
        if (!session) {
            JsonReply(res, json{{"ok", false}, {"error", UiText("终端不存在。", "Terminal not found.")}}, 404);
            return;
        }
        if (!session->TryAttach()) {
            JsonReply(res, json{{"ok", false}, {"error", UiText("终端已经有活动的输出连接。", "Terminal already has an active output stream.")}}, 409);
            return;
        }
        res.set_header("Cache-Control", "no-store");
        res.set_header("X-Content-Type-Options", "nosniff");
        res.set_chunked_content_provider(
            "application/octet-stream",
            [session](size_t, httplib::DataSink& sink) {
                if (!sink.is_writable()) return false;
                std::string chunk;
                if (!session->Read(chunk, 100)) return false;
                if (chunk.empty()) return true;
                return sink.write(chunk.data(), chunk.size());
            },
            [session](bool) { session->Detach(); });
    });

    server.Get("/repo/events", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, false, true)) return;
        if (g_shuttingDown.load() || RepoWatcherManager::Instance().IsShuttingDown()) {
            JsonReply(res, json{{"ok", false}, {"error", "Server is shutting down."}}, 503);
            return;
        }
        std::string repoPath = Trim(req.get_param_value("path"));
        try {
            EnsureRepo(repoPath);
        } catch (const std::exception& error) {
            JsonReply(res, json{{"ok", false}, {"error", error.what()}}, 400);
            return;
        }

        std::string watchError;
        auto watcher = RepoWatcherManager::Instance().Acquire(repoPath, watchError);
        if (!watcher) {
            JsonReply(res,
                      json{{"ok", false},
                           {"error", watchError.empty() ? "Failed to watch repository." : watchError}},
                      500);
            return;
        }

        struct SseStreamState {
            std::shared_ptr<RepoWatcher> watcher;
            std::string repoPath;
            uint64_t lastSeq = 0;
            bool sentReady = false;
            std::chrono::steady_clock::time_point lastKeepalive = std::chrono::steady_clock::now();
        };
        auto state = std::make_shared<SseStreamState>();
        state->watcher = std::move(watcher);
        state->repoPath = repoPath;
        state->lastSeq = state->watcher->CurrentSeq();

        res.set_header("Cache-Control", "no-store");
        res.set_header("X-Content-Type-Options", "nosniff");
        res.set_header("X-Accel-Buffering", "no");

        res.set_chunked_content_provider(
            "text/event-stream; charset=utf-8",
            [state](size_t, httplib::DataSink& sink) {
                if (g_shuttingDown.load() || state->watcher->IsStopped() || !sink.is_writable()) {
                    return false;
                }
                if (!state->sentReady) {
                    state->sentReady = true;
                    state->lastKeepalive = std::chrono::steady_clock::now();
                    json readyPayload{
                        {"ok", true},
                        {"path", state->repoPath},
                        {"seq", state->lastSeq},
                    };
                    std::string frame =
                        "id: " + std::to_string(state->lastSeq) + "\n"
                        "event: ready\n"
                        "data: " + JsonDump(readyPayload) + "\n\n";
                    return sink.write(frame.data(), frame.size());
                }

                RepoChangeEvent event;
                if (state->watcher->WaitForEvent(state->lastSeq, event, 250)) {
                    if (g_shuttingDown.load() || state->watcher->IsStopped() || !sink.is_writable()) {
                        return false;
                    }
                    state->lastSeq = event.seq;
                    state->lastKeepalive = std::chrono::steady_clock::now();
                    json payload{
                        {"path", state->repoPath},
                        {"kind", event.kind},
                        {"headChanged", event.headChanged},
                        {"seq", event.seq},
                    };
                    std::string frame =
                        "id: " + std::to_string(event.seq) + "\n"
                        "event: repo-changed\n"
                        "data: " + JsonDump(payload) + "\n\n";
                    return sink.write(frame.data(), frame.size());
                }

                if (g_shuttingDown.load() || state->watcher->IsStopped() || !sink.is_writable()) {
                    return false;
                }

                auto now = std::chrono::steady_clock::now();
                if (now - state->lastKeepalive >= std::chrono::seconds(15)) {
                    state->lastKeepalive = now;
                    static const char kKeepalive[] = ": keepalive\n\n";
                    return sink.write(kKeepalive, sizeof(kKeepalive) - 1);
                }
                return true;
            },
            [state](bool) {
                RepoWatcherManager::Instance().Release(state->watcher);
            });
    });

    server.Get("/api/version", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, false, false)) return;
        JsonReply(res, json{{"version", "0.1.1"}});
    });
    server.Get("/api/background", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, false, false)) return;
        std::string file = Trim(req.get_param_value("file"));
        if (file.empty() || file.find("..") != std::string::npos ||
            file.find('/') != std::string::npos || file.find('\\') != std::string::npos ||
            file.find('\0') != std::string::npos) {
            res.status = 400;
            res.set_content("Invalid file", "text/plain; charset=utf-8");
            return;
        }
        fs::path target = PathFromUtf8(g_dataDir) / L"appearance" / PathFromUtf8(file);
        std::error_code ec;
        if (!fs::exists(target, ec) || !fs::is_regular_file(target, ec)) {
            res.status = 404;
            res.set_content("Not Found", "text/plain; charset=utf-8");
            return;
        }
        std::string ext = ToLower(PathToUtf8(target.extension()));
        if (!IsAllowedBackgroundExt(ext)) {
            res.status = 403;
            res.set_content("Forbidden", "text/plain; charset=utf-8");
            return;
        }
        std::error_code sizeEc;
        size_t fileSize = static_cast<size_t>(fs::file_size(target, sizeEc));
        if (sizeEc) {
            res.status = 404;
            res.set_content("Not Found", "text/plain; charset=utf-8");
            return;
        }
        const std::string mime = MimeType(target);
        res.set_header("Cache-Control", "no-store");
        res.set_header("Accept-Ranges", "bytes");

        if (fileSize == 0) {
            res.set_content("", mime);
            return;
        }

        auto provider = [target](size_t offset, size_t length,
                                 httplib::DataSink& sink) {
            std::ifstream stream(target, std::ios::binary);
            if (!stream) return false;
            stream.seekg(static_cast<std::streamoff>(offset));
            if (!stream) return false;
            const size_t kChunk = 64 * 1024;
            std::string buffer(kChunk, '\0');
            size_t remaining = length;
            while (remaining > 0) {
                size_t want = remaining < kChunk ? remaining : kChunk;
                stream.read(buffer.data(), static_cast<std::streamsize>(want));
                std::streamsize got = stream.gcount();
                if (got <= 0) return false;
                if (!sink.write(buffer.data(), static_cast<size_t>(got))) return false;
                remaining -= static_cast<size_t>(got);
            }
            return true;
        };

        // httplib applies the Range header itself and calls the provider with the
        // requested offsets, so return the full logical content here.
        res.set_content_provider(fileSize, mime, provider);
    });
    server.Get("/.*", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, false, false)) return;
        ServeStaticFile(root, req, res, authToken);
    });

    for (int candidate = preferredPort; candidate < preferredPort + 30; ++candidate) {
        if (server.bind_to_port("127.0.0.1", candidate)) {
            port = candidate;
            break;
        }
    }
    if (port == 0) {
        Log("no free port for web app");
        if (mutex) CloseHandle(mutex);
        return 3;
    }

    try {
        WriteFileUtf8(runtimePath, json{{"port", port}, {"pid", GetCurrentProcessId()}}.dump());
    } catch (...) {
    }

    std::thread serverThread([&]() { server.listen_after_bind(); });
    server.wait_until_ready();

    DWORD chromePid = 0;
    HANDLE chromeProcess = nullptr;
    if (openBrowser) {
        LaunchBrowser(port, chromePid, chromeProcess);
    }
    Log("web app listening on http://127.0.0.1:" + std::to_string(port));

    std::thread monitor([&]() {
        while (!stopRequested->load()) {
            std::this_thread::sleep_for(std::chrono::seconds(5));
            long long last = lastHeartbeat->load();
            if (last > 0 && NowMs() - last > 90000) {
                g_shuttingDown.store(true);
                RepoWatcherManager::Instance().Shutdown();
                TerminalManager::Instance().CloseAll();
                CloseAppWindows();
                ExitProcess(0);
            }
        }
    });

    serverThread.join();
    g_shuttingDown.store(true);
    stopRequested->store(true);
    RepoWatcherManager::Instance().Shutdown();
    if (monitor.joinable()) monitor.join();

    if (chromeProcess) {
        TerminateProcess(chromeProcess, 0);
        WaitForSingleObject(chromeProcess, 3000);
        CloseHandle(chromeProcess);
    }
    TerminalManager::Instance().CloseAll();
    CloseAppWindows();
    std::error_code ec;
    fs::remove(runtimePath, ec);
    if (mutex) {
        ReleaseMutex(mutex);
        CloseHandle(mutex);
    }
    Log("web app stopped");
    return 0;
}

}  // namespace

}  // namespace gs

int main(int argc, char** argv) {
    using namespace gs;

    bool serve = false;
    bool openBrowser = false;
    bool selfTest = false;
    int webPort = 17893;
    std::string webRoot;

    std::vector<std::string> args;
    int wargc = 0;
    if (LPWSTR* wargv = CommandLineToArgvW(GetCommandLineW(), &wargc)) {
        args.reserve(static_cast<size_t>(wargc));
        for (int i = 0; i < wargc; ++i) {
            args.push_back(WideToUtf8(wargv[i]));
        }
        LocalFree(wargv);
    } else {
        args.reserve(static_cast<size_t>(argc));
        for (int i = 0; i < argc; ++i) {
            args.emplace_back(argv[i]);
        }
    }

    for (size_t i = 1; i < args.size(); ++i) {
        const std::string& arg = args[i];
        if (arg == "--config" && i + 1 < args.size()) {
            g_configPath = args[++i];
        } else if (arg == "--serve") {
            serve = true;
        } else if (arg == "--open") {
            openBrowser = true;
        } else if (arg == "--no-open") {
            openBrowser = false;
        } else if (arg == "--selftest") {
            selfTest = true;
        } else if (arg == "--web-root" && i + 1 < args.size()) {
            webRoot = args[++i];
        } else if (arg == "--port" && i + 1 < args.size()) {
            try {
                webPort = std::stoi(args[++i]);
            } catch (...) {
            }
        } else if (arg == "--version") {
            std::cout << "0.1.1\n";
            return 0;
        }
    }

    if (g_configPath.empty()) g_configPath = GetEnvUtf8("GIT_SWITCHER_V2_CONFIG");
    if (g_configPath.empty()) g_configPath = Config::DefaultConfigPath();
    g_dataDir = PathToUtf8(PathFromUtf8(g_configPath).parent_path());
    EnsureDirectory(PathFromUtf8(g_dataDir));
    EnsureDirectory(PathFromUtf8(g_dataDir) / L"logs");

    bool existed = fs::exists(PathFromUtf8(g_configPath));
    g_config = Config::Load(g_configPath);
    if (!existed) g_config.Save(g_configPath);
    Log("core started, config=" + g_configPath);

    if (selfTest) return SelfTest();

    if (serve) {
        if (webRoot.empty()) {
            wchar_t modulePath[MAX_PATH] = {};
            DWORD length = GetModuleFileNameW(nullptr, modulePath, MAX_PATH);
            fs::path exeDir = length > 0 ? fs::path(modulePath).parent_path() : fs::current_path();
            std::vector<fs::path> candidates{
                exeDir / L"web",
                exeDir / L".." / L"web",
                exeDir / L".." / L".." / L"app" / L"out" / L"renderer",
                fs::current_path() / L"app" / L"out" / L"renderer",
            };
            for (const auto& candidate : candidates) {
                if (fs::exists(candidate / L"index.html")) {
                    webRoot = PathToUtf8(candidate);
                    break;
                }
            }
            if (webRoot.empty()) webRoot = PathToUtf8(candidates.front());
        }
        return RunWebMode(webRoot, webPort, openBrowser);
    }

    std::ios::sync_with_stdio(false);
    std::string line;
    while (std::getline(std::cin, line)) {
        if (Trim(line).empty()) continue;
        json id = nullptr;
        try {
            json request = json::parse(line);
            if (!request.is_object()) {
                throw std::runtime_error(UiText("请求必须是 JSON 对象。", "Request must be a JSON object."));
            }
            if (request.contains("id")) id = request["id"];
            std::string method = request.value("method", "");
            if (method.empty()) throw std::runtime_error(UiText("缺少 method。", "Missing method."));
            json params = request.value("params", json::object());
            json result = Dispatch(method, params);
            WriteResponse(json{{"id", id}, {"ok", true}, {"result", result}});
        } catch (const std::exception& error) {
            WriteResponse(json{
                {"id", id},
                {"ok", false},
                {"error", json{{"code", "error"}, {"message", error.what()}}},
            });
        }
    }
    return 0;
}
