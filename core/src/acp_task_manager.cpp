#include "acp_internal.hpp"
#include "agent_guardrails.hpp"

namespace gs {

AgentTaskManager& AgentTaskManager::Instance() {
    static AgentTaskManager inst;
    return inst;
}

AgentTaskManager::~AgentTaskManager() {
    CancelAll();
    std::unique_lock<std::mutex> lock(workerMutex_);
    workerCv_.wait(lock, [this]() { return activeWorkers_.load() == 0; });
}

void AgentTaskManager::FinishWorker() {
    activeWorkers_.fetch_sub(1);
    std::lock_guard<std::mutex> lock(workerMutex_);
    workerCv_.notify_all();
}

void AgentTaskManager::SetEventSink(EventSink sink) {
    std::lock_guard<std::mutex> lock(mutex_);
    sink_ = std::move(sink);
}

AgentTaskManager::EventSinkId AgentTaskManager::AddEventSink(EventSink sink) {
    std::lock_guard<std::mutex> lock(mutex_);
    const EventSinkId id = nextSinkId_++;
    sinks_[id] = std::move(sink);
    return id;
}

void AgentTaskManager::RemoveEventSink(EventSinkId id) {
    std::lock_guard<std::mutex> lock(mutex_);
    sinks_.erase(id);
}

void AgentTaskManager::EmitEvent(const std::string& eventName, const json& taskJson) {
    EventSink sinkCopy;
    std::vector<EventSink> sinkCopies;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        sinkCopy = sink_;
        sinkCopies.reserve(sinks_.size());
        for (const auto& [id, sink] : sinks_) {
            (void)id;
            sinkCopies.push_back(sink);
        }
    }
    const json payload{
        {"type", "agent-task-event"},
        {"event", eventName},
        {"task", taskJson},
    };
    if (sinkCopy) sinkCopy(payload);
    for (const auto& sink : sinkCopies) {
        if (sink) sink(payload);
    }
}

void AgentTaskManager::EmitMirroredEvent(const std::string& eventName, const json& taskJson) {
    if (!taskJson.is_object()) return;
    EmitEvent(eventName, taskJson);
}

json AgentTaskManager::TaskToJsonLocked(const TaskState& task) const {
    json steps = task.steps;
    if (steps.is_array() && steps.size() > 400) {
        json recent = json::array();
        for (size_t i = steps.size() - 400; i < steps.size(); ++i) recent.push_back(steps[i]);
        steps = std::move(recent);
    }
    return json{
        {"id", task.id},
        {"alias", task.alias},
        {"extensionId", task.extensionId},
        {"extensionName", task.extensionName},
        {"repoPath", task.repoPath},
        {"filePath", task.filePath},
        {"prompt", task.displayPrompt.empty() ? task.prompt : task.displayPrompt},
        {"parentId", task.parentId},
        {"threadId", task.threadId},
        {"configValues", task.extension.configValues},
        {"status", task.status},
        {"createdAt", task.createdAt},
        {"updatedAt", task.updatedAt},
        {"durationMs", task.durationMs},
        {"generationMs", task.generationMs},
        {"outputText", task.outputText},
        {"thoughtText", task.thoughtText},
        {"stopReason", task.stopReason},
        {"error", task.error},
        {"steps", steps},
        {"attachments", task.attachments},
        {"pendingPermission", task.pendingPermission},
        {"autoApprove", task.autoApprove.load()},
        {"acpSessionId", task.acpSessionId},
        {"role", task.role.empty() ? (task.parentId.empty() ? "main" : "subagent") : task.role},
        {"contextLimitTokens", task.contextLimitTokens},
        {"autonomy", task.autonomy},
        {"autoContinues", task.autoContinues},
        {"maxAutoContinues", task.maxAutoContinues},
        {"outputTruncated", task.transcriptTruncated},
        {"usage", task.usage},
        {"ownerHostId", AgentIndex::Instance().HostId()},
        {"ownerHostKind", AgentIndex::Instance().HostKind()},
        {"ownerHostOnline", true},
        {"selfOwned", true},
        {"crossHost", false},
        {"controlAvailable", true},
    };
}

std::shared_ptr<AgentTaskManager::TaskState> AgentTaskManager::FindTaskLocked(const std::string& id) const {
    auto it = tasks_.find(id);
    return it == tasks_.end() ? nullptr : it->second;
}

json AgentTaskManager::StartTask(const AgentExtension& ext, const std::string& repoPath,
                                 const std::string& prompt, const std::string& filePath,
                                 const std::string& selectedText, const std::string& parentId,
                                 const std::string& threadId, const std::string& displayPrompt,
                                 const json& mcpServers, const json& configValuesOverride,
                                 bool autoApprove, const json& attachments,
                                 const std::string& autonomy, const std::string& taskRole,
                                 const std::string& resumePrompt, int contextLimitTokens) {
    if (!ext.enabled) {
        throw std::runtime_error(UiText("扩展 @" + ext.alias + " 尚未启用，请先在「扩展」页手动登录并启用。",
                                        "Extension @" + ext.alias + " is disabled. Enable and log in from the Extensions page first."));
    }
    if (Trim(prompt).empty()) {
        throw std::runtime_error(UiText("请输入要执行的操作指令。", "Please enter a prompt or command."));
    }

    std::string inheritedSessionId;
    if (!parentId.empty()) {
        std::lock_guard<std::mutex> lock(mutex_);
        auto parent = FindTaskLocked(parentId);
        if (parent) inheritedSessionId = parent->acpSessionId;
    }

    auto task = std::make_shared<TaskState>();
    task->id = "task_" + RandomId().substr(0, 10);
    task->alias = ext.alias;
    task->extensionId = ext.id;
    task->extensionName = ext.name;
    task->repoPath = repoPath;
    task->filePath = filePath;
    task->prompt = Trim(prompt);
    task->displayPrompt = Trim(displayPrompt);
    task->parentId = parentId;
    task->threadId = threadId;
    task->mcpServers = mcpServers;
    task->resumeSessionId = inheritedSessionId;
    task->autoApprove.store(autoApprove);
    task->role = NormalizeTaskRole(taskRole);
    task->resumePrompt = Trim(resumePrompt);
    if (contextLimitTokens < 0) {
        int effectiveContext = 256000;
        try {
            const json retention = AgentIndex::Instance().GetRetention();
            effectiveContext = retention.value("effectiveSubagentContextTokens", effectiveContext);
        } catch (...) {
        }
        task->contextLimitTokens = std::max(0, effectiveContext);
    } else {
        task->contextLimitTokens = std::max(0, contextLimitTokens);
    }
    task->autonomy = NormalizeAutonomy(autonomy);
    task->maxAutoContinues = MaxAutoContinuesFor(task->autonomy);
    task->extension = ext;
    if (configValuesOverride.is_object()) {
        for (auto it = configValuesOverride.begin(); it != configValuesOverride.end(); ++it) {
            if (it.value().is_string()) {
                task->extension.configValues[it.key()] = it.value().get<std::string>();
            }
        }
    }
    task->status = "queued";
    task->createdAt = IsoNow();
    task->updatedAt = task->createdAt;
    task->startedTick = static_cast<long long>(GetTickCount64());
    task->selectedText = selectedText;
    task->attachments = NormalizeAttachments(attachments);

    json snapshot;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        const ResourceProfile& profile = GetResourceProfile();
        size_t queuedCount = 0;
        for (const auto& id : order_) {
            auto found = tasks_.find(id);
            if (found != tasks_.end() && found->second->status == "queued") ++queuedCount;
        }
        if (queuedCount >= static_cast<size_t>(std::max(1, profile.maxQueuedTasks))) {
            throw std::runtime_error(UiText(
                "排队任务过多，请等待当前任务完成或取消部分任务。",
                "Too many queued tasks; wait for running tasks or cancel some before dispatching more."));
        }
        constexpr size_t kMaxRetainedTasks = 200;
        while (order_.size() >= kMaxRetainedTasks) {
            bool removed = false;
            for (auto it = order_.begin(); it != order_.end(); ++it) {
                auto found = tasks_.find(*it);
                if (found == tasks_.end()) {
                    order_.erase(it);
                    removed = true;
                    break;
                }
                const std::string& status = found->second->status;
                if (status == "completed" || status == "failed" || status == "cancelled" || status == "paused") {
                    tasks_.erase(found);
                    order_.erase(it);
                    removed = true;
                    break;
                }
            }
            if (!removed) break;
        }
        tasks_[task->id] = task;
        order_.push_back(task->id);
        snapshot = TaskToJsonLocked(*task);
    }

    EmitEvent("created", snapshot);
    AuditLog("task.start", task->id,
             "alias=@" + ext.alias + " repo=" + repoPath + " autonomy=" + task->autonomy +
                 " autoApprove=" + (autoApprove ? "true" : "false") +
                 " attachments=" + std::to_string(task->attachments.size()));
    PersistTasks();
    AgentIndex::Instance().SyncTaskSnapshot(snapshot, false);
    AgentIndex::Instance().RecordTaskEvent("created", snapshot);
    activeWorkers_.fetch_add(1);
    try {
        task->worker = std::thread([this, task]() { RunTaskWorker(task); });
        task->worker.detach();
    } catch (...) {
        activeWorkers_.fetch_sub(1);
        throw;
    }
    return snapshot;
}

