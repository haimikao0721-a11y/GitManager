#pragma once

#include "acp.hpp"
#include "agent_index.hpp"
#include "git.hpp"
#include "permission_policy.hpp"
#include "version.hpp"

#include <cstring>
#include <deque>
#include <fstream>
#include <future>
#include <psapi.h>
#include <unordered_set>

namespace gs {

extern std::string g_dataDir;

namespace acp_detail {

inline void AuditLog(const std::string& event, const std::string& taskId, const std::string& detail) {
    static std::mutex auditMutex;
    std::lock_guard<std::mutex> lock(auditMutex);
    try {
        if (g_dataDir.empty()) return;
        fs::path dir = PathFromUtf8(g_dataDir) / L"logs";
        EnsureDirectory(dir);
        fs::path path = dir / L"agent-audit.log";
        std::error_code ec;
        constexpr uintmax_t kMaxAuditBytes = 5ULL * 1024ULL * 1024ULL;
        if (fs::exists(path, ec) && fs::file_size(path, ec) > kMaxAuditBytes && !ec) {
            fs::path rotated = dir / L"agent-audit.1.log";
            std::error_code removeEc;
            fs::remove(rotated, removeEc);
            fs::rename(path, rotated, ec);
        }
        std::string safe = detail;
        for (char& ch : safe) {
            if (ch == '\r' || ch == '\n' || ch == '\t') ch = ' ';
        }
        if (safe.size() > 800) safe.resize(800);
        std::ofstream file(path, std::ios::app);
        if (file) {
            file << IsoNow() << "\t" << event << "\t" << taskId << "\t" << safe << "\n";
        }
    } catch (...) {
    }
}

inline std::wstring ExpandEnvVars(const std::wstring& input) {
    if (input.find(L'%') == std::wstring::npos) return input;
    DWORD need = ExpandEnvironmentStringsW(input.c_str(), nullptr, 0);
    if (need == 0) return input;
    std::wstring out(need, L'\0');
    DWORD written = ExpandEnvironmentStringsW(input.c_str(), out.data(), need);
    if (written == 0) return input;
    if (!out.empty() && out.back() == L'\0') out.pop_back();
    return out;
}

inline std::string FirstNonEmptyLine(const std::string& text) {
    for (const auto& line : SplitLines(text)) {
        std::string t = Trim(line);
        if (!t.empty()) return t;
    }
    return {};
}

struct ResolvedExe {
    std::wstring path;
    std::wstring kind;  // "exe" | "cmd" | "ps1"
};

inline std::wstring LowerWide(std::wstring v) {
    for (wchar_t& c : v) c = static_cast<wchar_t>(towlower(c));
    return v;
}

inline std::wstring ClassifyExt(const fs::path& p) {
    std::wstring ext = LowerWide(p.extension().wstring());
    if (ext == L".cmd" || ext == L".bat") return L"cmd";
    if (ext == L".ps1") return L"ps1";
    return L"exe";
}

inline ResolvedExe ResolveCommandTarget(const std::string& commandUtf8) {
    std::string trimmed = Trim(commandUtf8);
    if (trimmed.empty()) return {};
    std::wstring cmdW = ExpandEnvVars(Utf8ToWide(trimmed));
    std::error_code ec;

    fs::path direct(cmdW);
    if (direct.is_absolute() && fs::exists(direct, ec) && fs::is_regular_file(direct, ec)) {
        return {direct.wstring(), ClassifyExt(direct)};
    }

    auto where = RunProcess(L"where.exe", {cmdW}, L"", 4000);
    std::vector<ResolvedExe> matches;
    if (where.launched && where.exitCode == 0) {
        for (const auto& line : SplitLines(where.output)) {
            std::string clean = Trim(line);
            if (clean.empty()) continue;
            fs::path p(Utf8ToWide(clean));
            if (!fs::exists(p, ec) || !fs::is_regular_file(p, ec)) continue;
            std::wstring ext = LowerWide(p.extension().wstring());
            if (ext == L".exe") return {p.wstring(), L"exe"};
            if (ext == L".cmd" || ext == L".bat") matches.push_back({p.wstring(), L"cmd"});
            else if (ext == L".ps1") matches.push_back({p.wstring(), L"ps1"});
            else {
                // Check if sibling .exe / .cmd exists next to extensionless npm/bash shim
                fs::path siblingExe = p;
                siblingExe += L".exe";
                if (fs::exists(siblingExe, ec) && fs::is_regular_file(siblingExe, ec)) {
                    return {siblingExe.wstring(), L"exe"};
                }
                fs::path siblingCmd = p;
                siblingCmd += L".cmd";
                if (fs::exists(siblingCmd, ec) && fs::is_regular_file(siblingCmd, ec)) {
                    matches.push_back({siblingCmd.wstring(), L"cmd"});
                }
            }
        }
    }
    if (!matches.empty()) return matches.front();

    std::vector<std::wstring> searchDirs{
        ExpandEnvVars(L"%APPDATA%\\npm"),
        ExpandEnvVars(L"%USERPROFILE%\\.local\\bin"),
        ExpandEnvVars(L"%LOCALAPPDATA%\\cursor-agent"),
        ExpandEnvVars(L"%LOCALAPPDATA%\\Programs\\cursor"),
        ExpandEnvVars(L"%LOCALAPPDATA%\\Programs\\Cursor"),
        ExpandEnvVars(L"%USERPROFILE%\\.cursor\\bin"),
        ExpandEnvVars(L"%LOCALAPPDATA%\\Programs"),
        ExpandEnvVars(L"%LOCALAPPDATA%\\agy\\bin"),
        ExpandEnvVars(L"%USERPROFILE%\\.grok\\bin"),
        ExpandEnvVars(L"%USERPROFILE%\\.local\\bin\\grok"),
        ExpandEnvVars(L"%USERPROFILE%\\.devin\\bin"),
        ExpandEnvVars(L"%LOCALAPPDATA%\\devin\\bin"),
        ExpandEnvVars(L"%LOCALAPPDATA%\\devin\\cli\\bin"),
        ExpandEnvVars(L"%LOCALAPPDATA%\\Programs\\devin"),
        ExpandEnvVars(L"%LOCALAPPDATA%\\Programs\\Devin"),
        ExpandEnvVars(L"%USERPROFILE%\\.cargo\\bin"),
    };
    for (const auto& dir : searchDirs) {
        if (dir.empty()) continue;
        for (const auto& ext : std::vector<std::wstring>{L".exe", L".cmd", L".bat", L".ps1"}) {
            fs::path candidate = fs::path(dir) / (cmdW + ext);
            if (fs::exists(candidate, ec) && fs::is_regular_file(candidate, ec)) {
                return {candidate.wstring(), ClassifyExt(candidate)};
            }
        }
    }
    return {};
}

inline std::string AuthMethodId(const json& method) {
    if (!method.is_object()) return {};
    if (method.contains("id") && method["id"].is_string()) return method["id"].get<std::string>();
    if (method.contains("methodId") && method["methodId"].is_string()) {
        return method["methodId"].get<std::string>();
    }
    return {};
}

// ACP v1 defaults missing `type` to "agent", where the agent itself performs
// the login flow. `terminal` methods (and OpenCode's legacy
// `_meta.terminal-auth` form) must be launched as an interactive terminal
// process and never sent to `authenticate`.
inline bool IsTerminalAuthMethod(const json& method) {
    if (!method.is_object()) return false;
    if (method.contains("type") && method["type"].is_string() &&
        !method["type"].get<std::string>().empty()) {
        return IEquals(method["type"].get<std::string>(), "terminal");
    }
    if (method.contains("_meta") && method["_meta"].is_object()) {
        const auto& meta = method["_meta"];
        if (meta.contains("terminal-auth") && !meta["terminal-auth"].is_null()) return true;
    }
    return false;
}

inline std::string NormalizeAuthMethodId(const std::string& raw) {
    std::string out;
    out.reserve(raw.size());
    for (unsigned char ch : raw) {
        if (std::isalnum(ch)) out.push_back(static_cast<char>(std::tolower(ch)));
    }
    return out;
}

// Prefer reusable local login / API-key methods; never pick interactive "terminal" auth
// for headless ACP task workers.
inline std::string PickAuthMethodId(const json& authMethods, const std::string& requested = {},
                             bool allowInteractiveFallback = true) {
    if (!authMethods.is_array() || authMethods.empty()) return {};

    auto findById = [&](const std::string& wanted) -> std::string {
        std::string wantedNorm = NormalizeAuthMethodId(wanted);
        for (const auto& method : authMethods) {
            if (!method.is_object() || IsTerminalAuthMethod(method)) continue;
            std::string id = AuthMethodId(method);
            if (id.empty()) continue;
            if (IEquals(id, wanted) || NormalizeAuthMethodId(id) == wantedNorm) return id;
        }
        return {};
    };
    if (!requested.empty()) return findById(requested);

    auto hasEnv = [](const char* name) { return !GetEnvUtf8(name).empty(); };
    const bool hasCursorKey = hasEnv("CURSOR_API_KEY") || hasEnv("CURSOR_AUTH_TOKEN");
    const bool hasXaiKey = hasEnv("XAI_API_KEY");
    const bool hasOpenAiKey = hasEnv("OPENAI_API_KEY") || hasEnv("CODEX_API_KEY");

    const std::vector<std::string> preferred{
        "cached_token",
        "cursor_login",
        "chat-gpt",
        "chatgpt",
        "agent-login",
        "xai.api_key",
        "openai-api-key",
        "api_key",
        "api-key",
    };
    const std::vector<std::string> safePreferred{
        "cached_token",
        "cursor_login",
        "xai.api_key",
        "openai-api-key",
        "api_key",
        "api-key",
    };
    for (const auto& want : allowInteractiveFallback ? preferred : safePreferred) {
        std::string found = findById(want);
        if (found.empty()) continue;
        if (IEquals(want, "xai.api_key") && !hasXaiKey && !hasCursorKey) continue;
        if ((IEquals(want, "openai-api-key") || IEquals(want, "api_key") ||
             IEquals(want, "api-key")) &&
            !hasOpenAiKey && !hasCursorKey) {
            continue;
        }
        return found;
    }

    if (!allowInteractiveFallback) return {};
    for (const auto& method : authMethods) {
        if (!method.is_object() || IsTerminalAuthMethod(method)) continue;
        std::string id = AuthMethodId(method);
        if (!id.empty()) return id;
    }
    return {};
}

inline json AuthMetaForMethod(const std::string& methodId) {
    json meta{{"headless", true}};
    std::string apiKey;
    if (IEquals(methodId, "xai.api_key")) {
        apiKey = GetEnvUtf8("XAI_API_KEY");
    } else if (!GetEnvUtf8("CURSOR_API_KEY").empty()) {
        apiKey = GetEnvUtf8("CURSOR_API_KEY");
    } else if (!GetEnvUtf8("CURSOR_AUTH_TOKEN").empty()) {
        meta["authToken"] = GetEnvUtf8("CURSOR_AUTH_TOKEN");
    } else if (!GetEnvUtf8("CODEX_API_KEY").empty()) {
        apiKey = GetEnvUtf8("CODEX_API_KEY");
    } else if (!GetEnvUtf8("OPENAI_API_KEY").empty()) {
        apiKey = GetEnvUtf8("OPENAI_API_KEY");
    }
    if (!apiKey.empty()) {
        meta["apiKey"] = apiKey;
        // codex-acp reads `_meta["api-key"].apiKey` for its `api-key` method.
        meta["api-key"] = json{{"apiKey", apiKey}};
    }
    return meta;
}

inline bool IsOpenCodeExtension(const AgentExtension& ext) {
    return IEquals(ext.id, "opencode") || IEquals(ext.alias, "opencode") ||
           ToLower(ext.command).find("opencode") != std::string::npos;
}

// OpenCode's v2 TUI stores newer provider credentials (notably OpenCode Go)
// in its SQLite database, while the ACP/CLI v1 path still reads auth.json.
// Merge the active v2 credentials into the legacy env blob so the ACP child
// sees the same providers as the official TUI without modifying user files.
inline std::string OpenCodeAuthContent() {
    if (!GetEnvUtf8("OPENCODE_AUTH_CONTENT").empty()) return {};
    if (!GetEnvUtf8("OPENCODE_API_KEY").empty()) return {};

    std::string xdgData = GetEnvUtf8("XDG_DATA_HOME");
    fs::path dataRoot = xdgData.empty()
                            ? (PathFromUtf8(HomeDir()) / L".local" / L"share")
                            : PathFromUtf8(xdgData);
    fs::path opencodeData = dataRoot / L"opencode";
    fs::path authPath = opencodeData / L"auth.json";

    json merged = json::object();
    std::string authRaw = ReadFileUtf8(authPath);
    if (!authRaw.empty()) {
        try {
            json parsed = json::parse(authRaw);
            if (parsed.is_object()) merged = parsed;
        } catch (...) {
        }
    }

    fs::path dbPath;
    std::string envDb = GetEnvUtf8("OPENCODE_DB");
    std::error_code ec;
    if (!envDb.empty() && envDb != ":memory:") {
        fs::path p = PathFromUtf8(envDb);
        dbPath = p.is_absolute() ? p : (opencodeData / p);
    } else {
        for (const auto& candidate : {
                 opencodeData / L"opencode.db",
                 opencodeData / L"opencode-latest.db",
                 opencodeData / L"opencode-beta.db",
                 opencodeData / L"opencode-prod.db",
             }) {
            if (fs::exists(candidate, ec) && fs::is_regular_file(candidate, ec)) {
                dbPath = candidate;
                break;
            }
        }
    }

    bool changed = false;
    if (!dbPath.empty() && fs::exists(dbPath, ec)) {
        HMODULE sqlite = LoadLibraryW(L"winsqlite3.dll");
        if (sqlite) {
            using OpenV2Fn = int(__cdecl*)(const char*, void**, int, const char*);
            using OpenFn = int(__cdecl*)(const char*, void**);
            using PrepareFn = int(__cdecl*)(void*, const char*, int, void**, const char**);
            using StepFn = int(__cdecl*)(void*);
            using ColumnTextFn = const unsigned char*(__cdecl*)(void*, int);
            using FinalizeFn = int(__cdecl*)(void*);
            using CloseFn = int(__cdecl*)(void*);
            OpenV2Fn openV2 = nullptr;
            OpenFn openLegacy = nullptr;
            PrepareFn prepare = nullptr;
            StepFn step = nullptr;
            ColumnTextFn columnText = nullptr;
            FinalizeFn finalize = nullptr;
            CloseFn closeDb = nullptr;
            auto loadProc = [sqlite](const char* name, auto& target) {
                FARPROC proc = GetProcAddress(sqlite, name);
                std::memcpy(&target, &proc, sizeof(target));
            };
            loadProc("sqlite3_open_v2", openV2);
            loadProc("sqlite3_open", openLegacy);
            loadProc("sqlite3_prepare_v2", prepare);
            loadProc("sqlite3_step", step);
            loadProc("sqlite3_column_text", columnText);
            loadProc("sqlite3_finalize", finalize);
            loadProc("sqlite3_close", closeDb);
            if (prepare && step && columnText && finalize && closeDb && (openV2 || openLegacy)) {
                void* db = nullptr;
                std::string dbPathUtf8 = WideToUtf8(dbPath.wstring());
                int rc = openV2 ? openV2(dbPathUtf8.c_str(), &db, 0x00000001 /*READONLY*/, nullptr)
                                : openLegacy(dbPathUtf8.c_str(), &db);
                if (rc == 0 && db) {
                    const char* query =
                        "SELECT integration_id, value FROM credential "
                        "WHERE integration_id IS NOT NULL AND integration_id <> '' "
                        "ORDER BY CASE WHEN active = 1 THEN 0 ELSE 1 END, time_updated DESC";
                    void* stmt = nullptr;
                    if (prepare(db, query, -1, &stmt, nullptr) == 0 && stmt) {
                        std::unordered_set<std::string> seen;
                        while (step(stmt) == 100 /*ROW*/) {
                            const unsigned char* integrationRaw = columnText(stmt, 0);
                            const unsigned char* valueRaw = columnText(stmt, 1);
                            if (!integrationRaw || !valueRaw) continue;
                            std::string integration(reinterpret_cast<const char*>(integrationRaw));
                            if (!seen.insert(integration).second) continue;
                            try {
                                json stored =
                                    json::parse(std::string(reinterpret_cast<const char*>(valueRaw)));
                                std::string type = stored.value("type", "");
                                json legacy;
                                if ((type == "key" || type == "api") && stored.contains("key") &&
                                    stored["key"].is_string()) {
                                    legacy = json{{"type", "api"}, {"key", stored["key"]}};
                                } else if (type == "oauth" && stored.contains("access") &&
                                           stored["access"].is_string()) {
                                    legacy = json{{"type", "oauth"}};
                                    for (const char* field :
                                         {"access", "refresh", "expires", "accountId",
                                          "enterpriseUrl"}) {
                                        if (stored.contains(field)) legacy[field] = stored[field];
                                    }
                                }
                                if (legacy.is_object() && !legacy.empty()) {
                                    merged[integration] = legacy;
                                    changed = true;
                                }
                            } catch (...) {
                            }
                        }
                        finalize(stmt);
                    }
                    closeDb(db);
                }
            }
            FreeLibrary(sqlite);
        }
    }
    if (!changed) return {};
    try {
        return merged.dump();
    } catch (...) {
        return {};
    }
}

inline std::vector<std::pair<std::wstring, std::wstring>> AcpExtraEnvironment(
    const AgentExtension& ext, int contextLimitTokens = 0) {
    std::vector<std::pair<std::wstring, std::wstring>> env;
    if (!IsOpenCodeExtension(ext)) return env;
    const std::string authContent = OpenCodeAuthContent();
    if (!authContent.empty()) {
        env.push_back({L"OPENCODE_AUTH_CONTENT", Utf8ToWide(authContent)});
    }
    // OpenCode caps every single model request at OUTPUT_TOKEN_MAX (32k by
    // default), and reasoning tokens share that budget. High/max reasoning on
    // large tasks can spend the whole 32k thinking and end with finish=length,
    // no output and no tool call. Raise the cap by default and allow the user
    // to override it via the retention policy or the environment variable.
    int configuredOutput = 131072;
    try {
        const json retention = AgentIndex::Instance().GetRetention();
        const int effective = retention.value("effectiveOpenCodeOutputTokenMax", 0);
        if (effective > 0) configuredOutput = effective;
    } catch (...) {
    }
    std::string envCap = GetEnvUtf8("OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX");
    if (envCap.empty()) {
        envCap = std::to_string(configuredOutput);
    } else {
        try {
            const int fromEnv = std::stoi(envCap);
            if (fromEnv > 0) configuredOutput = fromEnv;
        } catch (...) {
        }
    }
    env.push_back({L"OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX", Utf8ToWide(envCap)});

    // Optional per-subagent working-context cap. Fusion workers run with a
    // fresh session, so bounding the model's own context (while single-model
    // tasks keep the model's full window) keeps cost and focus predictable.
    if (contextLimitTokens > 0) {
        std::string modelRef;
        auto modelIt = ext.configValues.find("model");
        if (modelIt != ext.configValues.end()) modelRef = Trim(modelIt->second);
        const size_t hashPos = modelRef.find('#');
        if (hashPos != std::string::npos) modelRef = modelRef.substr(0, hashPos);
        const size_t slashPos = modelRef.find('/');
        if (slashPos != std::string::npos && slashPos > 0 && slashPos + 1 < modelRef.size()) {
            const std::string provider = modelRef.substr(0, slashPos);
            const std::string modelId = modelRef.substr(slashPos + 1);
            json content = json::object();
            const std::string existing = GetEnvUtf8("OPENCODE_CONFIG_CONTENT");
            if (!existing.empty()) {
                json parsed = json::parse(existing, nullptr, false);
                if (parsed.is_object()) content = parsed;
            }
            if (!content.contains("provider") || !content["provider"].is_object()) {
                content["provider"] = json::object();
            }
            json& providerNode = content["provider"][provider];
            if (!providerNode.is_object()) providerNode = json::object();
            if (!providerNode.contains("models") || !providerNode["models"].is_object()) {
                providerNode["models"] = json::object();
            }
            json& modelNode = providerNode["models"][modelId];
            if (!modelNode.is_object()) modelNode = json::object();
            json limit = modelNode.contains("limit") && modelNode["limit"].is_object()
                              ? modelNode["limit"]
                              : json::object();
            limit["context"] = contextLimitTokens;
            limit["input"] = contextLimitTokens;
            if (!limit.contains("output") || !limit["output"].is_number_integer()) {
                limit["output"] = configuredOutput;
            }
            modelNode["limit"] = limit;
            env.push_back({L"OPENCODE_CONFIG_CONTENT", Utf8ToWide(content.dump())});
        }
    }
    return env;
}

inline std::wstring BuildWrappedCommandLine(const ResolvedExe& target, const std::vector<std::wstring>& args) {
    if (target.kind == L"cmd") {
        std::wstring inner = BuildCommandLine(target.path, args);
        return L"cmd.exe /d /s /c \"" + inner + L"\"";
    }
    if (target.kind == L"ps1") {
        std::vector<std::wstring> psArgs{L"-NoProfile", L"-ExecutionPolicy", L"Bypass", L"-File", target.path};
        psArgs.insert(psArgs.end(), args.begin(), args.end());
        return BuildCommandLine(L"powershell.exe", psArgs);
    }
    return BuildCommandLine(target.path, args);
}

class AcpSubprocess {
public:
    AcpSubprocess() = default;
    ~AcpSubprocess() { Close(); }

