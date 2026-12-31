#include "mcp_bridge.hpp"

#include "acp.hpp"
#include "agent_guardrails.hpp"
#include "rpc_engine.hpp"
#include "version.hpp"

#include <chrono>
#include <iostream>

namespace gs {

namespace {

constexpr const char* kMcpProtocolVersion = "2024-11-05";

fs::path ModulePath() {
    wchar_t buffer[MAX_PATH * 4] = {};
    DWORD length = GetModuleFileNameW(nullptr, buffer, static_cast<DWORD>(std::size(buffer)));
    if (length == 0) return fs::current_path();
    return fs::path(std::wstring(buffer, length));
}

fs::path CoreExecutablePath() {
    fs::path dir = ModulePath().parent_path();
    fs::path core = dir / L"gitcore.exe";
    if (fs::exists(core)) return core;
    fs::path cwdCore = fs::current_path() / L"gitcore.exe";
    if (fs::exists(cwdCore)) return cwdCore;
    return core;
}

bool WriteAll(HANDLE handle, const std::string& data) {
    size_t sent = 0;
    while (sent < data.size()) {
        DWORD written = 0;
        DWORD chunk = static_cast<DWORD>(std::min<size_t>(data.size() - sent, 64 * 1024));
        if (!WriteFile(handle, data.data() + sent, chunk, &written, nullptr) || written == 0) {
            return false;
        }
        sent += written;
    }
    return true;
}

bool WriteJsonLine(HANDLE handle, const json& value) {
    return WriteAll(handle, value.dump(-1, ' ', false, json::error_handler_t::replace) + "\n");
}

bool ReadJsonLine(HANDLE handle, std::string& carry, std::string& line) {
    while (true) {
        size_t newline = carry.find('\n');
        if (newline != std::string::npos) {
            line = carry.substr(0, newline);
            carry.erase(0, newline + 1);
            if (!line.empty() && line.back() == '\r') line.pop_back();
            return true;
        }
        char buffer[8192];
        DWORD read = 0;
        if (!ReadFile(handle, buffer, sizeof(buffer), &read, nullptr) || read == 0) {
            return false;
        }
        carry.append(buffer, read);
    }
}

json ToolError(const std::string& message) {
    return json{{"ok", false}, {"error", message}};
}

json FindEnabledExtension(const std::string& alias, AgentExtension& extOut) {
    Config snapshot = SnapshotConfig();
    for (const auto& ext : snapshot.agentExtensions) {
        if (!ext.enabled) continue;
        if (IEquals(ext.alias, alias) || IEquals(ext.id, alias)) {
            extOut = ext;
            return json{{"ok", true}};
        }
    }
    return ToolError(UiText("未找到已启用的扩展 @" + alias,
                            "Enabled extension not found: @" + alias));
}

}  // namespace

McpBridge& McpBridge::Instance() {
    static McpBridge instance;
    return instance;
}

void McpBridge::Start() {
    std::lock_guard<std::mutex> lock(startMutex_);
    if (started_.load()) return;
    pipeName_ = "\\\\.\\pipe\\gitmanager-mcp-" + std::to_string(GetCurrentProcessId()) +
                "-" + RandomId().substr(0, 8);
    token_ = RandomId();
    started_.store(true);
    std::thread([this]() { ServerLoop(); }).detach();
}

bool McpBridge::Started() const {
    return started_.load();
}

bool McpBridge::PolicyFor(const std::string& coordinatorId, CoordinatorPolicy& out) const {
    if (coordinatorId.empty()) return false;
    std::lock_guard<std::mutex> lock(policyMutex_);
    auto found = policies_.find(coordinatorId);
    if (found == policies_.end()) return false;
    out = found->second;
    return true;
}

json McpBridge::Info(const std::string& coordinatorId, const std::string& repoPath,
                     const json& workerAliases, const json& workerConfigs,
                     const std::string& autonomy) {
    if (!started_.load()) Start();
    if (!coordinatorId.empty()) {
        CoordinatorPolicy policy;
        policy.repoPath = repoPath;
        if (workerAliases.is_array()) {
            for (const auto& item : workerAliases) {
                if (!item.is_string()) continue;
                std::string alias = ToLower(Trim(item.get<std::string>()));
                if (alias.empty()) continue;
                policy.allowedWorkers.insert(alias);
                policy.hasAllowlist = true;
            }
        }
        if (workerConfigs.is_object()) {
            for (auto it = workerConfigs.begin(); it != workerConfigs.end(); ++it) {
                std::string alias = ToLower(Trim(it.key()));
                if (alias.empty() || !it.value().is_object()) continue;
                json values = json::object();
                for (auto value = it.value().begin(); value != it.value().end(); ++value) {
                    if (value.value().is_string() && !value.value().get<std::string>().empty()) {
                        values[value.key()] = value.value();
                    }
                }
                if (!values.empty()) policy.workerConfigs[alias] = values;
            }
        }
        policy.autonomy = Trim(autonomy);
        {
            std::lock_guard<std::mutex> lock(policyMutex_);
            policies_[coordinatorId] = policy;
        }
    }
    std::vector<std::string> args{
        "--mcp-bridge",
        "--pipe",
        pipeName_,
        "--token",
        token_,
    };
    if (!coordinatorId.empty()) {
        args.push_back("--coordinator");
        args.push_back(coordinatorId);
    }
    if (!repoPath.empty()) {
        args.push_back("--repo");
        args.push_back(repoPath);
    }
    return json{
        {"name", "gitmanager"},
        {"command", PathToUtf8(CoreExecutablePath())},
        {"args", args},
        {"env", json::array()},
    };
}

void McpBridge::ServerLoop() {
    while (!g_shuttingDown.load()) {
        HANDLE pipe = CreateNamedPipeW(
            Utf8ToWide(pipeName_).c_str(),
            PIPE_ACCESS_DUPLEX,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
            PIPE_UNLIMITED_INSTANCES,
            128 * 1024,
            128 * 1024,
            0,
            nullptr);
        if (pipe == INVALID_HANDLE_VALUE) {
            std::this_thread::sleep_for(std::chrono::milliseconds(120));
            continue;
        }
        BOOL connected = ConnectNamedPipe(pipe, nullptr);
        DWORD error = connected ? ERROR_SUCCESS : GetLastError();
        if (!connected && error != ERROR_PIPE_CONNECTED) {
            CloseHandle(pipe);
            continue;
        }
        std::thread([this, pipe]() { HandleConnection(pipe); }).detach();
    }
}

void McpBridge::HandleConnection(void* pipeHandle) {
    HANDLE pipe = static_cast<HANDLE>(pipeHandle);
    std::string carry;
    std::string line;
    while (!g_shuttingDown.load() && ReadJsonLine(pipe, carry, line)) {
        if (Trim(line).empty()) continue;
        json request;
        try {
            request = json::parse(line);
        } catch (...) {
            WriteJsonLine(pipe, json{{"ok", false}, {"error", "Invalid JSON"}});
            continue;
        }
        json response = HandleRequest(request);
        response["id"] = request.value("id", json(nullptr));
        if (!WriteJsonLine(pipe, response)) break;
    }
    FlushFileBuffers(pipe);
    DisconnectNamedPipe(pipe);
    CloseHandle(pipe);
}

json McpBridge::HandleRequest(const json& request) {
    if (!request.is_object()) return ToolError("Invalid request");
    if (request.value("token", "") != token_) return ToolError("Unauthorized MCP bridge request");
    const std::string method = request.value("method", "");
    const json params = request.value("params", json::object());
    try {
        if (method == "list_agents") {
            const std::string coordinatorId = Trim(params.value("coordinatorId", ""));
            CoordinatorPolicy policy;
            const bool hasPolicy = PolicyFor(coordinatorId, policy);
            Config snapshot = SnapshotConfig();
            json agents = json::array();
            for (const auto& ext : snapshot.agentExtensions) {
                if (!ext.enabled) continue;
                const std::string aliasKey = ToLower(Trim(ext.alias));
                if (hasPolicy && policy.hasAllowlist &&
                    !policy.allowedWorkers.count(aliasKey)) {
                    continue;
                }
                json effectiveConfig = ext.configValues;
                if (hasPolicy && policy.workerConfigs.is_object() &&
                    policy.workerConfigs.contains(aliasKey) &&
                    policy.workerConfigs[aliasKey].is_object()) {
                    for (auto it = policy.workerConfigs[aliasKey].begin();
                         it != policy.workerConfigs[aliasKey].end(); ++it) {
                        effectiveConfig[it.key()] = it.value();
                    }
                }
                json entry{
                    {"id", ext.id},
                    {"alias", ext.alias},
                    {"name", ext.name},
                    {"description", ext.description},
                    {"configValues", effectiveConfig},
                };
                const std::string model =
                    effectiveConfig.is_object() && effectiveConfig.contains("model") &&
                            effectiveConfig["model"].is_string()
                        ? effectiveConfig["model"].get<std::string>()
                        : "";
                if (!model.empty()) entry["model"] = model;
                agents.push_back(entry);
            }
            return json{{"ok", true}, {"agents", agents}};
        }
        if (method == "dispatch") return HandleDispatch(params);
        if (method == "wait") return HandleWait(params);
        if (method == "status") {
            std::string taskId = params.value("taskId", "");
            if (taskId.empty()) return ToolError("taskId is required");
            json task = AgentTaskManager::Instance().GetTask(taskId);
            if (task.is_null()) return ToolError("Task not found: " + taskId);
            return json{{"ok", true}, {"task", task}};
        }
        if (method == "cancel") {
            std::string taskId = params.value("taskId", "");
            if (taskId.empty()) return ToolError("taskId is required");
            return json{{"ok", AgentTaskManager::Instance().CancelTask(taskId)}};
        }
        if (method == "ping") return json{{"ok", true}, {"pong", true}};
        return ToolError("Unknown bridge method: " + method);
    } catch (const std::exception& error) {
        return ToolError(error.what());
    }
}

json McpBridge::HandleDispatch(const json& params) {
    std::string alias = ToLower(Trim(params.value("alias", "")));
    std::string prompt = Trim(params.value("prompt", ""));
    std::string repoPath = Trim(params.value("repoPath", ""));
    std::string coordinatorId = Trim(params.value("coordinatorId", ""));
    if (alias.empty()) return ToolError("alias is required");
    if (prompt.empty()) return ToolError("prompt is required");
    AgentExtension ext;
    json found = FindEnabledExtension(alias, ext);
    if (!found.value("ok", false)) return found;
    CoordinatorPolicy policy;
    const bool hasPolicy = PolicyFor(coordinatorId, policy);
    const std::string aliasKey = ToLower(Trim(ext.alias));
    if (hasPolicy && policy.hasAllowlist && !policy.allowedWorkers.count(aliasKey)) {
        return ToolError(UiText("本轮 Fusion 不允许调度 @" + ext.alias,
                                "Worker @" + ext.alias + " is not allowed in this Fusion run"));
    }
    if (repoPath.empty() && hasPolicy) repoPath = policy.repoPath;
    json configValues = json::object();
    if (hasPolicy && policy.workerConfigs.is_object() &&
        policy.workerConfigs.contains(aliasKey) &&
        policy.workerConfigs[aliasKey].is_object()) {
        configValues = policy.workerConfigs[aliasKey];
    }
    std::string autonomy = Trim(params.value("autonomy", ""));
    if (autonomy.empty()) {
        autonomy = hasPolicy && !policy.autonomy.empty() ? policy.autonomy : "auto";
    }
    bool autoApprove = params.value("autoApprove", autonomy != "collaborate");
    json task = AgentTaskManager::Instance().StartTask(
        ext, repoPath, prompt, "", "", "", coordinatorId, prompt,
        json::array(), configValues, autoApprove, json::array(), autonomy, "subagent", "", -1);
    return json{{"ok", true}, {"task", task}};
}

json McpBridge::HandleWait(const json& params) {
    std::string taskId = params.value("taskId", "");
    if (taskId.empty()) return ToolError("taskId is required");
    int timeoutSec = std::max(1, std::min(1800, params.value("timeoutSeconds", 120)));
    const auto deadline =
        std::chrono::steady_clock::now() + std::chrono::seconds(std::max(1, timeoutSec));
    while (std::chrono::steady_clock::now() < deadline) {
        json task = AgentTaskManager::Instance().GetTask(taskId);
        if (task.is_null()) return ToolError("Task not found: " + taskId);
        const std::string status = task.value("status", "");
        if (status == "completed" || status == "failed" || status == "cancelled") {
            return json{{"ok", true}, {"task", task}, {"timedOut", false}};
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(500));
    }
    json task = AgentTaskManager::Instance().GetTask(taskId);
    return json{{"ok", true}, {"task", task}, {"timedOut", true}};
}

int RunMcpBridgeClient(const std::string& pipeName, const std::string& token,
                       const std::string& coordinatorId, const std::string& repoPath) {
    HANDLE pipe = INVALID_HANDLE_VALUE;
    for (int attempt = 0; attempt < 40; ++attempt) {
        pipe = CreateFileW(Utf8ToWide(pipeName).c_str(), GENERIC_READ | GENERIC_WRITE, 0,
                           nullptr, OPEN_EXISTING, 0, nullptr);
        if (pipe != INVALID_HANDLE_VALUE) break;
        std::this_thread::sleep_for(std::chrono::milliseconds(250));
    }
    if (pipe == INVALID_HANDLE_VALUE) {
        std::cerr << "[mcp-bridge] cannot connect to core pipe\n";
        return 1;
    }

    auto readLine = [&](std::string& carry, std::string& line) {
        while (true) {
            size_t newline = carry.find('\n');
            if (newline != std::string::npos) {
                line = carry.substr(0, newline);
                carry.erase(0, newline + 1);
                if (!line.empty() && line.back() == '\r') line.pop_back();
                return true;
            }
            char buffer[8192];
            DWORD read = 0;
            if (!ReadFile(pipe, buffer, sizeof(buffer), &read, nullptr) || read == 0) {
                return false;
            }
            carry.append(buffer, read);
        }
    };

    auto bridgeRequest = [&](const std::string& method, const json& params) -> json {
        json request{
            {"token", token},
            {"method", method},
            {"params", params},
        };
        if (!WriteJsonLine(pipe, request)) return ToolError("bridge write failed");
        static std::string carry;
        std::string line;
        if (!readLine(carry, line)) return ToolError("bridge read failed");
        try {
            return json::parse(line);
        } catch (...) {
            return ToolError("bridge returned invalid JSON");
        }
    };

    json tools = json::array({
        json{
            {"name", "acp_list_agents"},
            {"description", "List enabled ACP agents that this coordinator can dispatch."},
            {"inputSchema", {{"type", "object"}, {"properties", json::object()}}},
        },
        json{
            {"name", "acp_dispatch"},
            {"description", "Dispatch a task to another ACP agent. Returns a taskId."},
            {"inputSchema", {
                {"type", "object"},
                {"properties", {
                    {"alias", {{"type", "string"}, {"description", "Worker alias, e.g. dsh or opencode"}}},
                    {"prompt", {{"type", "string"}, {"description", "Task instruction for the worker"}}},
                    {"repoPath", {{"type", "string"}, {"description", "Optional absolute working directory"}}},
                    {"autonomy", {{"type", "string"}, {"enum", json::array({"collaborate", "auto", "unattended"})},
                                  {"description", "Execution style; auto also auto-approves permissions"}}},
                    {"autoApprove", {{"type", "boolean"}, {"description", "Override permission auto-takeover"}}},
                }},
                {"required", json::array({"alias", "prompt"})},
            }},
        },
        json{
            {"name", "acp_status"},
            {"description", "Get the current status and output of a dispatched task."},
            {"inputSchema", {
                {"type", "object"},
                {"properties", {{"taskId", {{"type", "string"}}}}},
                {"required", json::array({"taskId"})},
            }},
        },
        json{
            {"name", "acp_wait"},
            {"description", "Wait until a dispatched task finishes or the timeout expires."},
            {"inputSchema", {
                {"type", "object"},
                {"properties", {
                    {"taskId", {{"type", "string"}}},
                    {"timeoutSeconds", {{"type", "integer"}, {"minimum", 1}, {"maximum", 1800}}},
                }},
                {"required", json::array({"taskId"})},
            }},
        },
        json{
            {"name", "acp_cancel"},
            {"description", "Cancel a dispatched task."},
            {"inputSchema", {
                {"type", "object"},
                {"properties", {{"taskId", {{"type", "string"}}}}},
                {"required", json::array({"taskId"})},
            }},
        },
    });

    auto writeMcp = [&](const json& value) {
        std::cout << value.dump(-1, ' ', false, json::error_handler_t::replace) << "\n";
        std::cout.flush();
    };

    std::string line;
    while (std::getline(std::cin, line)) {
        if (Trim(line).empty()) continue;
        json message;
        try {
            message = json::parse(line);
        } catch (...) {
            continue;
        }
        if (!message.is_object()) continue;
        const std::string method = message.value("method", "");
        json id = message.value("id", json(nullptr));
        if (!method.empty() && id.is_null()) {
            // Notifications such as notifications/initialized need no response.
            continue;
        }
        try {
            if (method == "initialize") {
                writeMcp(json{
                    {"jsonrpc", "2.0"},
                    {"id", id},
                    {"result", {
                        {"protocolVersion", kMcpProtocolVersion},
                        {"capabilities", {{"tools", json::object()}}},
                        {"serverInfo", {{"name", "gitmanager-acp-bridge"}, {"version", GITMANAGER_VERSION}}},
                    }},
                });
                continue;
            }
            if (method == "ping") {
                writeMcp(json{{"jsonrpc", "2.0"}, {"id", id}, {"result", json::object()}});
                continue;
            }
            if (method == "tools/list") {
                writeMcp(json{
                    {"jsonrpc", "2.0"},
                    {"id", id},
                    {"result", {{"tools", tools}}},
                });
                continue;
            }
            if (method == "tools/call") {
                json params = message.value("params", json::object());
                const std::string toolName = params.value("name", "");
                json arguments = params.value("arguments", json::object());
                std::string bridgeMethod;
                if (toolName == "acp_list_agents") bridgeMethod = "list_agents";
                else if (toolName == "acp_dispatch") bridgeMethod = "dispatch";
                else if (toolName == "acp_status") bridgeMethod = "status";
                else if (toolName == "acp_wait") bridgeMethod = "wait";
                else if (toolName == "acp_cancel") bridgeMethod = "cancel";
                else {
                    writeMcp(json{
                        {"jsonrpc", "2.0"},
                        {"id", id},
                        {"result", {
                            {"content", json::array({json{{"type", "text"}, {"text", "Unknown tool: " + toolName}}})},
                            {"isError", true},
                        }},
                    });
                    continue;
                }
                if (!coordinatorId.empty() && arguments.is_object()) {
                    arguments["coordinatorId"] = coordinatorId;
                }
                if (!repoPath.empty() && arguments.is_object() &&
                    Trim(arguments.value("repoPath", "")).empty()) {
                    arguments["repoPath"] = repoPath;
                }
                if (arguments.is_object()) arguments["taskId"] = arguments.value("taskId", "");
                json bridgeResult = bridgeRequest(bridgeMethod, arguments);
                const bool ok = bridgeResult.value("ok", false);
                if (ok) {
                    if (bridgeResult.is_object() && bridgeResult.contains("task") &&
                        bridgeResult["task"].is_object()) {
                        WrapUntrustedTaskFields(bridgeResult["task"], 12000);
                    }
                    if (bridgeResult.is_object() && bridgeResult.contains("result") &&
                        bridgeResult["result"].is_object() &&
                        bridgeResult["result"].contains("task") &&
                        bridgeResult["result"]["task"].is_object()) {
                        WrapUntrustedTaskFields(bridgeResult["result"]["task"], 12000);
                    }
                }
                std::string text = ok
                                        ? bridgeResult.value("result", bridgeResult).dump(2)
                                        : bridgeResult.value("error", "Bridge error");
                if (ok && bridgeResult.contains("result")) {
                    text = bridgeResult["result"].dump(2);
                } else if (ok) {
                    text = bridgeResult.dump(2);
                }
                writeMcp(json{
                    {"jsonrpc", "2.0"},
                    {"id", id},
                    {"result", {
                        {"content", json::array({json{{"type", "text"}, {"text", text}}})},
                        {"isError", !ok},
                    }},
                });
                continue;
            }
            writeMcp(json{
                {"jsonrpc", "2.0"},
                {"id", id},
                {"error", {{"code", -32601}, {"message", "Method not found: " + method}}},
            });
        } catch (const std::exception& error) {
            writeMcp(json{
                {"jsonrpc", "2.0"},
                {"id", id},
                {"error", {{"code", -32603}, {"message", error.what()}}},
            });
        }
    }

    CloseHandle(pipe);
    return 0;
}

}  // namespace gs
