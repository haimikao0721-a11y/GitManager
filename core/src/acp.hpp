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
                   bool loadModels = false);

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
    json StartTask(const AgentExtension& ext, const std::string& repoPath,
                   const std::string& prompt, const std::string& filePath = {},
                   const std::string& selectedText = {},
                   const std::string& parentId = {}, const std::string& threadId = {},
                   const std::string& displayPrompt = {},
                   const json& mcpServers = json::array(),
                   const json& configValuesOverride = json::object(),
                   bool autoApprove = false,
                   const json& attachments = json::array(),
                   const std::string& autonomy = "collaborate");
    // Legacy direct-RPC follow-up. The desktop UI builds a bounded thread
    // context and calls StartTask; keep this path for external API callers.
    json FollowUpTask(const std::string& parentId, const std::string& prompt,
                      const json& attachments = json::array());
    json ListTasks() const;
    json GetTask(const std::string& id) const;
    bool RespondPermission(const std::string& taskId, const std::string& outcome,
                           const std::string& optionId = {});
    bool CancelTask(const std::string& id);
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