    AcpSubprocess(const AcpSubprocess&) = delete;
    AcpSubprocess& operator=(const AcpSubprocess&) = delete;

    bool Start(const ResolvedExe& target, const std::vector<std::string>& argsUtf8,
               const std::string& cwdUtf8, std::string& error,
               const std::vector<std::pair<std::wstring, std::wstring>>& extraEnv = {}) {
        if (target.path.empty()) {
            error = UiText("未找到可执行程序路径。", "Executable path not found.");
            return false;
        }
        std::vector<std::wstring> wideArgs;
        wideArgs.reserve(argsUtf8.size());
        for (const auto& a : argsUtf8) wideArgs.push_back(Utf8ToWide(a));
        std::wstring cmdLine = BuildWrappedCommandLine(target, wideArgs);

        SECURITY_ATTRIBUTES sa{};
        sa.nLength = sizeof(sa);
        sa.bInheritHandle = TRUE;

        HANDLE stdoutReadTmp = nullptr;
        HANDLE stdoutWrite = nullptr;
        HANDLE stdinRead = nullptr;
        HANDLE stdinWriteTmp = nullptr;
        if (!CreatePipe(&stdoutReadTmp, &stdoutWrite, &sa, 0) ||
            !CreatePipe(&stdinRead, &stdinWriteTmp, &sa, 0)) {
            if (stdoutReadTmp) CloseHandle(stdoutReadTmp);
            if (stdoutWrite) CloseHandle(stdoutWrite);
            if (stdinRead) CloseHandle(stdinRead);
            if (stdinWriteTmp) CloseHandle(stdinWriteTmp);
            error = UiText("创建 ACP 通信管道失败。", "Failed to create ACP stdio pipes.");
            return false;
        }
        SetHandleInformation(stdoutReadTmp, HANDLE_FLAG_INHERIT, 0);
        SetHandleInformation(stdinWriteTmp, HANDLE_FLAG_INHERIT, 0);

        HANDLE job = CreateJobObjectW(nullptr, nullptr);
        if (job) {
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli{};
            jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            SetInformationJobObject(job, JobObjectExtendedLimitInformation, &jeli, sizeof(jeli));
        }

        STARTUPINFOW si{};
        si.cb = sizeof(si);
        si.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
        si.wShowWindow = SW_HIDE;
        si.hStdInput = stdinRead;
        si.hStdOutput = stdoutWrite;
        si.hStdError = stdoutWrite;

        PROCESS_INFORMATION pi{};
        std::vector<std::pair<std::wstring, std::wstring>> envOverrides{
            {L"NO_COLOR", L"1"},
            {L"FORCE_COLOR", L"0"},
        };
        envOverrides.insert(envOverrides.end(), extraEnv.begin(), extraEnv.end());
        std::wstring envBlock = BuildEnvironmentBlock(envOverrides);
        std::wstring cwdW = ExpandEnvVars(Utf8ToWide(cwdUtf8));
        if (cwdW.empty()) cwdW = fs::current_path().wstring();

        BOOL ok = CreateProcessW(
            nullptr, cmdLine.data(), nullptr, nullptr, TRUE,
            CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
            envBlock.data(), cwdW.c_str(), &si, &pi);

        CloseHandle(stdoutWrite);
        CloseHandle(stdinRead);
        if (!ok) {
            DWORD code = GetLastError();
            CloseHandle(stdoutReadTmp);
            CloseHandle(stdinWriteTmp);
            if (job) CloseHandle(job);
            error = UiText("启动 ACP 进程失败（Win32 " + std::to_string(code) + "）。",
                           "Failed to launch ACP process (Win32 " + std::to_string(code) + ").");
            return false;
        }
        if (job) AssignProcessToJobObject(job, pi.hProcess);
        CloseHandle(pi.hThread);

        job_ = job;
        proc_ = pi.hProcess;
        stdinWrite_ = stdinWriteTmp;
        stdoutRead_ = stdoutReadTmp;

        readerThread_ = std::thread([this]() { ReadLoop(); });
        return true;
    }

