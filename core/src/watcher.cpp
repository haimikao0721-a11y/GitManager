#include "watcher.hpp"
#include "git.hpp"

#include <algorithm>
#include <chrono>
#include <system_error>

namespace gs {

namespace {

constexpr DWORD kWatchBufferBytes = 64 * 1024;
constexpr auto kDebounceWindow = std::chrono::milliseconds(180);
constexpr auto kMaxCoalesceWindow = std::chrono::milliseconds(750);
constexpr auto kLockDeferStep = std::chrono::milliseconds(120);
constexpr auto kMaxLockDeferWindow = std::chrono::milliseconds(1000);

std::string NormalizeRelativePath(const std::string& raw) {
    std::string out = raw;
    std::replace(out.begin(), out.end(), '\\', '/');
    while (StartsWith(out, "./")) out.erase(0, 2);
    while (!out.empty() && out.front() == '/') out.erase(out.begin());
    while (!out.empty() && out.back() == '/') out.pop_back();
    return ToLower(std::move(out));
}

bool HasPathComponent(const std::string& normalizedLower, const std::string& componentLower) {
    if (normalizedLower == componentLower) return true;
    if (StartsWith(normalizedLower, componentLower + "/")) return true;
    if (EndsWith(normalizedLower, "/" + componentLower)) return true;
    return normalizedLower.find("/" + componentLower + "/") != std::string::npos;
}

bool IsIndexLockPath(const std::string& normalizedLower) {
    return normalizedLower == ".git/index.lock";
}

std::string FormatWin32Error(const std::string& prefix, DWORD code) {
    return prefix + ": " + std::system_category().message(static_cast<int>(code));
}

}  // namespace

std::string RepoEventKindToString(RepoEventKind kind) {
    switch (kind) {
        case RepoEventKind::Head: return "head";
        case RepoEventKind::Git: return "git";
        case RepoEventKind::Worktree:
        default: return "worktree";
    }
}

RepoWatchClassification ClassifyWatchedRelativePath(const std::string& relativePath) {
    std::string lower = NormalizeRelativePath(relativePath);
    if (lower.empty() || lower == ".") return {};

    // Ignore dependency caches anywhere in the repository tree.
    if (HasPathComponent(lower, "node_modules")) return {};

    if (lower == ".git") {
        // Bare ".git" directory mtime updates are triggered by ignored internals
        // such as objects/ or index.lock; rely on specific files inside .git/.
        return {};
    }

    if (StartsWith(lower, ".git/")) {
        std::string sub = lower.substr(5);
        if (sub.empty()) return {};

        if (sub == "objects" || StartsWith(sub, "objects/")) return {};
        if (sub == "logs" || StartsWith(sub, "logs/")) return {};
        if (sub == "hooks" || StartsWith(sub, "hooks/")) return {};
        if (sub == "info" || StartsWith(sub, "info/")) return {};
        if (sub == "index.lock" || EndsWith(sub, ".lock") || EndsWith(sub, ".tmp")) return {};
        if (sub == "commit_editmsg" || sub == "merge_msg") return {};

        if (sub == "head" || StartsWith(sub, "refs/heads/") || sub == "packed-refs") {
            return {false, RepoEventKind::Head, true};
        }
        if (StartsWith(sub, "refs/")) {
            return {false, RepoEventKind::Git, false};
        }
        if (sub == "index" || sub == "merge_head" || sub == "cherry_pick_head" ||
            sub == "revert_head" || sub == "rebase_head" || sub == "fetch_head" ||
            sub == "orig_head" || sub == "config" || StartsWith(sub, "rebase-merge/") ||
            StartsWith(sub, "rebase-apply/")) {
            return {false, RepoEventKind::Git, false};
        }
        return {};
    }

    return {false, RepoEventKind::Worktree, false};
}

RepoWatcher::RepoWatcher(std::string repoPath)
    : repoPath_(std::move(repoPath)), repoPathWide_(Utf8ToWide(repoPath_)) {}

RepoWatcher::~RepoWatcher() {
    Stop();
}

bool RepoWatcher::Start(std::string& error) {
    std::lock_guard<std::mutex> stopLock(stopMutex_);
    if (worker_.joinable()) return true;

    stopRequested_ = false;
    watchExternalGitDir_ = false;
    gitDirPath_.clear();
    std::error_code ec;
    fs::path resolvedGitDir = GitDirForRepo(repoPath_);
    if (!resolvedGitDir.empty() && fs::is_directory(resolvedGitDir, ec)) {
        gitDirPath_ = resolvedGitDir;
        fs::path localDotGit = fs::path(repoPathWide_) / L".git";
        if (NormalizeRepoKey(PathToUtf8(resolvedGitDir)) != NormalizeRepoKey(PathToUtf8(localDotGit))) {
            watchExternalGitDir_ = true;
        }
    }

    stopEvent_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    overlappedEvent_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (watchExternalGitDir_) {
        gitOverlappedEvent_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    }
    HANDLE armedEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    auto cleanupHandles = [&]() {
        if (armedEvent) CloseHandle(armedEvent);
        if (gitDirHandle_ != INVALID_HANDLE_VALUE) {
            CloseHandle(gitDirHandle_);
            gitDirHandle_ = INVALID_HANDLE_VALUE;
        }
        if (dirHandle_ != INVALID_HANDLE_VALUE) {
            CloseHandle(dirHandle_);
            dirHandle_ = INVALID_HANDLE_VALUE;
        }
        if (gitOverlappedEvent_) {
            CloseHandle(gitOverlappedEvent_);
            gitOverlappedEvent_ = nullptr;
        }
        if (overlappedEvent_) {
            CloseHandle(overlappedEvent_);
            overlappedEvent_ = nullptr;
        }
        if (stopEvent_) {
            CloseHandle(stopEvent_);
            stopEvent_ = nullptr;
        }
    };
    if (!stopEvent_ || !overlappedEvent_ || !armedEvent ||
        (watchExternalGitDir_ && !gitOverlappedEvent_)) {
        error = FormatWin32Error("Failed to create watcher events", GetLastError());
        cleanupHandles();
        return false;
    }

    dirHandle_ = CreateFileW(
        repoPathWide_.c_str(),
        FILE_LIST_DIRECTORY,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED,
        nullptr);
    if (dirHandle_ == INVALID_HANDLE_VALUE) {
        error = FormatWin32Error("Failed to open repository directory for watching", GetLastError());
        cleanupHandles();
        return false;
    }

    if (watchExternalGitDir_) {
        gitDirHandle_ = CreateFileW(
            gitDirPath_.c_str(),
            FILE_LIST_DIRECTORY,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            nullptr,
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED,
            nullptr);
        if (gitDirHandle_ == INVALID_HANDLE_VALUE) {
            // Non-fatal fallback: keep working tree watcher active even if gitdir cannot be opened.
            watchExternalGitDir_ = false;
            CloseHandle(gitOverlappedEvent_);
            gitOverlappedEvent_ = nullptr;
        }
    }

    try {
        worker_ = std::thread(&RepoWatcher::WorkerLoop, this, armedEvent);
    } catch (const std::exception& exc) {
        error = std::string("Failed to start watcher thread: ") + exc.what();
        cleanupHandles();
        return false;
    }

    WaitForSingleObject(armedEvent, 2000);
    CloseHandle(armedEvent);
    return true;
}

void RepoWatcher::Stop() {
    std::lock_guard<std::mutex> stopLock(stopMutex_);
    {
        std::lock_guard<std::mutex> lock(mutex_);
        stopRequested_ = true;
        if (stopEvent_) SetEvent(stopEvent_);
        cv_.notify_all();
    }

    if (worker_.joinable()) {
        worker_.join();
    }

    if (dirHandle_ != INVALID_HANDLE_VALUE) {
        CloseHandle(dirHandle_);
        dirHandle_ = INVALID_HANDLE_VALUE;
    }
    if (gitDirHandle_ != INVALID_HANDLE_VALUE) {
        CloseHandle(gitDirHandle_);
        gitDirHandle_ = INVALID_HANDLE_VALUE;
    }
    if (overlappedEvent_) {
        CloseHandle(overlappedEvent_);
        overlappedEvent_ = nullptr;
    }
    if (gitOverlappedEvent_) {
        CloseHandle(gitOverlappedEvent_);
        gitOverlappedEvent_ = nullptr;
    }
    if (stopEvent_) {
        CloseHandle(stopEvent_);
        stopEvent_ = nullptr;
    }
}

bool RepoWatcher::IsStopped() const {
    return stopRequested_.load(std::memory_order_acquire);
}

uint64_t RepoWatcher::CurrentSeq() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return seq_;
}