json AgentTaskManager::ListTasks() const {
    std::lock_guard<std::mutex> lock(mutex_);
    json arr = json::array();
    for (auto it = order_.rbegin(); it != order_.rend(); ++it) {
        auto found = tasks_.find(*it);
        if (found != tasks_.end()) {
            arr.push_back(TaskToJsonLocked(*found->second));
        }
    }
    return arr;
}

json AgentTaskManager::GetTask(const std::string& id) const {
    std::lock_guard<std::mutex> lock(mutex_);
    auto task = FindTaskLocked(id);
    if (!task) return nullptr;
    return TaskToJsonLocked(*task);
}

bool AgentTaskManager::RespondPermission(const std::string& taskId, const std::string& outcome,
                                         const std::string& optionId) {
    std::shared_ptr<TaskState> task;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        task = FindTaskLocked(taskId);
    }
    if (!task) return false;
    if (outcome == "auto") {
        task->autoApprove.store(true);
        {
            std::lock_guard<std::mutex> plock(task->permMutex);
            if (!task->permissionAnswered && !task->autoPermissionOptionId.empty()) {
                task->permissionOutcome = "selected";
                task->permissionOptionId = task->autoPermissionOptionId;
                task->permissionAnswered = true;
            }
        }
        task->permCv.notify_all();
        return true;
    }
    {
        std::lock_guard<std::mutex> plock(task->permMutex);
        task->permissionOutcome = (outcome == "selected") ? "selected" : "cancelled";
        task->permissionOptionId = optionId;
        task->permissionAnswered = true;
    }
    task->permCv.notify_all();
    return true;
}

bool AgentTaskManager::CancelTask(const std::string& id) {
    std::shared_ptr<TaskState> task;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        task = FindTaskLocked(id);
    }
    if (!task) return false;
    task->cancelRequested.store(true);
    {
        std::lock_guard<std::mutex> plock(task->permMutex);
        task->permissionOutcome = "cancelled";
        task->permissionAnswered = true;
    }
    task->permCv.notify_all();
    queueCv_.notify_all();
    return true;
}

bool AgentTaskManager::PauseTask(const std::string& id) {
    std::shared_ptr<TaskState> task;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        task = FindTaskLocked(id);
    }
    if (!task) return false;
    if (task->status != "queued" && task->status != "starting" &&
        task->status != "running" && task->status != "waiting_permission") {
        return false;
    }
    task->pauseRequested.store(true);
    {
        std::lock_guard<std::mutex> plock(task->permMutex);
        task->permissionOutcome = "cancelled";
        task->permissionAnswered = true;
    }
    task->permCv.notify_all();
    queueCv_.notify_all();
    return true;
}

json AgentTaskManager::RollbackTask(const std::string& id, int steps, std::string& error) {
    std::vector<std::string> removedIds;
    json targetSnapshot;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        auto current = FindTaskLocked(id);
        if (!current) {
            error = UiText("??????", "Task not found.");
            return nullptr;
        }
        const std::string threadKey = current->threadId.empty() ? current->id : current->threadId;
        auto keyOf = [](const std::shared_ptr<TaskState>& task) {
            return task->threadId.empty() ? task->id : task->threadId;
        };
        std::vector<std::shared_ptr<TaskState>> threadTasks;
        for (const auto& taskId : order_) {
            auto found = FindTaskLocked(taskId);
            if (found && keyOf(found) == threadKey) threadTasks.push_back(found);
        }
        int currentIndex = -1;
        for (size_t i = 0; i < threadTasks.size(); ++i) {
            if (threadTasks[i]->id == id) {
                currentIndex = static_cast<int>(i);
                break;
            }
        }
        if (currentIndex < 0) {
            error = UiText("??????????", "Task does not belong to this session.");
            return nullptr;
        }
        const int count = std::max(1, steps);
        const int targetIndex = currentIndex - count;
        if (targetIndex < 0) {
            error = UiText("????????????", "No earlier turn to roll back to.");
            return nullptr;
        }
        auto isActive = [](const std::string& status) {
            return status == "queued" || status == "starting" || status == "running" ||
                   status == "waiting_permission";
        };
        for (int i = targetIndex + 1; i <= currentIndex; ++i) {
            if (isActive(threadTasks[static_cast<size_t>(i)]->status)) {
                error = UiText("???????????????", "Pause the running task before rolling back.");
                return nullptr;
            }
        }
        std::unordered_set<std::string> removeSet;
        for (int i = targetIndex + 1; i <= currentIndex; ++i) {
            removeSet.insert(threadTasks[static_cast<size_t>(i)]->id);
        }
        for (const auto& taskId : order_) {
            if (removeSet.count(taskId)) {
                removedIds.push_back(taskId);
                tasks_.erase(taskId);
            }
        }
        order_.erase(std::remove_if(order_.begin(), order_.end(),
                                    [&](const std::string& taskId) { return removeSet.count(taskId) > 0; }),
                     order_.end());
        // Force the next follow-up to start a fresh ACP session rebuilt from
        // the trimmed frontend context instead of reloading server-side state
        // that still contains the rolled-back turns.
        threadTasks[static_cast<size_t>(targetIndex)]->acpSessionId.clear();
        threadTasks[static_cast<size_t>(targetIndex)]->resumeSessionId.clear();
        targetSnapshot = TaskToJsonLocked(*threadTasks[static_cast<size_t>(targetIndex)]);
    }
    PersistTasks();
    return json{{"task", targetSnapshot}, {"removed", removedIds}};
}

