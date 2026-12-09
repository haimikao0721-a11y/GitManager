#include "git.hpp"
#include "platform.hpp"

#include <tlhelp32.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <memory>
#include <mutex>
#include <shared_mutex>
#include <stdexcept>
#include <thread>
#include <unordered_map>
#include <unordered_set>

namespace gs {

namespace {

std::mutex g_repoLocksMutex;
std::unordered_map<std::string, std::shared_ptr<std::shared_mutex>> g_repoLocks;

std::string RepoLockKey(const std::string& path) {
    std::string key = ToLower(Trim(path));
    std::replace(key.begin(), key.end(), '/', '\\');
    while (key.size() > 1 && key.back() == '\\') key.pop_back();
    return key;
}

std::shared_ptr<std::shared_mutex> RepoLock(const std::string& path) {
    std::lock_guard<std::mutex> guard(g_repoLocksMutex);
    const std::string key = RepoLockKey(path);
    std::shared_ptr<std::shared_mutex>& lock = g_repoLocks[key];
    if (!lock) lock = std::make_shared<std::shared_mutex>();
    return lock;
}

std::string StripGitSuffix(std::string repo) {
    if (EndsWith(ToLower(repo), ".git")) repo = repo.substr(0, repo.size() - 4);
    return repo;
}

void SplitOwnerRepo(const std::string& path, std::string& owner, std::string& repo) {
    std::string value = Trim(path);
    while (!value.empty() && (value.front() == '/' || value.front() == '\\')) value.erase(value.begin());
    if (StartsWith(value, "~/")) value = value.substr(2);
    size_t slash = value.find('/');
    if (slash == std::string::npos) {
        repo = StripGitSuffix(value);
        return;
    }
    owner = value.substr(0, slash);
    repo = StripGitSuffix(value.substr(slash + 1));
}

std::string FirstLine(const std::string& text) {
    auto lines = SplitLines(text);
    return lines.empty() ? std::string{} : lines.front();
}

int NextLaneColor(const std::vector<std::string>& targets,
                  const std::vector<int>& colors,
                  int colorCount,
                  int seed,
                  bool reserveZero = false) {
    for (int pass = 0; pass < 2; ++pass) {
        for (int i = 0; i < colorCount; ++i) {
            int candidate = (seed + i) % colorCount;
            if (pass == 0 && reserveZero && candidate == 0) continue;
            bool used = false;
            for (size_t j = 0; j < targets.size(); ++j) {
                if (!targets[j].empty() && colors[j] == candidate) {
                    used = true;
                    break;
                }
            }
            if (!used) return candidate;
        }
    }
    int fallback = seed % colorCount;
    if (reserveZero && fallback == 0 && colorCount > 1) return 1;
    return fallback;
}

struct LaneRef {
    int lane = 0;
    int color = 0;
};

struct HistoryRow {
    std::string hash;
    std::vector<std::string> parents;
    std::string date;
    std::string author;
    std::string decorations;
    std::string subject;
    int lane = -1;
    int color = 0;
    bool fromTop = false;
    bool toBottom = false;
    std::vector<LaneRef> through;
    std::vector<LaneRef> incoming;
    std::vector<LaneRef> outgoing;
    int maxLane = 0;
};

json LaneRefsJson(const std::vector<LaneRef>& refs) {
    json out = json::array();
    for (const auto& ref : refs) out.push_back(json{{"lane", ref.lane}, {"color", ref.color}});
    return out;
}

json HistoryRowJson(const HistoryRow& row) {
    json parents = json::array();
    for (const auto& parent : row.parents) parents.push_back(parent);
    return json{
        {"hash", row.hash},
        {"parents", parents},
        {"date", row.date},
        {"author", row.author},
        {"decorations", row.decorations},
        {"subject", row.subject},
        {"lane", row.lane},
        {"color", row.color},
        {"nodeFromTop", row.fromTop},
        {"nodeToBottom", row.toBottom},
        {"through", LaneRefsJson(row.through)},
        {"incoming", LaneRefsJson(row.incoming)},
        {"outgoing", LaneRefsJson(row.outgoing)},
        {"maxLane", row.maxLane},
    };
}

std::pair<std::string, std::string> CurrentBranchAndUpstream(const std::string& path) {
    bool detached = false;
    std::string current = ReadHeadBranch(path, &detached);
    if (detached) current.clear();
    std::string upstream;
    if (!current.empty()) {
        auto up = RunGitRead(path, {"rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"}, 15000);
        if (up.ok) upstream = Trim(up.output);
    }
    return {current, upstream};
}

std::string StatusLabel(const std::string& xy) {
    if (xy == "??") return UiText("未跟踪", "Untracked");
    static const std::vector<std::string> conflicts = {"DD", "AU", "UD", "UA", "DU", "AA", "UU"};
    for (const auto& code : conflicts) {
        if (xy == code) return UiText("冲突", "Conflict");
    }
    std::string label;
    char x = xy.size() > 0 ? xy[0] : ' ';
    char y = xy.size() > 1 ? xy[1] : ' ';
    auto indexLabel = [](char c) -> std::string {
        switch (c) {
            case 'A': return UiText("新增", "Added");
            case 'M': return UiText("修改", "Modified");
            case 'D': return UiText("删除", "Deleted");
            case 'R': return UiText("重命名", "Renamed");
            case 'C': return UiText("复制", "Copied");
            default: return {};
        }
    };
    if (x != ' ' && x != '?') label += indexLabel(x) + UiText("（已暂存）", " (Staged)");
    if (y != ' ' && y != '?') {
        if (!label.empty()) label += " + ";
        label += indexLabel(y) + UiText("（未暂存）", " (Unstaged)");
    }
    return label.empty() ? xy : label;
}

}  // namespace

RemoteInfo ParseRemoteUrl(const std::string& url) {
    RemoteInfo info;
    info.raw = Trim(url);
    if (info.raw.empty()) return info;

    std::string value = info.raw;
    std::smatch match;
    static const std::regex httpsPattern(
        R"(^(https?)://(?:([^@/]+)@)?([^/:]+)(?::\d+)?/([^/]+)/(.+?)/?$)",
        std::regex::icase);
    static const std::regex sshUrlPattern(
        R"(^ssh://(?:([^@/]+)@)?([^/:]+)(?::\d+)?/(.+)$)",
        std::regex::icase);
    static const std::regex scpPattern(R"(^([^@]+)@([^:]+):(.+)$)");

    if (std::regex_match(value, match, httpsPattern)) {
        info.protocol = ToLower(match[1].str());
        info.user = match[2].matched ? match[2].str() : "";
        info.host = match[3].str();
        info.owner = match[4].str();
        info.repo = StripGitSuffix(match[5].str());
    } else if (std::regex_match(value, match, sshUrlPattern)) {
        info.protocol = "ssh";
        info.user = match[1].matched ? match[1].str() : "";
        info.host = match[2].str();
        SplitOwnerRepo(match[3].str(), info.owner, info.repo);
    } else if (std::regex_match(value, match, scpPattern)) {
        info.protocol = "ssh";
        info.user = match[1].str();
        info.host = match[2].str();
        SplitOwnerRepo(match[3].str(), info.owner, info.repo);
    }

    std::string hostLower = ToLower(info.host);
    info.isGitHub = hostLower == "github.com" ||
                    (hostLower.size() > 11 && hostLower.substr(hostLower.size() - 11) == ".github.com");
    return info;
}

std::string BuildRemoteUrl(const Account& account, const std::string& protocol,
                           const std::string& owner, const std::string& repoName) {
    if (owner.empty() || repoName.empty()) return {};
    std::string repo = StripGitSuffix(Trim(repoName));
    if (protocol == "ssh") {
        std::string host = account.sshHost.empty() ? "github.com" : account.sshHost;
        return "git@" + host + ":" + owner + "/" + repo + ".git";
    }
    if (!account.httpsUser.empty()) {
        return "https://" + account.httpsUser + "@github.com/" + owner + "/" + repo + ".git";
    }
    return "https://github.com/" + owner + "/" + repo + ".git";
}

const Account* FindAccountForRemote(const Config& config, const RemoteInfo& remote) {
    if (remote.protocol.empty()) return nullptr;
    for (const auto& account : config.accounts) {
        if (remote.protocol == "ssh" && !account.sshHost.empty() &&
            IEquals(remote.host, account.sshHost)) {
            return &account;
        }
    }
    for (const auto& account : config.accounts) {
        if (remote.protocol == "https" && !remote.user.empty() &&
            !account.httpsUser.empty() && IEquals(remote.user, account.httpsUser)) {
            return &account;
        }
    }
    for (const auto& account : config.accounts) {
        if (remote.owner.empty()) continue;
        if ((!account.httpsUser.empty() && IEquals(remote.owner, account.httpsUser)) ||
            (!account.defaultOwner.empty() && IEquals(remote.owner, account.defaultOwner)) ||
            (!account.githubUser.empty() && IEquals(remote.owner, account.githubUser))) {
            return &account;
        }
    }
    return nullptr;
}

std::vector<std::string> SplitLines(const std::string& text) {
    std::vector<std::string> lines;
    size_t start = 0;
    const size_t n = text.size();
    while (start < n) {
        size_t end = text.find('\n', start);
        if (end == std::string::npos) end = n;
        size_t len = end - start;
        while (len > 0 && text[start + len - 1] == '\r') --len;
        if (len > 0) lines.emplace_back(text, start, len);
        start = end + 1;
    }
    return lines;
}

fs::path GitDirForRepo(const std::string& repoPath) {
    fs::path repo = PathFromUtf8(repoPath);
    fs::path dotGit = repo / L".git";
    std::error_code ec;
    if (fs::is_directory(dotGit, ec)) return dotGit;
    if (fs::is_regular_file(dotGit, ec)) {
        std::string text = ReadFileUtf8(dotGit);
        size_t pos = text.find("gitdir:");
        if (pos != std::string::npos) {
            fs::path gitDir = PathFromUtf8(Trim(text.substr(pos + 7)));
            if (gitDir.is_relative()) gitDir = repo / gitDir;
            return gitDir;
        }
    }
    return {};
}

bool IsLinkedWorktree(const std::string& path) {
    std::error_code ec;
    fs::path dotGit = PathFromUtf8(path) / L".git";
    return fs::is_regular_file(dotGit, ec);
}

namespace {

bool IsLockFileHeld(const fs::path& lock) {
    HANDLE handle = CreateFileW(lock.c_str(), GENERIC_READ, 0, nullptr, OPEN_EXISTING,
                                FILE_ATTRIBUTE_NORMAL, nullptr);
    if (handle == INVALID_HANDLE_VALUE) {
        DWORD error = GetLastError();
        return error == ERROR_SHARING_VIOLATION || error == ERROR_LOCK_VIOLATION;
    }
    CloseHandle(handle);
    return false;
}

int CountGitProcesses() {
    HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot == INVALID_HANDLE_VALUE) return 0;
    PROCESSENTRY32W entry{};
    entry.dwSize = sizeof(entry);
    int count = 0;
    if (Process32FirstW(snapshot, &entry)) {
        do {
            if (_wcsicmp(entry.szExeFile, L"git.exe") == 0) ++count;
        } while (Process32NextW(snapshot, &entry));
    }
    CloseHandle(snapshot);
    return count;
}

bool IsGitDirWritable(const fs::path& gitDir, DWORD* error = nullptr) {
    fs::path probe = gitDir /
                     (L"git-manager-write-test-" + std::to_wstring(GetCurrentProcessId()) +
                      L"-" + std::to_wstring(GetTickCount64()));
    HANDLE handle = CreateFileW(probe.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS,
                                FILE_ATTRIBUTE_TEMPORARY, nullptr);
    if (handle == INVALID_HANDLE_VALUE) {
        if (error) *error = GetLastError();
        return false;
    }
    CloseHandle(handle);
    std::error_code ec;
    fs::remove(probe, ec);
    if (error) *error = 0;
    return true;
}

GitResult RunGitOnce(const std::string& repoPath, const std::vector<std::string>& args,
                     bool allowPrompt, int timeoutMs) {
    std::vector<std::wstring> wide;
    if (!repoPath.empty()) {
        wide.push_back(L"-C");
        wide.push_back(Utf8ToWide(repoPath));
    }
    wide.push_back(L"-c");
    wide.push_back(L"core.quotepath=false");
    wide.push_back(L"-c");
    wide.push_back(L"i18n.logOutputEncoding=UTF-8");
    for (const auto& arg : args) wide.push_back(Utf8ToWide(arg));

    std::vector<std::pair<std::wstring, std::wstring>> env{
        {L"GIT_TERMINAL_PROMPT", L"0"},
        {L"GIT_EDITOR", L"true"},
        {L"GIT_SEQUENCE_EDITOR", L"true"},
        {L"GCM_INTERACTIVE", allowPrompt ? L"auto" : L"Never"},
        // Read-only commands such as `git status` must not take index.lock.
        {L"GIT_OPTIONAL_LOCKS", L"0"},
        {L"LANG", L"C"},
        {L"LC_ALL", L"C"},
    };
    ProcessResult process = RunProcess(L"git.exe", wide, L"", env, timeoutMs);
    GitResult result;
    result.exitCode = process.exitCode;
    result.timedOut = process.timedOut;
    result.truncated = process.truncated;
    result.output = process.output;
    result.ok = process.launched && !process.timedOut && process.exitCode == 0;
    return result;
}

}  // namespace