    bool WriteJsonLine(const json& obj) {
        std::string line = obj.dump(-1, ' ', false, json::error_handler_t::replace) + "\n";
        std::lock_guard<std::mutex> lock(writeMutex_);
        if (!stdinWrite_) return false;
        size_t sent = 0;
        while (sent < line.size()) {
            DWORD written = 0;
            DWORD chunk = static_cast<DWORD>(std::min<size_t>(line.size() - sent, 64 * 1024));
            if (!WriteFile(stdinWrite_, line.data() + sent, chunk, &written, nullptr) || written == 0) {
                return false;
            }
            sent += written;
        }
        return true;
    }

    bool NextLine(std::string& outLine, bool& eof, int timeoutMs) {
        std::unique_lock<std::mutex> lock(queueMutex_);
        cv_.wait_for(lock, std::chrono::milliseconds(std::max(10, timeoutMs)), [this]() {
            return closed_ || eof_ || !lines_.empty();
        });
        if (!lines_.empty()) {
            outLine = std::move(lines_.front());
            lines_.pop_front();
            if (queuedBytes_ >= outLine.size()) queuedBytes_ -= outLine.size();
            else queuedBytes_ = 0;
            eof = false;
            spaceCv_.notify_one();
            return true;
        }
        eof = eof_ || closed_;
        return false;
    }

