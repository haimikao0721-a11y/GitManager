#include "acp.hpp"
#include "agent_index.hpp"
#include "git.hpp"
#include "version.hpp"

#include <cstring>
#include <deque>
#include <fstream>
#include <future>
#include <unordered_set>

namespace gs {

extern std::string g_dataDir;

namespace {

void AuditLog(const std::string& event, const std::string& taskId, const std::string& detail) {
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

std::wstring ExpandEnvVars(const std::wstring& input) {
    if (input.find(L'%') == std::wstring::npos) return input;
    DWORD need = ExpandEnvironmentStringsW(input.c_str(), nullptr, 0);
    if (need == 0) return input;
    std::wstring out(need, L'\0');
    DWORD written = ExpandEnvironmentStringsW(input.c_str(), out.data(), need);
    if (written == 0) return input;
    if (!out.empty() && out.back() == L'\0') out.pop_back();
    return out;
}

std::string FirstNonEmptyLine(const std::string& text) {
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

std::wstring LowerWide(std::wstring v) {
    for (wchar_t& c : v) c = static_cast<wchar_t>(towlower(c));
    return v;
}

std::wstring ClassifyExt(const fs::path& p) {
    std::wstring ext = LowerWide(p.extension().wstring());
    if (ext == L".cmd" || ext == L".bat") return L"cmd";
    if (ext == L".ps1") return L"ps1";
    return L"exe";
}

ResolvedExe ResolveCommandTarget(const std::string& commandUtf8) {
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

std::string AuthMethodId(const json& method) {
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
bool IsTerminalAuthMethod(const json& method) {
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

std::string NormalizeAuthMethodId(const std::string& raw) {
    std::string out;
    out.reserve(raw.size());
    for (unsigned char ch : raw) {
        if (std::isalnum(ch)) out.push_back(static_cast<char>(std::tolower(ch)));
    }
    return out;
}

// Prefer reusable local login / API-key methods; never pick interactive "terminal" auth
// for headless ACP task workers.
std::string PickAuthMethodId(const json& authMethods, const std::string& requested = {},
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

json AuthMetaForMethod(const std::string& methodId) {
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

bool IsOpenCodeExtension(const AgentExtension& ext) {
    return IEquals(ext.id, "opencode") || IEquals(ext.alias, "opencode") ||
           ToLower(ext.command).find("opencode") != std::string::npos;
}

// OpenCode's v2 TUI stores newer provider credentials (notably OpenCode Go)
// in its SQLite database, while the ACP/CLI v1 path still reads auth.json.
// Merge the active v2 credentials into the legacy env blob so the ACP child
// sees the same providers as the official TUI without modifying user files.
std::string OpenCodeAuthContent() {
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

std::vector<std::pair<std::wstring, std::wstring>> AcpExtraEnvironment(
    const AgentExtension& ext) {
    if (!IsOpenCodeExtension(ext)) return {};
    std::string authContent = OpenCodeAuthContent();
    if (authContent.empty()) return {};
    return {{L"OPENCODE_AUTH_CONTENT", Utf8ToWide(authContent)}};
}

std::wstring BuildWrappedCommandLine(const ResolvedExe& target, const std::vector<std::wstring>& args) {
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

std::string ExtractTextContent(const json& content) {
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

std::string AttachmentMimeType(const fs::path& path) {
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

bool IsTextMimeType(const std::string& mime) {
    return StartsWith(mime, "text/") || mime == "application/json" ||
           mime == "application/xml" || mime == "application/yaml" ||
           mime == "application/toml" || mime == "application/javascript" ||
           mime == "application/x-javascript";
}

std::string AttachmentKind(const std::string& mime) {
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

std::string PercentEncodePath(const std::string& utf8) {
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

std::string FileUriForPath(const fs::path& path) {
    std::error_code ec;
    fs::path absolute = fs::absolute(path, ec);
    if (ec) absolute = path;
    std::string utf8 = PathToUtf8(absolute);
    std::replace(utf8.begin(), utf8.end(), '\\', '/');
    if (!utf8.empty() && utf8.front() != '/') utf8.insert(utf8.begin(), '/');
    return "file://" + PercentEncodePath(utf8);
}

std::string ReadFileCapped(const fs::path& path, long long maxBytes);

bool IsOpenXmlDocument(const fs::path& path) {
    std::string ext = ToLower(path.extension().string());
    return ext == ".docx" || ext == ".pptx" || ext == ".xlsx" ||
           ext == ".docm" || ext == ".pptm" || ext == ".xlsm";
}

std::string DecodeXmlEntities(const std::string& input) {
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

std::string StripXmlMarkup(const std::string& xml) {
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

std::string ExtractOpenXmlText(const fs::path& path) {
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

std::string ReadFileCapped(const fs::path& path, long long maxBytes) {
    std::error_code ec;
    auto size = fs::file_size(path, ec);
    if (ec || size <= 0 || static_cast<long long>(size) > maxBytes) return {};
    return ReadFileUtf8(path);
}

json NormalizeAttachments(const json& input) {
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

json BuildAttachmentBlocks(const json& attachments, const json& promptCapabilities) {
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

std::string NormalizeAutonomy(const std::string& value) {
    if (IEquals(value, "auto")) return "auto";
    if (IEquals(value, "unattended")) return "unattended";
    return "collaborate";
}

int MaxAutoContinuesFor(const std::string& autonomy) {
    if (autonomy == "unattended") return 4;
    if (autonomy == "auto") return 2;
    return 0;
}

std::string BuildAutonomyPreamble(const std::string& autonomy) {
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

std::string BuildAutoContinuePrompt(const std::string& autonomy) {
    if (autonomy == "unattended") {
        return "Continue autonomously and finish the remaining work. Do not ask for confirmation. "
               "Inspect the repository and choose the most reasonable option for anything still missing; "
               "state assumptions briefly and proceed. Complete the implementation and run relevant checks. "
               "Only stop if you are truly blocked by missing credentials or an irreversible destructive action.";
    }
    return "Continue with the task. Do not stop to ask for confirmation; make reasonable assumptions, "
           "state them briefly, and proceed. Finish the remaining implementation and checks before reporting back.";
}

std::string LastVisibleLine(const std::string& text) {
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

bool ContainsAny(const std::string& haystack, std::initializer_list<const char*> needles) {
    for (const char* needle : needles) {
        if (haystack.find(needle) != std::string::npos) return true;
    }
    return false;
}

bool LooksLikeClarification(const std::string& text) {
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

int ScoreSessionMode(const std::string& id, const std::string& name, bool allowDangerous) {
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

std::string PickSessionMode(const json& modes, const std::string& autonomy) {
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

bool LooksDestructivePermission(const json& params) {
    std::string text = ToLower(params.dump());
    return ContainsAny(text, {
        "rm -rf", "rm -fr", "rmdir /s", "rd /s", "del /f", "del /s", "erase /f",
        "git reset --hard", "git clean -fd", "git clean -fdx", "push --force",
        "push -f", "force push", "drop database", "drop table", "truncate table",
        "remove-item -recurse", "remove-item -force", "reg delete", "format ",
        "mkfs", "dd if=", "shutdown", "stop-computer", "diskpart",
        "删除", "格式化", "强推", "重置 --hard", "清空工作区",
    });
}

std::string PreferredAllowOption(const json& options) {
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

bool IsPathInsideRepo(const fs::path& repoRoot, const std::string& candidateUtf8, fs::path& resolvedOut) {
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

}  // namespace

json DetectAgentExtension(const AgentExtension& ext) {
    ResolvedExe resolved = ResolveCommandTarget(ext.command);
    if (resolved.path.empty()) {
        return json{
            {"id", ext.id},
            {"alias", ext.alias},
            {"installed", false},
            {"brokenShim", false},
            {"resolvedPath", ""},
            {"version", ""},
            {"error", ""},
        };
    }

    std::vector<std::wstring> vArgs;
    for (const auto& tok : SplitWhitespace(ext.versionArgs)) {
        vArgs.push_back(Utf8ToWide(tok));
    }
    if (vArgs.empty()) vArgs.push_back(L"--version");

    ProcessResult ver;
    if (resolved.kind == L"cmd") {
        std::wstring inner = BuildCommandLine(resolved.path, vArgs);
        ver = RunProcess(L"cmd.exe", {L"/d", L"/s", L"/c", inner}, L"", 5000);
    } else if (resolved.kind == L"ps1") {
        std::vector<std::wstring> psArgs{L"-NoProfile", L"-ExecutionPolicy", L"Bypass", L"-File", resolved.path};
        psArgs.insert(psArgs.end(), vArgs.begin(), vArgs.end());
        ver = RunProcess(L"powershell.exe", psArgs, L"", 5000);
    } else {
        ver = RunProcess(resolved.path, vArgs, L"", 5000);
    }

    bool ok = ver.launched && ver.exitCode == 0;
    std::string firstLine = FirstNonEmptyLine(ver.output);
    return json{
        {"id", ext.id},
        {"alias", ext.alias},
        {"installed", ok},
        {"brokenShim", !ok},
        {"resolvedPath", WideToUtf8(resolved.path)},
        {"version", ok ? firstLine : ""},
        {"error", ok ? "" : firstLine},
    };
}

json DetectAgentExtensions(const Config& config) {
    std::vector<std::future<json>> futures;
    futures.reserve(config.agentExtensions.size());
    for (const auto& ext : config.agentExtensions) {
        futures.push_back(std::async(std::launch::async, [ext]() {
            return DetectAgentExtension(ext);
        }));
    }
    json list = json::array();
    for (auto& f : futures) {
        list.push_back(f.get());
    }
    return list;
}

json ProbeAgentAcp(const AgentExtension& ext, const std::string& cwd, bool loadModels,
                   const std::string& requestedAuthMethod, bool authOnly) {
    ResolvedExe resolved = ResolveCommandTarget(ext.command);
    if (resolved.path.empty()) {
        return json{
            {"ok", false},
            {"error", UiText("未找到可执行命令：" + ext.command, "Command not found: " + ext.command)},
        };
    }

    AcpSubprocess proc;
    std::string startErr;
    if (!proc.Start(resolved, ext.acpArgs, cwd, startErr, AcpExtraEnvironment(ext))) {
        return json{{"ok", false}, {"error", startErr}, {"resolvedPath", WideToUtf8(resolved.path)}};
    }

    json initReq{
        {"jsonrpc", "2.0"},
        {"id", 0},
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
        return json{{"ok", false}, {"error", UiText("向 ACP 进程写入握手消息失败。", "Failed to write ACP initialize request.")}};
    }

    auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(45);
    std::vector<std::string> nonJsonLogs;
    while (std::chrono::steady_clock::now() < deadline) {
        std::string line;
        bool eof = false;
        if (!proc.NextLine(line, eof, 300)) {
            if (eof) break;
            continue;
        }
        try {
            json msg = json::parse(line);
            if (msg.is_object() && msg.contains("id") && msg["id"] == 0) {
                if (msg.contains("error")) {
                    return json{
                        {"ok", false},
                        {"resolvedPath", WideToUtf8(resolved.path)},
                        {"error", msg["error"].value("message", "ACP initialize error")},
                    };
                }
                json res = msg.value("result", json::object());
                json out{
                    {"ok", true},
                    {"resolvedPath", WideToUtf8(resolved.path)},
                    {"protocolVersion", res.value("protocolVersion", 1)},
                    {"agentInfo", res.value("agentInfo", json::object())},
                    {"agentCapabilities", res.value("agentCapabilities", json::object())},
                    {"authMethods", res.value("authMethods", json::array())},
                    {"authenticated", false},
                };

                // Negotiate protocol-driven auth before session/new so Cursor /
                // Codex / Grok ACP adapters accept follow-up calls. Terminal
                // methods are not sent to authenticate; the caller runs them
                // in an interactive terminal instead.
                std::vector<std::string> authCandidates;
                std::string picked = PickAuthMethodId(
                    out["authMethods"], requestedAuthMethod, authOnly || !requestedAuthMethod.empty());
                if (!picked.empty()) authCandidates.push_back(picked);
                if (!requestedAuthMethod.empty() && authCandidates.empty()) {
                    out["authError"] = UiText(
                        "该 ACP 未提供可用的自动登录方式：" + requestedAuthMethod,
                        "ACP does not advertise an agent-handled auth method: " +
                            requestedAuthMethod);
                    return out;
                }
                if (authOnly && requestedAuthMethod.empty()) {
                    // Auto Login may fall back to another advertised agent
                    // auth method if a cached-token method is no longer valid.
                    for (const auto& method : out["authMethods"]) {
                        if (!method.is_object() || IsTerminalAuthMethod(method)) continue;
                        std::string candidate = AuthMethodId(method);
                        if (candidate.empty()) continue;
                        if (std::find(authCandidates.begin(), authCandidates.end(), candidate) ==
                            authCandidates.end()) {
                            authCandidates.push_back(candidate);
                        }
                    }
                }
                if (authCandidates.empty() && authOnly) {
                    out["authError"] = UiText(
                        "该 ACP 仅提供终端登录，请使用“终端登录”。",
                        "This ACP only offers terminal login; use Terminal Login.");
                    return out;
                }
                int nextId = 1;
                for (size_t ci = 0; ci < authCandidates.size(); ++ci) {
                    const std::string& methodId = authCandidates[ci];
                    out["selectedAuthMethod"] = methodId;
                    int authReqId = nextId++;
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
                        out["authError"] = UiText("发送 ACP authenticate 失败。",
                                                  "Failed to send ACP authenticate.");
                        return out;
                    }
                    const int authTimeout = authOnly ? 180 : 45;
                    auto authDeadline =
                        std::chrono::steady_clock::now() + std::chrono::seconds(authTimeout);
                    bool authDone = false;
                    bool authFailed = false;
                    while (std::chrono::steady_clock::now() < authDeadline) {
                        std::string authLine;
                        bool authEof = false;
                        if (!proc.NextLine(authLine, authEof, 300)) {
                            if (authEof) break;
                            continue;
                        }
                        try {
                            json authMsg = json::parse(authLine);
                            if (authMsg.is_object() && authMsg.contains("id") &&
                                authMsg["id"] == authReqId) {
                                authDone = true;
                                if (authMsg.contains("error")) {
                                    authFailed = true;
                                    out["authError"] = authMsg["error"].value(
                                        "message", "ACP authenticate error");
                                } else {
                                    out["authenticated"] = true;
                                    out.erase("authError");
                                }
                                break;
                            }
                        } catch (...) {
                        }
                    }
                    if (!authDone) {
                        out["authError"] = UiText("ACP authenticate 超时。",
                                                  "ACP authenticate timed out.");
                        return out;
                    }
                    if (authFailed) {
                        if (authOnly && requestedAuthMethod.empty() &&
                            ci + 1 < authCandidates.size()) {
                            out.erase("authError");
                            continue;
                        }
                        std::string loginHint =
                            ext.loginCommand.empty()
                                ? ""
                                : ("\n" + UiText("请先在扩展页终端登录：",
                                                 "Log in from Extensions first: ") +
                                   ext.loginCommand);
                        out["authError"] = out["authError"].get<std::string>() + loginHint;
                        return out;
                    }
                    if (authOnly) return out;
                    break;
                }

                // Even when only terminal auth methods are advertised (or no
                // auth is required), create a probe session so the UI can
                // verify actual usability and read model/options.
                json sessReq{
                    {"jsonrpc", "2.0"},
                    {"id", nextId},
                    {"method", "session/new"},
                    {"params", {
                        {"cwd", cwd.empty() ? fs::current_path().string() : cwd},
                        {"mcpServers", json::array()}
                    }}
                };
                if (!proc.WriteJsonLine(sessReq)) {
                    out["configError"] = UiText("创建 ACP 会话失败。", "Failed to create ACP session.");
                    return out;
                }
                auto mergeConfigOptions = [](json& target, const json& updates) {
                    if (!target.is_array()) target = json::array();
                    if (!updates.is_array()) return;
                    for (const auto& option : updates) {
                        if (!option.is_object()) continue;
                        std::string id = option.value("id", "");
                        bool replaced = false;
                        for (auto& existing : target) {
                            if (existing.is_object() &&
                                existing.value("id", "") == id) {
                                existing = option;
                                replaced = true;
                                break;
                            }
                        }
                        if (!replaced) target.push_back(option);
                    }
                };
                auto sessDeadline = std::chrono::steady_clock::now() + std::chrono::seconds(45);
                std::vector<std::string> sessLogs;
                json liveConfigOptions = json::array();
                bool gotSession = false;
                while (std::chrono::steady_clock::now() < sessDeadline) {
                    std::string sessLine;
                    bool sessEof = false;
                    if (!proc.NextLine(sessLine, sessEof, 300)) {
                        if (sessEof) break;
                        continue;
                    }
                    try {
                        json sessMsg = json::parse(sessLine);
                        if (!sessMsg.is_object()) continue;
                        if (sessMsg.value("method", "") == "session/update") {
                            json upd = sessMsg.value("params", json::object())
                                           .value("update", json::object());
                            if (upd.value("sessionUpdate", "") ==
                                "config_option_update") {
                                mergeConfigOptions(
                                    liveConfigOptions,
                                    upd.value("configOptions", json::array()));
                            }
                            continue;
                        }
                        if (sessMsg.contains("id") && sessMsg["id"] == nextId) {
                            if (sessMsg.contains("error")) {
                                std::string message =
                                    sessMsg["error"].value("message", "ACP session/new error");
                                out["configError"] = message;
                                std::string lowerMessage = ToLower(message);
                                int code = sessMsg["error"].value("code", 0);
                                if (code == -32000 || lowerMessage.find("auth") != std::string::npos ||
                                    lowerMessage.find("login") != std::string::npos ||
                                    lowerMessage.find("credential") != std::string::npos ||
                                    lowerMessage.find("unauthorized") != std::string::npos) {
                                    std::string loginHint =
                                        ext.loginCommand.empty()
                                            ? ""
                                            : ("\n" + UiText("请先在扩展页终端登录：",
                                                             "Log in from Extensions first: ") +
                                               ext.loginCommand);
                                    out["authError"] = message + loginHint;
                                }
                                return out;
                            }
                            json sessRes = sessMsg.value("result", json::object());
                            out["sessionId"] = sessRes.value("sessionId", "");
                            // Some ACPs (OpenCode included) emit model-dependent
                            // options such as `effort` via config_option_update
                            // right after session/new instead of the response.
                            mergeConfigOptions(
                                liveConfigOptions,
                                sessRes.value("configOptions", json::array()));
                            gotSession = true;
                            // Drain briefly for options that follow the response.
                            sessDeadline =
                                std::chrono::steady_clock::now() +
                                std::chrono::milliseconds(500);
                        }
                    } catch (...) {
                        sessLogs.push_back(sessLine);
                    }
                }
                if (gotSession) {
                    out["authenticated"] = true;
                    if (!loadModels) return out;
                    // ACP adapters such as OpenCode derive additional options
                    // (notably `effort`) only after a model has been applied
                    // to the session. Probe the effective model so the UI can
                    // show low/high/max instead of incorrectly reporting that
                    // the ACP has no thinking-effort option.
                    std::string probeModel;
                    if (ext.configValues.count("model")) {
                        probeModel = ext.configValues.at("model");
                    }
                    if (probeModel.empty()) {
                        for (const auto& option : liveConfigOptions) {
                            if (option.value("id", "") != "model") continue;
                            probeModel = option.value("currentValue", "");
                            if (!probeModel.empty()) break;
                        }
                    }
                    std::string sessionId = out.value("sessionId", "");
                    if (!probeModel.empty() && !sessionId.empty()) {
                        int modelReqId = nextId++;
                        json modelReq{
                            {"jsonrpc", "2.0"},
                            {"id", modelReqId},
                            {"method", "session/set_config_option"},
                            {"params", {
                                {"sessionId", sessionId},
                                {"configId", "model"},
                                {"value", probeModel},
                            }},
                        };
                        if (proc.WriteJsonLine(modelReq)) {
                            auto derivedDeadline =
                                std::chrono::steady_clock::now() +
                                std::chrono::seconds(3);
                            while (std::chrono::steady_clock::now() <
                                   derivedDeadline) {
                                std::string derivedLine;
                                bool derivedEof = false;
                                if (!proc.NextLine(derivedLine, derivedEof, 200)) {
                                    if (derivedEof) break;
                                    continue;
                                }
                                try {
                                    json msg = json::parse(derivedLine);
                                    if (!msg.is_object()) continue;
                                    if (msg.value("method", "") == "session/update") {
                                        json upd = msg.value("params", json::object())
                                                       .value("update", json::object());
                                        if (upd.value("sessionUpdate", "") ==
                                            "config_option_update") {
                                            mergeConfigOptions(
                                                liveConfigOptions,
                                                upd.value("configOptions", json::array()));
                                        }
                                        continue;
                                    }
                                    if (msg.contains("id") && msg["id"] == modelReqId) {
                                        if (!msg.contains("error")) {
                                            mergeConfigOptions(
                                                liveConfigOptions,
                                                msg.value("result", json::object())
                                                    .value("configOptions", json::array()));
                                        }
                                    }
                                } catch (...) {
                                }
                            }
                        }
                    }
                    out["configOptions"] = liveConfigOptions;
                    return out;
                }
                out["configError"] = sessLogs.empty()
                                         ? UiText("ACP 会话创建超时，暂时无法读取模型列表。",
                                                  "ACP session/new timed out; model list unavailable.")
                                         : Join(sessLogs, "\n");
                return out;
            }
        } catch (...) {
            nonJsonLogs.push_back(line);
        }
    }

    std::string detail = nonJsonLogs.empty()
                             ? UiText("ACP 握手超时（45 秒内未收到 initialize 响应）。",
                                      "ACP handshake timed out waiting for initialize response.")
                             : Join(nonJsonLogs, "\n");
    return json{{"ok", false}, {"resolvedPath", WideToUtf8(resolved.path)}, {"error", detail}};
}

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
        {"autonomy", task.autonomy},
        {"autoContinues", task.autoContinues},
        {"maxAutoContinues", task.maxAutoContinues},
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
                                 const std::string& autonomy) {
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
        WriteFileAtomic(path, arr.dump());
    } catch (...) {
    }
}

void AgentTaskManager::RestoreTasks(const std::string& path, const Config& config) {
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
    }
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
        std::ofstream& stream = kind == "thought" ? task->transcriptThought : task->transcriptOut;
        if (!stream.is_open() || chunk.empty()) return;
        stream.write(chunk.data(), static_cast<std::streamsize>(chunk.size()));
        if (!stream) stream.clear();
    };
    long long lastStreamEmitTick = 0;
    auto updateAndEmit = [&](const std::string& eventName, const std::function<void()>& fn) {
        const bool terminalEvent = eventName == "completed" || eventName == "failed" ||
                                   eventName == "cancelled" || eventName == "paused";
        const bool streamEvent = eventName == "chunk" || eventName == "thought";
        json snap;
        bool emitEvent = true;
        {
            std::lock_guard<std::mutex> lock(mutex_);
            fn();
            trimTaskMemory();
            task->updatedAt = IsoNow();
            task->durationMs = static_cast<long long>(GetTickCount64()) - task->startedTick;
            const long long nowTick = static_cast<long long>(GetTickCount64());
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
        } else if (eventName == "permission_required") {
            AgentIndex::Instance().SyncTaskSnapshot(snap, false);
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
                    AcpExtraEnvironment(task->extension))) {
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
    auto memoryExceeded = [&]() -> bool {
        if (taskMemoryLimitMb <= 0) return false;
        const unsigned long long peak = proc.PeakMemoryBytes();
        return peak > static_cast<unsigned long long>(taskMemoryLimitMb) * 1024ULL * 1024ULL;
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
    std::string fullPrompt = task->prompt;
    if (!task->filePath.empty()) {
        fullPrompt = "Context file: " + task->filePath + "\n";
        if (!task->selectedText.empty()) {
            fullPrompt += "Selected snippet:\n```\n" + task->selectedText + "\n```\n";
        }
        fullPrompt += "\nUser instruction:\n" + task->prompt;
    }
    fullPrompt = BuildAutonomyPreamble(task->autonomy) + fullPrompt;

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
                if (task->maxAutoContinues > 0 &&
                    task->autoContinues < task->maxAutoContinues &&
                    stopReason == "end_turn" &&
                    LooksLikeClarification(turnOutput)) {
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
                    turnPrompt = BuildAutoContinuePrompt(task->autonomy);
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
                    const bool destructive = LooksDestructivePermission(params);
                    std::string permTitle = params.value("title", "");
                    if (permTitle.empty() && params.contains("toolCall") && params["toolCall"].is_object()) {
                        permTitle = params["toolCall"].value(
                            "title", params["toolCall"].value("name", "Permission required"));
                    }

                    if ((task->extension.permissionMode == "auto" || task->autoApprove.load()) &&
                        !destructive && !firstAllowId.empty()) {
                        AuditLog("permission.auto", task->id,
                                 "option=" + firstAllowId + " title=" + permTitle);
                        proc.WriteJsonLine(json{
                            {"jsonrpc", "2.0"},
                            {"id", rpcId},
                            {"result", {{"outcome", {{"outcome", "selected"}, {"optionId", firstAllowId}}}}}
                        });
                    } else {
                        bool autoAnswered = false;
                        if (destructive && task->autoApprove.load()) {
                            AuditLog("permission.destructive_wait", task->id, permTitle);
                        }
                        {
                            std::lock_guard<std::mutex> plock(task->permMutex);
                            task->permissionAnswered = false;
                            task->permissionOutcome = "cancelled";
                            task->permissionOptionId.clear();
                            task->autoPermissionOptionId = firstAllowId;
                            if (task->autoApprove.load() && !destructive && !firstAllowId.empty()) {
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