bool IsIndexLockError(const std::string& output) {
    std::string lower = ToLower(output);
    if (lower.find("index.lock") == std::string::npos) return false;
    return lower.find("permission denied") != std::string::npos ||
           lower.find("file exists") != std::string::npos ||
           lower.find("unable to create") != std::string::npos ||
           lower.find("another git process") != std::string::npos;
}

json RepoLockStatusJson(const std::string& path) {
    json result{
        {"exists", false},
        {"path", ""},
        {"ageMs", 0},
        {"held", false},
        {"stale", false},
        {"activeGit", CountGitProcesses()},
        {"writable", false},
        {"writeError", 0},
        {"error", ""},
    };
    fs::path gitDir = GitDirForRepo(path);
    if (gitDir.empty()) {
        result["error"] = UiText("找不到 .git 目录", ".git directory not found");
        return result;
    }
    fs::path lock = gitDir / L"index.lock";
    result["path"] = PathToUtf8(lock);
    DWORD writeError = 0;
    result["writable"] = IsGitDirWritable(gitDir, &writeError);
    result["writeError"] = writeError;
    std::error_code ec;
    if (fs::exists(lock, ec)) {
        result["exists"] = true;
        result["held"] = IsLockFileHeld(lock);
        auto written = fs::last_write_time(lock, ec);
        if (!ec) {
            auto age = std::chrono::duration_cast<std::chrono::milliseconds>(
                           fs::file_time_type::clock::now() - written)
                           .count();
            if (age < 0) age = 0;
            result["ageMs"] = age;
            result["stale"] = age > 60000;
        }
    }
    return result;
}

json ClearRepoLockJson(const std::string& path, bool force) {
    fs::path gitDir = GitDirForRepo(path);
    if (gitDir.empty()) throw std::runtime_error(UiText("找不到 .git 目录。", ".git directory not found."));
    fs::path lock = gitDir / L"index.lock";
    std::error_code ec;
    if (!fs::exists(lock, ec)) {
        return json{{"cleared", false}, {"message", UiText("index.lock 不存在", "index.lock does not exist")}};
    }
    if (IsLockFileHeld(lock)) {
        throw std::runtime_error(UiText(
            "index.lock 正被另一个 Git 进程持有，不能强制删除。请等待该操作结束后重试。",
            "index.lock is currently held by another Git process and cannot be force-removed. Wait for it to finish and retry."));
    }
    fs::path backup = lock;
    backup += L".stale-" + std::to_wstring(GetTickCount64());
    fs::rename(lock, backup, ec);
    if (ec) {
        ec.clear();
        fs::remove(lock, ec);
        backup.clear();
    }
    if (ec) {
        throw std::runtime_error(UiText(
            "清理 index.lock 失败，请检查 .git 目录权限。",
            "Failed to clear index.lock. Check permissions on the .git directory."));
    }
    (void)force;
    return json{{"cleared", true}, {"backup", PathToUtf8(backup)}};
}

std::string ReadHeadBranch(const std::string& path, bool* detached) {
    if (detached) *detached = false;
    fs::path gitDir = GitDirForRepo(path);
    if (!gitDir.empty()) {
        std::string head = Trim(ReadFileUtf8(gitDir / L"HEAD"));
        constexpr const char* kPrefix = "ref: refs/heads/";
        if (StartsWith(head, kPrefix)) {
            return head.substr(16);
        }
        if (!head.empty() && head.rfind("ref: ", 0) != 0) {
            if (detached) *detached = true;
            return head.size() > 7 ? head.substr(0, 7) : head;
        }
    }
    std::string branch = Trim(RunGitRead(path, {"branch", "--show-current"}, 15000).output);
    if (branch.empty()) {
        auto rev = RunGitRead(path, {"rev-parse", "--short", "HEAD"}, 15000);
        if (rev.ok) {
            if (detached) *detached = true;
            return Trim(rev.output);
        }
    }
    return branch;
}

GitResult RunGit(const std::string& repoPath, const std::vector<std::string>& args,
                 bool allowPrompt, int timeoutMs) {
    std::unique_lock<std::shared_mutex> guard;
    if (!repoPath.empty()) {
        guard = std::unique_lock<std::shared_mutex>(*RepoLock(repoPath));
    }

    // A repository has one index.lock. Other Git clients (Cursor, PyCharm, a
    // running `git status`) can hold it for a moment, so wait/retry instead of
    // failing the user's checkout/stage immediately.
    constexpr int kMaxRetries = 9;
    static const DWORD kDelaysMs[kMaxRetries] = {150, 300, 500, 800, 1200,
                                                 1600, 2000, 2500, 3000};
    for (int attempt = 0;; ++attempt) {
        GitResult result = RunGitOnce(repoPath, args, allowPrompt, timeoutMs);
        if (result.ok || attempt >= kMaxRetries || !IsIndexLockError(result.output)) {
            return result;
        }
        if (guard.owns_lock()) guard.unlock();
        // Poll: another client may be mid-write. The UI offers an explicit
        // "clear lock and retry" action if this wait is not enough.
        Sleep(kDelaysMs[attempt]);
        if (guard.owns_lock() == false && !repoPath.empty()) guard.lock();
    }
}

GitResult RunGitRead(const std::string& repoPath, const std::vector<std::string>& args,
                     int timeoutMs) {
    std::shared_lock<std::shared_mutex> guard;
    if (!repoPath.empty()) {
        guard = std::shared_lock<std::shared_mutex>(*RepoLock(repoPath));
    }
    std::vector<std::string> fullArgs;
    if (args.empty() || args.front() != "--no-optional-locks") {
        fullArgs.reserve(args.size() + 1);
        fullArgs.push_back("--no-optional-locks");
        fullArgs.insert(fullArgs.end(), args.begin(), args.end());
    } else {
        fullArgs = args;
    }
    return RunGitOnce(repoPath, fullArgs, false, timeoutMs);
}

GitResult RunGitGlobal(const std::vector<std::string>& args, int timeoutMs) {
    return RunGit("", args, false, timeoutMs);
}

json CheckGitVersion(bool refresh) {
    static std::mutex cacheMutex;
    static json cached;
    if (!refresh) {
        std::lock_guard<std::mutex> lock(cacheMutex);
        if (!cached.is_null()) return cached;
    }
    RefreshProcessPathFromRegistry();
    json probed = ProbeCommandTool(
        L"git.exe",
        {L"version"},
        {
            L"%ProgramFiles%\\Git\\cmd\\git.exe",
            L"%LocalAppData%\\Programs\\Git\\cmd\\git.exe",
            L"%ProgramFiles(x86)%\\Git\\cmd\\git.exe",
        },
        6000);
    json result{
        {"installed", probed.value("installed", false)},
        {"version", probed.value("version", "")},
        {"path", probed.value("path", "")},
    };
    if (result.value("installed", false)) {
        std::lock_guard<std::mutex> lock(cacheMutex);
        cached = result;
    } else if (refresh) {
        std::lock_guard<std::mutex> lock(cacheMutex);
        cached = json();
    }
    return result;
}

json GitGlobalEnvStatus() {
    json state{
        {"userName", ""},
        {"userEmail", ""},
        {"credentialHelper", ""},
        {"defaultBranch", ""},
    };
    auto cfg = RunGitGlobal(
        {"config", "--global", "--get-regexp",
         "^(user\\.(name|email)|credential\\.helper|init\\.defaultbranch)$"},
        10000);
    if (!cfg.ok && cfg.output.empty()) return state;
    for (const auto& line : SplitLines(cfg.output)) {
        size_t sp = line.find(' ');
        std::string key = ToLower(Trim(sp == std::string::npos ? line : line.substr(0, sp)));
        std::string val = sp == std::string::npos ? std::string{} : Trim(line.substr(sp + 1));
        if (key == "user.name") state["userName"] = val;
        else if (key == "user.email") state["userEmail"] = val;
        else if (key == "credential.helper") state["credentialHelper"] = val;
        else if (key == "init.defaultbranch") state["defaultBranch"] = val;
    }
    return state;
}