void AgentTaskManager::CancelAll() {
    std::vector<std::shared_ptr<TaskState>> list;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        for (const auto& [_, t] : tasks_) list.push_back(t);
    }
    for (const auto& t : list) {
        t->cancelRequested.store(true);
        {
            std::lock_guard<std::mutex> plock(t->permMutex);
            t->permissionOutcome = "cancelled";
            t->permissionAnswered = true;
        }
        t->permCv.notify_all();
    }
    queueCv_.notify_all();
}

size_t AgentTaskManager::ClearFinishedTasks(const std::string& repoPath) {
    std::lock_guard<std::mutex> lock(mutex_);
    size_t removed = 0;
    std::vector<std::string> keep;
    keep.reserve(order_.size());
    for (const auto& id : order_) {
        auto it = tasks_.find(id);
        if (it == tasks_.end()) continue;
        const auto& task = *it->second;
        const bool finished = task.status == "completed" || task.status == "failed" ||
                              task.status == "cancelled" || task.status == "paused";
        const bool matchRepo = repoPath.empty() || task.repoPath == repoPath;
        if (finished && matchRepo) {
            tasks_.erase(it);
            ++removed;
        } else {
            keep.push_back(id);
        }
    }
    order_.swap(keep);
    return removed;
}

void AgentTaskManager::PersistTasks() {
    if (g_dataDir.empty()) return;
    json arr = json::array();
    {
        std::lock_guard<std::mutex> lock(mutex_);
        constexpr size_t kPersistLimit = 100;
        for (auto it = order_.rbegin(); it != order_.rend() && arr.size() < kPersistLimit; ++it) {
            auto found = tasks_.find(*it);
            if (found == tasks_.end()) continue;
            json snap = TaskToJsonLocked(*found->second);
            std::string output = snap.value("outputText", std::string{});
            if (output.size() > 16000) {
                output = output.substr(output.size() - 16000);
                snap["outputText"] = output;
            }
            std::string thought = snap.value("thoughtText", std::string{});
            if (thought.size() > 16000) {
                thought = thought.substr(thought.size() - 16000);
                snap["thoughtText"] = thought;
            }
            if (snap.contains("steps") && snap["steps"].is_array() && snap["steps"].size() > 80) {
                json steps = json::array();
                for (size_t i = snap["steps"].size() - 80; i < snap["steps"].size(); ++i) {
                    steps.push_back(snap["steps"][i]);
                }
                snap["steps"] = std::move(steps);
            }
            arr.push_back(std::move(snap));
        }
    }
    try {
        static std::mutex persistMutex;
        std::lock_guard<std::mutex> persistLock(persistMutex);
        fs::path path = PathFromUtf8(g_dataDir) / L"agent-tasks.json";
        WriteFileAtomic(path, arr.dump(-1, ' ', false, json::error_handler_t::replace));
    } catch (...) {
    }
}

void AgentTaskManager::RestoreTasks(const std::string& path, const Config& config) {
    bool pruned = false;
    try {
        if (path.empty() || !fs::exists(PathFromUtf8(path))) return;
        json parsed = json::parse(ReadFileUtf8(PathFromUtf8(path)));
        if (!parsed.is_array()) return;
        std::lock_guard<std::mutex> lock(mutex_);
        constexpr size_t kRestoreLimit = 100;
        std::vector<std::shared_ptr<TaskState>> restored;
        for (auto it = parsed.rbegin(); it != parsed.rend() && restored.size() < kRestoreLimit; ++it) {
            if (!it->is_object()) continue;
            const json& obj = *it;
            std::string id = obj.value("id", "");
            if (id.empty() || tasks_.count(id)) continue;
            if (!AgentIndex::Instance().ShouldRestorePersistedTask(id)) {
                pruned = true;
                continue;
            }
            auto task = std::make_shared<TaskState>();
            task->id = id;
            task->alias = obj.value("alias", "");
            task->extensionId = obj.value("extensionId", "");
            task->extensionName = obj.value("extensionName", task->alias);
            task->repoPath = obj.value("repoPath", "");
            task->filePath = obj.value("filePath", "");
            task->prompt = obj.value("prompt", "");
            task->displayPrompt = task->prompt;
            task->parentId = obj.value("parentId", "");
            task->threadId = obj.value("threadId", "");
            task->createdAt = obj.value("createdAt", IsoNow());
            task->updatedAt = obj.value("updatedAt", task->createdAt);
            task->durationMs = obj.value("durationMs", 0LL);
            task->generationMs = obj.value("generationMs", 0LL);
            task->outputText = obj.value("outputText", "");
            task->thoughtText = obj.value("thoughtText", "");
            task->stopReason = obj.value("stopReason", "");
            task->error = obj.value("error", "");
            task->status = obj.value("status", "failed");
            if (task->status == "queued" || task->status == "starting" ||
                task->status == "running" || task->status == "waiting_permission") {
                task->status = "failed";
                if (task->error.empty()) {
                    task->error = UiText("应用在任务完成前退出，任务已标记为中断。",
                                         "The app exited before the task finished; marked as interrupted.");
                }
            }
            if (obj.contains("steps") && obj["steps"].is_array()) task->steps = obj["steps"];
            if (obj.contains("attachments") && obj["attachments"].is_array()) {
                task->attachments = obj["attachments"];
            }
            if (obj.contains("usage")) task->usage = obj["usage"];
            task->role = NormalizeTaskRole(obj.value("role", ""));
            task->autoApprove.store(obj.value("autoApprove", false));
            task->acpSessionId = obj.value("acpSessionId", "");
            task->autonomy = NormalizeAutonomy(obj.value("autonomy", "collaborate"));
            task->maxAutoContinues = MaxAutoContinuesFor(task->autonomy);
            task->autoContinues = obj.value("autoContinues", 0);
            bool foundExtension = false;
            for (const auto& ext : config.agentExtensions) {
                if (IEquals(ext.id, task->extensionId) || IEquals(ext.alias, task->alias)) {
                    task->extension = ext;
                    foundExtension = true;
                    break;
                }
            }
            if (!foundExtension) {
                task->extension.id = task->extensionId;
                task->extension.alias = task->alias;
                task->extension.name = task->extensionName;
                task->extension.enabled = false;
            }
            if (obj.contains("configValues") && obj["configValues"].is_object()) {
                for (auto cf = obj["configValues"].begin(); cf != obj["configValues"].end(); ++cf) {
                    if (cf.value().is_string()) {
                        task->extension.configValues[cf.key()] = cf.value().get<std::string>();
                    }
                }
            }
            tasks_[task->id] = task;
            order_.push_back(task->id);
            restored.push_back(task);
        }
    } catch (...) {
        return;
    }
    if (pruned) PersistTasks();
}