bool RepoWatcher::WaitForEvent(uint64_t afterSeq, RepoChangeEvent& outEvent, int timeoutMs) {
    std::unique_lock<std::mutex> lock(mutex_);
    cv_.wait_for(lock, std::chrono::milliseconds(std::max(1, timeoutMs)), [this, afterSeq]() {
        return stopRequested_.load(std::memory_order_acquire) ||
               RepoWatcherManager::Instance().IsShuttingDown() || seq_ > afterSeq;
    });
    if (stopRequested_.load(std::memory_order_acquire) ||
        RepoWatcherManager::Instance().IsShuttingDown()) {
        return false;
    }
    if (seq_ > afterSeq) {
        outEvent = latestEvent_;
        return true;
    }
    return false;
}

void RepoWatcher::WakeListeners() {
    std::lock_guard<std::mutex> lock(mutex_);
    cv_.notify_all();
}

bool RepoWatcher::IsFreshIndexLockPresent() const {
    fs::path gitBase = gitDirPath_.empty() ? (fs::path(repoPathWide_) / L".git") : gitDirPath_;
    fs::path lockPath = gitBase / L"index.lock";
    WIN32_FILE_ATTRIBUTE_DATA data{};
    if (!GetFileAttributesExW(lockPath.c_str(), GetFileExInfoStandard, &data)) {
        return false;
    }
    FILETIME nowFt{};
    GetSystemTimeAsFileTime(&nowFt);
    ULARGE_INTEGER nowUi{};
    nowUi.LowPart = nowFt.dwLowDateTime;
    nowUi.HighPart = nowFt.dwHighDateTime;
    ULARGE_INTEGER writeUi{};
    writeUi.LowPart = data.ftLastWriteTime.dwLowDateTime;
    writeUi.HighPart = data.ftLastWriteTime.dwHighDateTime;
    if (nowUi.QuadPart <= writeUi.QuadPart) return true;
    // Ignore stale index.lock files older than 2 seconds so worktree updates are never starved.
    constexpr ULONGLONG kTwoSecondsIn100Ns = 2ULL * 10000000ULL;
    return (nowUi.QuadPart - writeUi.QuadPart) < kTwoSecondsIn100Ns;
}