namespace {

std::string ValidateGitConfigValue(const std::string& raw, const char* fieldName) {
    std::string cleaned = Trim(raw);
    for (unsigned char ch : cleaned) {
        if (ch < 0x20 || ch == '\r' || ch == '\n') {
            throw std::runtime_error(UiText(
                std::string(fieldName) + " 包含非法控制字符。",
                std::string(fieldName) + " contains invalid control characters."));
        }
    }
    if (!cleaned.empty() && cleaned.front() == '-') {
        throw std::runtime_error(UiText(
            std::string(fieldName) + " 不能以 '-' 开头。",
            std::string(fieldName) + " cannot start with '-'."));
    }
    if (cleaned.size() > 256) cleaned.resize(256);
    return cleaned;
}

}  // namespace

json EnvSetupGit(const json& params) {
    auto git = CheckGitVersion(false);
    if (!git.value("installed", false)) {
        throw std::runtime_error(UiText("本机尚未安装 Git，请先执行一键安装 Git。",
                                        "Git is not installed. Please install Git first."));
    }
    std::string userName = ValidateGitConfigValue(
        params.value("userName", std::string{}), "user.name");
    std::string userEmail = ValidateGitConfigValue(
        params.value("userEmail", std::string{}), "user.email");
    std::string credentialHelper = ValidateGitConfigValue(
        params.value("credentialHelper", std::string{}), "credential.helper");
    std::string defaultBranch = ValidateGitConfigValue(
        params.value("defaultBranch", std::string{}), "init.defaultBranch");
    bool applyRecommended = params.value("applyRecommended", false);

    json current = GitGlobalEnvStatus();
    if (applyRecommended) {
        if (credentialHelper.empty() && current.value("credentialHelper", "").empty()) {
            credentialHelper = "manager";
        }
        if (defaultBranch.empty() && current.value("defaultBranch", "").empty()) {
            defaultBranch = "main";
        }
    }

    auto setGlobal = [](const std::string& key, const std::string& val) {
        if (val.empty()) return;
        auto res = RunGitGlobal({"config", "--global", key, val}, 15000);
        if (!res.ok) {
            throw std::runtime_error(UiText("写入全局 Git 配置失败：" + key + " — " + res.Text(),
                                            "Failed to write global Git config " + key + ": " + res.Text()));
        }
    };

    setGlobal("user.name", userName);
    setGlobal("user.email", userEmail);
    setGlobal("credential.helper", credentialHelper);
    setGlobal("init.defaultBranch", defaultBranch);

    return json{
        {"ok", true},
        {"gitGlobal", GitGlobalEnvStatus()},
    };
}

json RepoInfoJson(const std::string& path, const Config& config, bool includeStatus) {
    json info{
        {"path", path},
        {"name", PathToUtf8(PathFromUtf8(path).filename())},
        {"branch", ""},
        {"detached", false},
        {"remoteName", ""},
        {"url", ""},
        {"protocol", ""},
        {"host", ""},
        {"owner", ""},
        {"repo", ""},
        {"isGitHub", false},
        {"accountId", ""},
        {"accountName", ""},
        {"lastCommitHash", ""},
        {"lastCommitDate", ""},
        {"lastCommitSubject", ""},
        {"dirty", false},
        {"ahead", 0},
        {"behind", 0},
        {"isWorktree", IsLinkedWorktree(path)},
        {"quickMode", "safe"},
        {"branchPrefix", ""},
        {"worktreeRoot", ""},
    };

    // Single git config invocation to retrieve all remotes, user.name, user.email,
    // and check for any url.*.insteadOf rewrite rules.
    std::vector<std::string> remoteOrder;
    std::unordered_map<std::string, std::string> remoteUrls;
    std::string userName;
    std::string userEmail;
    bool hasInsteadOf = false;

    auto cfg = RunGitRead(
        path,
        {"config", "--get-regexp", "^(remote\\..+\\.url|user\\.(name|email)|url\\..+\\.insteadof)$"},
        15000);
    if (cfg.ok || !cfg.output.empty()) {
        for (const auto& line : SplitLines(cfg.output)) {
            size_t sp = line.find(' ');
            std::string key = sp == std::string::npos ? line : line.substr(0, sp);
            std::string val = sp == std::string::npos ? std::string{} : Trim(line.substr(sp + 1));
            std::string keyLower = ToLower(key);
            if (keyLower == "user.name") {
                userName = val;
            } else if (keyLower == "user.email") {
                userEmail = val;
            } else if (StartsWith(keyLower, "url.") && EndsWith(keyLower, ".insteadof")) {
                hasInsteadOf = true;
            } else if (StartsWith(keyLower, "remote.") && EndsWith(keyLower, ".url") &&
                       key.size() > 11) {
                std::string rName = key.substr(7, key.size() - 11);
                if (!remoteUrls.count(rName)) remoteOrder.push_back(rName);
                remoteUrls[rName] = val;
            }
        }
    }

    std::string remoteName;
    for (const auto& name : remoteOrder) {
        if (name == "origin") {
            remoteName = name;
            break;
        }
    }
    if (remoteName.empty() && !remoteOrder.empty()) remoteName = remoteOrder.front();
    info["remoteName"] = remoteName;
    const Account* matchedAccount = nullptr;
    auto boundIt = config.repoAccountBindings.find(NormalizeRepoKey(path));
    if (boundIt != config.repoAccountBindings.end()) {
        matchedAccount = config.FindAccount(boundIt->second);
    }

    if (!remoteName.empty()) {
        std::string remoteUrl = remoteUrls[remoteName];
        if (hasInsteadOf) {
            auto rewritten = RunGitRead(path, {"remote", "get-url", remoteName}, 15000);
            if (rewritten.ok) remoteUrl = Trim(rewritten.output);
        }
        if (!remoteUrl.empty()) {
            info["url"] = remoteUrl;
            RemoteInfo remote = ParseRemoteUrl(remoteUrl);
            info["protocol"] = remote.protocol;
            info["host"] = remote.host;
            info["owner"] = remote.owner;
            info["repo"] = remote.repo;
            info["isGitHub"] = remote.isGitHub;
            if (!matchedAccount) {
                matchedAccount = FindAccountForRemote(config, remote);
            }
        }
    }

    if (matchedAccount) {
        info["accountId"] = matchedAccount->id;
        info["accountName"] = matchedAccount->name;
        info["quickMode"] = matchedAccount->quickMode == "fast" ? "fast" : "safe";
        info["branchPrefix"] = matchedAccount->branchPrefix;
        info["worktreeRoot"] = matchedAccount->worktreeRoot;
    }

    info["userName"] = userName;
    info["userEmail"] = userEmail;
    info["identityMismatch"] =
        matchedAccount && !Trim(matchedAccount->email).empty() && !userEmail.empty() &&
        !IEquals(userEmail, Trim(matchedAccount->email));

    bool detached = false;
    std::string branch = ReadHeadBranch(path, &detached);
    info["detached"] = detached;
    info["branch"] = branch;

    auto last = RunGitRead(path, {"log", "-1", "--date=short", "--format=%h%x1f%ad%x1f%s"}, 15000);
    if (last.ok) {
        auto parts = Split(last.output, '\x1f', 3);
        if (parts.size() >= 3) {
            std::string shortHash = Trim(parts[0]);
            info["lastCommitHash"] = shortHash;
            info["lastCommitDate"] = Trim(parts[1]);
            info["lastCommitSubject"] = Trim(parts[2]);
            if (detached && !shortHash.empty()) info["branch"] = shortHash;
        }
    }

    if (includeStatus) {
        json status = RepoStatusJson(path);
        info["dirty"] = !status["files"].empty();
        info["ahead"] = status.value("ahead", 0);
        info["behind"] = status.value("behind", 0);
        info["hasConflicts"] = status.value("hasConflicts", false);
    }
    return info;
}

json ScanRepos(const Config& config, const std::vector<std::string>& roots) {
    static const std::vector<std::string> skip = {
        "node_modules", ".venv", "venv", "env", ".env", "dist", "build", "out",
        "target", "bin", "obj", "vendor", "__pycache__", ".next", ".nuxt", ".cache",
        ".idea", ".vs", ".gradle", ".m2", "packages", "appdata", "windows",
        "$recycle.bin", "system volume information", ".git", "backups", "logs",
        ".pnpm-store", "pnpm-store", ".yarn", ".npm", ".cargo", ".rustup", ".nuget",
        ".vscode-server", ".local", ".dotnet"};

    std::vector<std::string> scanRoots = roots;
    if (scanRoots.empty()) scanRoots = config.scanRoots;

    std::vector<std::string> repoPaths;
    std::unordered_map<std::string, bool> seen;
    for (const auto& root : scanRoots) {
        if (root.empty()) continue;
        fs::path rootPath = PathFromUtf8(root);
        std::error_code ec;
        if (!fs::exists(rootPath, ec) || !fs::is_directory(rootPath, ec)) continue;

        struct Item {
            fs::path path;
            int depth;
        };
        std::vector<Item> queue{{rootPath, 0}};
        size_t index = 0;
        while (index < queue.size()) {
            Item item = queue[index++];
            std::error_code gitEc;
            fs::path gitPath = item.path / L".git";
            if (fs::exists(gitPath, gitEc)) {
                std::string normalized = ToLower(PathToUtf8(item.path));
                if (!seen[normalized]) {
                    seen[normalized] = true;
                    repoPaths.push_back(PathToUtf8(item.path));
                }
                // Stop descending once inside a Git repository worktree.
                continue;
            }
            if (item.depth >= 8) continue;

            std::error_code dirEc;
            fs::directory_iterator it(item.path, fs::directory_options::skip_permission_denied, dirEc);
            if (dirEc) continue;
            for (const auto& entry : it) {
                std::error_code typeEc;
                if (!entry.is_directory(typeEc) || typeEc) continue;
                if (entry.is_symlink(typeEc) && !typeEc) continue;
                std::string name = ToLower(PathToUtf8(entry.path().filename()));
                if (std::find(skip.begin(), skip.end(), name) != skip.end()) continue;
                queue.push_back({entry.path(), item.depth + 1});
            }
        }
    }

    std::sort(repoPaths.begin(), repoPaths.end(), [](const std::string& a, const std::string& b) {
        return ToLower(a) < ToLower(b);
    });

    std::vector<json> results(repoPaths.size());
    if (repoPaths.size() <= 1) {
        if (!repoPaths.empty()) results[0] = RepoInfoJson(repoPaths[0], config, false);
    } else {
        unsigned hw = std::thread::hardware_concurrency();
        unsigned workerCount = std::max(2u, std::min(8u, hw == 0 ? 4u : hw));
        workerCount = std::min<unsigned>(workerCount, static_cast<unsigned>(repoPaths.size()));
        std::atomic<size_t> nextIndex{0};
        std::vector<std::thread> workers;
        workers.reserve(workerCount);
        for (unsigned w = 0; w < workerCount; ++w) {
            workers.emplace_back([&]() {
                while (true) {
                    size_t i = nextIndex.fetch_add(1, std::memory_order_relaxed);
                    if (i >= repoPaths.size()) break;
                    results[i] = RepoInfoJson(repoPaths[i], config, false);
                }
            });
        }
        for (auto& worker : workers) worker.join();
    }

    json repos = json::array();
    for (auto& entry : results) repos.push_back(std::move(entry));
    return json{{"repos", repos}, {"count", repos.size()}, {"roots", scanRoots}};
}