    // Current committed memory of every process in the ACP job (agent plus
    // any build/tool children). Unlike PeakJobMemoryUsed this drops back when
    // a transient compiler burst finishes, so the watchdog can require the
    // over-limit state to persist before terminating the task.
    unsigned long long CurrentMemoryBytes() const {
        HANDLE job = job_;
        if (!job) return 0;
        constexpr DWORD kMaxProcesses = 256;
        std::vector<unsigned char> buffer(
            sizeof(JOBOBJECT_BASIC_PROCESS_ID_LIST) +
                static_cast<size_t>(kMaxProcesses - 1) * sizeof(ULONG_PTR),
            0);
        auto* list = reinterpret_cast<JOBOBJECT_BASIC_PROCESS_ID_LIST*>(buffer.data());
        list->NumberOfAssignedProcesses = kMaxProcesses;
        DWORD returned = 0;
        if (!QueryInformationJobObject(job, JobObjectBasicProcessIdList, list,
                                       static_cast<DWORD>(buffer.size()), &returned)) {
            return PeakMemoryBytes();
        }
        unsigned long long total = 0;
        const DWORD count = std::min<DWORD>(list->NumberOfProcessIdsInList, kMaxProcesses);
        for (DWORD i = 0; i < count; ++i) {
            const DWORD pid = static_cast<DWORD>(list->ProcessIdList[i]);
            if (pid == 0) continue;
            HANDLE process =
                OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, FALSE, pid);
            if (!process) {
                process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ,
                                      FALSE, pid);
            }
            if (!process) {
                process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
            }
            if (!process) continue;
            PROCESS_MEMORY_COUNTERS_EX counters{};
            counters.cb = sizeof(counters);
            if (GetProcessMemoryInfo(process,
                                     reinterpret_cast<PROCESS_MEMORY_COUNTERS*>(&counters),
                                     sizeof(counters))) {
                total += static_cast<unsigned long long>(
                    counters.PrivateUsage > 0 ? counters.PrivateUsage : counters.WorkingSetSize);
            }
            CloseHandle(process);
        }
        return total > 0 ? total : PeakMemoryBytes();
    }

    unsigned long long PeakMemoryBytes() const {
        HANDLE job = job_;
        if (!job) return 0;
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION info{};
        if (!QueryInformationJobObject(job, JobObjectExtendedLimitInformation, &info,
                                       sizeof(info), nullptr)) {
            return 0;
        }
        return static_cast<unsigned long long>(info.PeakJobMemoryUsed);
    }

    void Close() {
        HANDLE p = nullptr;
        HANDLE j = nullptr;
        HANDLE inW = nullptr;
        HANDLE outR = nullptr;
        {
            std::lock_guard<std::mutex> wlock(writeMutex_);
            inW = stdinWrite_;
            stdinWrite_ = nullptr;
        }
        {
            std::lock_guard<std::mutex> qlock(queueMutex_);
            closed_ = true;
            cv_.notify_all();
            spaceCv_.notify_all();
        }
        outR = stdoutRead_;
        stdoutRead_ = nullptr;
        p = proc_;
        proc_ = nullptr;
        j = job_;
        job_ = nullptr;

        if (inW) CloseHandle(inW);
        if (p) {
            TerminateProcess(p, 0);
            WaitForSingleObject(p, 1500);
            CloseHandle(p);
        }
        if (j) CloseHandle(j);
        if (outR) {
            CancelSynchronousIo(reinterpret_cast<HANDLE>(static_cast<uintptr_t>(readerThread_.native_handle())));
            CloseHandle(outR);
        }
        if (readerThread_.joinable()) readerThread_.join();
    }

    int ExitCode() const {
        if (!proc_) return 0;
        DWORD code = 0;
        GetExitCodeProcess(proc_, &code);
        return static_cast<int>(code);
    }

private:
    void ReadLoop() {
        std::string carry;
        char buf[8192];
        bool skippingLine = false;
        while (true) {
            {
                std::unique_lock<std::mutex> lock(queueMutex_);
                spaceCv_.wait(lock, [this]() {
                    return closed_ || queuedBytes_ < kMaxQueuedBytes;
                });
                if (closed_) break;
            }
            HANDLE h = stdoutRead_;
            if (!h) break;
            DWORD read = 0;
            if (!ReadFile(h, buf, sizeof(buf), &read, nullptr) || read == 0) break;
            carry.append(buf, read);
            size_t pos = 0;
            while (true) {
                size_t nl = carry.find('\n', pos);
                if (nl == std::string::npos) {
                    if (carry.size() - pos > kMaxSingleLineBytes) {
                        pos = carry.size();
                        skippingLine = true;
                    }
                    break;
                }
                std::string line = carry.substr(pos, nl - pos);
                if (!line.empty() && line.back() == '\r') line.pop_back();
                pos = nl + 1;
                if (skippingLine) {
                    skippingLine = false;
                    continue;
                }
                if (line.size() > kMaxSingleLineBytes || line.empty()) continue;
                {
                    std::unique_lock<std::mutex> lock(queueMutex_);
                    spaceCv_.wait(lock, [this]() {
                        return closed_ || queuedBytes_ < kMaxQueuedBytes;
                    });
                    if (closed_) break;
                    queuedBytes_ += line.size();
                    lines_.push_back(std::move(line));
                    cv_.notify_one();
                }
            }
            if (pos > 0) carry.erase(0, pos);
            if (carry.size() > kMaxSingleLineBytes) {
                carry.clear();
                skippingLine = true;
            }
            {
                std::lock_guard<std::mutex> lock(queueMutex_);
                if (closed_) break;
            }
        }
        if (!carry.empty() && !skippingLine && carry.size() <= kMaxSingleLineBytes) {
            std::lock_guard<std::mutex> lock(queueMutex_);
            queuedBytes_ += carry.size();
            lines_.push_back(std::move(carry));
            cv_.notify_one();
        }
        {
            std::lock_guard<std::mutex> lock(queueMutex_);
            eof_ = true;
            cv_.notify_all();
            spaceCv_.notify_all();
        }
    }

