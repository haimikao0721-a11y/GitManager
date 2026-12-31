#pragma once

#include "config.hpp"

#include <cstdint>
#include <memory>
#include <string>

namespace gs {

struct ResourceProfile {
    std::string tier = "balanced";       // low | balanced | high
    unsigned long long totalRamMb = 0;
    unsigned long long availRamMb = 0;
    unsigned long long commitAvailMb = 0;
    unsigned long long vramMb = 0;
    unsigned int logicalCpus = 0;
    bool lowVram = false;
    bool reduceEffects = false;
    int maxConcurrentAgents = 4;
    int outputTailBytes = 262144;
    int thoughtTailBytes = 65536;
    int stepsTail = 400;
    int maxTranscriptBytes = 128 * 1024 * 1024;
    int maxQueuedTasks = 64;
    int sqliteCacheKb = 16384;
    int minFreeRamMb = 768;
    int taskMemoryLimitMb = 3072;
    int terminalScrollback = 8000;
};

// Defaults for each resource tier. High-RAM machines run parallel compilers
// and large ACP agents inside one task job, so keep a generous per-task
// committed-memory ceiling there; low-spec machines stay conservative.
inline void ApplyResourceProfileTier(ResourceProfile& profile) {
    if (profile.tier == "low") {
        profile.maxConcurrentAgents = 2;
        profile.outputTailBytes = 128 * 1024;
        profile.thoughtTailBytes = 32 * 1024;
        profile.stepsTail = 200;
        profile.maxTranscriptBytes = 64 * 1024 * 1024;
        profile.maxQueuedTasks = 32;
        profile.sqliteCacheKb = 8192;
        profile.minFreeRamMb = 1024;
        profile.taskMemoryLimitMb = 2048;
        profile.terminalScrollback = 4000;
    } else if (profile.tier == "balanced") {
        profile.maxConcurrentAgents = 3;
        profile.outputTailBytes = 256 * 1024;
        profile.thoughtTailBytes = 64 * 1024;
        profile.stepsTail = 400;
        profile.maxTranscriptBytes = 128 * 1024 * 1024;
        profile.maxQueuedTasks = 64;
        profile.sqliteCacheKb = 16384;
        profile.minFreeRamMb = 768;
        profile.taskMemoryLimitMb = 4096;
        profile.terminalScrollback = 8000;
    } else {
        profile.maxConcurrentAgents = 4;
        profile.outputTailBytes = 256 * 1024;
        profile.thoughtTailBytes = 64 * 1024;
        profile.stepsTail = 400;
        profile.maxTranscriptBytes = 256 * 1024 * 1024;
        profile.maxQueuedTasks = 64;
        profile.sqliteCacheKb = 16384;
        profile.minFreeRamMb = 512;
        profile.taskMemoryLimitMb = 8192;
        profile.terminalScrollback = 8000;
    }
    profile.reduceEffects = profile.tier == "low" || profile.lowVram;
}

// Process-wide detected resource profile (low-spec friendly defaults).
const ResourceProfile& GetResourceProfile();
json ResourceProfileJson();
void RefreshResourceProfile();

struct RetentionPolicy {
    long long subagentPayloadMs = 30LL * 60 * 1000;
    long long mainPayloadMs = 48LL * 60 * 60 * 1000;
    long long skeletonMs = 30LL * 24 * 60 * 60 * 1000;
    long long graceMs = 10LL * 60 * 1000;
    long long grepMaxDocBytes = 2LL * 1024 * 1024;
    long long grepQuotaBytes = 64LL * 1024 * 1024;
    int maxConcurrentAgents = 0;       // 0 = use profile default
    int admissionMinFreeMb = 0;        // 0 = use profile default
    int taskMemoryLimitMb = 0;         // 0 = use profile default
    int maxTranscriptBytes = 0;        // 0 = use profile default
    int openCodeOutputTokenMax = 0;    // 0 = default 131072
    int subagentContextTokens = 0;     // 0 = default 256000
    std::string profileOverride;       // "", low, balanced, high
};

struct TaskSlotLease {
    bool acquired = false;
    int slot = -1;
};

// SQLite index, retention and shared agent state store.
//
// SQLite stores only metadata/index and lifecycle state; large text and media
// stay on the filesystem (content_index / source_assets hold paths + hashes).
class AgentIndex {
public:
    static AgentIndex& Instance();

    AgentIndex(const AgentIndex&) = delete;
    AgentIndex& operator=(const AgentIndex&) = delete;

    bool Init(const std::string& hostKind = "core", const std::string& pipeName = {});
    bool Ready() const;
    void Shutdown();

    const std::string& HostId() const;
    const std::string& HostKind() const;
    std::string DbPath() const;
    std::string DataDir() const;
    std::string TranscriptPath(const std::string& taskId, const std::string& kind) const;