json RepoStatusJson(const std::string& path) {
    json result{
        {"branch", ""},
        {"upstream", ""},
        {"ahead", 0},
        {"behind", 0},
        {"files", json::array()},
        {"hasConflicts", false},
        {"operation", ""},
        {"operationMessage", ""},
    };

    fs::path gitDir = GitDirForRepo(path);
    if (!gitDir.empty()) {
        std::error_code opEc;
        if (fs::exists(gitDir / L"MERGE_HEAD", opEc)) {
            result["operation"] = "merge";
        } else if (fs::exists(gitDir / L"CHERRY_PICK_HEAD", opEc)) {
            result["operation"] = "cherry-pick";
        } else if (fs::exists(gitDir / L"REVERT_HEAD", opEc)) {
            result["operation"] = "revert";
        } else if (fs::exists(gitDir / L"rebase-merge", opEc) ||
                   fs::exists(gitDir / L"rebase-apply", opEc)) {
            result["operation"] = "rebase";
        }
        fs::path msgPath = gitDir / L"MERGE_MSG";
        if (!result["operation"].get<std::string>().empty() && fs::exists(msgPath, opEc)) {
            std::ifstream msgStream(msgPath, std::ios::binary);
            if (msgStream) {
                std::string msg((std::istreambuf_iterator<char>(msgStream)), std::istreambuf_iterator<char>());
                result["operationMessage"] = FirstLine(Trim(msg));
            }
        }
    }

    auto status = RunGitRead(
        path, {"-c", "core.quotepath=false", "status", "--porcelain=v2", "--branch", "-z"}, 30000);
    if (!status.ok) {
        auto [current, upstream] = CurrentBranchAndUpstream(path);
        result["branch"] = current;
        result["upstream"] = upstream;
        result["error"] = status.Text();
        return result;
    }

    std::vector<std::string> records;
    {
        const std::string& out = status.output;
        size_t start = 0;
        while (start < out.size()) {
            size_t nul = out.find('\0', start);
            if (nul == std::string::npos) {
                records.push_back(out.substr(start));
                break;
            }
            records.push_back(out.substr(start, nul - start));
            start = nul + 1;
        }
    }

    auto afterSpaces = [](const std::string& s, int spaces) -> std::string {
        size_t pos = 0;
        for (int i = 0; i < spaces; ++i) {
            pos = s.find(' ', pos);
            if (pos == std::string::npos) return {};
            ++pos;
        }
        return s.substr(pos);
    };

    static const std::vector<std::string> conflicts = {"DD", "AU", "UD", "UA", "DU", "AA", "UU"};
    json files = json::array();
    for (size_t idx = 0; idx < records.size(); ++idx) {
        const std::string& rec = records[idx];
        if (rec.empty()) continue;

        if (rec[0] == '#') {
            if (StartsWith(rec, "# branch.oid ")) {
                std::string oid = Trim(rec.substr(13));
                if (oid != "(initial)") result["headOid"] = oid;
            } else if (StartsWith(rec, "# branch.head ")) {
                std::string head = Trim(rec.substr(14));
                if (head != "(detached)" && head != "(unknown)") {
                    result["branch"] = head;
                }
            } else if (StartsWith(rec, "# branch.upstream ")) {
                result["upstream"] = Trim(rec.substr(18));
            } else if (StartsWith(rec, "# branch.ab ")) {
                auto parts = SplitWhitespace(Trim(rec.substr(12)));
                for (const auto& part : parts) {
                    try {
                        if (part.size() > 1 && part[0] == '+') result["ahead"] = std::stoi(part.substr(1));
                        else if (part.size() > 1 && part[0] == '-') result["behind"] = std::stoi(part.substr(1));
                    } catch (...) {
                    }
                }
            }
            continue;
        }

        std::string xy;
        std::string pathValue;
        std::string displayPath;
        bool conflicted = false;
        bool untracked = false;

        if (rec[0] == '?' && rec.size() >= 3) {
            xy = "??";
            pathValue = rec.substr(2);
            displayPath = pathValue;
            untracked = true;
        } else if (rec[0] == '1' && rec.size() >= 5) {
            xy = rec.substr(2, 2);
            pathValue = afterSpaces(rec, 8);
            displayPath = pathValue;
        } else if (rec[0] == '2' && rec.size() >= 5) {
            xy = rec.substr(2, 2);
            pathValue = afterSpaces(rec, 9);
            std::string origPath;
            if (idx + 1 < records.size()) {
                origPath = records[++idx];
            }
            displayPath = origPath.empty() ? pathValue : (origPath + " -> " + pathValue);
        } else if (rec[0] == 'u' && rec.size() >= 5) {
            xy = rec.substr(2, 2);
            pathValue = afterSpaces(rec, 10);
            displayPath = pathValue;
            conflicted = std::find(conflicts.begin(), conflicts.end(), xy) != conflicts.end();
        } else {
            continue;
        }

        if (pathValue.empty()) continue;
        if (!untracked && !conflicted && xy.size() == 2) {
            if (xy[0] == '.') xy[0] = ' ';
            if (xy[1] == '.') xy[1] = ' ';
        }
        bool staged = !untracked && xy.size() >= 1 && xy[0] != ' ' && xy[0] != '?';
        bool unstaged = !untracked && xy.size() >= 2 && xy[1] != ' ' && xy[1] != '?';
        bool hidden = false;
        fs::path fullPath = PathFromUtf8(path) / PathFromUtf8(pathValue);
        DWORD attributes = GetFileAttributesW(fullPath.c_str());
        if (attributes != INVALID_FILE_ATTRIBUTES && (attributes & FILE_ATTRIBUTE_HIDDEN)) {
            hidden = true;
        }
        if (conflicted) result["hasConflicts"] = true;
        files.push_back(json{
            {"xy", xy},
            {"path", pathValue},
            {"displayPath", displayPath},
            {"label", StatusLabel(xy)},
            {"staged", staged},
            {"unstaged", unstaged},
            {"untracked", untracked},
            {"conflicted", conflicted},
            {"hidden", hidden},
        });
    }
    result["files"] = files;
    return result;
}

json RepoDiffJson(const std::string& path, bool staged, const std::string& file) {
    std::vector<std::string> args = {"diff", "--no-ext-diff", "--no-color", "--unified=3"};
    if (staged) args.push_back("--cached");
    args.push_back("--");
    if (!file.empty()) args.push_back(file);
    auto result = RunGitRead(path, args, 60000);
    if (!result.ok) {
        return json{{"diff", ""}, {"error", result.Text()}, {"truncated", result.truncated}};
    }
    if (result.output.empty() && !staged && !file.empty()) {
        auto fileStatus = RunGitRead(path, {"status", "--porcelain", "--", file}, 15000);
        if (fileStatus.ok && StartsWith(Trim(fileStatus.output), "??")) {
            auto untracked = RunGitRead(path,
                                        {"diff", "--no-index", "--no-color", "--unified=3",
                                         "--", "/dev/null", file},
                                        60000);
            if (untracked.output.find("diff --git") != std::string::npos) {
                return json{{"diff", untracked.output}, {"truncated", untracked.truncated}};
            }
        }
    }
    return json{{"diff", result.output}, {"truncated", result.truncated}};
}

json RepoShowJson(const std::string& path, const std::string& hash, const std::string& file) {
    static const std::regex hashPattern(R"(^(?:[0-9a-fA-F]{4,40}|HEAD)$)");
    if (!std::regex_match(hash, hashPattern)) {
        throw std::runtime_error(UiText("无效的提交哈希。", "Invalid commit hash."));
    }
    std::vector<std::string> args = {"show", "--no-ext-diff", "--no-color", "--unified=3",
                                     "--format=", hash, "--"};
    if (!file.empty()) args.push_back(file);
    auto result = RunGitRead(path, args, 120000);
    if (!result.ok) {
        return json{{"diff", ""}, {"error", result.Text()}, {"truncated", result.truncated}};
    }
    return json{{"diff", result.output}, {"truncated", result.truncated}};
}

namespace {

std::string CommitStatusLabel(const std::string& status) {
    if (status.empty()) return UiText("变更", "Changed");
    switch (status[0]) {
        case 'A': return UiText("新增", "Added");
        case 'M': return UiText("修改", "Modified");
        case 'D': return UiText("删除", "Deleted");
        case 'R': return UiText("重命名", "Renamed");
        case 'C': return UiText("复制", "Copied");
        case 'T': return UiText("类型", "Type");
        default: return status;
    }
}

std::string TrimTrailingNewlines(std::string value) {
    while (!value.empty() && (value.back() == '\n' || value.back() == '\r')) value.pop_back();
    return value;
}

bool IsSafeRelativeRepoPath(const std::string& file) {
    if (file.empty() || file.front() == '/' || file.front() == '\\') return false;
    if (file.find('\0') != std::string::npos || file.find(':') != std::string::npos) return false;
    std::string normalized = file;
    std::replace(normalized.begin(), normalized.end(), '\\', '/');
    size_t start = 0;
    while (start <= normalized.size()) {
        size_t slash = normalized.find('/', start);
        std::string segment = slash == std::string::npos
                                  ? normalized.substr(start)
                                  : normalized.substr(start, slash - start);
        if (segment == "..") return false;
        if (slash == std::string::npos) break;
        start = slash + 1;
    }
    return true;
}

std::string SafeUtf8Prefix(const std::string& text, size_t maxBytes) {
    if (text.size() <= maxBytes) return text;
    size_t end = maxBytes;
    while (end > 0 && (static_cast<unsigned char>(text[end]) & 0xC0) == 0x80) {
        --end;
    }
    return text.substr(0, end);
}

}  // namespace