void RepoWatcher::PublishPending(RepoEventKind kind, bool headChanged) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (stopRequested_) return;
    ++seq_;
    latestEvent_ = RepoChangeEvent{
        repoPath_,
        RepoEventKindToString(kind),
        headChanged,
        seq_,
    };
    cv_.notify_all();
}

void RepoWatcher::WorkerLoop(HANDLE armedEvent) {
    constexpr DWORD kNotifyFilter =
        FILE_NOTIFY_CHANGE_FILE_NAME |
        FILE_NOTIFY_CHANGE_DIR_NAME |
        FILE_NOTIFY_CHANGE_SIZE |
        FILE_NOTIFY_CHANGE_LAST_WRITE |
        FILE_NOTIFY_CHANGE_CREATION;

    std::vector<uint8_t> buffer(kWatchBufferBytes);
    std::vector<uint8_t> gitBuffer(watchExternalGitDir_ ? kWatchBufferBytes : 0);
    OVERLAPPED ov{};
    OVERLAPPED gitOv{};

    auto postRead = [&](HANDLE handle, HANDLE ev, std::vector<uint8_t>& buf, OVERLAPPED& targetOv) -> bool {
        ResetEvent(ev);
        ZeroMemory(&targetOv, sizeof(targetOv));
        targetOv.hEvent = ev;
        BOOL ok = ReadDirectoryChangesW(
            handle,
            buf.data(),
            static_cast<DWORD>(buf.size()),
            TRUE,
            kNotifyFilter,
            nullptr,
            &targetOv,
            nullptr);
        if (!ok && GetLastError() != ERROR_IO_PENDING) {
            return false;
        }
        return true;
    };

    bool readActive = postRead(dirHandle_, overlappedEvent_, buffer, ov);
    bool gitReadActive = watchExternalGitDir_ && gitDirHandle_ != INVALID_HANDLE_VALUE
                             ? postRead(gitDirHandle_, gitOverlappedEvent_, gitBuffer, gitOv)
                             : false;
    SetEvent(armedEvent);
    if (!readActive) {
        std::lock_guard<std::mutex> lock(mutex_);
        stopRequested_ = true;
        cv_.notify_all();
        return;
    }

    bool hasPending = false;
    RepoEventKind pendingKind = RepoEventKind::Worktree;
    bool pendingHeadChanged = false;
    std::chrono::steady_clock::time_point firstPendingAt{};
    std::chrono::steady_clock::time_point debounceDeadline{};

    auto recordChange = [&](RepoEventKind kind, bool headChanged) {
        auto now = std::chrono::steady_clock::now();
        if (!hasPending) {
            hasPending = true;
            pendingKind = kind;
            pendingHeadChanged = headChanged;
            firstPendingAt = now;
            debounceDeadline = now + kDebounceWindow;
        } else {
            if (static_cast<int>(kind) > static_cast<int>(pendingKind)) {
                pendingKind = kind;
            }
            pendingHeadChanged = pendingHeadChanged || headChanged;
            auto candidate = now + kDebounceWindow;
            auto cap = firstPendingAt + kMaxCoalesceWindow;
            debounceDeadline = candidate < cap ? candidate : cap;
        }
    };

    auto tryFlush = [&](bool forceWaitCap) {
        if (!hasPending) return;
        auto now = std::chrono::steady_clock::now();
        if (!forceWaitCap && now < debounceDeadline) return;

        // If .git/index.lock is actively held by a short git command, wait briefly
        // until it settles so we emit once the git operation finishes.
        if (IsFreshIndexLockPresent() && now < firstPendingAt + kMaxLockDeferWindow) {
            debounceDeadline = now + kLockDeferStep;
            return;
        }

        PublishPending(pendingKind, pendingHeadChanged);
        hasPending = false;
        pendingKind = RepoEventKind::Worktree;
        pendingHeadChanged = false;
    };

    auto processBuffer = [&](const std::vector<uint8_t>& buf, DWORD bytes, const char* prefix) {
        size_t offset = 0;
        while (offset < bytes) {
            const auto* info = reinterpret_cast<const FILE_NOTIFY_INFORMATION*>(buf.data() + offset);
            std::wstring relWide(info->FileName, info->FileNameLength / sizeof(wchar_t));
            std::string relUtf8 = WideToUtf8(relWide);
            std::string relNorm = NormalizeRelativePath(prefix ? (std::string(prefix) + relUtf8) : relUtf8);

            if (IsIndexLockPath(relNorm)) {
                if (hasPending &&
                    (info->Action == FILE_ACTION_REMOVED || info->Action == FILE_ACTION_RENAMED_OLD_NAME)) {
                    auto settleAt = std::chrono::steady_clock::now() + std::chrono::milliseconds(60);
                    if (settleAt < debounceDeadline) debounceDeadline = settleAt;
                }
            } else {
                RepoWatchClassification cls = ClassifyWatchedRelativePath(relNorm);
                if (!cls.ignore) {
                    recordChange(cls.kind, cls.headChanged);
                }
            }

            if (info->NextEntryOffset == 0) break;
            offset += info->NextEntryOffset;
        }
    };

    for (;;) {
        DWORD timeoutMs = INFINITE;
        if (hasPending) {
            auto now = std::chrono::steady_clock::now();
            if (now >= debounceDeadline) {
                timeoutMs = 0;
            } else {
                auto remaining = std::chrono::duration_cast<std::chrono::milliseconds>(debounceDeadline - now).count();
                timeoutMs = static_cast<DWORD>(std::max<long long>(1, remaining));
            }
        }

        HANDLE handles[3] = {stopEvent_, overlappedEvent_, gitOverlappedEvent_};
        DWORD handleCount = gitReadActive ? 3 : 2;
        DWORD wait = WaitForMultipleObjects(handleCount, handles, FALSE, timeoutMs);
        if (wait == WAIT_OBJECT_0) {
            break;
        }
        if (wait == WAIT_TIMEOUT) {
            tryFlush(false);
            continue;
        }
        if (wait == WAIT_OBJECT_0 + 2 && gitReadActive) {
            DWORD bytes = 0;
            BOOL ovOk = GetOverlappedResult(gitDirHandle_, &gitOv, &bytes, FALSE);
            gitReadActive = false;
            if (!ovOk) {
                if (GetLastError() == ERROR_NOTIFY_ENUM_DIR) {
                    recordChange(RepoEventKind::Head, true);
                }
            } else if (bytes == 0) {
                recordChange(RepoEventKind::Head, true);
            } else {
                processBuffer(gitBuffer, bytes, ".git/");
            }
            gitReadActive = postRead(gitDirHandle_, gitOverlappedEvent_, gitBuffer, gitOv);
            if (hasPending) {
                auto now = std::chrono::steady_clock::now();
                if (now >= firstPendingAt + kMaxCoalesceWindow) {
                    tryFlush(true);
                }
            }
            continue;
        }
        if (wait != WAIT_OBJECT_0 + 1) {
            break;
        }

        DWORD bytes = 0;
        BOOL ovOk = GetOverlappedResult(dirHandle_, &ov, &bytes, FALSE);
        DWORD ovErr = ovOk ? ERROR_SUCCESS : GetLastError();
        readActive = false;

        if (!ovOk) {
            if (ovErr == ERROR_NOTIFY_ENUM_DIR) {
                recordChange(RepoEventKind::Head, true);
            } else {
                break;
            }
        } else if (bytes == 0) {
            // Buffer overflow: treat as a broad repository change.
            recordChange(RepoEventKind::Head, true);
        } else {
            processBuffer(buffer, bytes, nullptr);
        }

        readActive = postRead(dirHandle_, overlappedEvent_, buffer, ov);
        if (!readActive) {
            break;
        }

        if (hasPending) {
            auto now = std::chrono::steady_clock::now();
            if (now >= firstPendingAt + kMaxCoalesceWindow) {
                tryFlush(true);
            }
        }
    }

    if (readActive) {
        CancelIoEx(dirHandle_, &ov);
        DWORD bytes = 0;
        GetOverlappedResult(dirHandle_, &ov, &bytes, TRUE);
    }
    if (gitReadActive) {
        CancelIoEx(gitDirHandle_, &gitOv);
        DWORD bytes = 0;
        GetOverlappedResult(gitDirHandle_, &gitOv, &bytes, TRUE);
    }

    {
        std::lock_guard<std::mutex> lock(mutex_);
        stopRequested_ = true;
        cv_.notify_all();
    }
}

