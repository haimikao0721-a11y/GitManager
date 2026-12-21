#include "mcp_server.hpp"

#include "agent_index.hpp"
#include "host_ipc.hpp"
#include "rpc_engine.hpp"
#include "version.hpp"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdio>
#include <fcntl.h>
#include <fstream>
#include <io.h>
#include <iostream>
#include <memory>
#include <mutex>
#include <regex>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

namespace gs {

namespace {

constexpr const char* kMcpProtocolVersion = "2024-11-05";
constexpr const char* kSupportedProtocols[] = {"2024-11-05", "2025-03-26", "2025-06-18"};
constexpr size_t kMaxToolDiffBytes = 400000;
constexpr size_t kDefaultToolDiffBytes = 160000;
constexpr size_t kMaxToolFileBytes = 500000;
constexpr size_t kMaxTaskTextBytes = 60000;
constexpr size_t kMaxEvidenceMarkdownBytes = 65536;

struct ProtocolError : std::runtime_error {
    int code;
    ProtocolError(int errorCode, const std::string& message)
        : std::runtime_error(message), code(errorCode) {}
};

// ---------------------------------------------------------------------------
// Argument helpers
// ---------------------------------------------------------------------------

std::string AString(const json& args, const char* key, const std::string& fallback = {}) {
    if (!args.is_object() || !args.contains(key) || !args[key].is_string()) return fallback;
    return args[key].get<std::string>();
}

bool ABool(const json& args, const char* key, bool fallback = false) {
    if (!args.is_object() || !args.contains(key) || !args[key].is_boolean()) return fallback;
    return args[key].get<bool>();
}

long long AInt(const json& args, const char* key, long long fallback) {
    if (!args.is_object() || !args.contains(key)) return fallback;
    const json& item = args[key];
    if (item.is_number_unsigned()) return static_cast<long long>(item.get<unsigned long long>());
    if (item.is_number_integer()) return item.get<long long>();
    if (item.is_number_float()) return static_cast<long long>(item.get<double>());
    return fallback;
}

long long ClampInt(long long value, long long minValue, long long maxValue) {
    return std::max(minValue, std::min(maxValue, value));
}

// ---------------------------------------------------------------------------
// Stored-activity helpers
// ---------------------------------------------------------------------------

std::string ObjString(const json& value, const char* key, const std::string& fallback = {}) {
    if (!value.is_object() || !value.contains(key) || !value[key].is_string()) return fallback;
    return value[key].get<std::string>();
}

long long ObjNumber(const json& value, const char* key, long long fallback = 0) {
    if (!value.is_object() || !value.contains(key)) return fallback;
    const json& item = value[key];
    if (item.is_number_unsigned()) return static_cast<long long>(item.get<unsigned long long>());
    if (item.is_number_integer()) return item.get<long long>();
    if (item.is_number_float()) return static_cast<long long>(item.get<double>());
    return fallback;
}

fs::path DataFile(const wchar_t* name) {
    return PathFromUtf8(g_dataDir) / name;
}

json LoadJsonFile(const fs::path& path) {
    const std::string text = ReadFileUtf8(path);
    if (text.empty()) return nullptr;
    try {
        return json::parse(text);
    } catch (...) {
        return nullptr;
    }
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

std::string TruncateUtf8(std::string value, size_t maxBytes) {
    if (value.size() <= maxBytes) return value;
    value.resize(maxBytes);
    TrimIncompleteUtf8Tail(value);
    return value;
}

// ---------------------------------------------------------------------------
// Security policy: allowlist, read-only mode, redaction and audit log
// ---------------------------------------------------------------------------

struct PolicyDenied : std::runtime_error {
    explicit PolicyDenied(const std::string& message) : std::runtime_error(message) {}
};

struct McpPolicyState {
    bool readOnly = false;
    bool redact = true;
    std::vector<std::string> allowedRepos;
    std::vector<std::string> allowedReposLower;
    std::string auditLogPath;
    std::mutex auditMutex;
    std::atomic<long long> toolCalls{0};
    std::atomic<long long> resourceReads{0};
    std::atomic<long long> denied{0};
    std::atomic<long long> errors{0};
    std::atomic<long long> redactions{0};
};

std::unique_ptr<McpPolicyState> g_policy;

std::string NormalizePolicyPath(const std::string& raw) {
    std::string trimmed = Trim(raw);
    if (trimmed.empty()) return {};
    std::error_code ec;
    fs::path path = PathFromUtf8(trimmed);
    if (path.is_relative()) {
        std::error_code absEc;
        fs::path absolute = fs::absolute(path, absEc);
        if (!absEc) path = absolute;
    }
    std::error_code canonEc;
    fs::path canonical = fs::weakly_canonical(path, canonEc);
    if (!canonEc) path = canonical;
    else path = path.lexically_normal();
    std::string out = PathToUtf8(path);
    std::replace(out.begin(), out.end(), '\\', '/');
    while (out.size() > 1 && out.back() == '/' &&
           !(out.size() == 3 && out[1] == ':')) {
        out.pop_back();
    }
    return out;
}

bool PolicyHasAllowlist() {
    return g_policy && !g_policy->allowedReposLower.empty();
}

bool PolicyAllowsPath(const std::string& path) {
    if (!PolicyHasAllowlist()) return true;
    if (Trim(path).empty()) return false;
    const std::string normalized = ToLower(NormalizePolicyPath(path));
    if (normalized.empty()) return false;
    for (const auto& allowed : g_policy->allowedReposLower) {
        const std::string prefix = (!allowed.empty() && allowed.back() == '/') ? allowed : (allowed + "/");
        if (normalized == allowed || StartsWith(normalized, prefix)) return true;
    }
    return false;
}

void RequireRepoAllowed(const std::string& path, const char* label = "repository") {
    if (!PolicyHasAllowlist()) return;
    if (!PolicyAllowsPath(path)) {
        throw PolicyDenied(std::string(label) + " is outside the MCP repository allowlist: " + path);
    }
}

void RequireTaskAllowed(const std::string& taskId) {
    if (!PolicyHasAllowlist()) return;
    const std::string repo = AgentIndex::Instance().Ready()
                                 ? AgentIndex::Instance().GetTaskRepoPath(taskId)
                                 : std::string{};
    if (repo.empty() || !PolicyAllowsPath(repo)) {
        throw PolicyDenied("task is outside the MCP repository allowlist: " + taskId);
    }
}

void RequireThreadAllowed(const std::string& threadId) {
    if (!PolicyHasAllowlist()) return;
    const std::string repo = AgentIndex::Instance().Ready()
                                 ? AgentIndex::Instance().GetThreadRepoPath(threadId)
                                 : std::string{};
    if (repo.empty() || !PolicyAllowsPath(repo)) {
        throw PolicyDenied("thread is outside the MCP repository allowlist: " + threadId);
    }
}

json FindCheckpointRowPolicy(const std::string& checkpointId) {
    if (checkpointId.empty() || !AgentIndex::Instance().Ready()) return nullptr;
    try {
        const json listing = AgentIndex::Instance().ListCheckpoints(
            json{{"checkpointId", checkpointId}, {"includeArchived", true}, {"limit", 1}});
        if (listing.is_object() && listing.contains("checkpoints") &&
            listing["checkpoints"].is_array() && !listing["checkpoints"].empty()) {
            return listing["checkpoints"][0];
        }
    } catch (...) {
    }
    return nullptr;
}

void RequireCheckpointRowAllowed(const json& row) {
    if (!PolicyHasAllowlist()) return;
    const std::string repo = row.is_object() ? ObjString(row, "worktreePath") : std::string{};
    if (repo.empty() || !PolicyAllowsPath(repo)) {
        throw PolicyDenied("checkpoint is outside the MCP repository allowlist");
    }
}

void RequireCheckpointAllowed(const std::string& checkpointId) {
    if (!PolicyHasAllowlist()) return;
    const json row = FindCheckpointRowPolicy(checkpointId);
    if (row.is_object()) RequireCheckpointRowAllowed(row);
}

void RequireNodeAllowed(const std::string& nodeId) {
    if (!PolicyHasAllowlist() || nodeId.empty()) return;
    const std::string checkpointId = AgentIndex::Instance().FindCheckpointForNode(nodeId);
    if (!checkpointId.empty()) RequireCheckpointAllowed(checkpointId);
}

std::string RedactSecrets(std::string text) {
    if (!g_policy || !g_policy->redact || text.empty()) return text;
    // PEM private key blocks wholesale.
    size_t searchPos = 0;
    while (true) {
        const size_t begin = text.find("-----BEGIN ", searchPos);
        if (begin == std::string::npos) break;
        const size_t beginEnd = text.find("-----", begin + 11);
        if (beginEnd == std::string::npos) break;
        const std::string label = text.substr(begin + 11, beginEnd - (begin + 11));
        if (label.find("PRIVATE KEY") == std::string::npos) {
            searchPos = beginEnd + 5;
            continue;
        }
        const size_t end = text.find("PRIVATE KEY-----", beginEnd + 5);
        if (end == std::string::npos) {
            searchPos = beginEnd + 5;
            continue;
        }
        const size_t endPos = end + std::string("PRIVATE KEY-----").size();
        text.replace(begin, endPos - begin, "[REDACTED_PRIVATE_KEY]");
        searchPos = begin + std::string("[REDACTED_PRIVATE_KEY]").size();
    }
    struct Rule {
        std::regex pattern;
        const char* replacement;
    };
    static const std::vector<Rule> rules = {
        {std::regex(R"(\b(?:sk|rk|pk)-[A-Za-z0-9_-]{10,}\b)"), "[REDACTED]"},
        {std::regex(R"(\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{10,}\b)"), "[REDACTED]"},
        {std::regex(R"(\bgithub_pat_[A-Za-z0-9_]{10,}\b)"), "[REDACTED]"},
        {std::regex(R"(\bxox[baprs]-[A-Za-z0-9-]{10,}\b)"), "[REDACTED]"},
        {std::regex(R"(\bAKIA[0-9A-Z]{16}\b)"), "[REDACTED]"},
        {std::regex(R"(\bAIza[0-9A-Za-z_-]{20,}\b)"), "[REDACTED]"},
        {std::regex(R"(\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b)"), "[REDACTED]"},
        {std::regex(R"((\bBearer\s+)[A-Za-z0-9._~+/=-]{8,})", std::regex::ECMAScript | std::regex::icase),
         "$1[REDACTED]"},
        {std::regex(R"(((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret|authorization)["']?\s*[:=]\s*["']?)([^\s"',;&]{4,}))",
                    std::regex::ECMAScript | std::regex::icase),
         "$1[REDACTED]"},
        {std::regex(R"(([A-Za-z][A-Za-z0-9+.-]*://[^/\s:@]+:)([^@\s/]+)(@))"), "$1[REDACTED]$3"},
    };
    for (const auto& rule : rules) {
        text = std::regex_replace(text, rule.pattern, rule.replacement);
    }
    return text;
}

void RedactJsonStrings(json& value) {
    if (!g_policy || !g_policy->redact) return;
    if (value.is_string()) {
        const std::string original = value.get<std::string>();
        std::string redacted = RedactSecrets(original);
        if (redacted != original) {
            value = std::move(redacted);
            g_policy->redactions.fetch_add(1);
        }
    } else if (value.is_array()) {
        for (auto& item : value) RedactJsonStrings(item);
    } else if (value.is_object()) {
        for (auto it = value.begin(); it != value.end(); ++it) RedactJsonStrings(it.value());
    }
}

json AuditArgsSummary(const json& args) {
    json safe = json::object();
    if (!args.is_object()) return safe;
    static const char* kScalarKeys[] = {
        "repoPath", "alias", "taskId", "threadId", "checkpointId", "nodeId",
        "fromCheckpointId", "fromNodeId", "toCheckpointId", "toNodeId", "mode",
        "state", "branch", "file", "ref", "evidenceId", "kind", "sourceType",
        "ownerType", "ownerId", "path", "staged", "autonomy", "autoApprove",
        "wait", "timeoutMs", "limit", "maxChars", "offset", "includeArchived",
        "includeMarkdown", "includeStatus", "phase", "query",
    };
    for (const char* key : kScalarKeys) {
        if (!args.contains(key)) continue;
        const json& value = args[key];
        if (value.is_string()) safe[key] = TruncateUtf8(value.get<std::string>(), 300);
        else if (value.is_boolean() || value.is_number()) safe[key] = value;
    }
    if (args.contains("query") && args["query"].is_string()) {
        safe["queryChars"] = args["query"].get<std::string>().size();
    }
    if (args.contains("prompt") && args["prompt"].is_string()) {
        safe["promptChars"] = args["prompt"].get<std::string>().size();
    }
    if (args.contains("file") && args["file"].is_string()) {
        safe["file"] = TruncateUtf8(args["file"].get<std::string>(), 300);
    }
    if (args.contains("roots") && args["roots"].is_array()) {
        json roots = json::array();
        for (const auto& item : args["roots"]) {
            if (item.is_string() && roots.size() < 10) {
                roots.push_back(TruncateUtf8(item.get<std::string>(), 300));
            }
        }
        safe["roots"] = roots;
    }
    if (args.contains("configValues") && args["configValues"].is_object()) {
        json keys = json::array();
        for (auto it = args["configValues"].begin(); it != args["configValues"].end(); ++it) {
            keys.push_back(it.key());
        }
        safe["configKeys"] = keys;
    }
    return safe;
}

void AuditLog(const json& entry) {
    if (!g_policy || g_policy->auditLogPath.empty()) return;
    try {
        std::lock_guard<std::mutex> lock(g_policy->auditMutex);
        const fs::path path = PathFromUtf8(g_policy->auditLogPath);
        EnsureDirectory(path.parent_path());
        std::error_code ec;
        if (fs::exists(path, ec) && fs::file_size(path, ec) > 5ULL * 1024 * 1024) {
            fs::path rotated = path;
            rotated += L".1";
            fs::remove(rotated, ec);
            fs::rename(path, rotated, ec);
        }
        json entryCopy = entry;
        RedactJsonStrings(entryCopy);
        std::ofstream out(path, std::ios::app | std::ios::binary);
        if (out) {
            out << IsoNow() << " " << entryCopy.dump(-1, ' ', false, json::error_handler_t::replace)
                << "\n";
            out.flush();
        }
    } catch (...) {
    }
}

void InitPolicy(const McpPolicyOptions& options) {
    g_policy = std::make_unique<McpPolicyState>();
    g_policy->readOnly = options.readOnly;
    g_policy->redact = options.redact;
    for (const auto& raw : options.allowedRepos) {
        const std::string normalized = NormalizePolicyPath(raw);
        if (normalized.empty()) continue;
        const std::string lower = ToLower(normalized);
        if (std::find(g_policy->allowedReposLower.begin(), g_policy->allowedReposLower.end(), lower) !=
            g_policy->allowedReposLower.end()) {
            continue;
        }
        g_policy->allowedRepos.push_back(normalized);
        g_policy->allowedReposLower.push_back(lower);
    }
    const fs::path dataRoot = PathFromUtf8(g_dataDir);
    EnsureDirectory(dataRoot / L"logs");
    g_policy->auditLogPath = PathToUtf8(dataRoot / L"logs" / L"mcp-audit.log");
    AuditLog(json{{"event", "server_start"},
                 {"readOnly", g_policy->readOnly},
                 {"redact", g_policy->redact},
                 {"allowedRepos", g_policy->allowedRepos},
                 {"auditLog", g_policy->auditLogPath}});
}

std::string ResolveRepo(const json& args, const std::string& defaultRepo, bool required = true) {
    std::string path = Trim(AString(args, "repoPath"));
    if (path.empty()) path = Trim(defaultRepo);
    if (path.empty()) {
        std::error_code ec;
        fs::path probe = fs::current_path(ec);
        for (int depth = 0; depth < 6 && !ec && !probe.empty(); ++depth) {
            std::error_code existsEc;
            if (fs::exists(probe / L".git", existsEc)) {
                path = PathToUtf8(probe);
                break;
            }
            fs::path parent = probe.parent_path();
            if (parent == probe) break;
            probe = parent;
        }
    }
    if (path.empty() && required) {
        throw std::runtime_error(
            "repoPath is required (pass --repo to gitcore --mcp-server or set repoPath in arguments)");
    }
    if (!path.empty()) RequireRepoAllowed(path);
    return path;
}

// ---------------------------------------------------------------------------
// Task helpers
// ---------------------------------------------------------------------------

json SanitizeTask(json task) {
    if (!task.is_object()) return task;
    for (const char* key : {"outputText", "thoughtText"}) {
        if (task.contains(key) && task[key].is_string()) {
            const std::string text = task[key].get<std::string>();
            if (text.size() > kMaxTaskTextBytes) {
                task[key] = TruncateUtf8(text, kMaxTaskTextBytes) + "\n… [truncated]";
                task["textTruncated"] = true;
            }
        }
    }
    return task;
}

struct AgentWaitResult {
    json task;
    bool timedOut = false;
    bool needsPermission = false;
};

// Route task control to the owning host. New tasks prefer the running desktop
// host (so they appear live in the app); a standalone MCP server executes them
// itself when no desktop host is available.
json AgentControlCall(const std::string& method, const json& params) {
    auto& index = AgentIndex::Instance();
    const std::string taskId =
        method == "agent.task.start"
            ? std::string()
            : (params.contains("taskId") && params["taskId"].is_string()
                   ? params["taskId"].get<std::string>()
                   : (params.contains("id") && params["id"].is_string()
                          ? params["id"].get<std::string>()
                          : std::string()));
    std::string ownerHost;
    std::string ownerPipe, ownerToken, ownerKind;
    bool proxy = false;
    if (!taskId.empty()) {
        if (index.GetTaskOwnerHost(taskId, ownerHost)) {
            if (ownerHost != index.HostId()) {
                proxy = index.GetHostEndpoint(ownerHost, ownerPipe, ownerToken, ownerKind);
                if (!proxy) {
                    throw std::runtime_error("task owning host is unavailable: " + ownerHost);
                }
            }
        }
    } else if (method == "agent.task.start") {
        proxy = index.FindProxyHost(ownerPipe, ownerToken, ownerKind);
    }
    if (proxy) {
        json response;
        std::string err;
        if (HostPipeRpc(ownerPipe, ownerToken, method, params, response, err)) {
            if (response.value("ok", false)) return response.value("result", json::object());
            const json e = response.contains("error") && response["error"].is_object()
                               ? response["error"]
                               : json::object();
            throw std::runtime_error(e.value("message", "host proxy error"));
        }
        if (method != "agent.task.start" || err.find("read host proxy") != std::string::npos) {
            throw std::runtime_error(err.empty() ? "host proxy unavailable" : err);
        }
        // Connection failed before the request reached the desktop host: fall back locally.
    }
    return Dispatch(method, params);
}

AgentWaitResult WaitForAgentTask(const std::string& taskId, json current, int timeoutMs) {
    const auto deadline =
        std::chrono::steady_clock::now() + std::chrono::milliseconds(std::max(1, timeoutMs));
    while (true) {
        const std::string status = ObjString(current, "status");
        if (status == "completed" || status == "failed" || status == "cancelled" ||
            status == "paused") {
            return AgentWaitResult{current, false, false};
        }
        if (status == "waiting_permission") {
            return AgentWaitResult{current, false, true};
        }
        if (std::chrono::steady_clock::now() >= deadline) {
            return AgentWaitResult{current, true, false};
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(400));
        try {
            const json got = AgentControlCall("agent.task.get", json{{"id", taskId}});
            if (got.is_object() && got.contains("task") && got["task"].is_object()) {
                current = got["task"];
            }
        } catch (...) {
            // Keep the last observed task snapshot if a transient lookup fails.
        }
    }
}

// ---------------------------------------------------------------------------
// Tool implementations
// ---------------------------------------------------------------------------

json HandleRepoList(const json& args) {
    Config snapshot = SnapshotConfig();
    std::vector<std::string> roots;
    if (args.contains("roots") && args["roots"].is_array()) {
        for (const auto& item : args["roots"]) {
            if (!item.is_string()) continue;
            const std::string root = Trim(item.get<std::string>());
            if (!root.empty() && roots.size() < 40) {
                RequireRepoAllowed(root, "scan root");
                roots.push_back(root);
            }
        }
    }
    json result = ScanRepos(snapshot, roots);
    if (result.is_object() && result.contains("repos") && result["repos"].is_array()) {
        json filtered = json::array();
        for (const auto& repo : result["repos"]) {
            if (!repo.is_object()) continue;
            const std::string path = ObjString(repo, "path");
            if (!PolicyAllowsPath(path)) continue;
            filtered.push_back(repo);
        }
        result["repos"] = filtered;
    }
    if (ABool(args, "includeStatus", false) && result.is_object() && result.contains("repos") &&
        result["repos"].is_array()) {
        json enriched = json::array();
        int index = 0;
        for (const auto& repo : result["repos"]) {
            if (!repo.is_object()) continue;
            const std::string path = ObjString(repo, "path");
            if (path.empty() || index >= 30) {
                enriched.push_back(repo);
                index += 1;
                continue;
            }
            try {
                enriched.push_back(
                    Dispatch("repo.info", json{{"path", path}, {"includeStatus", true}}));
            } catch (...) {
                enriched.push_back(repo);
            }
            index += 1;
        }
        result["repos"] = enriched;
    }
    return result;
}

json HandleRepoStatus(const json& args, const std::string& defaultRepo) {
    const std::string repo = ResolveRepo(args, defaultRepo);
    json result = Dispatch("repo.status", json{{"path", repo}});
    if (result.is_object()) result["repoPath"] = repo;
    return result;
}

json HandleRepoDiff(const json& args, const std::string& defaultRepo) {
    const std::string repo = ResolveRepo(args, defaultRepo);
    const bool staged = ABool(args, "staged", false);
    const std::string file = Trim(AString(args, "file"));
    const size_t maxChars =
        static_cast<size_t>(ClampInt(AInt(args, "maxChars", kDefaultToolDiffBytes), 1000,
                                     static_cast<long long>(kMaxToolDiffBytes)));
    json raw = Dispatch("repo.diff", json{{"path", repo}, {"staged", staged}, {"file", file}});
    std::string diff = ObjString(raw, "diff");
    bool truncated = raw.value("truncated", false);
    if (diff.size() > maxChars) {
        const size_t omitted = diff.size() - maxChars;
        diff = TruncateUtf8(diff, maxChars) + "\n… [diff truncated: " +
               std::to_string(omitted) + " bytes omitted]";
        truncated = true;
    }
    json result{
        {"repoPath", repo},
        {"staged", staged},
        {"file", file},
        {"diff", diff},
        {"truncated", truncated},
    };
    if (raw.is_object() && raw.contains("error") && raw["error"].is_string()) {
        result["error"] = raw["error"];
    }
    return result;
}

json HandleRepoHistory(const json& args, const std::string& defaultRepo) {
    const std::string repo = ResolveRepo(args, defaultRepo);
    const std::string filter = Trim(AString(args, "filter", "current"));
    const int limit =
        static_cast<int>(ClampInt(AInt(args, "limit", 30), 1, 200));
    json result = Dispatch("repo.history",
                           json{{"path", repo},
                                {"filter", filter.empty() ? "current" : filter},
                                {"limit", std::max(100, limit)}});
    if (result.is_object() && result.contains("rows") && result["rows"].is_array() &&
        result["rows"].size() > static_cast<size_t>(limit)) {
        json rows = json::array();
        for (int index = 0; index < limit; index += 1) {
            rows.push_back(result["rows"][static_cast<size_t>(index)]);
        }
        result["rows"] = rows;
        result["shown"] = rows.size();
        result["limit"] = limit;
    }
    if (result.is_object()) result["repoPath"] = repo;
    return result;
}

json HandleRepoBranches(const json& args, const std::string& defaultRepo) {
    const std::string repo = ResolveRepo(args, defaultRepo);
    json result = Dispatch("repo.branches", json{{"path", repo}});
    if (result.is_object()) result["repoPath"] = repo;
    return result;
}

json HandleRepoStashes(const json& args, const std::string& defaultRepo) {
    const std::string repo = ResolveRepo(args, defaultRepo);
    json result = Dispatch("repo.stashes", json{{"path", repo}});
    if (result.is_object()) result["repoPath"] = repo;
    return result;
}

json HandleRepoWorktrees(const json& args, const std::string& defaultRepo) {
    const std::string repo = ResolveRepo(args, defaultRepo);
    json result = Dispatch("repo.worktrees", json{{"path", repo}});
    if (result.is_object()) result["repoPath"] = repo;
    return result;
}

json HandleRepoCommitDetails(const json& args, const std::string& defaultRepo) {
    const std::string repo = ResolveRepo(args, defaultRepo);
    const std::string hash = Trim(AString(args, "hash"));
    if (hash.empty()) throw std::runtime_error("hash is required");
    json result = Dispatch("repo.commitDetails", json{{"path", repo}, {"hash", hash}});
    if (result.is_object()) result["repoPath"] = repo;
    return result;
}

json HandleRepoShow(const json& args, const std::string& defaultRepo) {
    const std::string repo = ResolveRepo(args, defaultRepo);
    const std::string hash = Trim(AString(args, "hash"));
    if (hash.empty()) throw std::runtime_error("hash is required");
    const std::string file = Trim(AString(args, "file"));
    json result = Dispatch("repo.show", json{{"path", repo}, {"hash", hash}, {"file", file}});
    if (result.is_object()) {
        result["repoPath"] = repo;
        if (result.contains("diff") && result["diff"].is_string()) {
            const size_t maxChars = kDefaultToolDiffBytes;
            std::string diff = result["diff"].get<std::string>();
            if (diff.size() > maxChars) {
                result["diff"] = TruncateUtf8(diff, maxChars) + "\n… [diff truncated]";
                result["truncated"] = true;
            }
        }
    }
    return result;
}

json HandleRepoFile(const json& args, const std::string& defaultRepo) {
    const std::string repo = ResolveRepo(args, defaultRepo);
    const std::string file = Trim(AString(args, "file"));
    if (file.empty()) throw std::runtime_error("file is required");
    const std::string ref = Trim(AString(args, "ref", "HEAD"));
    const size_t maxChars =
        static_cast<size_t>(ClampInt(AInt(args, "maxChars", kDefaultToolDiffBytes), 1000,
                                     static_cast<long long>(kMaxToolFileBytes)));
    json result =
        Dispatch("repo.file", json{{"path", repo}, {"ref", ref.empty() ? "HEAD" : ref}, {"file", file}});
    if (result.is_object() && result.contains("content") && result["content"].is_string()) {
        std::string content = result["content"].get<std::string>();
        if (content.size() > maxChars) {
            content = TruncateUtf8(content, maxChars) + "\n… [truncated]";
            result["content"] = content;
            result["truncated"] = true;
        }
        result["repoPath"] = repo;
    }
    return result;
}

json HandleTerminalRecentCommands(const json& args, const std::string& defaultRepo) {
    const std::string filter = ResolveRepo(args, defaultRepo, false);
    const int limit = static_cast<int>(ClampInt(AInt(args, "limit", 20), 1, 60));
    struct Entry {
        long long sortKey;
        json block;
    };
    std::vector<Entry> entries;
    const json store = LoadJsonFile(DataFile(L"terminal-blocks.json"));
    if (store.is_object() && store.contains("repos") && store["repos"].is_array()) {
        for (const auto& repo : store["repos"]) {
            if (!repo.is_object()) continue;
            const std::string repoPath = ObjString(repo, "repoPath");
            if (!filter.empty() && ToLower(repoPath) != ToLower(filter)) continue;
            if (!PolicyAllowsPath(repoPath)) continue;
            if (!repo.contains("tabs") || !repo["tabs"].is_array()) continue;
            for (const auto& tab : repo["tabs"]) {
                if (!tab.is_object() || !tab.contains("blocks") || !tab["blocks"].is_array()) {
                    continue;
                }
                for (const auto& block : tab["blocks"]) {
                    if (!block.is_object()) continue;
                    json copy = block;
                    copy["repoPath"] = repoPath;
                    const long long finished =
                        block.contains("finishedAt") && block["finishedAt"].is_number()
                            ? ObjNumber(block, "finishedAt")
                            : 0;
                    const long long sortKey =
                        finished > 0 ? finished : ObjNumber(block, "startedAt");
                    entries.push_back(Entry{sortKey, std::move(copy)});
                }
            }
        }
    }
    std::sort(entries.begin(), entries.end(), [](const Entry& left, const Entry& right) {
        return left.sortKey > right.sortKey;
    });
    json commands = json::array();
    for (const auto& entry : entries) {
        if (commands.size() >= static_cast<size_t>(limit)) break;
        commands.push_back(entry.block);
    }
    json result{
        {"count", entries.size()},
        {"commands", commands},
    };
    result["repoPath"] = filter.empty() ? json(nullptr) : json(filter);
    return result;
}

json HandleTerminalEvidence(const json& args, const std::string& defaultRepo) {
    const std::string filter = ResolveRepo(args, defaultRepo, false);
    const std::string evidenceId = Trim(AString(args, "evidenceId"));
    const int limit = static_cast<int>(ClampInt(AInt(args, "limit", 10), 1, 30));
    const bool includeMarkdown = ABool(args, "includeMarkdown", false) || !evidenceId.empty();
    const json stored = LoadJsonFile(DataFile(L"evidence-packs.json"));
    if (!stored.is_array()) {
        if (!evidenceId.empty()) throw std::runtime_error("Evidence pack not found: " + evidenceId);
        json result{{"count", 0}, {"packs", json::array()}};
        result["repoPath"] = filter.empty() ? json(nullptr) : json(filter);
        return result;
    }
    json packs = json::array();
    size_t matched = 0;
    for (const auto& raw : stored) {
        if (!raw.is_object()) continue;
        const std::string id = ObjString(raw, "id");
        const std::string repoPath = ObjString(raw, "repoPath");
        if (!PolicyAllowsPath(repoPath)) {
            if (!evidenceId.empty() && id == evidenceId) {
                throw PolicyDenied("evidence pack is outside the MCP repository allowlist: " + id);
            }
            continue;
        }
        if (!evidenceId.empty()) {
            if (id != evidenceId) continue;
            json pack = raw;
            if (pack.contains("markdown") && pack["markdown"].is_string()) {
                const std::string markdown = pack["markdown"].get<std::string>();
                if (markdown.size() > kMaxEvidenceMarkdownBytes) {
                    pack["markdown"] = TruncateUtf8(markdown, kMaxEvidenceMarkdownBytes) +
                                       "\n… [truncated]";
                }
            }
            return json{{"count", 1}, {"packs", json::array({pack})}};
        }
        if (!filter.empty() && ToLower(repoPath) != ToLower(filter)) continue;
        matched += 1;
        if (packs.size() < static_cast<size_t>(limit)) {
            json pack = raw;
            if (!includeMarkdown) pack.erase("markdown");
            packs.push_back(std::move(pack));
        }
    }
    if (!evidenceId.empty()) throw std::runtime_error("Evidence pack not found: " + evidenceId);
    json result{{"count", matched}, {"packs", packs}};
    result["repoPath"] = filter.empty() ? json(nullptr) : json(filter);
    return result;
}

json HandleAgentsList() {
    const Config snapshot = SnapshotConfig();
    json agents = json::array();
    for (const auto& ext : snapshot.agentExtensions) {
        if (!ext.enabled) continue;
        agents.push_back(json{
            {"id", ext.id},
            {"alias", ext.alias},
            {"name", ext.name},
            {"description", ext.description},
            {"acpConfigured", ext.acpConfigured},
        });
    }
    return json{{"agents", agents}};
}

json HandleAgentDispatch(const json& args, const std::string& defaultRepo) {
    const std::string alias = Trim(AString(args, "alias"));
    const std::string prompt = AString(args, "prompt");
    if (alias.empty()) throw std::runtime_error("alias is required");
    if (Trim(prompt).empty()) throw std::runtime_error("prompt is required");
    const std::string repo = ResolveRepo(args, defaultRepo, false);
    const std::string autonomy = Trim(AString(args, "autonomy", "collaborate"));
    if (autonomy != "collaborate" && autonomy != "auto" && autonomy != "unattended") {
        throw std::runtime_error("autonomy must be collaborate, auto or unattended");
    }
    const bool autoApprove = ABool(args, "autoApprove", autonomy != "collaborate");
    const json configValues = args.contains("configValues") && args["configValues"].is_object()
                                  ? args["configValues"]
                                  : json::object();
    json started = AgentControlCall("agent.task.start", json{
                                                     {"alias", alias},
                                                     {"prompt", prompt},
                                                     {"repoPath", repo},
                                                     {"configValues", configValues},
                                                     {"autoApprove", autoApprove},
                                                     {"autonomy", autonomy},
                                                     {"mcpServers", json::array()},
                                                     {"attachments", json::array()},
                                                 });
    json task = started.is_object() && started.contains("task") && started["task"].is_object()
                    ? started["task"]
                    : json::object();
    const std::string taskId = ObjString(task, "id");
    if (taskId.empty()) throw std::runtime_error("agent.task.start returned no task id");
    const bool wait = ABool(args, "wait", true);
    const int timeoutMs = static_cast<int>(ClampInt(AInt(args, "timeoutMs", 120000), 1000, 600000));
    json result{{"taskId", taskId}, {"repoPath", repo.empty() ? json(nullptr) : json(repo)}};
    if (!wait) {
        result["status"] = ObjString(task, "status");
        result["timedOut"] = false;
        result["needsPermission"] = false;
        result["task"] = SanitizeTask(task);
        return result;
    }
    const AgentWaitResult waited = WaitForAgentTask(taskId, task, timeoutMs);
    result["status"] = ObjString(waited.task, "status");
    result["timedOut"] = waited.timedOut;
    result["needsPermission"] = waited.needsPermission;
    result["task"] = SanitizeTask(waited.task);
    return result;
}

json HandleAgentWait(const json& args) {
    const std::string taskId = Trim(AString(args, "taskId"));
    if (taskId.empty()) throw std::runtime_error("taskId is required");
    RequireTaskAllowed(taskId);
    json got = AgentControlCall("agent.task.get", json{{"id", taskId}});
    json task = got.is_object() && got.contains("task") ? got["task"] : json::object();
    const int timeoutMs = static_cast<int>(ClampInt(AInt(args, "timeoutMs", 120000), 1000, 600000));
    const AgentWaitResult waited = WaitForAgentTask(taskId, task, timeoutMs);
    return json{
        {"taskId", taskId},
        {"status", ObjString(waited.task, "status")},
        {"timedOut", waited.timedOut},
        {"needsPermission", waited.needsPermission},
        {"task", SanitizeTask(waited.task)},
    };
}

json HandleAgentTaskGet(const json& args) {
    const std::string taskId = Trim(AString(args, "taskId"));
    if (taskId.empty()) throw std::runtime_error("taskId is required");
    RequireTaskAllowed(taskId);
    json got = AgentControlCall("agent.task.get", json{{"id", taskId}});
    if (got.is_object() && got.contains("task")) got["task"] = SanitizeTask(got["task"]);
    return got;
}

json HandleAgentPermission(const json& args) {
    const std::string taskId = Trim(AString(args, "taskId"));
    if (taskId.empty()) throw std::runtime_error("taskId is required");
    RequireTaskAllowed(taskId);
    const std::string outcome = Trim(AString(args, "outcome", "selected"));
    if (outcome != "selected" && outcome != "cancelled" && outcome != "auto") {
        throw std::runtime_error("outcome must be selected, cancelled or auto");
    }
    const std::string optionId = Trim(AString(args, "optionId"));
    if (outcome == "selected" && optionId.empty()) {
        throw std::runtime_error(
            "optionId is required when outcome is selected (inspect task.pendingPermission.options)");
    }
    return AgentControlCall("agent.task.permission",
                            json{{"taskId", taskId}, {"outcome", outcome}, {"optionId", optionId}});
}

json HandleAgentCancel(const json& args) {
    const std::string taskId = Trim(AString(args, "taskId"));
    if (taskId.empty()) throw std::runtime_error("taskId is required");
    RequireTaskAllowed(taskId);
    return AgentControlCall("agent.task.cancel", json{{"id", taskId}});
}

json HandleAgentPause(const json& args) {
    const std::string taskId = Trim(AString(args, "taskId"));
    if (taskId.empty()) throw std::runtime_error("taskId is required");
    RequireTaskAllowed(taskId);
    return AgentControlCall("agent.task.pause", json{{"id", taskId}});
}

json HandleAgentThreads(const json& args) {
    if (!AgentIndex::Instance().Ready()) throw std::runtime_error("agent index not ready");
    const std::string repoFilter = Trim(AString(args, "repoPath"));
    if (!repoFilter.empty()) RequireRepoAllowed(repoFilter);
    json result = AgentIndex::Instance().ListThreads(args);
    if (PolicyHasAllowlist() && result.is_object() && result.contains("threads") &&
        result["threads"].is_array()) {
        json filtered = json::array();
        for (const auto& thread : result["threads"]) {
            if (!thread.is_object()) continue;
            if (!PolicyAllowsPath(ObjString(thread, "repoPath"))) continue;
            filtered.push_back(thread);
        }
        result["threads"] = filtered;
        result["count"] = filtered.size();
        result["allowlistFiltered"] = true;
    }
    return result;
}

json HandleAgentTimeline(const json& args) {
    if (!AgentIndex::Instance().Ready()) throw std::runtime_error("agent index not ready");
    std::string threadId = Trim(AString(args, "threadId"));
    if (threadId.empty()) threadId = Trim(AString(args, "id"));
    if (threadId.empty()) throw std::runtime_error("threadId is required");
    RequireThreadAllowed(threadId);
    const int limit = static_cast<int>(ClampInt(AInt(args, "limit", 200), 1, 1000));
    return AgentIndex::Instance().Timeline(threadId, limit);
}

json HandleAgentTaskTranscript(const json& args) {
    if (!AgentIndex::Instance().Ready()) throw std::runtime_error("agent index not ready");
    const std::string taskId = Trim(AString(args, "taskId"));
    if (taskId.empty()) throw std::runtime_error("taskId is required");
    RequireTaskAllowed(taskId);
    const std::string kind = Trim(AString(args, "kind", "output"));
    const long long offset = std::max<long long>(0, AInt(args, "offset", 0));
    const long long limit = ClampInt(AInt(args, "limit", 16000), 1, 1024 * 1024);
    return AgentIndex::Instance().ReadTranscript(taskId, kind, offset, limit);
}

json HandleAgentGrepSearch(const json& args) {
    if (!AgentIndex::Instance().Ready()) throw std::runtime_error("agent index not ready");
    const std::string query = AString(args, "query");
    if (query.empty()) throw std::runtime_error("query is required");
    const std::string mode = AString(args, "mode", "literal");
    const int limit = static_cast<int>(ClampInt(AInt(args, "limit", 20), 1, 100));
    const std::string sourceType = Trim(AString(args, "sourceType"));
    json result = AgentIndex::Instance().GrepSearch(query, mode, limit, sourceType);
    if (PolicyHasAllowlist() && result.is_object() && result.contains("hits") &&
        result["hits"].is_array()) {
        json filtered = json::array();
        for (const auto& hit : result["hits"]) {
            if (!hit.is_object()) continue;
            const std::string repo = AgentIndex::Instance().GetSourceRepoPath(
                ObjString(hit, "sourceType"), ObjString(hit, "sourceId"));
            if (!PolicyAllowsPath(repo)) continue;
            filtered.push_back(hit);
        }
        result["hits"] = filtered;
        result["count"] = filtered.size();
        result["allowlistFiltered"] = true;
    }
    return result;
}

json HandleAgentGlobalState() {
    if (!AgentIndex::Instance().Ready()) throw std::runtime_error("agent index not ready");
    json result = AgentIndex::Instance().GlobalState();
    if (PolicyHasAllowlist() && result.is_object() && result.contains("state") &&
        result["state"].is_object()) {
        json& state = result["state"];
        if (state.contains("recentThreads") && state["recentThreads"].is_array()) {
            json filtered = json::array();
            for (const auto& thread : state["recentThreads"]) {
                if (thread.is_object() && PolicyAllowsPath(ObjString(thread, "repoPath"))) {
                    filtered.push_back(thread);
                }
            }
            state["recentThreads"] = filtered;
        }
        state["allowlistFiltered"] = true;
    }
    return result;
}

json HandleAgentAssets(const json& args) {
    if (!AgentIndex::Instance().Ready()) throw std::runtime_error("agent index not ready");
    json result = AgentIndex::Instance().ListSourceAssets(args);
    if (PolicyHasAllowlist() && result.is_object() && result.contains("assets") &&
        result["assets"].is_array()) {
        json filtered = json::array();
        for (const auto& asset : result["assets"]) {
            if (!asset.is_object()) continue;
            const std::string ownerType = ObjString(asset, "ownerType");
            if (ownerType == "task" || ownerType == "thread") {
                const std::string ownerId = ObjString(asset, "ownerId");
                const std::string repo =
                    ownerType == "task" ? AgentIndex::Instance().GetTaskRepoPath(ownerId)
                                        : AgentIndex::Instance().GetThreadRepoPath(ownerId);
                if (!PolicyAllowsPath(repo)) continue;
            }
            filtered.push_back(asset);
        }
        result["assets"] = filtered;
        if (result.contains("count")) result["count"] = filtered.size();
        result["allowlistFiltered"] = true;
    }
    return result;
}

json HandleAgentAssetIndex(const json& args) {
    if (!AgentIndex::Instance().Ready()) throw std::runtime_error("agent index not ready");
    const std::string path = Trim(AString(args, "path"));
    if (path.empty()) throw std::runtime_error("path is required");
    RequireRepoAllowed(path, "asset path");
    return AgentIndex::Instance().IndexSourceAsset(
        path, AString(args, "ownerType", "attachment"), AString(args, "ownerId"),
        AString(args, "kind"), AString(args, "authorAlias"), AString(args, "authorModel"));
}

json HandleAgentCheckpoints(const json& args) {
    if (!AgentIndex::Instance().Ready()) throw std::runtime_error("agent index not ready");
    const std::string repoPath = Trim(AString(args, "repoPath"));
    if (!repoPath.empty()) RequireRepoAllowed(repoPath);
    const std::string threadId = Trim(AString(args, "threadId"));
    if (!threadId.empty()) RequireThreadAllowed(threadId);
    const std::string taskId = Trim(AString(args, "taskId"));
    if (!taskId.empty()) RequireTaskAllowed(taskId);
    json result = AgentIndex::Instance().ListCheckpoints(args);
    if (PolicyHasAllowlist() && result.is_object() && result.contains("checkpoints") &&
        result["checkpoints"].is_array()) {
        json filtered = json::array();
        for (const auto& row : result["checkpoints"]) {
            if (row.is_object() && PolicyAllowsPath(ObjString(row, "worktreePath"))) filtered.push_back(row);
        }
        result["checkpoints"] = filtered;
        result["count"] = filtered.size();
        result["allowlistFiltered"] = true;
    }
    return result;
}

json HandleAgentCheckpointValidate(const json& args) {
    if (!AgentIndex::Instance().Ready()) throw std::runtime_error("agent index not ready");
    const std::string checkpointId = Trim(AString(args, "checkpointId"));
    if (checkpointId.empty()) throw std::runtime_error("checkpointId is required");
    RequireCheckpointAllowed(checkpointId);
    return AgentIndex::Instance().ValidateCheckpoint(checkpointId);
}

json HandleAgentCheckpointCompare(const json& args) {
    if (!AgentIndex::Instance().Ready()) throw std::runtime_error("agent index not ready");
    const std::string fromId = Trim(AString(args, "fromCheckpointId"));
    const std::string fromNode = Trim(AString(args, "fromNodeId"));
    if (fromId.empty() && fromNode.empty()) {
        throw std::runtime_error("fromCheckpointId or fromNodeId is required");
    }
    if (!fromId.empty()) RequireCheckpointAllowed(fromId);
    else RequireNodeAllowed(fromNode);
    const std::string toId = Trim(AString(args, "toCheckpointId"));
    const std::string toNode = Trim(AString(args, "toNodeId"));
    if (!toId.empty()) RequireCheckpointAllowed(toId);
    else if (!toNode.empty()) RequireNodeAllowed(toNode);
    json result = AgentIndex::Instance().CompareCheckpoints(args);
    if (PolicyHasAllowlist() && result.is_object()) {
        if (result.contains("from") && result["from"].is_object()) {
            RequireRepoAllowed(ObjString(result["from"], "repoPath"), "checkpoint repository");
        }
        if (result.contains("to") && result["to"].is_object() &&
            ObjString(result["to"], "source") != "current") {
            RequireRepoAllowed(ObjString(result["to"], "repoPath"), "checkpoint repository");
        }
    }
    return result;
}

json HandleAgentCheckpointRestore(const json& args) {
    if (!AgentIndex::Instance().Ready()) throw std::runtime_error("agent index not ready");
    const std::string checkpointId = Trim(AString(args, "checkpointId"));
    if (checkpointId.empty()) throw std::runtime_error("checkpointId is required");
    RequireCheckpointAllowed(checkpointId);
    json params = args;
    params["checkpointId"] = checkpointId;
    return AgentIndex::Instance().RestoreCheckpoint(checkpointId, params);
}

json HandleAgentCheckpointRollback(const json& args) {
    if (!AgentIndex::Instance().Ready()) throw std::runtime_error("agent index not ready");
    const std::string checkpointId = Trim(AString(args, "checkpointId"));
    const std::string nodeId = Trim(AString(args, "nodeId"));
    if (checkpointId.empty() && nodeId.empty()) {
        throw std::runtime_error("checkpointId or nodeId is required");
    }
    if (!checkpointId.empty()) RequireCheckpointAllowed(checkpointId);
    else RequireNodeAllowed(nodeId);
    json params = args;
    params["checkpointId"] = checkpointId;
    params["nodeId"] = nodeId;
    return AgentIndex::Instance().RollbackCheckpoint(params);
}

json HandleAgentQueueStatus() {
    json resources = Dispatch("system.resources", json::object());
    return json{{"ok", true}, {"resources", resources}};
}

json HandleMcpPolicyStatus() {
    if (!g_policy) throw std::runtime_error("MCP policy is not initialized");
    return json{
        {"ok", true},
        {"readOnly", g_policy->readOnly},
        {"redact", g_policy->redact},
        {"allowlistActive", PolicyHasAllowlist()},
        {"allowedRepos", g_policy->allowedRepos},
        {"auditLog", g_policy->auditLogPath},
        {"counters", json{{"toolCalls", g_policy->toolCalls.load()},
                          {"resourceReads", g_policy->resourceReads.load()},
                          {"denied", g_policy->denied.load()},
                          {"errors", g_policy->errors.load()},
                          {"redactions", g_policy->redactions.load()}}},
    };
}

// ---------------------------------------------------------------------------
// Schemas & tool registry
// ---------------------------------------------------------------------------

json Prop(const char* type, const char* description) {
    return json{{"type", type}, {"description", description}};
}

json StrProp(const char* description) {
    return Prop("string", description);
}

json IntProp(const char* description) {
    return Prop("integer", description);
}

json BoolProp(const char* description) {
    return Prop("boolean", description);
}

json ArrayProp(const char* description) {
    return json{{"type", "array"}, {"items", json{{"type", "string"}}}, {"description", description}};
}

json ObjProp(const char* description) {
    return Prop("object", description);
}

json EnumProp(const char* description, std::initializer_list<const char*> values) {
    json items = json::array();
    for (const char* value : values) items.push_back(value);
    return json{{"type", "string"}, {"description", description}, {"enum", items}};
}

json Schema(json properties, json required = json::array()) {
    json schema{{"type", "object"}, {"properties", std::move(properties)}};
    if (!required.empty()) schema["required"] = std::move(required);
    return schema;
}

json Tool(const char* name, const char* description, json inputSchema) {
    return json{{"name", name}, {"description", description}, {"inputSchema", std::move(inputSchema)}};
}

json RepoProps() {
    return json{{"repoPath", StrProp("Absolute repository path. Defaults to --repo, the nearest git "
                                     "repo from the current directory, or the working directory.")}};
}

json ToolsList() {
    json tools = json::array();
    tools.push_back(Tool(
        "repo_list",
        "List Git repositories found under configured scan roots (or explicit roots). "
        "Read-only; does not change scanRoots.",
        Schema(json{{"roots", json{{"type", "array"}, {"items", json{{"type", "string"}}},
                                  {"description", "Optional directories to scan instead of configured scan roots"}}},
                    {"includeStatus", BoolProp("Include status for each repo (slower, first 30 repos)")}})));
    tools.push_back(Tool(
        "repo_status",
        "Get working tree status (branch, upstream, ahead/behind, files, conflicts) for a repository.",
        Schema(RepoProps())));
    tools.push_back(Tool(
        "repo_diff",
        "Get a unified diff for the repository working tree (unstaged by default, or staged).",
        Schema(json{{"repoPath", StrProp("Absolute repository path")},
                    {"staged", BoolProp("Diff staged changes (git diff --cached) instead of unstaged")},
                    {"file", StrProp("Optional relative file path filter")},
                    {"maxChars", IntProp("Maximum diff characters to return (default 160000, max 400000)")}})));
    tools.push_back(Tool(
        "repo_history",
        "Get commit history rows for a repository.",
        Schema(json{{"repoPath", StrProp("Absolute repository path")},
                    {"filter", StrProp("History filter: current, all, or a branch/ref name (default current)")},
                    {"limit", IntProp("Number of recent commits to return (default 30, max 200)")}})));
    tools.push_back(Tool("repo_branches", "List local and remote branches.", Schema(RepoProps())));
    tools.push_back(Tool("repo_stashes", "List stashes.", Schema(RepoProps())));
    tools.push_back(Tool("repo_worktrees", "List linked git worktrees.", Schema(RepoProps())));
    tools.push_back(Tool(
        "repo_commit_details",
        "Get commit metadata and per-file change stats for a commit.",
        Schema(json{{"repoPath", StrProp("Absolute repository path")},
                    {"hash", StrProp("Commit hash or ref, e.g. HEAD or a short hash")}},
               json::array({"hash"}))));
    tools.push_back(Tool(
        "repo_show",
        "Show the patch introduced by a commit.",
        Schema(json{{"repoPath", StrProp("Absolute repository path")},
                    {"hash", StrProp("Commit hash or ref")},
                    {"file", StrProp("Optional relative file path filter")}},
               json::array({"hash"}))));
    tools.push_back(Tool(
        "repo_file",
        "Read a text file from a git ref (default HEAD) in a repository.",
        Schema(json{{"repoPath", StrProp("Absolute repository path")},
                    {"file", StrProp("Relative file path inside the repository")},
                    {"ref", StrProp("Git ref such as HEAD or a commit/branch (default HEAD)")},
                    {"maxChars", IntProp("Maximum characters to return (default 160000)")}},
               json::array({"file"}))));
    tools.push_back(Tool(
        "terminal_recent_commands",
        "List recent terminal command blocks synced from the Git Manager desktop app "
        "(command, exit code, duration, timestamps).",
        Schema(json{{"repoPath", StrProp("Filter by repository path. Defaults to --repo or current repo; omit to list all synced repos.")},
                    {"limit", IntProp("Maximum command blocks (default 20, max 60)")}})));
    tools.push_back(Tool(
        "terminal_evidence",
        "List or read Markdown evidence packs synced from the Git Manager desktop app "
        "(failed command context with output tail).",
        Schema(json{{"repoPath", StrProp("Filter by repository path. Defaults to --repo or current repo; omit to list all synced repos.")},
                    {"limit", IntProp("Maximum packs (default 10, max 30)")},
                    {"evidenceId", StrProp("Exact evidence pack id; includes its Markdown content")},
                    {"includeMarkdown", BoolProp("Include full Markdown bodies for listed packs")}})));
    tools.push_back(Tool(
        "agents_list",
        "List enabled ACP agent extensions available for local task dispatch.",
        Schema(json::object())));
    tools.push_back(Tool(
        "agent_dispatch",
        "Start a local ACP agent task (e.g. codex/opencode/claude) via the Git Manager core and "
        "optionally wait for it. Returns early when the task waits for permission.",
        Schema(json{{"alias", StrProp("Enabled ACP extension alias, e.g. codex or opencode")},
                    {"prompt", StrProp("Task instruction for the agent")},
                    {"repoPath", StrProp("Absolute repository/working directory for the task")},
                    {"autonomy", EnumProp("Execution style (default collaborate). auto/unattended auto-approve non-destructive permissions.", {"collaborate", "auto", "unattended"})},
                    {"autoApprove", BoolProp("Override permission auto-approval (defaults to autonomy != collaborate)")},
                    {"wait", BoolProp("Wait for completion/permission/timeout (default true)")},
                    {"timeoutMs", IntProp("Wait timeout in ms (default 120000, max 600000)")},
                    {"configValues", ObjProp("Optional ACP config values such as model/effort")}},
               json::array({"alias", "prompt"}))));
    tools.push_back(Tool(
        "agent_wait",
        "Wait for an existing agent task to finish or request permission.",
        Schema(json{{"taskId", StrProp("Task id")},
                    {"timeoutMs", IntProp("Wait timeout in ms (default 120000, max 600000)")}},
               json::array({"taskId"}))));
    tools.push_back(Tool(
        "agent_task_get",
        "Get the current snapshot of an agent task (status, steps, output text).",
        Schema(json{{"taskId", StrProp("Task id")}}, json::array({"taskId"}))));
    tools.push_back(Tool(
        "agent_permission",
        "Answer a pending permission request from an agent task.",
        Schema(json{{"taskId", StrProp("Task id")},
                    {"outcome", EnumProp("Permission outcome (default selected)", {"selected", "cancelled", "auto"})},
                    {"optionId", StrProp("Option id from task.pendingPermission.options (required for selected)")}},
               json::array({"taskId"}))));
    tools.push_back(Tool(
        "agent_cancel",
        "Cancel a running agent task.",
        Schema(json{{"taskId", StrProp("Task id")}}, json::array({"taskId"}))));
    tools.push_back(Tool(
        "agent_threads",
        "List indexed agent threads (sessions) with task/node/artifact counts and archive state.",
        Schema(json{{"repoPath", StrProp("Optional repository path filter")},
                    {"includeArchived", BoolProp("Include archived threads (default false)")},
                    {"limit", IntProp("Maximum threads (default 50, max 500)")}})));
    tools.push_back(Tool(
        "agent_timeline",
        "Get the node timeline (task start/end, permission, checkpoint, restore, ...) for a thread.",
        Schema(json{{"threadId", StrProp("Thread id returned by agent_threads")},
                    {"limit", IntProp("Maximum nodes (default 200, max 1000)")}},
               json::array({"threadId"}))));
    tools.push_back(Tool(
        "agent_task_transcript",
        "Read a bounded window of an indexed task transcript (output, prompt or thought).",
        Schema(json{{"taskId", StrProp("Task id")},
                    {"kind", EnumProp("Transcript kind (default output)", {"output", "prompt", "thought"})},
                    {"offset", IntProp("Byte offset (default 0)")},
                    {"limit", IntProp("Maximum bytes (default 16000, max 1048576)")}},
               json::array({"taskId"}))));
    tools.push_back(Tool(
        "agent_grep_search",
        "Search the global 24h agent index cache using literal grep, regex or FTS keyword mode.",
        Schema(json{{"query", StrProp("Search text or regular expression")},
                    {"mode", EnumProp("Search mode (default literal)", {"literal", "regex", "fts"})},
                    {"sourceType", StrProp("Optional source type filter (task, evidence, terminal_command, ...)")},
                    {"limit", IntProp("Maximum hits (default 20, max 100)")}},
               json::array({"query"}))));
    tools.push_back(Tool(
        "agent_global_state",
        "Read the shared global state view (index locations, retention policy, hosts, recent threads and key nodes).",
        Schema(json::object())));
    tools.push_back(Tool(
        "agent_assets",
        "List indexed source assets (images/video/audio/documents) with their storage location metadata.",
        Schema(json{{"kind", StrProp("Optional kind filter: image/video/audio/document/file")},
                    {"ownerType", StrProp("Optional owner type filter")},
                    {"ownerId", StrProp("Optional owner id filter")},
                    {"includeArchived", BoolProp("Include archived assets (default false)")},
                    {"limit", IntProp("Maximum assets (default 100, max 500)")}})));
    tools.push_back(Tool(
        "agent_asset_index",
        "Index an existing media/document file by path (path + hash + metadata only; content is never copied into SQLite).",
        Schema(json{{"path", StrProp("Absolute path to an existing local file")},
                    {"kind", StrProp("Optional kind override")},
                    {"ownerType", StrProp("Optional owner type (default attachment)")},
                    {"ownerId", StrProp("Optional owner id")},
                    {"authorAlias", StrProp("Optional source alias")},
                    {"authorModel", StrProp("Optional source model")}},
               json::array({"path"}))));
    tools.push_back(Tool(
        "agent_task_pause",
        "Pause a running agent task (write tool; blocked in read-only MCP mode).",
        Schema(json{{"taskId", StrProp("Task id")}}, json::array({"taskId"}))));
    tools.push_back(Tool(
        "agent_checkpoints",
        "List indexed Git checkpoints with restore availability and patch/snapshot metadata.",
        Schema(json{{"repoPath", StrProp("Optional repository path filter")},
                    {"threadId", StrProp("Optional thread id filter")},
                    {"taskId", StrProp("Optional task id filter")},
                    {"checkpointId", StrProp("Optional exact checkpoint id")},
                    {"includeArchived", BoolProp("Include archived checkpoints (default false)")},
                    {"limit", IntProp("Maximum checkpoints (default 100, max 500)")}})));
    tools.push_back(Tool(
        "agent_checkpoint_validate",
        "Validate a checkpoint's repository, baseline commit and v2 patch/untracked snapshot payloads.",
        Schema(json{{"checkpointId", StrProp("Checkpoint id")}}, json::array({"checkpointId"}))));
    tools.push_back(Tool(
        "agent_checkpoint_compare",
        "Compare two checkpoints, or compare a checkpoint baseline against its after-state/current worktree.",
        Schema(json{{"fromCheckpointId", StrProp("Source checkpoint id")},
                    {"fromNodeId", StrProp("Or resolve source checkpoint from an indexed node")},
                    {"toCheckpointId", StrProp("Target checkpoint id")},
                    {"toNodeId", StrProp("Or resolve target checkpoint from an indexed node")},
                    {"mode", EnumProp("Compare mode (default after snapshot if present, else current worktree)", {"after", "current", "checkpoint"})}})));
    tools.push_back(Tool(
        "agent_checkpoint_restore",
        "Restore a checkpoint baseline or after-state into a new branch/worktree (write tool; never touches the original workspace).",
        Schema(json{{"checkpointId", StrProp("Checkpoint id")},
                    {"state", EnumProp("Snapshot state to restore (default baseline)", {"baseline", "after"})},
                    {"branch", StrProp("Optional new branch name")},
                    {"applySnapshots", BoolProp("Apply patches and untracked snapshots (default true)")}},
               json::array({"checkpointId"}))));
    tools.push_back(Tool(
        "agent_checkpoint_rollback",
        "Rollback to a checkpoint or arbitrary node checkpoint in a new branch/worktree (write tool; never touches the original workspace).",
        Schema(json{{"checkpointId", StrProp("Checkpoint id (or use nodeId)")},
                    {"nodeId", StrProp("Node id; resolves its associated checkpoint")},
                    {"state", EnumProp("Snapshot state (default baseline)", {"baseline", "after"})},
                    {"branch", StrProp("Optional new branch name")},
                    {"applySnapshots", BoolProp("Apply patches and untracked snapshots (default true)")}})));
    tools.push_back(Tool(
        "agent_queue_status",
        "Read the resource profile, retention policy, index status and concurrency limits.",
        Schema(json::object())));
    tools.push_back(Tool(
        "mcp_policy_status",
        "Read the active MCP security policy (read-only, repository allowlist, redaction, audit log) and counters.",
        Schema(json::object())));
    return tools;
}

bool IsKnownTool(const std::string& name) {
    static const std::vector<std::string> names{
        "repo_list",          "repo_status",       "repo_diff",
        "repo_history",       "repo_branches",     "repo_stashes",
        "repo_worktrees",     "repo_commit_details", "repo_show",
        "repo_file",          "terminal_recent_commands", "terminal_evidence",
        "agents_list",        "agent_dispatch",    "agent_wait",
        "agent_task_get",     "agent_permission",  "agent_cancel",
        "agent_task_pause",   "agent_threads",     "agent_timeline",
        "agent_task_transcript", "agent_grep_search", "agent_global_state",
        "agent_assets",       "agent_asset_index", "agent_checkpoints",
        "agent_checkpoint_validate", "agent_checkpoint_compare",
        "agent_checkpoint_restore", "agent_checkpoint_rollback",
        "agent_queue_status", "mcp_policy_status",
    };
    return std::find(names.begin(), names.end(), name) != names.end();
}

bool IsWriteTool(const std::string& name) {
    static const std::vector<std::string> names{
        "agent_dispatch", "agent_permission", "agent_cancel", "agent_task_pause",
        "agent_asset_index", "agent_checkpoint_restore", "agent_checkpoint_rollback",
    };
    return std::find(names.begin(), names.end(), name) != names.end();
}

json CallTool(const std::string& name, const json& args, const std::string& defaultRepo) {
    if (name == "repo_list") return HandleRepoList(args);
    if (name == "repo_status") return HandleRepoStatus(args, defaultRepo);
    if (name == "repo_diff") return HandleRepoDiff(args, defaultRepo);
    if (name == "repo_history") return HandleRepoHistory(args, defaultRepo);
    if (name == "repo_branches") return HandleRepoBranches(args, defaultRepo);
    if (name == "repo_stashes") return HandleRepoStashes(args, defaultRepo);
    if (name == "repo_worktrees") return HandleRepoWorktrees(args, defaultRepo);
    if (name == "repo_commit_details") return HandleRepoCommitDetails(args, defaultRepo);
    if (name == "repo_show") return HandleRepoShow(args, defaultRepo);
    if (name == "repo_file") return HandleRepoFile(args, defaultRepo);
    if (name == "terminal_recent_commands") return HandleTerminalRecentCommands(args, defaultRepo);
    if (name == "terminal_evidence") return HandleTerminalEvidence(args, defaultRepo);
    if (name == "agents_list") return HandleAgentsList();
    if (name == "agent_dispatch") return HandleAgentDispatch(args, defaultRepo);
    if (name == "agent_wait") return HandleAgentWait(args);
    if (name == "agent_task_get") return HandleAgentTaskGet(args);
    if (name == "agent_permission") return HandleAgentPermission(args);
    if (name == "agent_cancel") return HandleAgentCancel(args);
    if (name == "agent_task_pause") return HandleAgentPause(args);
    if (name == "agent_threads") return HandleAgentThreads(args);
    if (name == "agent_timeline") return HandleAgentTimeline(args);
    if (name == "agent_task_transcript") return HandleAgentTaskTranscript(args);
    if (name == "agent_grep_search") return HandleAgentGrepSearch(args);
    if (name == "agent_global_state") return HandleAgentGlobalState();
    if (name == "agent_assets") return HandleAgentAssets(args);
    if (name == "agent_asset_index") return HandleAgentAssetIndex(args);
    if (name == "agent_checkpoints") return HandleAgentCheckpoints(args);
    if (name == "agent_checkpoint_validate") return HandleAgentCheckpointValidate(args);
    if (name == "agent_checkpoint_compare") return HandleAgentCheckpointCompare(args);
    if (name == "agent_checkpoint_restore") return HandleAgentCheckpointRestore(args);
    if (name == "agent_checkpoint_rollback") return HandleAgentCheckpointRollback(args);
    if (name == "agent_queue_status") return HandleAgentQueueStatus();
    if (name == "mcp_policy_status") return HandleMcpPolicyStatus();
    throw ProtocolError(-32602, "Unknown tool: " + name);
}

json CallToolWithPolicy(const std::string& name, const json& args, const std::string& defaultRepo) {
    if (IsWriteTool(name) && g_policy && g_policy->readOnly) {
        throw PolicyDenied("tool '" + name + "' is disabled in read-only MCP mode");
    }
    json output = CallTool(name, args, defaultRepo);
    RedactJsonStrings(output);
    return output;
}

// ---------------------------------------------------------------------------
// Resources
// ---------------------------------------------------------------------------

std::string RequireDefaultRepo(const std::string& defaultRepo) {
    if (Trim(defaultRepo).empty()) {
        throw ProtocolError(
            -32002,
            "No default repository configured for this resource; start gitcore --mcp-server --repo <path>");
    }
    return defaultRepo;
}

json ListResources(const std::string& defaultRepo) {
    json resources = json::array();
    auto add = [&](const std::string& uri, const std::string& name,
                   const std::string& description, const std::string& mimeType) {
        resources.push_back(json{{"uri", uri},
                                 {"name", name},
                                 {"description", description},
                                 {"mimeType", mimeType}});
    };
    add("gitmgr://repos", "Repositories",
        "Git repositories found under configured scan roots", "application/json");
    add("gitmgr://terminal/commands", "Recent terminal commands",
        "Command blocks synced from the Git Manager desktop terminal", "application/json");
    add("gitmgr://terminal/evidence", "Terminal evidence packs",
        "Metadata for evidence packs synced from the Git Manager desktop app", "application/json");
    add("gitmgr://state/global", "Shared global state",
        "Read-only global agent index state (locations, retention, hosts, recent threads)",
        "application/json");
    add("gitmgr://agent/threads", "Agent threads",
        "Indexed agent session threads", "application/json");
    add("gitmgr://agent/checkpoints", "Agent checkpoints",
        "Indexed Git checkpoints with restore availability and snapshot metadata",
        "application/json");
    const json packs = LoadJsonFile(DataFile(L"evidence-packs.json"));
    if (packs.is_array()) {
        size_t count = 0;
        for (const auto& pack : packs) {
            if (!pack.is_object() || count >= 20) continue;
            const std::string id = ObjString(pack, "id");
            const std::string markdown = ObjString(pack, "markdown");
            if (id.empty() || markdown.empty()) continue;
            std::string command = ObjString(pack, "command");
            if (command.size() > 60) command = command.substr(0, 60) + "…";
            add("gitmgr://terminal/evidence/" + id,
                command.empty() ? ("Evidence " + id) : ("Evidence: " + command),
                "Markdown evidence pack captured from a terminal command", "text/markdown");
            count += 1;
        }
    }
    const std::string repo = Trim(defaultRepo);
    if (!repo.empty() && PolicyAllowsPath(repo)) {
        add("gitmgr://repo/status", "Repository status",
            "Working tree status for " + repo, "application/json");
        add("gitmgr://repo/diff", "Repository diff",
            "Unstaged diff for " + repo, "application/json");
        add("gitmgr://repo/history", "Repository history",
            "Recent commit history for " + repo, "application/json");
        add("gitmgr://repo/branches", "Repository branches",
            "Local and remote branches for " + repo, "application/json");
    }
    return json{{"resources", resources}};
}

json ReadResource(const std::string& uri, const std::string& defaultRepo) {
    auto content = [&](const std::string& mimeType, const std::string& text) {
        return json{{"contents", json::array({json{{"uri", uri},
                                                  {"mimeType", mimeType},
                                                  {"text", text}}})}};
    };
    if (uri == "gitmgr://repos") {
        return content("application/json", HandleRepoList(json::object()).dump(2));
    }
    if (uri == "gitmgr://terminal/commands") {
        return content("application/json",
                       HandleTerminalRecentCommands(json{{"limit", 50}}, "").dump(2));
    }
    if (uri == "gitmgr://terminal/evidence") {
        return content("application/json",
                       HandleTerminalEvidence(json{{"limit", 30}, {"includeMarkdown", false}}, "")
                           .dump(2));
    }
    if (uri == "gitmgr://state/global") {
        return content("application/json", HandleAgentGlobalState().dump(2));
    }
    if (uri == "gitmgr://agent/threads") {
        return content("application/json",
                       HandleAgentThreads(json{{"limit", 50}, {"includeArchived", true}}).dump(2));
    }
    if (uri == "gitmgr://agent/checkpoints") {
        return content("application/json",
                       HandleAgentCheckpoints(json{{"limit", 100}, {"includeArchived", true}}).dump(2));
    }
    const std::string evidencePrefix = "gitmgr://terminal/evidence/";
    if (uri.rfind(evidencePrefix, 0) == 0) {
        const std::string id = uri.substr(evidencePrefix.size());
        const json packs = LoadJsonFile(DataFile(L"evidence-packs.json"));
        if (packs.is_array()) {
            for (const auto& pack : packs) {
                if (!pack.is_object() || ObjString(pack, "id") != id) continue;
                if (!PolicyAllowsPath(ObjString(pack, "repoPath"))) {
                    throw PolicyDenied("evidence pack is outside the MCP repository allowlist: " + id);
                }
                const std::string markdown = ObjString(pack, "markdown");
                if (markdown.empty()) break;
                return content("text/markdown",
                               TruncateUtf8(markdown, kMaxEvidenceMarkdownBytes));
            }
        }
        throw ProtocolError(-32002, "Resource not found: " + uri);
    }
    if (uri == "gitmgr://repo/status") {
        RequireDefaultRepo(defaultRepo);
        return content("application/json",
                       HandleRepoStatus(json::object(), defaultRepo).dump(2));
    }
    if (uri == "gitmgr://repo/diff") {
        RequireDefaultRepo(defaultRepo);
        return content("application/json",
                       HandleRepoDiff(json::object(), defaultRepo).dump(2));
    }
    if (uri == "gitmgr://repo/history") {
        return content("application/json",
                       HandleRepoHistory(json{{"limit", 40}}, defaultRepo).dump(2));
    }
    if (uri == "gitmgr://repo/branches") {
        return content("application/json",
                       HandleRepoBranches(json::object(), defaultRepo).dump(2));
    }
    throw ProtocolError(-32002, "Resource not found: " + uri);
}

// ---------------------------------------------------------------------------
// JSON-RPC / MCP protocol layer
// ---------------------------------------------------------------------------

json ErrorResponse(const json& id, int code, const std::string& message) {
    return json{{"jsonrpc", "2.0"},
                {"id", id},
                {"error", json{{"code", code}, {"message", message}}}};
}

std::string NegotiateProtocolVersion(const std::string& requested) {
    for (const char* supported : kSupportedProtocols) {
        if (requested == supported) return requested;
    }
    return kMcpProtocolVersion;
}

class McpServer {
public:
    explicit McpServer(std::string defaultRepo) : defaultRepo_(std::move(defaultRepo)) {}

    json Handle(const json& message) {
        if (!message.is_object()) {
            return ErrorResponse(nullptr, -32600, "Invalid Request");
        }
        const bool hasId = message.contains("id");
        const json id = hasId ? message["id"] : json(nullptr);
        const std::string method = ObjString(message, "method");
        if (method.empty()) {
            if (!hasId) return json();
            return ErrorResponse(id, -32600, "Invalid Request: missing method");
        }
        if (!hasId) {
            // Notifications (e.g. notifications/initialized) need no response.
            return json();
        }
        json params = json::object();
        if (message.contains("params")) {
            if (message["params"].is_object() || message["params"].is_array()) {
                params = message["params"];
            }
        }
        try {
            json result = DispatchRequest(method, params);
            return json{{"jsonrpc", "2.0"}, {"id", id}, {"result", std::move(result)}};
        } catch (const ProtocolError& error) {
            return ErrorResponse(id, error.code, error.what());
        } catch (const std::exception& error) {
            return ErrorResponse(id, -32603, error.what());
        }
    }

private:
    json DispatchRequest(const std::string& method, const json& params) {
        if (method == "initialize") {
            const std::string requested = Trim(AString(params, "protocolVersion"));
            std::string instructions =
                "Local Git Manager core: inspect repositories, diffs, history, files, synced "
                "terminal command blocks and evidence packs, and dispatch/monitor local ACP agents.";
            if (g_policy) {
                if (g_policy->readOnly) {
                    instructions += " Policy: read-only (mutating tools are blocked).";
                }
                if (PolicyHasAllowlist()) {
                    instructions += " Policy: repository allowlist enforced.";
                }
                if (g_policy->redact) {
                    instructions += " Policy: secrets are redacted from outputs.";
                }
            }
            return json{
                {"protocolVersion", NegotiateProtocolVersion(requested)},
                {"capabilities",
                 json{{"tools", json{{"listChanged", false}}},
                      {"resources", json{{"subscribe", false}, {"listChanged", false}}}}},
                {"serverInfo", json{{"name", "gitmanager-core"}, {"version", GITMANAGER_VERSION}}},
                {"instructions", instructions},
            };
        }
        if (method == "ping") return json::object();
        if (method == "tools/list") return json{{"tools", ToolsList()}};
        if (method == "resources/list") return ListResources(defaultRepo_);
        if (method == "resources/templates/list") return json{{"resourceTemplates", json::array()}};
        if (method == "prompts/list") return json{{"prompts", json::array()}};
        if (method == "logging/setLevel") return json::object();
        if (method == "tools/call") {
            const std::string name = Trim(AString(params, "name"));
            if (name.empty()) throw ProtocolError(-32602, "Invalid params: missing tool name");
            const json args = params.contains("arguments") && params["arguments"].is_object()
                                  ? params["arguments"]
                                  : json::object();
            if (!IsKnownTool(name)) {
                if (g_policy) g_policy->errors.fetch_add(1);
                AuditLog(json{{"event", "tool_call"},
                              {"tool", name},
                              {"outcome", "unknown"},
                              {"args", AuditArgsSummary(args)}});
                throw ProtocolError(-32602, "Unknown tool: " + name);
            }
            if (g_policy) g_policy->toolCalls.fetch_add(1);
            const auto started = std::chrono::steady_clock::now();
            auto elapsedMs = [&]() -> long long {
                return std::chrono::duration_cast<std::chrono::milliseconds>(
                           std::chrono::steady_clock::now() - started)
                    .count();
            };
            try {
                const json output = CallToolWithPolicy(name, args, defaultRepo_);
                AuditLog(json{{"event", "tool_call"},
                              {"tool", name},
                              {"outcome", "ok"},
                              {"durationMs", elapsedMs()},
                              {"args", AuditArgsSummary(args)}});
                return json{
                    {"content", json::array({json{{"type", "text"}, {"text", output.dump(2)}}})},
                    {"isError", false},
                };
            } catch (const ProtocolError&) {
                throw;
            } catch (const PolicyDenied& error) {
                if (g_policy) g_policy->denied.fetch_add(1);
                const std::string message = RedactSecrets(error.what());
                AuditLog(json{{"event", "tool_call"},
                              {"tool", name},
                              {"outcome", "denied"},
                              {"durationMs", elapsedMs()},
                              {"args", AuditArgsSummary(args)},
                              {"error", message}});
                return json{
                    {"content", json::array({json{{"type", "text"}, {"text", message}}})},
                    {"isError", true},
                };
            } catch (const std::exception& error) {
                if (g_policy) g_policy->errors.fetch_add(1);
                const std::string message = RedactSecrets(error.what());
                AuditLog(json{{"event", "tool_call"},
                              {"tool", name},
                              {"outcome", "error"},
                              {"durationMs", elapsedMs()},
                              {"args", AuditArgsSummary(args)},
                              {"error", TruncateUtf8(message, 500)}});
                return json{
                    {"content", json::array({json{{"type", "text"}, {"text", message}}})},
                    {"isError", true},
                };
            }
        }
        if (method == "resources/read") {
            const std::string uri = Trim(AString(params, "uri"));
            if (uri.empty()) throw ProtocolError(-32602, "Invalid params: missing uri");
            if (g_policy) g_policy->resourceReads.fetch_add(1);
            const auto started = std::chrono::steady_clock::now();
            auto elapsedMs = [&]() -> long long {
                return std::chrono::duration_cast<std::chrono::milliseconds>(
                           std::chrono::steady_clock::now() - started)
                    .count();
            };
            try {
                json result = ReadResource(uri, defaultRepo_);
                RedactJsonStrings(result);
                AuditLog(json{{"event", "resource_read"},
                              {"uri", uri},
                              {"outcome", "ok"},
                              {"durationMs", elapsedMs()}});
                return result;
            } catch (const PolicyDenied& error) {
                if (g_policy) g_policy->denied.fetch_add(1);
                const std::string message = RedactSecrets(error.what());
                AuditLog(json{{"event", "resource_read"},
                              {"uri", uri},
                              {"outcome", "denied"},
                              {"durationMs", elapsedMs()},
                              {"error", message}});
                throw ProtocolError(-32002, message);
            } catch (const ProtocolError& error) {
                if (g_policy) g_policy->errors.fetch_add(1);
                AuditLog(json{{"event", "resource_read"},
                              {"uri", uri},
                              {"outcome", "error"},
                              {"durationMs", elapsedMs()},
                              {"error", TruncateUtf8(error.what(), 500)}});
                throw;
            } catch (const std::exception& error) {
                if (g_policy) g_policy->errors.fetch_add(1);
                AuditLog(json{{"event", "resource_read"},
                              {"uri", uri},
                              {"outcome", "error"},
                              {"durationMs", elapsedMs()},
                              {"error", TruncateUtf8(RedactSecrets(error.what()), 500)}});
                throw;
            }
        }
        throw ProtocolError(-32601, "Method not found: " + method);
    }

    std::string defaultRepo_;
};

void WriteMcpLine(const json& value) {
    std::cout << value.dump(-1, ' ', false, json::error_handler_t::replace) << '\n'
              << std::flush;
}

}  // namespace

int RunMcpServer(const std::string& defaultRepo, const McpPolicyOptions& policy) {
    InitPolicy(policy);
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
    McpServer server(defaultRepo);
    std::string line;
    while (std::getline(std::cin, line)) {
        if (!line.empty() && line.back() == '\r') line.pop_back();
        if (Trim(line).empty()) continue;
        json message;
        try {
            message = json::parse(line);
        } catch (...) {
            WriteMcpLine(ErrorResponse(nullptr, -32700, "Parse error"));
            continue;
        }
        const json response = server.Handle(message);
        if (!response.is_null()) WriteMcpLine(response);
        if (g_shuttingDown.load()) break;
    }
    return 0;
}

}  // namespace gs