    static constexpr size_t kMaxQueuedBytes = 8 * 1024 * 1024;
    static constexpr size_t kMaxSingleLineBytes = 16 * 1024 * 1024;
    HANDLE job_ = nullptr;
    HANDLE proc_ = nullptr;
    HANDLE stdinWrite_ = nullptr;
    HANDLE stdoutRead_ = nullptr;
    std::mutex writeMutex_;
    std::mutex queueMutex_;
    std::condition_variable cv_;
    std::condition_variable spaceCv_;
    std::deque<std::string> lines_;
    size_t queuedBytes_ = 0;
    bool eof_ = false;
    bool closed_ = false;
    std::thread readerThread_;
};

inline std::string ExtractTextContent(const json& content) {
    if (content.is_string()) return content.get<std::string>();
    if (content.is_object()) {
        if (content.contains("text") && content["text"].is_string()) {
            return content["text"].get<std::string>();
        }
        return {};
    }
    if (content.is_array()) {
        std::string out;
        for (const auto& block : content) {
            if (block.is_object() && block.contains("text") && block["text"].is_string()) {
                out += block["text"].get<std::string>();
            }
        }
        return out;
    }
    return {};
}

inline std::string AttachmentMimeType(const fs::path& path) {
    static const std::map<std::string, std::string> kMimeByExt{
        {".png", "image/png"}, {".jpg", "image/jpeg"}, {".jpeg", "image/jpeg"},
        {".gif", "image/gif"}, {".webp", "image/webp"}, {".bmp", "image/bmp"},
        {".svg", "image/svg+xml"}, {".avif", "image/avif"}, {".tif", "image/tiff"},
        {".tiff", "image/tiff"}, {".ico", "image/x-icon"}, {".heic", "image/heic"},
        {".mp3", "audio/mpeg"}, {".wav", "audio/wav"}, {".m4a", "audio/mp4"},
        {".aac", "audio/aac"}, {".ogg", "audio/ogg"}, {".flac", "audio/flac"},
        {".opus", "audio/opus"}, {".mp4", "video/mp4"}, {".webm", "video/webm"},
        {".mov", "video/quicktime"}, {".m4v", "video/x-m4v"}, {".ogv", "video/ogg"},
        {".avi", "video/x-msvideo"}, {".mkv", "video/x-matroska"},
        {".pdf", "application/pdf"}, {".doc", "application/msword"},
        {".docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"},
        {".xls", "application/vnd.ms-excel"},
        {".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"},
        {".ppt", "application/vnd.ms-powerpoint"},
        {".pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"},
        {".txt", "text/plain"}, {".md", "text/markdown"}, {".csv", "text/csv"},
        {".tsv", "text/tab-separated-values"}, {".json", "application/json"},
        {".xml", "application/xml"}, {".html", "text/html"}, {".htm", "text/html"},
        {".css", "text/css"}, {".js", "text/javascript"}, {".mjs", "text/javascript"},
        {".ts", "text/typescript"}, {".tsx", "text/typescript"}, {".jsx", "text/javascript"},
        {".yaml", "application/yaml"}, {".yml", "application/yaml"}, {".toml", "application/toml"},
        {".ini", "text/plain"}, {".cfg", "text/plain"}, {".log", "text/plain"},
        {".c", "text/x-c"}, {".h", "text/x-c"}, {".hpp", "text/x-c++"},
        {".cc", "text/x-c++"}, {".cpp", "text/x-c++"}, {".py", "text/x-python"},
        {".go", "text/x-go"}, {".rs", "text/x-rust"}, {".java", "text/x-java"},
        {".sh", "text/x-shellscript"}, {".ps1", "text/x-powershell"},
        {".bat", "text/plain"}, {".cmd", "text/plain"}, {".sql", "text/x-sql"},
    };
    std::string ext = ToLower(path.extension().string());
    auto it = kMimeByExt.find(ext);
    return it == kMimeByExt.end() ? "application/octet-stream" : it->second;
}

inline bool IsTextMimeType(const std::string& mime) {
    return StartsWith(mime, "text/") || mime == "application/json" ||
           mime == "application/xml" || mime == "application/yaml" ||
           mime == "application/toml" || mime == "application/javascript" ||
           mime == "application/x-javascript";
}

inline std::string AttachmentKind(const std::string& mime) {
    if (StartsWith(mime, "image/")) return "image";
    if (StartsWith(mime, "audio/")) return "audio";
    if (StartsWith(mime, "video/")) return "video";
    if (IsTextMimeType(mime)) return "text";
    if (mime == "application/pdf" || StartsWith(mime, "application/vnd.openxmlformats-officedocument") ||
        StartsWith(mime, "application/vnd.ms-") || mime == "application/msword") {
        return "document";
    }
    return "file";
}

inline std::string PercentEncodePath(const std::string& utf8) {
    static const char* kHex = "0123456789ABCDEF";
    std::string out;
    out.reserve(utf8.size() * 3);
    for (unsigned char c : utf8) {
        if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
            c == '-' || c == '_' || c == '.' || c == '~' || c == '/' || c == ':') {
            out.push_back(static_cast<char>(c));
        } else {
            out.push_back('%');
            out.push_back(kHex[(c >> 4) & 0xF]);
            out.push_back(kHex[c & 0xF]);
        }
    }
    return out;
}

inline std::string FileUriForPath(const fs::path& path) {
    std::error_code ec;
    fs::path absolute = fs::absolute(path, ec);
    if (ec) absolute = path;
    std::string utf8 = PathToUtf8(absolute);
    std::replace(utf8.begin(), utf8.end(), '\\', '/');
    if (!utf8.empty() && utf8.front() != '/') utf8.insert(utf8.begin(), '/');
    return "file://" + PercentEncodePath(utf8);
}

inline std::string ReadFileCapped(const fs::path& path, long long maxBytes);

inline bool IsOpenXmlDocument(const fs::path& path) {
    std::string ext = ToLower(path.extension().string());
    return ext == ".docx" || ext == ".pptx" || ext == ".xlsx" ||
           ext == ".docm" || ext == ".pptm" || ext == ".xlsm";
}

inline std::string DecodeXmlEntities(const std::string& input) {
    std::string out;
    out.reserve(input.size());
    for (size_t i = 0; i < input.size(); ++i) {
        if (input[i] != '&') {
            out.push_back(input[i]);
            continue;
        }
        size_t semi = input.find(';', i + 1);
        if (semi == std::string::npos || semi - i > 10) {
            out.push_back(input[i]);
            continue;
        }
        std::string entity = input.substr(i + 1, semi - i - 1);
        if (entity == "amp") out.push_back('&');
        else if (entity == "lt") out.push_back('<');
        else if (entity == "gt") out.push_back('>');
        else if (entity == "quot") out.push_back('"');
        else if (entity == "apos") out.push_back('\'');
        else if (!entity.empty() && entity[0] == '#') {
            char32_t code = 0;
            bool ok = false;
            try {
                if (entity.size() > 2 && (entity[1] == 'x' || entity[1] == 'X')) {
                    code = static_cast<char32_t>(std::stoul(entity.substr(2), nullptr, 16));
                } else {
                    code = static_cast<char32_t>(std::stoul(entity.substr(1), nullptr, 10));
                }
                ok = true;
            } catch (...) {
                ok = false;
            }
            if (!ok || code == 0) {
                out.append(input, i, semi - i + 1);
            } else if (code < 0x80) {
                out.push_back(static_cast<char>(code));
            } else if (code < 0x800) {
                out.push_back(static_cast<char>(0xC0 | (code >> 6)));
                out.push_back(static_cast<char>(0x80 | (code & 0x3F)));
            } else if (code < 0x10000) {
                out.push_back(static_cast<char>(0xE0 | (code >> 12)));
                out.push_back(static_cast<char>(0x80 | ((code >> 6) & 0x3F)));
                out.push_back(static_cast<char>(0x80 | (code & 0x3F)));
            } else {
                out.push_back(static_cast<char>(0xF0 | (code >> 18)));
                out.push_back(static_cast<char>(0x80 | ((code >> 12) & 0x3F)));
                out.push_back(static_cast<char>(0x80 | ((code >> 6) & 0x3F)));
                out.push_back(static_cast<char>(0x80 | (code & 0x3F)));
            }
        } else {
            out.append(input, i, semi - i + 1);
        }
        i = semi;
    }
    return out;
}

