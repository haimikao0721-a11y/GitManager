#pragma once

#include "common.hpp"

#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <memory>
#include <mutex>
#include <thread>
#include <unordered_map>

namespace gs {

enum class RepoEventKind {
    Worktree = 0,
    Git = 1,
    Head = 2,
};

struct RepoWatchClassification {
    bool ignore = true;
    RepoEventKind kind = RepoEventKind::Worktree;
    bool headChanged = false;
};

struct RepoChangeEvent {
    std::string path;
    std::string kind;
    bool headChanged = false;
    uint64_t seq = 0;
};

RepoWatchClassification ClassifyWatchedRelativePath(const std::string& relativePath);
std::string RepoEventKindToString(RepoEventKind kind);

class RepoWatcher {
public:
    explicit RepoWatcher(std::string repoPath);
    ~RepoWatcher();

    RepoWatcher(const RepoWatcher&) = delete;
    RepoWatcher& operator=(const RepoWatcher&) = delete;

    bool Start(std::string& error);
    void Stop();

    bool IsStopped() const;
    uint64_t CurrentSeq() const;
    const std::string& RepoPath() const { return repoPath_; }

    bool WaitForEvent(uint64_t afterSeq, RepoChangeEvent& outEvent, int timeoutMs);
    void WakeListeners();

private:
    void WorkerLoop(HANDLE armedEvent);
    bool IsFreshIndexLockPresent() const;
    void PublishPending(RepoEventKind kind, bool headChanged);

    std::string repoPath_;
    std::wstring repoPathWide_;
    fs::path gitDirPath_;
    bool watchExternalGitDir_ = false;

    mutable std::mutex mutex_;
    std::mutex stopMutex_;
    std::condition_variable cv_;
    std::atomic<bool> stopRequested_{false};
    uint64_t seq_ = 0;
    RepoChangeEvent latestEvent_;

    HANDLE dirHandle_ = INVALID_HANDLE_VALUE;
    HANDLE gitDirHandle_ = INVALID_HANDLE_VALUE;
    HANDLE stopEvent_ = nullptr;
    HANDLE overlappedEvent_ = nullptr;
    HANDLE gitOverlappedEvent_ = nullptr;
    std::thread worker_;
};

class RepoWatcherManager {
public:
    static RepoWatcherManager& Instance();

    std::shared_ptr<RepoWatcher> Acquire(const std::string& repoPath, std::string& error);
    void Release(const std::shared_ptr<RepoWatcher>& watcher);

    void Shutdown();
    bool IsShuttingDown() const;
    void ResetForTests();

private:
    RepoWatcherManager() = default;
    ~RepoWatcherManager();

    struct Entry {
        std::shared_ptr<RepoWatcher> watcher;
        size_t subscribers = 0;
    };

    mutable std::mutex mutex_;
    std::atomic<bool> shuttingDown_{false};
    std::unordered_map<std::string, Entry> entries_;
};

}  // namespace gs