void AgentTaskManager::RunTaskWorker(std::shared_ptr<TaskState> task) {
    struct WorkerDone {
        AgentTaskManager* self;
        ~WorkerDone() { self->FinishWorker(); }
    } workerDone{this};

    auto stopRequested = [&]() {
        return task->cancelRequested.load() || task->pauseRequested.load();
    };
    auto interruptedName = [&]() {
        return task->cancelRequested.load() ? "cancelled" : "paused";
    };
    auto interruptedStatus = [&]() {
        return task->cancelRequested.load() ? "cancelled" : "paused";
    };
    const ResourceProfile& profile = GetResourceProfile();
    int taskTranscriptLimitBytes = profile.maxTranscriptBytes;
    try {
        const json retention = AgentIndex::Instance().GetRetention();
        taskTranscriptLimitBytes =
            retention.value("effectiveMaxTranscriptBytes", taskTranscriptLimitBytes);
    } catch (...) {
    }
    size_t transcriptBytesWritten = 0;
    bool transcriptLimitReached = false;
    bool transcriptLimitNotified = false;
    auto trimTaskMemory = [&]() {
        if (task->outputText.size() > static_cast<size_t>(profile.outputTailBytes)) {
            task->outputText.erase(0, task->outputText.size() - static_cast<size_t>(profile.outputTailBytes));
        }
        if (task->thoughtText.size() > static_cast<size_t>(profile.thoughtTailBytes)) {
            task->thoughtText.erase(0, task->thoughtText.size() - static_cast<size_t>(profile.thoughtTailBytes));
        }
        if (task->steps.is_array() && task->steps.size() > static_cast<size_t>(profile.stepsTail)) {
            json trimmed = json::array();
            const size_t start = task->steps.size() - static_cast<size_t>(profile.stepsTail);
            for (size_t i = start; i < task->steps.size(); ++i) trimmed.push_back(task->steps[i]);
            task->steps = std::move(trimmed);
        }
    };
    auto closeTranscripts = [&]() {
        if (task->transcriptOut.is_open()) {
            task->transcriptOut.flush();
            task->transcriptOut.close();
        }
        if (task->transcriptThought.is_open()) {
            task->transcriptThought.flush();
            task->transcriptThought.close();
        }
    };
    auto appendTranscript = [&](const std::string& kind, const std::string& chunk) {
        if (chunk.empty()) return;
        std::ofstream& stream = kind == "thought" ? task->transcriptThought : task->transcriptOut;
        if (!stream.is_open()) return;
        size_t allowed = chunk.size();
        if (taskTranscriptLimitBytes > 0) {
            const size_t limit = static_cast<size_t>(taskTranscriptLimitBytes);
            if (transcriptBytesWritten >= limit) {
                transcriptLimitReached = true;
                return;
            }
            allowed = std::min(chunk.size(), limit - transcriptBytesWritten);
        }
        std::string payload = chunk;
        if (allowed < chunk.size()) {
            payload.assign(chunk.data(), allowed);
            payload = TrimIncompleteUtf8Suffix(std::move(payload));
            transcriptLimitReached = true;
        }
        if (!payload.empty()) {
            stream.write(payload.data(), static_cast<std::streamsize>(payload.size()));
            if (!stream) stream.clear();
            transcriptBytesWritten += payload.size();
        }
    };
    long long lastStreamEmitTick = 0;
    auto updateAndEmit = [&](const std::string& eventName, const std::function<void()>& fn) {
        const bool terminalEvent = eventName == "completed" || eventName == "failed" ||
                                   eventName == "cancelled" || eventName == "paused";
        const bool streamEvent = eventName == "chunk" || eventName == "thought";
        json snap;
        bool emitEvent = true;
        bool persistStatusSnapshot = false;
        {
            std::lock_guard<std::mutex> lock(mutex_);
            const std::string previousStatus = task->status;
            fn();
            if (transcriptLimitReached && !transcriptLimitNotified) {
                transcriptLimitNotified = true;
                task->transcriptTruncated = true;
                if (task->steps.is_array()) {
                    task->steps.push_back(json{
                        {"toolCallId", "transcript-truncated"},
                        {"title", UiText("输出超过单任务 transcript 上限，后续内容已截断",
                                          "Output exceeded the per-task transcript limit; further output was truncated")},
                        {"status", "failed"},
                    });
                }
            }
            trimTaskMemory();
            task->updatedAt = IsoNow();
            task->durationMs = static_cast<long long>(GetTickCount64()) - task->startedTick;
            const long long nowTick = static_cast<long long>(GetTickCount64());
            const bool statusChanged = task->status != previousStatus;
            if (streamEvent && lastStreamEmitTick > 0 && nowTick - lastStreamEmitTick < 100) {
                // Coalesce streaming updates: still update bounded in-memory state,
                // but skip snapshot serialization/emission until the next window.
                emitEvent = false;
            } else {
                if (streamEvent) lastStreamEmitTick = nowTick;
                snap = TaskToJsonLocked(*task);
                if (terminalEvent) {
                    // Persist the terminal snapshot before releasing the task lock so
                    // any client observing the final status also sees the index row,
                    // transcript refs and usage data atomically.
                    closeTranscripts();
                    AgentIndex::Instance().SyncTaskSnapshot(snap, true);
                } else if (statusChanged || eventName == "permission_required") {
                    // Keep the index/DB status in step with every non-terminal
                    // transition (queued -> starting -> running -> waiting_permission
                    // -> running) instead of leaving rows stuck at the created state.
                    AgentIndex::Instance().SyncTaskSnapshot(snap, false);
                    persistStatusSnapshot = true;
                }
            }
        }
        if (!emitEvent) return;
        EmitEvent(eventName, snap);
        if (!streamEvent) {
            AgentIndex::Instance().RecordTaskEvent(eventName, snap);
        }
        if (terminalEvent) {
            AuditLog("task." + eventName, task->id,
                     "status=" + task->status + " stop=" + task->stopReason +
                         " autoContinues=" + std::to_string(task->autoContinues) +
                         " error=" + task->error);
            PersistTasks();
        } else if (persistStatusSnapshot) {
            PersistTasks();
        }
    };

    int maxConcurrent = std::max(1, profile.maxConcurrentAgents);
    try {
        const json retention = AgentIndex::Instance().GetRetention();
        maxConcurrent = std::clamp(retention.value("effectiveMaxConcurrentAgents", maxConcurrent), 1, 8);
    } catch (...) {
    }
    bool slotReady = false;
    {
        std::unique_lock<std::mutex> lock(queueMutex_);
        while (!stopRequested()) {
            if (activeRuns_ < maxConcurrent) {
                bool admitted = true;
                if (AgentIndex::Instance().Ready()) {
                    admitted = AgentIndex::Instance().AdmissionAllows();
                    if (admitted) {
                        const TaskSlotLease lease =
                            AgentIndex::Instance().AcquireTaskSlot(task->id, maxConcurrent);
                        admitted = lease.acquired;
                    }
                }
                if (admitted) {
                    ++activeRuns_;
                    slotReady = true;
                    break;
                }
            }
            queueCv_.wait_for(lock, std::chrono::milliseconds(250));
        }
    }
    if (!slotReady) {
        const bool paused = task->pauseRequested.load() && !task->cancelRequested.load();
        closeTranscripts();
        updateAndEmit(paused ? "paused" : "cancelled", [&]() {
            task->status = paused ? "paused" : "cancelled";
            task->pendingPermission = nullptr;
            if (paused) {
                task->stopReason = "paused";
            } else if (task->error.empty()) {
                task->error = UiText("任务在排队时被取消。", "Task cancelled while queued.");
            }
        });
        return;
    }
    struct RunSlot {
        std::mutex* mutex;
        std::condition_variable* cv;
        int* active;
        std::string taskId;
        ~RunSlot() {
            AgentIndex::Instance().ReleaseTaskSlot(taskId);
            {
                std::lock_guard<std::mutex> lock(*mutex);
                --(*active);
            }
            cv->notify_one();
        }
    } runSlot{&queueMutex_, &queueCv_, &activeRuns_, task->id};
    updateAndEmit("update", [&]() { task->status = "starting"; });

    // Stream output/thought to transcript files; memory only keeps bounded tails.
    try {
        if (AgentIndex::Instance().Ready()) {
            task->transcriptOut.open(PathFromUtf8(AgentIndex::Instance().TranscriptPath(task->id, "output")),
                                     std::ios::binary | std::ios::trunc);
            task->transcriptThought.open(PathFromUtf8(AgentIndex::Instance().TranscriptPath(task->id, "thought")),
                                         std::ios::binary | std::ios::trunc);
        }
    } catch (...) {
    }

    ResolvedExe resolved = ResolveCommandTarget(task->extension.command);
    if (resolved.path.empty()) {
        updateAndEmit("failed", [&]() {
            task->status = "failed";
            task->error = UiText("找不到扩展命令：" + task->extension.command + "，请先在扩展页完成安装。",
                                 "Extension executable not found: " + task->extension.command);
        });
        return;
    }

    AcpSubprocess proc;
    std::string startErr;
    if (!proc.Start(resolved, task->extension.acpArgs, task->repoPath, startErr,
                    AcpExtraEnvironment(task->extension, task->contextLimitTokens))) {
        updateAndEmit("failed", [&]() {
            task->status = "failed";
            task->error = startErr;
        });
        return;
    }

    int taskMemoryLimitMb = profile.taskMemoryLimitMb;
    try {
        const json retention = AgentIndex::Instance().GetRetention();
        taskMemoryLimitMb =
            retention.value("effectiveTaskMemoryLimitMb", taskMemoryLimitMb);
    } catch (...) {
    }
    long long memoryOverSinceTick = 0;
    auto memoryExceeded = [&]() -> bool {
        if (taskMemoryLimitMb <= 0) return false;
        const unsigned long long limitBytes =
            static_cast<unsigned long long>(taskMemoryLimitMb) * 1024ULL * 1024ULL;
        const unsigned long long usage = proc.CurrentMemoryBytes();
        if (usage <= limitBytes) {
            memoryOverSinceTick = 0;
            return false;
        }
        // Tiny ceilings (diagnostics/tests or 1MB-style limits) trip at once.
        if (taskMemoryLimitMb <= 1024) return true;
        const long long nowTick = static_cast<long long>(GetTickCount64());
        if (memoryOverSinceTick == 0) {
            memoryOverSinceTick = nowTick;
            return false;
        }
        // For normal profile ceilings require the over-limit state to persist
        // so a short parallel compile/test child burst does not kill the agent.
        return nowTick - memoryOverSinceTick >= 2000;
    };
    auto memoryLimitError = [&]() {
        return UiText("任务内存占用超过限制（" + std::to_string(taskMemoryLimitMb) +
                          " MB），已终止以保护系统稳定。",
                      "Task memory usage exceeded the limit (" + std::to_string(taskMemoryLimitMb) +
                          " MB); terminated to protect system stability.");
    };

    auto waitResponse = [&](int reqId, std::string& errOut, json& resultOut,
                            int timeoutSec = 25) -> bool {
        auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(timeoutSec);
        while (!stopRequested() && std::chrono::steady_clock::now() < deadline) {
            if (memoryExceeded()) {
                errOut = memoryLimitError();
                return false;
            }
            std::string line;
            bool eof = false;
            if (!proc.NextLine(line, eof, 200)) {
                if (eof) {
                    errOut = UiText("ACP 进程意外退出。", "ACP process exited unexpectedly.");
                    return false;
                }
                continue;
            }
            try {
                json msg = json::parse(line);
                if (!msg.is_object()) continue;
                if (msg.contains("id") && msg["id"].is_number_integer() && msg["id"].get<int>() == reqId) {
                    if (msg.contains("error")) {
                        errOut = msg["error"].value("message", "ACP RPC error");
                        return false;
                    }
                    resultOut = msg.value("result", json::object());
                    return true;
                }
            } catch (...) {
            }
        }
        const bool pausedNow = task->pauseRequested.load() && !task->cancelRequested.load();
        errOut = stopRequested()
                     ? (pausedNow ? UiText("任务已暂停。", "Task paused.")
                                  : UiText("任务已取消。", "Task cancelled."))
                     : UiText("ACP 响应超时。", "ACP response timeout.");
        return false;
    };

    // 1. initialize
    json initReq{
        {"jsonrpc", "2.0"},
        {"id", 1},
        {"method", "initialize"},
        {"params", {
            {"protocolVersion", 1},
            {"clientCapabilities", {
                {"auth", {{"terminal", true}}},
                {"fs", {{"readTextFile", true}, {"writeTextFile", true}}},
                {"terminal", true},
                {"_meta", {{"terminal-auth", true}}}
            }},
            {"clientInfo", {{"name", "git-manager"}, {"title", "Git管理器"}, {"version", GITMANAGER_VERSION}}}
        }}
    };
    if (!proc.WriteJsonLine(initReq)) {
        updateAndEmit("failed", [&]() {
            task->status = "failed";
            task->error = UiText("发送 ACP initialize 失败。", "Failed to send ACP initialize.");
        });
        return;
    }
    std::string stepErr;
    json initRes;
    if (!waitResponse(1, stepErr, initRes, 60)) {
        updateAndEmit(stopRequested() ? interruptedName() : "failed", [&]() {
            task->status = stopRequested() ? interruptedStatus() : "failed";
            if (stopRequested() && task->pauseRequested.load() && !task->cancelRequested.load()) {
                task->stopReason = "paused";
            } else {
                task->error = stepErr;
            }
        });
        return;
    }

    json promptCapabilities = json::object();
    bool loadSessionCapable = false;
    if (initRes.contains("agentCapabilities") && initRes["agentCapabilities"].is_object()) {
        const json& agentCaps = initRes["agentCapabilities"];
        if (agentCaps.contains("promptCapabilities") && agentCaps["promptCapabilities"].is_object()) {
            promptCapabilities = agentCaps["promptCapabilities"];
        }
        loadSessionCapable = agentCaps.value("loadSession", false);
    }

    int nextRequestId = 2;
    std::string methodId = PickAuthMethodId(initRes.value("authMethods", json::array()), {}, false);
    if (!methodId.empty()) {
        int authReqId = nextRequestId++;
        json authReq{
            {"jsonrpc", "2.0"},
            {"id", authReqId},
            {"method", "authenticate"},
            {"params", {
                {"methodId", methodId},
                {"_meta", AuthMetaForMethod(methodId)},
            }},
        };
        if (!proc.WriteJsonLine(authReq)) {
            updateAndEmit("failed", [&]() {
                task->status = "failed";
                task->error = UiText("发送 ACP authenticate 失败。", "Failed to send ACP authenticate.");
            });
            return;
        }
        json authRes;
        if (!waitResponse(authReqId, stepErr, authRes, 60)) {
            std::string loginHint = task->extension.loginCommand.empty()
                                        ? ""
                                        : ("\n" + UiText("可尝试在扩展页点击“终端登录”执行：",
                                                         "Try logging in via: ") +
                                           task->extension.loginCommand);
            updateAndEmit(stopRequested() ? interruptedName() : "failed", [&]() {
                task->status = stopRequested() ? interruptedStatus() : "failed";
                if (stopRequested() && task->pauseRequested.load() && !task->cancelRequested.load()) {
                    task->stopReason = "paused";
                } else {
                    task->error = stepErr + loginHint;
                }
            });
            return;
        }
    }
    // If only terminal auth methods are advertised (for example OpenCode's
    // legacy `_meta.terminal-auth` flow), skip authenticate and let
    // session/new decide whether existing credentials are usable.

    // 2. resume the previous thread when the agent supports session/load,
    // otherwise create a fresh ACP session.
    std::string cwd = task->repoPath.empty() ? fs::current_path().string() : task->repoPath;
    std::string sessionId;
    json sessRes = json::object();
    bool resumed = false;
    if (loadSessionCapable && !task->resumeSessionId.empty()) {
        int loadReqId = nextRequestId++;
        json loadReq{
            {"jsonrpc", "2.0"},
            {"id", loadReqId},
            {"method", "session/load"},
            {"params", {
                {"sessionId", task->resumeSessionId},
                {"cwd", cwd},
                {"mcpServers", task->mcpServers}
            }}
        };
        if (proc.WriteJsonLine(loadReq)) {
            json loadRes;
            if (waitResponse(loadReqId, stepErr, loadRes, 45)) {
                sessionId = loadRes.value("sessionId", task->resumeSessionId);
                if (!sessionId.empty()) {
                    sessRes = loadRes;
                    resumed = true;
                    updateAndEmit("update", [&]() {
                        task->steps.push_back(json{
                            {"toolCallId", "session-resume"},
                            {"title", UiText("恢复 ACP 会话", "Resumed ACP session")},
                            {"status", "completed"},
                        });
                    });
                }
            }
        }
        if (!resumed && stopRequested()) {
            updateAndEmit(interruptedName(), [&]() {
                task->status = interruptedStatus();
                task->pendingPermission = nullptr;
                if (task->pauseRequested.load() && !task->cancelRequested.load()) {
                    task->stopReason = "paused";
                }
            });
            return;
        }
    }
    if (!resumed) {
        int sessionReqId = nextRequestId++;
        json sessReq{
            {"jsonrpc", "2.0"},
            {"id", sessionReqId},
            {"method", "session/new"},
            {"params", {
                {"cwd", cwd},
                {"mcpServers", task->mcpServers}
            }}
        };
        if (!proc.WriteJsonLine(sessReq)) {
            updateAndEmit("failed", [&]() {
                task->status = "failed";
                task->error = UiText("创建 ACP 会话失败。", "Failed to send ACP session/new.");
            });
            return;
        }
        if (!waitResponse(sessionReqId, stepErr, sessRes, 45)) {
            std::string loginHint = task->extension.loginCommand.empty()
                                        ? ""
                                        : ("\n" + UiText("可尝试在扩展页点击“终端登录”执行：", "Try logging in via: ") +
                                           task->extension.loginCommand);
            updateAndEmit(stopRequested() ? interruptedName() : "failed", [&]() {
                task->status = stopRequested() ? interruptedStatus() : "failed";
                if (stopRequested() && task->pauseRequested.load() && !task->cancelRequested.load()) {
                    task->stopReason = "paused";
                } else {
                    task->error = stepErr + loginHint;
                }
            });
            return;
        }
        sessionId = sessRes.value("sessionId", "");
        if (sessionId.empty()) {
            updateAndEmit("failed", [&]() {
                task->status = "failed";
                task->error = UiText("ACP 未返回有效 sessionId。", "ACP returned empty sessionId.");
            });
            return;
        }
    }
    updateAndEmit("update", [&]() { task->acpSessionId = sessionId; });

    // Prefer a high-execution session mode (build/code/agent) over ask/plan.
    std::string targetMode = PickSessionMode(sessRes.value("modes", json::object()), task->autonomy);
    if (!targetMode.empty()) {
        int modeReqId = nextRequestId++;
        json modeReq{
            {"jsonrpc", "2.0"},
            {"id", modeReqId},
            {"method", "session/set_mode"},
            {"params", {
                {"sessionId", sessionId},
                {"modeId", targetMode}
            }}
        };
        if (proc.WriteJsonLine(modeReq)) {
            json modeRes;
            if (waitResponse(modeReqId, stepErr, modeRes, 15)) {
                updateAndEmit("update", [&]() {
                    task->steps.push_back(json{
                        {"toolCallId", "session-mode"},
                        {"title", UiText("会话模式：" + targetMode, "Session mode: " + targetMode)},
                        {"status", "completed"},
                    });
                });
            } else {
                updateAndEmit("update", [&]() {
                    task->steps.push_back(json{
                        {"toolCallId", "session-mode"},
                        {"title", UiText("切换会话模式失败：" + stepErr,
                                         "Failed to set session mode: " + stepErr)},
                        {"status", "failed"},
                    });
                });
            }
        }
    }

    // Apply model first: adapters such as OpenCode only expose dependent
    // options (effort/reasoning) after the model is applied. Config values are
    // stored in a std::map, so alphabetical order would otherwise send
    // `effort` before `model` and silently fail to set high/low/max.
    std::vector<std::pair<std::string, std::string>> configEntries;
    for (const auto& [configId, configValue] : task->extension.configValues) {
        if (configId.empty() || configValue.empty()) continue;
        configEntries.emplace_back(configId, configValue);
    }
    std::stable_sort(configEntries.begin(), configEntries.end(),
                     [](const auto& left, const auto& right) {
                         auto priority = [](const std::string& id) {
                             if (id == "model") return 0;
                             if (id == "effort" || id == "reasoning_effort" ||
                                 id == "thinking" || id == "reason") {
                                 return 2;
                             }
                             return 1;
                         };
                         return priority(left.first) < priority(right.first);
                     });
    // Apply selected model / mode / reasoning effort before the first prompt.
    for (const auto& [configId, configValue] : configEntries) {
        int configReqId = nextRequestId++;
        json configReq{
            {"jsonrpc", "2.0"},
            {"id", configReqId},
            {"method", "session/set_config_option"},
            {"params", {
                {"sessionId", sessionId},
                {"configId", configId},
                {"value", configValue}
            }}
        };
        if (!proc.WriteJsonLine(configReq)) {
            updateAndEmit("update", [&]() {
                task->steps.push_back(json{
                    {"toolCallId", "config:" + configId},
                    {"title", "设置 " + configId + " 失败"},
                    {"status", "failed"},
                });
            });
            break;
        }
        json configRes;
        if (!waitResponse(configReqId, stepErr, configRes, 15)) {
            updateAndEmit("update", [&]() {
                task->steps.push_back(json{
                    {"toolCallId", "config:" + configId},
                    {"title", "设置 " + configId + " 失败：" + stepErr},
                    {"status", "failed"},
                });
            });
        }
    }

    updateAndEmit("running", [&]() {
        task->status = "running";
    });

    // 3. session/prompt
    // When an existing provider session was loaded successfully, its own
    // history already contains the earlier turns; send only the raw follow-up
    // (resumePrompt) instead of also injecting the synthesized bounded context.
    const std::string basePrompt =
        (resumed && !task->resumePrompt.empty()) ? task->resumePrompt : task->prompt;
    std::string fullPrompt = basePrompt;
    if (!task->filePath.empty()) {
        fullPrompt = "Context file: " + task->filePath + "\n";
        if (!task->selectedText.empty()) {
            fullPrompt += "Selected snippet:\n```\n" + task->selectedText + "\n```\n";
        }
        fullPrompt += "\nUser instruction:\n" + basePrompt;
    }
    fullPrompt = BuildAutonomyPreamble(task->autonomy) + BuildGuardrailsPreamble() + fullPrompt;

    fs::path repoRootPath = PathFromUtf8(cwd);
    std::string turnPrompt = fullPrompt;
    bool includeAttachments = true;

    // Track time spent actively streaming model output. Gaps between chunks
    // are accumulated during a generation burst and reset on tool calls,
    // permissions and new prompts, so the UI's tok/s reflects decode speed
    // instead of whole-task wall time (queueing, tools, permission waits).
    std::chrono::steady_clock::time_point lastStreamAt;
    bool hasLastStreamAt = false;
    constexpr long long kStreamGapCapMs = 5000;
    auto takeStreamGapMs = [&]() -> long long {
        const auto now = std::chrono::steady_clock::now();
        long long gapMs = 0;
        if (hasLastStreamAt) {
            gapMs = std::chrono::duration_cast<std::chrono::milliseconds>(now - lastStreamAt).count();
            if (gapMs < 0 || gapMs > kStreamGapCapMs) gapMs = 0;
        }
        lastStreamAt = now;
        hasLastStreamAt = true;
        return gapMs;
    };

    // 4. Stream loop until the prompt request completes or cancellation.
    // ACP keeps the session alive for the whole worker, so an auto-continue
    // can issue another prompt without losing the agent's in-session context.
    while (!stopRequested()) {
        hasLastStreamAt = false;
        json promptBlocks = json::array();
        promptBlocks.push_back(json{{"type", "text"}, {"text", turnPrompt}});
        if (includeAttachments) {
            for (const auto& block : BuildAttachmentBlocks(task->attachments, promptCapabilities)) {
                promptBlocks.push_back(block);
            }
        }

        const int promptReqId = nextRequestId++;
        json promptReq{
            {"jsonrpc", "2.0"},
            {"id", promptReqId},
            {"method", "session/prompt"},
            {"params", {
                {"sessionId", sessionId},
                {"prompt", promptBlocks}
            }}
        };
        if (!proc.WriteJsonLine(promptReq)) {
            updateAndEmit("failed", [&]() {
                task->status = "failed";
                task->error = UiText("发送指令到 ACP 失败。", "Failed to send prompt to ACP.");
            });
            return;
        }
        includeAttachments = false;
        std::string turnOutput;
        bool continueTurn = false;

        while (!stopRequested() && !continueTurn) {
            if (memoryExceeded()) {
                updateAndEmit("failed", [&]() {
                    task->status = "failed";
                    task->error = memoryLimitError();
                });
                return;
            }
            std::string line;
            bool eof = false;
            if (!proc.NextLine(line, eof, 500)) {
                if (eof) {
                    updateAndEmit("failed", [&]() {
                        task->status = "failed";
                        if (task->error.empty()) {
                            task->error = UiText("ACP 进程在任务完成前退出。", "ACP agent exited before completing the turn.");
                        }
                    });
                    return;
                }
                continue;
            }

            json msg;
            try {
                msg = json::parse(line);
            } catch (...) {
                continue;
            }
            if (!msg.is_object()) continue;

            // Prompt turn completed?
            if (msg.contains("id") && msg["id"].is_number_integer() && msg["id"].get<int>() == promptReqId) {
                hasLastStreamAt = false;
                if (msg.contains("error")) {
                    updateAndEmit("failed", [&]() {
                        task->status = "failed";
                        task->error = msg["error"].value("message", "ACP prompt failed");
                    });
                    return;
                }
                json res = msg.value("result", json::object());
                std::string stopReason = res.value("stopReason", "end_turn");
                if (stopReason == "cancelled") {
                    const bool paused = task->pauseRequested.load() && !task->cancelRequested.load();
                    updateAndEmit(paused ? "paused" : "cancelled", [&]() {
                        task->status = paused ? "paused" : "cancelled";
                        task->stopReason = paused ? "paused" : stopReason;
                        task->pendingPermission = nullptr;
                    });
                    return;
                }
                const bool clarificationTurn = LooksLikeClarification(turnOutput);
                bool pendingToolStep = false;
                if (task->steps.is_array()) {
                    for (const auto& step : task->steps) {
                        if (!step.is_object()) continue;
                        const std::string st = step.value("status", "");
                        if (st == "pending" || st == "in_progress" || st == "running") {
                            pendingToolStep = true;
                            break;
                        }
                    }
                }
                const bool incompleteTurn =
                    !clarificationTurn && !pendingToolStep && LooksLikeIncompleteTurn(turnOutput);
                if (task->maxAutoContinues > 0 &&
                    task->autoContinues < task->maxAutoContinues &&
                    stopReason == "end_turn" &&
                    (clarificationTurn || incompleteTurn)) {
                    const int nextCount = task->autoContinues + 1;
                    updateAndEmit("update", [&]() {
                        task->autoContinues = nextCount;
                        task->stopReason = stopReason;
                        task->status = "running";
                        task->outputText += "\n\n";
                        appendTranscript("output", "\n\n");
                        task->steps.push_back(json{
                            {"toolCallId", "auto-continue-" + std::to_string(nextCount)},
                            {"title", UiText("自动续跑第 " + std::to_string(nextCount) + " 轮",
                                             "Auto-continue #" + std::to_string(nextCount))},
                            {"status", "completed"},
                        });
                    });
                    turnPrompt = incompleteTurn
                                     ? BuildIncompleteContinuePrompt(task->autonomy)
                                     : BuildAutoContinuePrompt(task->autonomy);
                    continueTurn = true;
                    break;
                }
                updateAndEmit("completed", [&]() {
                    task->status = "completed";
                    task->stopReason = stopReason;
                });
                return;
            }

            std::string method = msg.value("method", "");
            if (method == "session/update") {
                json params = msg.value("params", json::object());
                json upd = params.value("update", json::object());
                std::string kind = upd.value("sessionUpdate", "");
                if (kind == "agent_message_chunk") {
                    std::string chunk = ExtractTextContent(upd.value("content", json()));
                    if (!chunk.empty()) {
                        const long long streamGapMs = takeStreamGapMs();
                        appendTranscript("output", chunk);
                        turnOutput += chunk;
                        if (turnOutput.size() > 65536) turnOutput.erase(0, turnOutput.size() - 65536);
                        updateAndEmit("chunk", [&]() {
                            task->generationMs += streamGapMs;
                            task->outputText += chunk;
                        });
                    }
                } else if (kind == "agent_thought_chunk") {
                    std::string chunk = ExtractTextContent(upd.value("content", json()));
                    if (!chunk.empty()) {
                        const long long streamGapMs = takeStreamGapMs();
                        appendTranscript("thought", chunk);
                        updateAndEmit("thought", [&]() {
                            task->generationMs += streamGapMs;
                            task->thoughtText += chunk;
                        });
                    }
                } else if (kind == "tool_call" || kind == "tool_call_update") {
                    hasLastStreamAt = false;
                    // `tool_call_update` often carries only status/toolCallId;
                    // never overwrite the title from the original tool_call
                    // with the generic "tool"/kind fallback in that case.
                    std::string title = upd.value("title", "");
                    if (title.empty() && kind == "tool_call") {
                        title = upd.value("kind", "tool");
                    }
                    std::string st = upd.value("status", "");
                    std::string callId = upd.value("toolCallId", "");
                    updateAndEmit("update", [&]() {
                        bool updated = false;
                        if (!callId.empty() && task->steps.is_array()) {
                            for (auto& existing : task->steps) {
                                if (existing.value("toolCallId", "") == callId) {
                                    if (!title.empty()) existing["title"] = title;
                                    if (!st.empty()) existing["status"] = st;
                                    updated = true;
                                    break;
                                }
                            }
                        }
                        if (!updated) {
                            if (title.empty()) title = upd.value("kind", "tool");
                            task->steps.push_back(json{
                                {"toolCallId", callId},
                                {"title", title},
                                {"status", st.empty() ? "running" : st},
                            });
                        }
                    });
                } else if (kind == "usage_update") {
                    hasLastStreamAt = false;
                    updateAndEmit("usage", [&]() {
                        json usage{
                            {"used", upd.value("used", 0)},
                            {"size", upd.value("size", 0)},
                        };
                        if (upd.contains("cost") && upd["cost"].is_object()) {
                            usage["cost"] = upd["cost"];
                        }
                        task->usage = usage;
                    });
                }
                continue;
            }

            // Reverse requests from agent requiring JSON-RPC response
            if (msg.contains("id") && !method.empty()) {
                json rpcId = msg["id"];
                json params = msg.value("params", json::object());

                if (method == "session/request_permission") {
                    hasLastStreamAt = false;
                    json options = params.value("options", json::array());
                    std::string firstAllowId = PreferredAllowOption(options);
                    if (firstAllowId.empty() && !options.empty() && options[0].is_object()) {
                        firstAllowId = options[0].value("optionId", "");
                    }
                    const PermissionRisk permRisk =
                        ClassifyPermissionRisk(params, task->repoPath);
                    const bool destructive = permRisk == PermissionRisk::Destructive;
                    const bool autoApproveBlocked = permRisk != PermissionRisk::Safe;
                    std::string permTitle = params.value("title", "");
                    if (permTitle.empty() && params.contains("toolCall") && params["toolCall"].is_object()) {
                        permTitle = params["toolCall"].value(
                            "title", params["toolCall"].value("name", "Permission required"));
                    }

                    if ((task->extension.permissionMode == "auto" || task->autoApprove.load()) &&
                        !autoApproveBlocked && !firstAllowId.empty()) {
                        AuditLog("permission.auto", task->id,
                                 "option=" + firstAllowId + " title=" + permTitle);
                        proc.WriteJsonLine(json{
                            {"jsonrpc", "2.0"},
                            {"id", rpcId},
                            {"result", {{"outcome", {{"outcome", "selected"}, {"optionId", firstAllowId}}}}}
                        });
                    } else {
                        bool autoAnswered = false;
                        if (autoApproveBlocked && task->autoApprove.load()) {
                            AuditLog(destructive ? "permission.destructive_wait"
                                                 : "permission.guardrails_wait",
                                     task->id, permTitle);
                        }
                        {
                            std::lock_guard<std::mutex> plock(task->permMutex);
                            task->permissionAnswered = false;
                            task->permissionOutcome = "cancelled";
                            task->permissionOptionId.clear();
                            task->autoPermissionOptionId = firstAllowId;
                            if (task->autoApprove.load() && !autoApproveBlocked && !firstAllowId.empty()) {
                                task->permissionOutcome = "selected";
                                task->permissionOptionId = firstAllowId;
                                task->permissionAnswered = true;
                                autoAnswered = true;
                            }
                        }
                        if (autoAnswered) {
                            // Auto-takeover was enabled between the initial check and
                            // the wait setup; answer without emitting a popup.
                            AuditLog("permission.auto", task->id,
                                     "option=" + firstAllowId + " title=" + permTitle);
                            proc.WriteJsonLine(json{
                                {"jsonrpc", "2.0"},
                                {"id", rpcId},
                                {"result", {{"outcome", {{"outcome", "selected"}, {"optionId", firstAllowId}}}}}
                            });
                            continue;
                        }
                        updateAndEmit("permission_required", [&]() {
                            task->status = "waiting_permission";
                            task->pendingPermission = json{
                                {"title", permTitle},
                                {"options", options},
                            };
                        });

                        std::unique_lock<std::mutex> plock(task->permMutex);
                        task->permCv.wait(plock, [&]() {
                            return task->permissionAnswered || stopRequested();
                        });
                        std::string chosenOutcome = stopRequested() ? "cancelled" : task->permissionOutcome;
                        std::string chosenOption = task->permissionOptionId;
                        plock.unlock();

                        updateAndEmit("running", [&]() {
                            task->status = stopRequested() ? interruptedStatus() : "running";
                            task->pendingPermission = nullptr;
                        });

                        if (chosenOutcome == "selected" && !chosenOption.empty()) {
                            proc.WriteJsonLine(json{
                                {"jsonrpc", "2.0"},
                                {"id", rpcId},
                                {"result", {{"outcome", {{"outcome", "selected"}, {"optionId", chosenOption}}}}}
                            });
                        } else {
                            proc.WriteJsonLine(json{
                                {"jsonrpc", "2.0"},
                                {"id", rpcId},
                                {"result", {{"outcome", {{"outcome", "cancelled"}}}}}
                            });
                        }
                    }
                    continue;
                }

                if (method == "fs/read_text_file") {
                    fs::path target;
                    if (!IsPathInsideRepo(repoRootPath, params.value("path", ""), target) || !fs::exists(target)) {
                        proc.WriteJsonLine(json{
                            {"jsonrpc", "2.0"},
                            {"id", rpcId},
                            {"error", {{"code", -32602}, {"message", "Path outside repository or missing"}}}
                        });
                    } else {
                        proc.WriteJsonLine(json{
                            {"jsonrpc", "2.0"},
                            {"id", rpcId},
                            {"result", {{"content", ReadFileUtf8(target)}}}
                        });
                    }
                    continue;
                }

                if (method == "fs/write_text_file") {
                    fs::path target;
                    if (!IsPathInsideRepo(repoRootPath, params.value("path", ""), target)) {
                        proc.WriteJsonLine(json{
                            {"jsonrpc", "2.0"},
                            {"id", rpcId},
                            {"error", {{"code", -32602}, {"message", "Path outside repository"}}}
                        });
                    } else {
                        EnsureDirectory(target.parent_path());
                        bool wrote = WriteFileUtf8(target, params.value("content", ""));
                        if (wrote) {
                            proc.WriteJsonLine(json{{"jsonrpc", "2.0"}, {"id", rpcId}, {"result", json::object()}});
                        } else {
                            proc.WriteJsonLine(json{{"jsonrpc", "2.0"}, {"id", rpcId}, {"error", {{"code", -32000}, {"message", "Write failed"}}}});
                        }
                    }
                    continue;
                }

                // Unknown client callback -> polite Method Not Found
                proc.WriteJsonLine(json{
                    {"jsonrpc", "2.0"},
                    {"id", rpcId},
                    {"error", {{"code", -32601}, {"message", "Method not supported by client"}}}
                });
            }
        }
        if (!continueTurn) break;
    }

    if (stopRequested()) {
        const bool paused = task->pauseRequested.load() && !task->cancelRequested.load();
        updateAndEmit(paused ? "paused" : "cancelled", [&]() {
            task->status = paused ? "paused" : "cancelled";
            task->pendingPermission = nullptr;
            if (paused) {
                task->stopReason = "paused";
            } else if (task->error.empty()) {
                task->error = UiText("任务已手动取消。", "Task cancelled by user.");
            }
        });
    }
}

}  // namespace gs