inline std::string StripXmlMarkup(const std::string& xml) {
    std::string withBreaks = xml;
    auto replaceAll = [](std::string& text, const std::string& from, const std::string& to) {
        size_t pos = 0;
        while ((pos = text.find(from, pos)) != std::string::npos) {
            text.replace(pos, from.size(), to);
            pos += to.size();
        }
    };
    replaceAll(withBreaks, "</w:p>", "\n");
    replaceAll(withBreaks, "</a:p>", "\n");
    replaceAll(withBreaks, "<w:br/>", "\n");
    replaceAll(withBreaks, "<w:br />", "\n");
    replaceAll(withBreaks, "<w:tab/>", "\t");
    replaceAll(withBreaks, "<w:tab />", "\t");
    replaceAll(withBreaks, "</row>", "\n");
    replaceAll(withBreaks, "</si>", "\n");
    replaceAll(withBreaks, "</c>", "\t");

    std::string out;
    out.reserve(withBreaks.size());
    bool inTag = false;
    for (char ch : withBreaks) {
        if (ch == '<') {
            inTag = true;
            out.push_back(' ');
            continue;
        }
        if (ch == '>') {
            inTag = false;
            continue;
        }
        if (!inTag) out.push_back(ch);
    }
    out = DecodeXmlEntities(out);
    std::string cleaned;
    cleaned.reserve(out.size());
    bool lastSpace = false;
    for (char ch : out) {
        if (ch == '\r') continue;
        if (ch == '\n') {
            while (!cleaned.empty() && cleaned.back() == ' ') cleaned.pop_back();
            if (cleaned.empty() || cleaned.back() != '\n') cleaned.push_back('\n');
            lastSpace = false;
            continue;
        }
        if (ch == ' ' || ch == '\t') {
            if (lastSpace) continue;
            lastSpace = true;
            cleaned.push_back(ch);
            continue;
        }
        lastSpace = false;
        cleaned.push_back(ch);
    }
    return Trim(cleaned);
}

inline std::string ExtractOpenXmlText(const fs::path& path) {
    if (!IsOpenXmlDocument(path)) return {};
    wchar_t tempRoot[MAX_PATH] = {0};
    DWORD tempLen = GetTempPathW(MAX_PATH, tempRoot);
    if (tempLen == 0 || tempLen >= MAX_PATH) return {};
    fs::path tempDir = fs::path(tempRoot) / (L"gitmgr_attach_" + Utf8ToWide(RandomId().substr(0, 10)));
    std::error_code ec;
    if (!EnsureDirectory(tempDir)) return {};

    ProcessResult result = RunProcess(L"tar.exe", {L"-xf", path.wstring(), L"-C", tempDir.wstring()},
                                      L"", 20000);
    if (!result.launched || result.exitCode != 0) {
        fs::remove_all(tempDir, ec);
        return {};
    }

    std::string ext = ToLower(path.extension().string());
    std::vector<fs::path> parts;
    if (ext == ".docx" || ext == ".docm") {
        fs::path doc = tempDir / L"word" / L"document.xml";
        if (fs::exists(doc, ec)) parts.push_back(doc);
    } else if (ext == ".pptx" || ext == ".pptm") {
        fs::path dir = tempDir / L"ppt" / L"slides";
        if (fs::exists(dir, ec)) {
            for (const auto& entry : fs::directory_iterator(dir, ec)) {
                std::string name = ToLower(PathToUtf8(entry.path().filename()));
                if (StartsWith(name, "slide") && entry.path().extension() == L".xml") {
                    parts.push_back(entry.path());
                }
            }
            std::sort(parts.begin(), parts.end(), [](const fs::path& a, const fs::path& b) {
                return PathToUtf8(a.filename()) < PathToUtf8(b.filename());
            });
        }
    } else {
        fs::path shared = tempDir / L"xl" / L"sharedStrings.xml";
        if (fs::exists(shared, ec)) parts.push_back(shared);
        fs::path sheets = tempDir / L"xl" / L"worksheets";
        if (fs::exists(sheets, ec)) {
            for (const auto& entry : fs::directory_iterator(sheets, ec)) {
                std::string name = ToLower(PathToUtf8(entry.path().filename()));
                if (StartsWith(name, "sheet") && entry.path().extension() == L".xml") {
                    parts.push_back(entry.path());
                }
            }
            std::sort(parts.begin(), parts.end(), [](const fs::path& a, const fs::path& b) {
                return PathToUtf8(a.filename()) < PathToUtf8(b.filename());
            });
        }
    }

    std::string text;
    for (const auto& part : parts) {
        std::string xml = ReadFileCapped(part, 8LL * 1024 * 1024);
        if (xml.empty()) continue;
        std::string partText = StripXmlMarkup(xml);
        if (partText.empty()) continue;
        if (!text.empty()) text += "\n\n";
        text += partText;
        if (text.size() > 240000) break;
    }
    fs::remove_all(tempDir, ec);
    if (text.size() > 240000) text.resize(240000);
    return text;
}

inline std::string ReadFileCapped(const fs::path& path, long long maxBytes) {
    std::error_code ec;
    auto size = fs::file_size(path, ec);
    if (ec || size <= 0 || static_cast<long long>(size) > maxBytes) return {};
    return ReadFileUtf8(path);
}

inline json NormalizeAttachments(const json& input) {
    json out = json::array();
    if (!input.is_array()) return out;
    for (const auto& item : input) {
        std::string rawPath;
        if (item.is_string()) {
            rawPath = item.get<std::string>();
        } else if (item.is_object()) {
            rawPath = item.value("path", "");
        }
        rawPath = Trim(rawPath);
        if (rawPath.empty()) continue;
        fs::path path = PathFromUtf8(rawPath);
        std::error_code ec;
        if (!fs::exists(path, ec) || !fs::is_regular_file(path, ec)) continue;
        fs::path absolute = fs::absolute(path, ec);
        if (ec) absolute = path;
        std::string name = PathToUtf8(absolute.filename());
        if (name.empty()) name = absolute.filename().string();
        std::string mime = AttachmentMimeType(absolute);
        auto size = fs::file_size(absolute, ec);
        out.push_back(json{
            {"path", PathToUtf8(absolute)},
            {"name", name},
            {"mimeType", mime},
            {"kind", AttachmentKind(mime)},
            {"size", ec ? 0 : static_cast<long long>(size)},
        });
    }
    return out;
}