json RepoCommitDetailsJson(const std::string& path, const std::string& hash) {
    static const std::regex hashPattern(R"(^(?:[0-9a-fA-F]{4,40}|HEAD)$)");
    if (!std::regex_match(hash, hashPattern)) {
        throw std::runtime_error(UiText("无效的提交哈希。", "Invalid commit hash."));
    }

    if (hash == "HEAD") {
        auto verify = RunGitRead(path, {"rev-parse", "--verify", "--quiet", "HEAD"}, 15000);
        if (!verify.ok) {
            return json{
                {"empty", true},
                {"hash", ""},
                {"shortHash", ""},
                {"author", ""},
                {"email", ""},
                {"date", ""},
                {"subject", ""},
                {"body", ""},
                {"files", json::array()},
                {"fileCount", 0},
                {"totalAdditions", 0},
                {"totalDeletions", 0},
            };
        }
    }

    GitResult meta;
    GitResult nameStatus;
    GitResult numStat;
    std::thread nameThread([&]() {
        nameStatus = RunGitRead(path,
                                {"diff-tree", "--no-commit-id", "-r", "--root", "--first-parent",
                                 "-M", "--name-status", hash, "--"},
                                30000);
    });
    std::thread numThread([&]() {
        numStat = RunGitRead(path,
                             {"diff-tree", "--no-commit-id", "-r", "--root", "--first-parent",
                              "-M", "--numstat", hash, "--"},
                             30000);
    });
    meta = RunGitRead(path,
                      {"show", "-s", "--date=short",
                       "--format=%H%x1f%h%x1f%an%x1f%ae%x1f%ad%x1f%s%x1f%b", hash},
                      30000);
    nameThread.join();
    numThread.join();

    if (!meta.ok) {
        return json{{"error", meta.Text()}, {"files", json::array()}, {"fileCount", 0}};
    }
    auto metaParts = Split(meta.output, '\x1f', 7);
    std::string fullHash = metaParts.size() > 0 ? Trim(metaParts[0]) : hash;
    std::string shortHash = metaParts.size() > 1 ? Trim(metaParts[1]) : hash;
    std::string author = metaParts.size() > 2 ? Trim(metaParts[2]) : "";
    std::string email = metaParts.size() > 3 ? Trim(metaParts[3]) : "";
    std::string date = metaParts.size() > 4 ? Trim(metaParts[4]) : "";
    std::string subject = metaParts.size() > 5 ? Trim(metaParts[5]) : "";
    std::string body = metaParts.size() > 6 ? TrimTrailingNewlines(metaParts[6]) : "";

    std::vector<std::pair<int, int>> stats;
    std::vector<bool> binaries;
    if (numStat.ok) {
        for (const auto& line : SplitLines(numStat.output)) {
            auto cols = Split(line, '\t', 3);
            if (cols.size() < 2) continue;
            bool isBin = cols[0] == "-" || cols[1] == "-";
            int add = 0;
            int del = 0;
            if (!isBin) {
                try {
                    add = std::stoi(cols[0]);
                    del = std::stoi(cols[1]);
                } catch (...) {
                }
            }
            stats.push_back({add, del});
            binaries.push_back(isBin);
        }
    }

    json files = json::array();
    int totalAdditions = 0;
    int totalDeletions = 0;
    if (nameStatus.ok) {
        auto statusLines = SplitLines(nameStatus.output);
        for (size_t i = 0; i < statusLines.size(); ++i) {
            auto cols = Split(statusLines[i], '\t', 3);
            if (cols.size() < 2) continue;
            std::string code = Trim(cols[0]);
            std::string filePath = cols.size() >= 3 ? cols[2] : cols[1];
            std::string oldPath = cols.size() >= 3 ? cols[1] : "";
            int add = i < stats.size() ? stats[i].first : 0;
            int del = i < stats.size() ? stats[i].second : 0;
            bool isBin = i < binaries.size() ? binaries[i] : false;
            totalAdditions += add;
            totalDeletions += del;
            files.push_back(json{
                {"status", code},
                {"label", CommitStatusLabel(code)},
                {"path", filePath},
                {"oldPath", oldPath},
                {"additions", add},
                {"deletions", del},
                {"binary", isBin},
            });
        }
    }

    return json{
        {"empty", false},
        {"hash", fullHash},
        {"shortHash", shortHash},
        {"author", author},
        {"email", email},
        {"date", date},
        {"subject", subject},
        {"body", body},
        {"files", files},
        {"fileCount", files.size()},
        {"totalAdditions", totalAdditions},
        {"totalDeletions", totalDeletions},
    };
}

json RepoTreeJson(const std::string& path, const std::string& ref) {
    std::string target = ref.empty() ? "HEAD" : ref;
    static const std::regex refPattern(R"(^(?:[0-9a-fA-F]{4,40}|HEAD)$)");
    if (!std::regex_match(target, refPattern)) {
        throw std::runtime_error(UiText("无效的树引用。", "Invalid tree reference."));
    }

    if (target == "HEAD") {
        auto verify = RunGitRead(path, {"rev-parse", "--verify", "--quiet", "HEAD"}, 15000);
        if (!verify.ok) {
            return json{
                {"ref", target},
                {"entries", json::array()},
                {"fileCount", 0},
                {"totalSize", 0},
                {"truncated", false},
            };
        }
    }

    auto result = RunGitRead(path, {"ls-tree", "-r", "-l", "--full-tree", target}, 60000);
    if (!result.ok) {
        return json{
            {"ref", target},
            {"entries", json::array()},
            {"fileCount", 0},
            {"totalSize", 0},
            {"truncated", false},
            {"error", result.Text()},
        };
    }

    constexpr size_t kMaxEntries = 15000;
    json entries = json::array();
    size_t totalFiles = 0;
    long long totalSize = 0;
    bool truncated = false;

    for (const auto& line : SplitLines(result.output)) {
        size_t tabPos = line.find('\t');
        if (tabPos == std::string::npos) continue;
        std::string meta = line.substr(0, tabPos);
        std::string filePath = line.substr(tabPos + 1);
        auto cols = SplitWhitespace(meta);
        if (cols.size() < 4 || cols[1] != "blob") continue;
        long long size = 0;
        if (cols[3] != "-") {
            try {
                size = std::stoll(cols[3]);
            } catch (...) {
            }
        }
        ++totalFiles;
        totalSize += size;
        if (entries.size() < kMaxEntries) {
            entries.push_back(json{{"path", filePath}, {"size", size}});
        } else {
            truncated = true;
        }
    }

    return json{
        {"ref", target},
        {"entries", entries},
        {"fileCount", totalFiles},
        {"totalSize", totalSize},
        {"truncated", truncated},
    };
}

json RepoFileJson(const std::string& path, const std::string& ref, const std::string& file) {
    std::string target = ref.empty() ? "HEAD" : ref;
    static const std::regex refPattern(R"(^(?:[0-9a-fA-F]{4,40}|HEAD|WORKTREE)$)");
    if (!std::regex_match(target, refPattern)) {
        throw std::runtime_error(UiText("无效的文件版本引用。", "Invalid file ref."));
    }
    if (!IsSafeRelativeRepoPath(file)) {
        throw std::runtime_error(UiText("无效的文件路径。", "Invalid file path."));
    }

    constexpr size_t kMaxPreviewBytes = 262144;
    if (target == "WORKTREE") {
        fs::path full = PathFromUtf8(path) / PathFromUtf8(file);
        std::error_code ec;
        if (!fs::exists(full, ec) || fs::is_directory(full, ec)) {
            return json{{"path", file}, {"ref", target}, {"content", ""},
                        {"error", UiText("文件不存在或不是普通文件", "File does not exist or is not a regular file")}};
        }
        std::ifstream stream(full, std::ios::binary);
        if (!stream) {
            return json{{"path", file}, {"ref", target}, {"content", ""},
                        {"error", UiText("无法读取文件", "Unable to read file")}};
        }
        std::string buffer(kMaxPreviewBytes + 1, '\0');
        stream.read(buffer.data(), static_cast<std::streamsize>(buffer.size()));
        size_t readBytes = static_cast<size_t>(stream.gcount());
        buffer.resize(readBytes);
        bool truncated = readBytes > kMaxPreviewBytes;
        if (truncated) buffer.resize(kMaxPreviewBytes);
        bool binary = buffer.find('\0') != std::string::npos;
        uintmax_t fileSize = fs::file_size(full, ec);
        return json{
            {"path", file},
            {"ref", target},
            {"content", binary ? "" : SafeUtf8Prefix(buffer, kMaxPreviewBytes)},
            {"binary", binary},
            {"truncated", truncated},
            {"size", ec ? readBytes : fileSize},
        };
    }

    auto result = RunGitRead(path, {"show", target + ":" + file}, 30000);
    if (!result.ok) {
        return json{{"path", file}, {"ref", target}, {"content", ""}, {"error", result.Text()}};
    }
    size_t totalBytes = result.output.size();
    bool binary = result.output.find('\0') != std::string::npos;
    bool truncated = totalBytes > kMaxPreviewBytes;
    std::string content = binary ? std::string{} : SafeUtf8Prefix(result.output, kMaxPreviewBytes);
    return json{
        {"path", file},
        {"ref", target},
        {"content", content},
        {"binary", binary},
        {"truncated", truncated},
        {"size", totalBytes},
    };
}

namespace {

struct StageReadResult {
    bool exists = false;
    bool binary = false;
    bool truncated = false;
    std::string content;
};

StageReadResult ReadStageBlob(const std::string& path, const std::string& stageSpec) {
    constexpr size_t kMaxConflictBytes = 524288;
    StageReadResult out;
    auto res = RunGitRead(path, {"show", stageSpec}, 30000);
    if (!res.ok) return out;
    out.exists = true;
    out.binary = res.output.find('\0') != std::string::npos;
    out.truncated = res.output.size() > kMaxConflictBytes;
    if (!out.binary) {
        out.content = SafeUtf8Prefix(res.output, kMaxConflictBytes);
    }
    return out;
}

StageReadResult ReadWorktreeBlob(const fs::path& full) {
    constexpr size_t kMaxConflictBytes = 524288;
    StageReadResult out;
    std::error_code ec;
    if (!fs::exists(full, ec) || fs::is_directory(full, ec)) return out;
    std::ifstream stream(full, std::ios::binary);
    if (!stream) return out;
    std::string buffer(kMaxConflictBytes + 1, '\0');
    stream.read(buffer.data(), static_cast<std::streamsize>(buffer.size()));
    size_t readBytes = static_cast<size_t>(stream.gcount());
    buffer.resize(readBytes);
    out.exists = true;
    out.truncated = readBytes > kMaxConflictBytes;
    if (out.truncated) buffer.resize(kMaxConflictBytes);
    out.binary = buffer.find('\0') != std::string::npos;
    if (!out.binary) {
        out.content = SafeUtf8Prefix(buffer, kMaxConflictBytes);
    }
    return out;
}

}  // namespace

