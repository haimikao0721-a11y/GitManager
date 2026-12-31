#pragma once

#include "config.hpp"

#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <memory>
#include <mutex>
#include <unordered_map>
#include <vector>

namespace gs {

json DetectAgentExtension(const AgentExtension& ext);
json DetectAgentExtensions(const Config& config);
json ProbeAgentAcp(const AgentExtension& ext, const std::string& cwd = {},
                   bool loadModels = false, const std::string& requestedAuthMethod = {},
                   bool authOnly = false, int timeoutSec = 45);
json AutoConfigureAgentExtension(const AgentExtension& ext, const std::string& cwd = {});

class AgentTaskManager {
public:
    using EventSink = std::function<void(const json&)>;
    using EventSinkId = std::uint64_t;

    static AgentTaskManager& Instance();

    AgentTaskManager(const AgentTaskManager&) = delete;
    AgentTaskManager& operator=(const AgentTaskManager&) = delete;

    void SetEventSink(EventSink sink);
    EventSinkId AddEventSink(EventSink sink);
    void RemoveEventSink(EventSinkId id);
    void EmitMirroredEvent(const std::string& eventName, const json& taskJson);
    json StartTask(const AgentExtension& ext, const std::string& repoPath,
                   const std::string& prompt, const std::string& filePath = {},
                   const std::string& selectedText = {},
                   const std::string& parentId = {}, const std::string& threadId = {},
                   const std::string& displayPrompt = {},
                   const json& mcpServers = json::array(),
                   const json& configValuesOverride = json::object(),
                   bool autoApprove = false,
                   const json& attachments = json::array(),
                   const std::string& autonomy = "collaborate",
                   const std::string& taskRole = {},
                   const std::string& resumePrompt = {},
                   int contextLimitTokens = 0);
    json ListTasks() const;
    json GetTask(const std::string& id) const;
    bool RespondPermission(const std::string& taskId, const std::string& outcome,
                           const std::string& optionId = {});
    bool CancelTask(const std::string& id);
    bool PauseTask(const std::string& id);
    json RollbackTask(const std::string& id, int steps, std::string& error);
    void CancelAll();
    size_t ClearFinishedTasks(const std::string& repoPath = {});
    void RestoreTasks(const std::string& path, const Config& config);
    void PersistTasks();

private:
    AgentTaskManager() = default;
    ~AgentTaskManager();

    struct TaskState;
    std::shared_ptr<TaskState> FindTaskLocked(const std::string& id) const;
    json TaskToJsonLocked(const TaskState& task) const;
    void EmitEvent(const std::string& eventName, const json& taskJson);
    void RunTaskWorker(std::shared_ptr<TaskState> task);
    void FinishWorker();

    mutable std::mutex mutex_;
    std::unordered_map<std::string, std::shared_ptr<TaskState>> tasks_;
    std::vector<std::string> order_;
    EventSink sink_;
    std::unordered_map<EventSinkId, EventSink> sinks_;
    EventSinkId nextSinkId_ = 1;
    std::atomic<int> activeWorkers_{0};
    std::mutex workerMutex_;
    std::condition_variable workerCv_;
    std::mutex queueMutex_;
    std::condition_variable queueCv_;
    int activeRuns_ = 0;
    static constexpr int kMaxConcurrentRuns = 4;
};

}  // namespace gs