inline json BuildAttachmentBlocks(const json& attachments, const json& promptCapabilities) {
    json blocks = json::array();
    if (!attachments.is_array() || attachments.empty()) return blocks;
    json caps = promptCapabilities.is_object() ? promptCapabilities : json::object();
    const bool imageOk = caps.value("image", false);
    const bool audioOk = caps.value("audio", false);
    const bool embeddedOk = caps.value("embeddedContext", false);
    constexpr long long kMaxImageBytes = 20LL * 1024 * 1024;
    constexpr long long kMaxAudioBytes = 25LL * 1024 * 1024;
    constexpr long long kMaxEmbeddedBytes = 12LL * 1024 * 1024;
    constexpr long long kMaxTextBytes = 512LL * 1024;

    for (const auto& item : attachments) {
        if (!item.is_object()) continue;
        std::string pathUtf8 = item.value("path", "");
        if (pathUtf8.empty()) continue;
        fs::path path = PathFromUtf8(pathUtf8);
        std::string name = item.value("name", "");
        if (name.empty()) name = PathToUtf8(path.filename());
        std::string mime = item.value("mimeType", "");
        if (mime.empty()) mime = AttachmentMimeType(path);
        std::string kind = item.value("kind", "");
        if (kind.empty()) kind = AttachmentKind(mime);
        long long size = item.value("size", 0LL);
        std::string uri = FileUriForPath(path);

        if (kind == "image" && imageOk) {
            std::string bytes = ReadFileCapped(path, kMaxImageBytes);
            if (!bytes.empty()) {
                blocks.push_back(json{
                    {"type", "image"},
                    {"mimeType", mime},
                    {"data", Base64Encode(std::vector<unsigned char>(bytes.begin(), bytes.end()))},
                    {"uri", uri},
                });
                continue;
            }
        }
        if (kind == "audio" && audioOk) {
            std::string bytes = ReadFileCapped(path, kMaxAudioBytes);
            if (!bytes.empty()) {
                blocks.push_back(json{
                    {"type", "audio"},
                    {"mimeType", mime},
                    {"data", Base64Encode(std::vector<unsigned char>(bytes.begin(), bytes.end()))},
                });
                continue;
            }
        }
        if (kind == "document" && IsOpenXmlDocument(path)) {
            std::string text = ExtractOpenXmlText(path);
            if (!text.empty()) {
                if (embeddedOk) {
                    blocks.push_back(json{
                        {"type", "resource"},
                        {"resource", json{
                            {"uri", uri},
                            {"mimeType", "text/plain"},
                            {"text", text},
                        }},
                    });
                } else {
                    blocks.push_back(json{
                        {"type", "text"},
                        {"text", "\n\n--- Extracted text from " + name + " (" + mime + ") ---\n" +
                                     text + "\n--- end of " + name + " ---\n"},
                    });
                }
                continue;
            }
        }
        if (embeddedOk && (kind == "text" || kind == "document")) {
            if (kind == "text") {
                std::string text = ReadFileCapped(path, 2LL * 1024 * 1024);
                if (!text.empty()) {
                    blocks.push_back(json{
                        {"type", "resource"},
                        {"resource", json{
                            {"uri", uri},
                            {"mimeType", mime},
                            {"text", text},
                        }},
                    });
                    continue;
                }
            } else {
                std::string bytes = ReadFileCapped(path, kMaxEmbeddedBytes);
                if (!bytes.empty()) {
                    blocks.push_back(json{
                        {"type", "resource"},
                        {"resource", json{
                            {"uri", uri},
                            {"mimeType", mime},
                            {"blob", Base64Encode(std::vector<unsigned char>(bytes.begin(), bytes.end()))},
                        }},
                    });
                    continue;
                }
            }
        }
        if (kind == "text") {
            std::string text = ReadFileCapped(path, kMaxTextBytes);
            if (!text.empty()) {
                blocks.push_back(json{
                    {"type", "text"},
                    {"text", "\n\n--- Attached file: " + name + " (" + mime + ") ---\n" +
                                 text + "\n--- end of " + name + " ---\n"},
                });
                continue;
            }
        }
        json link{
            {"type", "resource_link"},
            {"uri", uri},
            {"name", name.empty() ? pathUtf8 : name},
        };
        if (!mime.empty()) link["mimeType"] = mime;
        if (size > 0) link["size"] = size;
        blocks.push_back(link);
    }
    return blocks;
}

inline std::string NormalizeAutonomy(const std::string& value) {
    if (IEquals(value, "auto")) return "auto";
    if (IEquals(value, "unattended")) return "unattended";
    return "collaborate";
}

inline int MaxAutoContinuesFor(const std::string& autonomy) {
    if (autonomy == "unattended") return 4;
    if (autonomy == "auto") return 2;
    return 0;
}

inline std::string BuildAutonomyPreamble(const std::string& autonomy) {
    if (autonomy == "unattended") {
        return "Execution contract (unattended): Work fully autonomously until the task is complete. "
               "Do not ask clarifying questions or stop for confirmation. Inspect the repository and tools "
               "yourself; when information is missing, make the most reasonable assumption, state it briefly, "
               "and proceed. Implement the complete change, run relevant build/tests, and verify the result. "
               "Stop only for missing credentials, an irreversible destructive action, or genuinely "
               "conflicting requirements.\n\n";
    }
    if (autonomy == "auto") {
        return "Execution contract: Act autonomously and avoid unnecessary confirmation. Do not ask "
               "clarifying questions when you can inspect the repository or infer a reasonable default. "
               "State assumptions briefly and proceed; finish the implementation and relevant checks before "
               "reporting back. Only stop to ask when blocked by missing credentials, an irreversible "
               "destructive action, or conflicting requirements.\n\n";
    }
    return {};
}

inline std::string BuildAutoContinuePrompt(const std::string& autonomy) {
    if (autonomy == "unattended") {
        return "Continue autonomously and finish the remaining work. Do not ask for confirmation. "
               "Inspect the repository and choose the most reasonable option for anything still missing; "
               "state assumptions briefly and proceed. Complete the implementation and run relevant checks. "
               "Only stop if you are truly blocked by missing credentials or an irreversible destructive action.";
    }
    return "Continue with the task. Do not stop to ask for confirmation; make reasonable assumptions, "
           "state them briefly, and proceed. Finish the remaining implementation and checks before reporting back.";
}

inline std::string BuildIncompleteContinuePrompt(const std::string& autonomy) {
    if (autonomy == "unattended") {
        return "Your previous turn ended after announcing or starting the next step, not after finishing "
               "the task. Continue immediately, complete the remaining implementation and run the required "
               "checks. Do not stop to ask for confirmation.";
    }
    return "Your previous turn stopped after announcing or starting the next step without completing it. "
           "Continue now in this session, finish the remaining implementation and checks, and only then "
           "report the final result.";
}

inline std::string LastVisibleLine(const std::string& text) {
    bool inFence = false;
    std::string visible;
    visible.reserve(text.size());
    for (const auto& line : SplitLines(text)) {
        std::string trimmed = Trim(line);
        if (StartsWith(trimmed, "```")) {
            inFence = !inFence;
            continue;
        }
        if (!inFence) {
            visible += line;
            visible.push_back('\n');
        }
    }
    std::string last;
    for (const auto& line : SplitLines(visible)) {
        std::string trimmed = Trim(line);
        if (!trimmed.empty()) last = trimmed;
    }
    return last;
}

inline bool ContainsAny(const std::string& haystack, std::initializer_list<const char*> needles) {
    for (const char* needle : needles) {
        if (haystack.find(needle) != std::string::npos) return true;
    }
    return false;
}

inline bool LooksLikeClarification(const std::string& text) {
    std::string last = LastVisibleLine(text);
    if (last.empty()) return false;
    std::string lower = ToLower(last);

    // Never auto-answer requests that need a human secret or that could be
    // destructive; those must stay explicit.
    if (ContainsAny(lower, {
            "api key", "api-key", "token", "password", "credential", "login", "log in",
            "access denied", "permission denied", "force push", "push --force", "force-push",
            "delete", "destructive", "irreversible", "drop table", "drop database",
            "凭据", "密钥", "令牌", "密码", "登录", "权限不足", "无权访问",
            "删除", "覆盖", "重置", "强推", "不可逆", "危险操作"})) {
        return false;
    }

    if (!last.empty() && last.back() == '?') return true;
    if (last.size() >= 3 && last.compare(last.size() - 3, 3, "\xEF\xBC\x9F") == 0) {
        return true;
    }

    if (ContainsAny(lower, {
            "would you like", "shall i", "should i", "do you want", "let me know",
            "please confirm", "confirm before", "can i proceed", "may i proceed",
            "waiting for your", "awaiting your", "which approach", "which option",
            "your preference", "how would you like", "how should i", "what would you like",
        })) {
        return true;
    }

    return ContainsAny(lower, {
        "请确认", "请选择", "需要我", "是否需要", "要我", "你希望", "你想",
        "是否继续", "可以继续", "确认后", "需要先", "请告知", "请提供",
        "等待你的", "告诉我", "怎么做", "如何处理", "选哪个", "哪一种",
        "要继续吗", "可以吗",
    });
}

inline std::string LastSentenceOfLine(const std::string& line) {
    const std::string text = Trim(line);
    if (text.empty()) return {};
    size_t start = 0;
    for (size_t i = 0; i < text.size(); ++i) {
        const char ch = text[i];
        if ((ch == '.' || ch == '!' || ch == '?') && i + 1 < text.size() &&
            (text[i + 1] == ' ' || text[i + 1] == '\t')) {
            size_t next = i + 1;
            while (next < text.size() && (text[next] == ' ' || text[next] == '\t')) ++next;
            start = next;
            i = next - 1;
        }
    }
    return Trim(text.substr(start));
}