json RepoConflictInspectJson(const std::string& path, const std::string& file) {
    if (!IsSafeRelativeRepoPath(file)) {
        throw std::runtime_error(UiText("无效的文件路径。", "Invalid file path."));
    }
    StageReadResult base = ReadStageBlob(path, ":1:" + file);
    StageReadResult ours = ReadStageBlob(path, ":2:" + file);
    StageReadResult theirs = ReadStageBlob(path, ":3:" + file);
    StageReadResult worktree = ReadWorktreeBlob(PathFromUtf8(path) / PathFromUtf8(file));
    bool binary = base.binary || ours.binary || theirs.binary || worktree.binary;
    bool truncated = base.truncated || ours.truncated || theirs.truncated || worktree.truncated;
    return json{
        {"path", file},
        {"hasBase", base.exists},
        {"base", binary ? "" : base.content},
        {"hasOurs", ours.exists},
        {"ours", binary ? "" : ours.content},
        {"hasTheirs", theirs.exists},
        {"theirs", binary ? "" : theirs.content},
        {"hasWorktree", worktree.exists},
        {"worktree", binary ? "" : worktree.content},
        {"binary", binary},
        {"truncated", truncated},
    };
}

json SaveConflictResolutionJson(const std::string& path, const std::string& file,
                                const std::string& content) {
    if (!IsSafeRelativeRepoPath(file)) {
        throw std::runtime_error(UiText("无效的文件路径。", "Invalid file path."));
    }
    fs::path full = PathFromUtf8(path) / PathFromUtf8(file);
    std::error_code ec;
    if (full.has_parent_path()) {
        fs::create_directories(full.parent_path(), ec);
    }
    {
        std::ofstream stream(full, std::ios::binary | std::ios::trunc);
        if (!stream) {
            throw std::runtime_error(UiText("无法写入已解决的文件：" + file,
                                            "Failed to open resolved file for writing: " + file));
        }
        stream.write(content.data(), static_cast<std::streamsize>(content.size()));
        if (!stream) {
            throw std::runtime_error(UiText("写入文件失败：" + file,
                                            "Failed to write file: " + file));
        }
    }
    auto add = RunGit(path, {"add", "--", file}, false, 60000);
    if (!add.ok) {
        throw std::runtime_error(UiText("暂存已解决文件失败：" + add.Text(),
                                        "Failed to stage resolved file: " + add.Text()));
    }
    return json{{"path", file}, {"output", add.Text()}, {"resolved", true}};
}

json ApplyPatchJson(const std::string& path, const std::string& patch, bool cached,
                    bool reverse) {
    if (Trim(patch).empty()) {
        throw std::runtime_error(UiText("补丁内容为空。", "Patch content is empty."));
    }
    std::error_code ec;
    std::vector<fs::path> dirs;
    dirs.push_back(fs::temp_directory_path(ec));
    dirs.push_back(fs::current_path(ec));
    fs::path repoGitDir = GitDirForRepo(path);
    if (!repoGitDir.empty()) dirs.push_back(repoGitDir);
    fs::path patchPath;
    for (const auto& dir : dirs) {
        if (dir.empty()) continue;
        fs::path candidate = dir /
                             ("git-manager-patch-" + std::to_string(GetCurrentProcessId()) +
                              "-" + std::to_string(GetTickCount64()) + ".patch");
        std::ofstream file(candidate, std::ios::binary | std::ios::trunc);
        if (!file) continue;
        file.write(patch.data(), static_cast<std::streamsize>(patch.size()));
        if (!patch.empty() && patch.back() != '\n') file.put('\n');
        if (file) {
            patchPath = candidate;
            break;
        }
        file.close();
        std::error_code removeError;
        fs::remove(candidate, removeError);
    }
    if (patchPath.empty()) {
        throw std::runtime_error(UiText("无法创建临时补丁文件。", "Failed to create temporary patch file."));
    }

    std::vector<std::string> args = {"apply", "--unidiff-zero", "--whitespace=nowarn"};
    if (cached) args.push_back("--cached");
    if (reverse) args.push_back("--reverse");
    args.push_back(PathToUtf8(patchPath));
    auto result = RunGit(path, args, false, 60000);
    std::error_code removeError;
    fs::remove(patchPath, removeError);
    if (!result.ok) throw std::runtime_error(result.Text());
    return json{{"output", result.Text()}};
}

json RepoBranchesJson(const std::string& path) {
    bool detached = false;
    std::string current = ReadHeadBranch(path, &detached);
    if (detached) current.clear();
    std::string upstream;

    const std::string format =
        "%(refname)|%(refname:short)|%(upstream:short)|%(objectname:short)|%(committerdate:relative)|%(contents:subject)";
    auto result = RunGitRead(path, {"for-each-ref", "--format=" + format, "refs/heads", "refs/remotes"},
                             30000);
    json branches = json::array();
    if (!result.ok) return json{{"branches", branches}, {"current", current}, {"error", result.Text()}};

    for (const auto& line : SplitLines(result.output)) {
        auto parts = Split(line, '|', 6);
        if (parts.size() < 6) continue;
        if (EndsWith(parts[0], "/HEAD")) continue;
        std::string type = StartsWith(parts[0], "refs/heads/") ? "local" : "remote";
        bool isCurrent = type == "local" && !current.empty() && parts[1] == current;
        if (isCurrent) upstream = parts[2];
        branches.push_back(json{
            {"refName", parts[0]},
            {"shortName", parts[1]},
            {"type", type},
            {"upstream", parts[2]},
            {"hash", parts[3]},
            {"date", parts[4]},
            {"subject", parts[5]},
            {"isCurrent", isCurrent},
        });
    }

    std::sort(branches.begin(), branches.end(), [](const json& a, const json& b) {
        std::string ta = a.value("type", "");
        std::string tb = b.value("type", "");
        if (ta != tb) return ta == "local";
        return ToLower(a.value("shortName", "")) < ToLower(b.value("shortName", ""));
    });
    return json{{"branches", branches}, {"current", current}, {"upstream", upstream}};
}

json RepoStashesJson(const std::string& path) {
    auto result = RunGitRead(path, {"stash", "list", "--format=%gd%x1f%s%x1f%ci"}, 30000);
    json stashes = json::array();
    if (!result.ok) return json{{"stashes", stashes}, {"count", 0}, {"error", result.Text()}};

    static const std::regex indexPattern(R"(stash@\{(\d+)\})");
    for (const auto& line : SplitLines(result.output)) {
        auto parts = Split(line, '\x1f', 3);
        if (parts.size() < 3) continue;
        std::smatch match;
        int index = 0;
        if (std::regex_search(parts[0], match, indexPattern)) index = std::stoi(match[1].str());
        stashes.push_back(json{
            {"ref", parts[0]},
            {"index", index},
            {"message", parts[1]},
            {"date", parts[2]},
        });
    }
    return json{{"stashes", stashes}, {"count", stashes.size()}};
}

json RepoStashDiffJson(const std::string& path, int index) {
    if (index < 0) throw std::runtime_error(UiText("无效的 Stash 序号。", "Invalid stash index."));
    std::string ref = "stash@{" + std::to_string(index) + "}";
    auto result = RunGitRead(path,
                             {"stash", "show", "-p", "--include-untracked", "--no-ext-diff",
                              "--no-color", "--unified=3", ref},
                             60000);
    if (!result.ok) {
        return json{{"diff", ""}, {"error", result.Text()}};
    }
    return json{{"diff", result.output}, {"ref", ref}};
}