RepoWatcherManager& RepoWatcherManager::Instance() {
    static RepoWatcherManager instance;
    return instance;
}

RepoWatcherManager::~RepoWatcherManager() {
    Shutdown();
}

std::shared_ptr<RepoWatcher> RepoWatcherManager::Acquire(const std::string& repoPath, std::string& error) {
    const std::string key = NormalizeRepoKey(repoPath);
    std::shared_ptr<RepoWatcher> toStart;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (shuttingDown_) {
            error = "Watcher manager is shutting down.";
            return nullptr;
        }
        auto it = entries_.find(key);
        if (it != entries_.end() && it->second.watcher && !it->second.watcher->IsStopped()) {
            it->second.subscribers += 1;
            return it->second.watcher;
        }
        toStart = std::make_shared<RepoWatcher>(repoPath);
    }

    if (!toStart->Start(error)) {
        return nullptr;
    }

    std::shared_ptr<RepoWatcher> duplicateToStop;
    std::shared_ptr<RepoWatcher> active;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (shuttingDown_) {
            duplicateToStop = toStart;
        } else {
            auto it = entries_.find(key);
            if (it != entries_.end() && it->second.watcher && !it->second.watcher->IsStopped()) {
                it->second.subscribers += 1;
                active = it->second.watcher;
                duplicateToStop = toStart;
            } else {
                entries_[key] = Entry{toStart, 1};
                active = toStart;
            }
        }
    }
    if (duplicateToStop) duplicateToStop->Stop();
    return active;
}