    json Status();
    json Diagnostics(bool deep = false);
    json BackupDatabase(const std::string& pathIn, std::string* error = nullptr);
    json ListBackups();
    json RestoreDatabase(const std::string& pathOrName, bool confirm,
                         std::string* error = nullptr);
    json CleanupOrphans(bool apply);
    json GetRetention();
    json SetRetention(const json& patch);

    // Shared UI state (terminal tabs/layout, local preferences) stored in the
    // shared SQLite index so every host/window sees the same values.
    json GetClientState();
    json SetClientState(const json& patch);

    // Whether a persisted task may be restored from agent-tasks.json (false
    // when its indexed payload has expired or the row was already purged).
    bool ShouldRestorePersistedTask(const std::string& taskId);

    // Retention / lifecycle
    json Sweep(long long nowMs = 0, bool includeGrep = true);
    bool ArchiveEntity(const std::string& type, const std::string& id, bool archived,
                       std::string* error = nullptr);
    bool DeleteEntity(const std::string& type, const std::string& id, bool force,
                      std::string* error = nullptr);
    bool DeleteThread(const std::string& id, bool force, std::string* error = nullptr);

    // Agent task / thread / node persistence
    void SyncTaskSnapshot(const json& task, bool terminal);
    json SyncContext(const json& snapshots);
    json GetContext(const std::string& threadId);
    json RecordCompaction(const json& params);
    json SyncCheckpoint(const json& params);
    json CaptureCheckpoint(const json& params);
    json CompareCheckpoints(const json& params);
    json RollbackCheckpoint(const json& params);
    std::string FindCheckpointForNode(const std::string& nodeId, json* nodeOut = nullptr);
    json ListCheckpoints(const json& params);
    std::string GetTaskRepoPath(const std::string& taskId);
    std::string GetThreadRepoPath(const std::string& threadId);
    std::string GetSourceRepoPath(const std::string& sourceType, const std::string& sourceId);
    json ValidateCheckpoint(const std::string& checkpointId);
    json RestoreCheckpoint(const std::string& checkpointId, const json& params);
    json UsageReport(const json& params);
    json ExportUsageCsv(const json& params);

    // Cross-host task event mirror
    void RecordTaskEvent(const std::string& event, const json& taskJson);
    long long LatestTaskEventSeq();
    json FetchTaskEventsAfter(long long afterSeq, int limit, bool includeSelf = false);
    json ListThreads(const json& params);
    json GetThread(const std::string& id);
    json Timeline(const std::string& threadId, int limit = 200);
    json ListTasks(const json& params);
    json TasksForUi(const json& params);
    json GetTaskForUi(const std::string& taskId);
    json ListArtifacts(const json& params);
    json ListNodes(const json& params);
    json ReadTranscript(const std::string& taskId, const std::string& kind,
                        long long offset = 0, long long limit = 16000);
    json RestoreNode(const std::string& nodeId, const json& params = json::object());

    // Terminal / evidence / artifact / source asset indexing
    void IndexTerminalBlocks(const std::string& repoPath, const std::string& tabId,
                             const json& blocks);
    void IndexEvidencePacks(const json& packs);
    json SyncFrontendArtifacts(const json& params);
    json IndexSourceAsset(const std::string& path, const std::string& ownerType,
                          const std::string& ownerId, const std::string& kindHint,
                          const std::string& authorAlias = {},
                          const std::string& authorModel = {});
    json ListSourceAssets(const json& params);

    // Global grep (hard 24h TTL)
    json GrepIndex(const std::string& sourceType, const std::string& sourceId,
                   const std::string& title, const std::string& text,
                   const std::string& mime = "text/plain");
    json GrepSearch(const std::string& query, const std::string& mode, int limit,
                    const std::string& sourceType = {});
    json GrepStats();

    // Shared global state view
    json GlobalState();
    bool WriteGlobalState();

    // Resource governance / cross-process slots
    bool AdmissionAllows();
    TaskSlotLease AcquireTaskSlot(const std::string& taskId, int maxSlots);
    void ReleaseTaskSlot(const std::string& taskId);
    json Hosts();

    // Host discovery / IPC proxy routing
    void UpdateHostDiscovery(const std::string& pipeName, const std::string& token);
    bool FindProxyHost(std::string& pipeName, std::string& token, std::string& kind);
    bool GetHostEndpoint(const std::string& hostId, std::string& pipeName,
                         std::string& token, std::string& kind);
    bool GetTaskOwnerHost(const std::string& taskId, std::string& ownerHostId);
    bool HostMeta(const std::string& hostId, std::string& kind, bool& online);
    std::vector<std::string> ActiveTaskOwnerHosts(int limit = 16);

private:
    AgentIndex();
    ~AgentIndex();

    struct Impl;
    std::unique_ptr<Impl> impl_;
};

}  // namespace gs