json RepoHistoryJson(const std::string& path, const std::string& filter, int limit) {
    std::pair<std::string, std::string> branchInfo;
    if (filter.empty() || filter == "current") {
        branchInfo = CurrentBranchAndUpstream(path);
    } else {
        bool detached = false;
        std::string cur = ReadHeadBranch(path, &detached);
        if (!detached) branchInfo.first = cur;
    }
    const std::string& current = branchInfo.first;
    const std::string& upstream = branchInfo.second;

    bool hasHead = false;
    {
        fs::path gitDir = GitDirForRepo(path);
        if (!gitDir.empty()) {
            std::string head = Trim(ReadFileUtf8(gitDir / L"HEAD"));
            if (StartsWith(head, "ref: ")) {
                std::string refRel = Trim(head.substr(5));
                std::error_code refEc;
                if (fs::exists(gitDir / PathFromUtf8(refRel), refEc)) {
                    hasHead = true;
                } else {
                    auto verify = RunGitRead(path, {"rev-parse", "--verify", "--quiet", "HEAD"}, 15000);
                    hasHead = verify.ok;
                }
            } else if (!head.empty()) {
                hasHead = true;
            }
        }
    }

    std::vector<std::string> revs;
    std::string filterLabel;

    if (filter == "all") {
        if (hasHead) revs.push_back("HEAD");
        revs.push_back("--branches");
        revs.push_back("--remotes");
        revs.push_back("--tags");
        filterLabel = UiText("全部", "All");
    } else if (filter.empty() || filter == "current") {
        if (!current.empty() && hasHead) revs.push_back(current);
        if (!upstream.empty() && upstream != current) revs.push_back(upstream);
        if (revs.empty()) {
            if (hasHead) revs.push_back("HEAD");
            revs.push_back("--branches");
            revs.push_back("--remotes");
            revs.push_back("--tags");
            filterLabel = UiText("全部", "All");
        } else {
            filterLabel = Join(revs, " + ");
        }
    } else {
        revs = {filter};
        filterLabel = filter;
    }

    std::vector<std::string> logArgs = {
        "log", "--topo-order", "--date=short", "--decorate=short",
        "--pretty=format:%x1f%h%x1f%p%x1f%ad%x1f%an%x1f%d%x1f%s"};
    if (limit > 0) logArgs.push_back("--max-count=" + std::to_string(limit));
    for (const auto& rev : revs) logArgs.push_back(rev);
    logArgs.push_back("--");

    auto log = RunGitRead(path, logArgs, 60000);
    std::string headHash;
    std::vector<HistoryRow> rows;
    if (log.ok) {
        auto lines = SplitLines(log.output);
        rows.reserve(lines.size());
        for (const auto& line : lines) {
            auto parts = Split(line, '\x1f', 7);
            if (parts.size() < 7) continue;
            HistoryRow row;
            row.hash = std::move(parts[1]);
            row.parents = SplitWhitespace(parts[2]);
            row.date = std::move(parts[3]);
            row.author = std::move(parts[4]);
            row.decorations = Trim(parts[5]);
            row.subject = std::move(parts[6]);
            if (headHash.empty() && StartsWith(row.decorations, "(HEAD")) {
                headHash = row.hash;
            }
            rows.emplace_back(std::move(row));
        }
    }

    std::unordered_map<std::string, size_t> rowIndex;
    rowIndex.reserve(rows.size());
    for (size_t i = 0; i < rows.size(); ++i) {
        rowIndex[rows[i].hash] = i;
    }

    // Keep HEAD's first-parent chain anchored to lane 0 (blue) so diverged
    // or ahead side branches stay on distinct side lanes instead of stealing lane 0.
    std::unordered_set<std::string> trunkHashes;
    if (!rows.empty()) {
        std::string cursor = (!headHash.empty() && rowIndex.count(headHash)) ? headHash : rows.front().hash;
        while (!cursor.empty()) {
            auto it = rowIndex.find(cursor);
            if (it == rowIndex.end() || !trunkHashes.insert(cursor).second) break;
            const auto& parents = rows[it->second].parents;
            cursor = parents.empty() ? std::string{} : parents.front();
        }
    }
    size_t trunkRemaining = trunkHashes.size();
    const bool reserveTrunk = !trunkHashes.empty();

    // Lane layout: each row is one commit, lanes point at future parent hashes.
    std::vector<std::string> targets;
    std::vector<int> colors;
    int colorSeq = 1;
    const int colorCount = 12;

    for (auto& row : rows) {
        const bool isTrunk = trunkHashes.count(row.hash) > 0;
        if (isTrunk && trunkRemaining > 0) --trunkRemaining;

        std::vector<int> hits;
        for (size_t i = 0; i < targets.size(); ++i) {
            if (!targets[i].empty() && targets[i] == row.hash) hits.push_back(static_cast<int>(i));
        }

        const size_t minSideLane = (reserveTrunk && trunkRemaining > 0) ? 1 : 0;
        bool fromTop = false;
        int nodeLane = -1;
        if (isTrunk) {
            nodeLane = 0;
            if (targets.empty()) {
                targets.push_back({});
                colors.push_back(0);
            }
            fromTop = std::find(hits.begin(), hits.end(), 0) != hits.end();
            if (!fromTop) {
                colors[0] = 0;
            }
        } else {
            fromTop = !hits.empty();
            if (fromTop) {
                nodeLane = hits.front();
            } else {
                for (size_t i = minSideLane; i < targets.size(); ++i) {
                    if (targets[i].empty()) {
                        nodeLane = static_cast<int>(i);
                        break;
                    }
                }
                if (nodeLane < 0) {
                    if (minSideLane == 1 && targets.empty()) {
                        targets.push_back({});
                        colors.push_back(0);
                    }
                    targets.push_back({});
                    colors.push_back(0);
                    nodeLane = static_cast<int>(targets.size()) - 1;
                }
                colors[nodeLane] = NextLaneColor(targets, colors, colorCount, colorSeq++, reserveTrunk);
            }
        }
        row.lane = nodeLane;
        row.color = colors[nodeLane];
        row.fromTop = fromTop;

        for (size_t i = 0; i < targets.size(); ++i) {
            if (!targets[i].empty() && std::find(hits.begin(), hits.end(), static_cast<int>(i)) == hits.end()) {
                row.through.push_back({static_cast<int>(i), colors[i]});
            }
        }

        for (int hit : hits) {
            if (hit == nodeLane) continue;
            row.incoming.push_back({hit, colors[hit]});
            targets[hit].clear();
        }

        if (!row.parents.empty()) {
            targets[nodeLane] = row.parents.front();
            row.toBottom = true;
            for (size_t pi = 1; pi < row.parents.size(); ++pi) {
                const std::string& parent = row.parents[pi];
                int existing = -1;
                for (size_t i = 0; i < targets.size(); ++i) {
                    if (static_cast<int>(i) == nodeLane) continue;
                    if (!targets[i].empty() && targets[i] == parent) {
                        existing = static_cast<int>(i);
                        break;
                    }
                }
                if (existing >= 0) {
                    row.outgoing.push_back({existing, colors[existing]});
                    continue;
                }
                int freeLane = -1;
                for (size_t i = minSideLane; i < targets.size(); ++i) {
                    if (targets[i].empty()) {
                        freeLane = static_cast<int>(i);
                        break;
                    }
                }
                if (freeLane < 0) {
                    if (minSideLane == 1 && targets.empty()) {
                        targets.push_back({});
                        colors.push_back(0);
                    }
                    targets.push_back({});
                    colors.push_back(0);
                    freeLane = static_cast<int>(targets.size()) - 1;
                }
                int newColor = NextLaneColor(targets, colors, colorCount, colorSeq++, reserveTrunk);
                targets[freeLane] = parent;
                colors[freeLane] = newColor;
                row.outgoing.push_back({freeLane, newColor});
            }
        } else {
            targets[nodeLane].clear();
        }

        row.maxLane = nodeLane;
        for (const auto& ref : row.through) row.maxLane = std::max(row.maxLane, ref.lane);
        for (const auto& ref : row.incoming) row.maxLane = std::max(row.maxLane, ref.lane);
        for (const auto& ref : row.outgoing) row.maxLane = std::max(row.maxLane, ref.lane);
    }

    json rowsJson = json::array();
    for (const auto& row : rows) rowsJson.push_back(HistoryRowJson(row));

    int count = static_cast<int>(rows.size());
    std::vector<std::string> countArgs = {"rev-list", "--count"};
    for (const auto& rev : revs) countArgs.push_back(rev);
    auto countResult = RunGit(path, countArgs, false, 30000);
    if (countResult.ok) {
        try {
            count = std::stoi(Trim(countResult.output));
        } catch (...) {
        }
    }

    return json{
        {"rows", rowsJson},
        {"count", count},
        {"shown", rows.size()},
        {"filterLabel", filterLabel},
        {"current", current},
        {"upstream", upstream},
        {"limit", limit},
        {"error", log.ok ? "" : log.Text()},
    };
}

json SwitchRepoAccount(const std::string& path, const Account& account,
                       const std::string& requestedProtocol) {
    auto remotes = RunGit(path, {"remote"}, false, 15000);
    std::vector<std::string> names = SplitLines(remotes.output);
    std::string remoteName;
    for (const auto& name : names) {
        if (name == "origin") {
            remoteName = name;
            break;
        }
    }
    if (remoteName.empty() && !names.empty()) remoteName = names.front();
    if (remoteName.empty()) {
        throw std::runtime_error(UiText("仓库没有配置 remote，请先添加远程地址。",
                                        "No remote configured for this repository. Add a remote first."));
    }

    auto urlResult = RunGit(path, {"remote", "get-url", remoteName}, false, 15000);
    if (!urlResult.ok) {
        throw std::runtime_error(UiText("读取 remote 地址失败：" + urlResult.Text(),
                                        "Failed to read remote URL: " + urlResult.Text()));
    }
    std::string currentUrl = Trim(urlResult.output);
    RemoteInfo remote = ParseRemoteUrl(currentUrl);
    if (remote.owner.empty() || remote.repo.empty()) {
        throw std::runtime_error(UiText("无法从当前 remote 解析 owner/repo：" + currentUrl,
                                        "Could not parse owner/repo from remote URL: " + currentUrl));
    }

    std::string protocol = requestedProtocol;
    if (protocol != "ssh" && protocol != "https") {
        protocol = remote.protocol == "ssh" ? "ssh" : "https";
    }
    std::string newUrl = BuildRemoteUrl(account, protocol, remote.owner, remote.repo);
    if (newUrl.empty()) {
        throw std::runtime_error(UiText("生成的 remote 地址为空。", "Generated remote URL is empty."));
    }

    auto setUrl = RunGit(path, {"remote", "set-url", remoteName, newUrl}, false, 15000);
    if (!setUrl.ok) {
        throw std::runtime_error(UiText("设置 remote 失败：" + setUrl.Text(),
                                        "Failed to update remote URL: " + setUrl.Text()));
    }

    bool linkedWt = IsLinkedWorktree(path);
    if (linkedWt) {
        RunGit(path, {"config", "extensions.worktreeConfig", "true"}, false, 15000);
    }

    auto setCfg = [&](const std::string& key, const std::string& val, const char* label) {
        std::vector<std::string> args = {"config"};
        if (linkedWt) args.push_back("--worktree");
        args.push_back(key);
        args.push_back(val);
        auto res = RunGit(path, args, false, 15000);
        if (!res.ok) {
            throw std::runtime_error(UiText(std::string("设置 ") + label + " 失败：" + res.Text(),
                                            std::string("Failed to set ") + label + ": " + res.Text()));
        }
    };

    if (!account.EffectiveGitName().empty()) {
        setCfg("user.name", account.EffectiveGitName(), "user.name");
    }
    if (!account.email.empty()) {
        setCfg("user.email", account.email, "user.email");
    }

    return json{
        {"url", newUrl},
        {"remoteName", remoteName},
        {"protocol", protocol},
        {"owner", remote.owner},
        {"repo", remote.repo},
        {"accountId", account.id},
        {"accountName", account.name},
        {"gitName", account.EffectiveGitName()},
        {"email", account.email},
        {"isWorktree", linkedWt},
    };
}