void RepoWatcherManager::Release(const std::shared_ptr<RepoWatcher>& watcher) {
    if (!watcher) return;
    std::shared_ptr<RepoWatcher> toStop;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        for (auto it = entries_.begin(); it != entries_.end(); ++it) {
            if (it->second.watcher == watcher) {
                if (it->second.subscribers > 0) {
                    it->second.subscribers -= 1;
                }
                if (it->second.subscribers == 0) {
                    toStop = it->second.watcher;
                    entries_.erase(it);
                }
                break;
            }
        }
    }
    if (toStop) {
        toStop->Stop();
    }
}

void RepoWatcherManager::Shutdown() {
    std::vector<std::shared_ptr<RepoWatcher>> watchers;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        shuttingDown_ = true;
        watchers.reserve(entries_.size());
        for (auto& [key, entry] : entries_) {
            (void)key;
            if (entry.watcher) watchers.push_back(entry.watcher);
        }
        entries_.clear();
    }
    for (const auto& watcher : watchers) {
        watcher->Stop();
    }
}

bool RepoWatcherManager::IsShuttingDown() const {
    return shuttingDown_.load(std::memory_order_acquire);
}

void RepoWatcherManager::ResetForTests() {
    Shutdown();
    std::lock_guard<std::mutex> lock(mutex_);
    shuttingDown_.store(false, std::memory_order_release);
}

}  // namespace gs