// Some ACP agents end a prompt turn with end_turn even though their final
// message only announces or starts the next step ("Next I'll add the tests…").
// Treat those promises of immediate work as incomplete so auto-continue can
// keep the same session moving instead of reporting a half-finished task.
inline bool LooksLikeIncompleteTurn(const std::string& text) {
    const std::string visible = LastVisibleLine(text);
    std::string last = ToLower(LastSentenceOfLine(visible));
    if (last.empty() || last.size() > 280) return false;
    // Normalize right/left single quotation marks used by model output.
    for (const std::string curly : {"\xE2\x80\x99", "\xE2\x80\x98"}) {
        size_t at = 0;
        while ((at = last.find(curly, at)) != std::string::npos) {
            last.replace(at, curly.size(), "'");
            ++at;
        }
    }
    size_t start = 0;
    while (start < last.size()) {
        const unsigned char ch = static_cast<unsigned char>(last[start]);
        if (ch == ' ' || ch == '\t' || ch == '-' || ch == '*' || ch == '>' || ch == '#') {
            ++start;
            continue;
        }
        if (ch >= '0' && ch <= '9') {
            size_t digitsEnd = start;
            while (digitsEnd < last.size() && last[digitsEnd] >= '0' && last[digitsEnd] <= '9') {
                ++digitsEnd;
            }
            if (digitsEnd < last.size() && (last[digitsEnd] == '.' || last[digitsEnd] == ')')) {
                start = digitsEnd + 1;
                continue;
            }
        }
        break;
    }
    if (start > 0) last.erase(0, start);
    if (last.empty()) return false;
    for (const char* prefix : {
             "next i'll", "next i will", "next, i'll", "next, i will",
             "next i'm", "next, i'm", "i'll now", "i will now", "now i'll",
             "now i will", "i'm going to", "i am going to", "let me now",
             "let me proceed", "starting now", "implementation is now starting",
             "continuing with", "continuing to", "proceeding to", "proceeding with",
             "moving on to", "i'll proceed", "i will proceed", "i'll continue",
             "i will continue", "i'll start", "i will start", "i'll implement",
             "i will implement", "i'll add", "i will add", "i'll write",
             "i will write", "i'll create", "i will create", "i'll update",
             "i will update", "i'll run", "i will run",
         }) {
        if (last.rfind(prefix, 0) == 0) return true;
    }
    for (const char* marker : {
             "接下来我会", "接下来我", "下一步我会", "下一步我", "现在开始",
             "开始实现", "接下来开始", "继续实现", "我将继续", "我会继续",
             "下面开始", "接着我会",
         }) {
        if (last.find(marker) != std::string::npos) return true;
    }
    return false;
}

inline int ScoreSessionMode(const std::string& id, const std::string& name, bool allowDangerous) {
    std::string i = ToLower(id);
    std::string n = ToLower(name);
    const bool dangerous =
        i == "bypasspermissions" || i == "bypass-permissions" || i == "full-access" ||
        i == "full_access" || i == "fullaccess" || i == "yolo" ||
        n.find("bypass permissions") != std::string::npos ||
        n.find("full access") != std::string::npos;
    if (dangerous) return allowDangerous ? 100 : -1;

    if (i == "plan" || i == "ask" || i == "architect" || i == "read-only" ||
        i == "readonly" || i == "review" || n.find("plan mode") != std::string::npos ||
        n.find("read-only") != std::string::npos || n.find("ask mode") != std::string::npos) {
        return -1;
    }
    if (i == "build") return 90;
    if (i == "code" || i == "code-agent") return 85;
    if (i == "agent" || i == "agentic") return 80;
    if (i == "acceptedits" || i == "accept-edits" || i == "accept_edits") return 70;
    if (i == "edit" || i == "edit-mode") return 65;
    if (i == "default") return 60;
    return 0;
}

inline std::string PickSessionMode(const json& modes, const std::string& autonomy) {
    if (!modes.is_object()) return {};
    const json available = modes.value("availableModes", json::array());
    if (!available.is_array() || available.empty()) return {};
    const bool allowDangerous = autonomy == "unattended";
    std::string current = modes.value("currentModeId", "");
    std::string bestId;
    int bestScore = 0;
    int currentScore = 0;
    for (const auto& item : available) {
        if (!item.is_object()) continue;
        std::string id = item.value("id", "");
        if (id.empty()) continue;
        std::string name = item.value("name", "");
        int score = ScoreSessionMode(id, name, allowDangerous);
        if (IEquals(id, current)) currentScore = score;
        if (score > bestScore) {
            bestScore = score;
            bestId = id;
        }
    }
    if (bestId.empty()) return {};
    // Keep an already-good mode; only switch away from ask/plan/unknown modes.
    if (!current.empty() && currentScore >= bestScore) return {};
    return bestId;
}

inline std::string PreferredAllowOption(const json& options) {
    if (!options.is_array()) return {};
    std::string allowAlways;
    std::string allowOnce;
    std::string allowAny;
    for (const auto& opt : options) {
        if (!opt.is_object()) continue;
        std::string id = opt.value("optionId", "");
        if (id.empty()) continue;
        std::string kind = opt.value("kind", "");
        if (kind == "allow_always" && allowAlways.empty()) allowAlways = id;
        else if (kind == "allow_once" && allowOnce.empty()) allowOnce = id;
        else if (kind == "allow" && allowAny.empty()) allowAny = id;
    }
    if (!allowAlways.empty()) return allowAlways;
    if (!allowOnce.empty()) return allowOnce;
    return allowAny;
}

inline bool IsPathInsideRepo(const fs::path& repoRoot, const std::string& candidateUtf8, fs::path& resolvedOut) {
    if (repoRoot.empty() || candidateUtf8.empty()) return false;
    std::error_code ec;
    fs::path rootCanon = fs::weakly_canonical(repoRoot, ec);
    if (ec) return false;
    fs::path reqPath = PathFromUtf8(candidateUtf8);
    if (reqPath.is_relative()) reqPath = rootCanon / reqPath;
    fs::path targetCanon = fs::weakly_canonical(reqPath, ec);
    if (ec) return false;

    std::wstring rootStr = LowerWide(rootCanon.wstring());
    std::wstring targetStr = LowerWide(targetCanon.wstring());
    if (!rootStr.empty() && rootStr.back() != L'\\') rootStr.push_back(L'\\');
    if (targetStr + L"\\" == rootStr || StartsWith(WideToUtf8(targetStr), WideToUtf8(rootStr))) {
        resolvedOut = targetCanon;
        return true;
    }
    return false;
}

}  // namespace acp_detail

using namespace acp_detail;

struct AgentTaskManager::TaskState {
    std::string id;
    std::string alias;
    std::string extensionId;
    std::string extensionName;
    std::string repoPath;
    std::string filePath;
    std::string prompt;
    std::string displayPrompt;
    std::string parentId;
    std::string threadId;
    json mcpServers = json::array();
    std::string status = "starting";  // starting | queued | running | waiting_permission | paused | completed | failed | cancelled
    std::string createdAt;
    std::string updatedAt;
    long long startedTick = 0;
    long long durationMs = 0;
    long long generationMs = 0;
    std::string outputText;
    std::string thoughtText;
    bool transcriptTruncated = false;
    std::string stopReason;
    std::string error;
    json steps = json::array();
    json attachments = json::array();
    json pendingPermission = nullptr;
    json usage = nullptr;
    bool permissionAnswered = false;
    std::string permissionOutcome = "cancelled";
    std::string permissionOptionId;
    std::string autoPermissionOptionId;
    std::atomic<bool> autoApprove{false};
    std::string acpSessionId;
    std::string resumeSessionId;
    std::string resumePrompt;
    std::string role;
    int contextLimitTokens = 0;
    std::string autonomy = "collaborate";
    int maxAutoContinues = 0;
    int autoContinues = 0;
    AgentExtension extension;
    std::string selectedText;
    std::atomic<bool> cancelRequested{false};
    std::atomic<bool> pauseRequested{false};
    std::condition_variable permCv;
    std::mutex permMutex;
    std::thread worker;
    std::ofstream transcriptOut;
    std::ofstream transcriptThought;
};

}  // namespace gs