namespace {

std::string SanitizeWorktreeSlug(const std::string& raw) {
    std::string out;
    out.reserve(raw.size());
    for (unsigned char ch : raw) {
        if (ch == '/' || ch == '\\' || ch == ':' || ch == '*' || ch == '?' ||
            ch == '"' || ch == '<' || ch == '>' || ch == '|' || ch == ' ') {
            out.push_back('-');
        } else {
            out.push_back(static_cast<char>(ch));
        }
    }
    while (!out.empty() && (out.front() == '-' || out.front() == '.')) out.erase(out.begin());
    while (!out.empty() && (out.back() == '-' || out.back() == '.')) out.pop_back();
    if (out.empty()) out = "branch";
    return out;
}

fs::path ResolveWorktreeBaseDir(const std::string& repoPath) {
    // If called from a linked worktree, place sibling worktrees alongside the main repository root.
    auto list = RunGitRead(repoPath, {"worktree", "list", "--porcelain"}, 15000);
    if (list.ok) {
        for (const auto& line : SplitLines(list.output)) {
            if (StartsWith(line, "worktree ")) {
                std::string mainPath = Trim(line.substr(9));
                if (!mainPath.empty()) return PathFromUtf8(mainPath);
            }
        }
    }
    return PathFromUtf8(repoPath);
}

std::string SuggestWorktreePath(const std::string& repoPath, const std::string& branch,
                                const Account* account) {
    fs::path mainRepo = ResolveWorktreeBaseDir(repoPath);
    std::string repoName = PathToUtf8(mainRepo.filename());
    if (repoName.empty()) repoName = "repo";
    std::string slug = SanitizeWorktreeSlug(branch);

    std::error_code ec;
    fs::path baseParent;
    if (account && !Trim(account->worktreeRoot).empty()) {
        baseParent = PathFromUtf8(Trim(account->worktreeRoot));
    } else {
        baseParent = mainRepo.parent_path();
        if (baseParent.empty()) baseParent = mainRepo;
    }

    auto candidateFor = [&](int suffix) -> fs::path {
        std::string folder = (account && !Trim(account->worktreeRoot).empty())
                                 ? (repoName + "-" + slug)
                                 : (repoName + ".wt-" + slug);
        if (suffix > 1) folder += "-" + std::to_string(suffix);
        return baseParent / PathFromUtf8(folder);
    };

    fs::path chosen = candidateFor(1);
    for (int n = 2; n < 50 && fs::exists(chosen, ec); ++n) {
        chosen = candidateFor(n);
    }
    return PathToUtf8(chosen);
}

}  // namespace

json RepoWorktreesJson(const std::string& path) {
    auto res = RunGitRead(path, {"worktree", "list", "--porcelain"}, 15000);
    json items = json::array();
    if (!res.ok) return json{{"worktrees", items}, {"error", res.Text()}};

    const std::string currentKey = NormalizeRepoKey(path);
    json cur = json::object();
    bool hasCur = false;
    int index = 0;

    auto flushCur = [&]() {
        if (!hasCur) return;
        std::string wtPath = cur.value("path", "");
        std::replace(wtPath.begin(), wtPath.end(), '/', '\\');
        cur["path"] = wtPath;
        cur["isMain"] = (index == 0);
        cur["isCurrent"] = (!wtPath.empty() && NormalizeRepoKey(wtPath) == currentKey);
        if (!cur.contains("head")) cur["head"] = "";
        if (!cur.contains("branch")) cur["branch"] = "";
        if (!cur.contains("detached")) cur["detached"] = false;
        if (!cur.contains("bare")) cur["bare"] = false;
        if (!cur.contains("locked")) cur["locked"] = false;
        if (!cur.contains("lockReason")) cur["lockReason"] = "";
        if (!cur.contains("prunable")) cur["prunable"] = false;
        if (!cur.contains("pruneReason")) cur["pruneReason"] = "";
        items.push_back(cur);
        ++index;
        cur = json::object();
        hasCur = false;
    };

    for (const auto& rawLine : SplitLines(res.output)) {
        std::string line = Trim(rawLine);
        if (line.empty()) {
            flushCur();
            continue;
        }
        if (StartsWith(line, "worktree ")) {
            flushCur();
            hasCur = true;
            cur["path"] = Trim(line.substr(9));
        } else if (StartsWith(line, "HEAD ")) {
            std::string sha = Trim(line.substr(5));
            cur["head"] = sha.size() > 7 ? sha.substr(0, 7) : sha;
        } else if (StartsWith(line, "branch ")) {
            std::string ref = Trim(line.substr(7));
            if (StartsWith(ref, "refs/heads/")) ref = ref.substr(11);
            cur["branch"] = ref;
        } else if (line == "detached") {
            cur["detached"] = true;
        } else if (line == "bare") {
            cur["bare"] = true;
        } else if (line == "locked" || StartsWith(line, "locked ")) {
            cur["locked"] = true;
            cur["lockReason"] = line.size() > 7 ? Trim(line.substr(7)) : "";
        } else if (line == "prunable" || StartsWith(line, "prunable ")) {
            cur["prunable"] = true;
            cur["pruneReason"] = line.size() > 9 ? Trim(line.substr(9)) : "";
        }
    }
    flushCur();

    return json{{"worktrees", items}};
}

json WorktreeAddJson(const std::string& path, const json& params, const Config& config) {
    std::string branch = Trim(params.value("branch", std::string{}));
    std::string baseRef = Trim(params.value("baseRef", std::string{}));
    std::string targetPath = Trim(params.value("targetPath", std::string{}));
    std::string accountId = Trim(params.value("accountId", std::string{}));
    bool createBranch = params.value("createBranch", true);

    if (branch.empty()) {
        throw std::runtime_error(UiText("请输入分支名称。", "Branch name is required."));
    }

    const Account* account = accountId.empty() ? nullptr : config.FindAccount(accountId);
    if (targetPath.empty()) {
        targetPath = SuggestWorktreePath(path, branch, account);
    }

    fs::path targetFs = PathFromUtf8(targetPath);
    if (!targetFs.parent_path().empty()) {
        EnsureDirectory(targetFs.parent_path());
    }

    std::vector<std::string> args = {"worktree", "add"};
    if (createBranch) {
        args.push_back("-b");
        args.push_back(branch);
        args.push_back(targetPath);
        if (!baseRef.empty()) args.push_back(baseRef);
    } else {
        args.push_back(targetPath);
        args.push_back(branch);
    }

    auto res = RunGit(path, args, false, 60000);
    if (!res.ok) throw std::runtime_error(res.Text());

    std::string createdPath = PathToUtf8(targetFs);
    std::replace(createdPath.begin(), createdPath.end(), '/', '\\');

    if (account) {
        RunGit(createdPath, {"config", "extensions.worktreeConfig", "true"}, false, 15000);
        if (!account->EffectiveGitName().empty()) {
            RunGit(createdPath, {"config", "--worktree", "user.name", account->EffectiveGitName()},
                   false, 15000);
        }
        if (!account->email.empty()) {
            RunGit(createdPath, {"config", "--worktree", "user.email", account->email},
                   false, 15000);
        }
    }

    json list = RepoWorktreesJson(path);
    return json{
        {"ok", true},
        {"path", createdPath},
        {"branch", branch},
        {"accountId", account ? account->id : ""},
        {"output", res.Text()},
        {"worktrees", list["worktrees"]},
    };
}

json WorktreeRemoveJson(const std::string& path, const std::string& targetPath, bool force,
                        bool deleteBranch, const std::string& branchName) {
    std::string target = Trim(targetPath);
    if (target.empty()) {
        throw std::runtime_error(UiText("缺少 Worktree 路径。", "Missing worktree path."));
    }
    std::vector<std::string> args = {"worktree", "remove"};
    if (force) args.push_back("--force");
    args.push_back(target);

    auto res = RunGit(path, args, false, 60000);
    if (!res.ok) throw std::runtime_error(res.Text());

    std::string extraOutput;
    if (deleteBranch && !Trim(branchName).empty()) {
        auto delRes = RunGit(path, {"branch", force ? "-D" : "-d", Trim(branchName)}, false, 15000);
        if (!delRes.ok) {
            extraOutput = delRes.Text();
        }
    }

    json list = RepoWorktreesJson(path);
    return json{
        {"ok", true},
        {"removedPath", target},
        {"output", res.Text()},
        {"branchWarning", extraOutput},
        {"worktrees", list["worktrees"]},
    };
}

json WorktreePruneJson(const std::string& path) {
    auto res = RunGit(path, {"worktree", "prune"}, false, 30000);
    if (!res.ok) throw std::runtime_error(res.Text());
    json list = RepoWorktreesJson(path);
    return json{{"ok", true}, {"output", res.Text()}, {"worktrees", list["worktrees"]}};
}

json SplitPatchToWorktreeJson(const std::string& path, const json& params, const Config& config) {
    std::string patch = params.value("patch", std::string{});
    bool sourceStaged = params.value("sourceStaged", false);
    bool removeFromSource = params.value("removeFromSource", true);
    if (Trim(patch).empty()) {
        throw std::runtime_error(UiText("补丁内容为空。", "Patch content is empty."));
    }

    json wtCreated = WorktreeAddJson(path, params, config);
    std::string createdPath = wtCreated.value("path", std::string{});
    std::string branch = wtCreated.value("branch", std::string{});

    try {
        ApplyPatchJson(createdPath, patch, false, false);
    } catch (const std::exception& exc) {
        // Roll back empty worktree if patch failed to apply cleanly.
        RunGit(path, {"worktree", "remove", "--force", createdPath}, false, 30000);
        if (params.value("createBranch", true) && !branch.empty()) {
            RunGit(path, {"branch", "-D", branch}, false, 15000);
        }
        throw std::runtime_error(
            UiText("未能将代码块应用到新工作树：" + std::string(exc.what()),
                   "Failed to apply chunk to new worktree: " + std::string(exc.what())));
    }

    std::string sourceWarn;
    if (removeFromSource) {
        try {
            if (sourceStaged) {
                ApplyPatchJson(path, patch, true, true);
            }
            ApplyPatchJson(path, patch, false, true);
        } catch (const std::exception& exc) {
            sourceWarn = exc.what();
        }
    }

    wtCreated["sourceWarning"] = sourceWarn;
    wtCreated["worktrees"] = RepoWorktreesJson(path)["worktrees"];
    return wtCreated;
}

json RepoRemotesJson(const std::string& path) {
    auto result = RunGitRead(path, {"remote", "-v"}, 15000);
    json remotes = json::array();
    if (!result.ok) return json{{"remotes", remotes}};
    std::unordered_set<std::string> seen;
    for (const auto& line : SplitLines(result.output)) {
        size_t tab = line.find('\t');
        if (tab == std::string::npos) continue;
        std::string name = Trim(line.substr(0, tab));
        if (name.empty() || !seen.insert(name).second) continue;
        std::string rest = Trim(line.substr(tab + 1));
        if (EndsWith(rest, " (fetch)")) rest = Trim(rest.substr(0, rest.size() - 8));
        else if (EndsWith(rest, " (push)")) rest = Trim(rest.substr(0, rest.size() - 7));
        remotes.push_back(json{{"name", name}, {"url", rest}});
    }
    return json{{"remotes", remotes}};
}

}  // namespace gs
