#include "acp.hpp"
#include "git.hpp"
#include "version.hpp"

#include <deque>
#include <future>

namespace gs {

namespace {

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

// Prefer reusable local login / API-key methods; never pick interactive "terminal" auth
// for headless ACP task workers.
std::string PickAuthMethodId(const json& authMethods) {
    if (!authMethods.is_array() || authMethods.empty()) return {};

    auto hasEnv = [](const char* name) { return !GetEnvUtf8(name).empty(); };
    const bool hasCursorKey = hasEnv("CURSOR_API_KEY") || hasEnv("CURSOR_AUTH_TOKEN");
    const bool hasXaiKey = hasEnv("XAI_API_KEY");
    const bool hasOpenAiKey = hasEnv("OPENAI_API_KEY");

    auto matchesId = [](const json& method, const std::string& want) {
        return IEquals(method.value("id", ""), want);
    };
    auto isTerminal = [](const json& method) {
        return IEquals(method.value("type", "agent"), "terminal");
    };

    const std::vector<std::string> preferred{
        "cached_token",
        "cursor_login",
        "xai.api_key",
        "openai-api-key",
        "chatgpt",
        "agent-login",
        "api_key",
        "api-key",
    };
    for (const auto& want : preferred) {
        for (const auto& method : authMethods) {
            if (!method.is_object() || isTerminal(method) || !matchesId(method, want)) continue;
            if (IEquals(want, "xai.api_key") && !hasXaiKey && !hasCursorKey) continue;
            if ((IEquals(want, "openai-api-key") || IEquals(want, "api_key") ||
                 IEquals(want, "api-key")) &&
                !hasOpenAiKey && !hasCursorKey) {
                continue;
            }
            return method.value("id", "");
        }
    }

    for (const auto& method : authMethods) {
        if (!method.is_object() || isTerminal(method)) continue;
        std::string id = method.value("id", "");
        if (!id.empty()) return id;
    }
    return {};
}

json AuthMetaForMethod(const std::string& methodId) {
    json meta{{"headless", true}};
    if (IEquals(methodId, "xai.api_key") && !GetEnvUtf8("XAI_API_KEY").empty()) {
        meta["apiKey"] = GetEnvUtf8("XAI_API_KEY");
    } else if (!GetEnvUtf8("CURSOR_API_KEY").empty()) {
        meta["apiKey"] = GetEnvUtf8("CURSOR_API_KEY");
    } else if (!GetEnvUtf8("CURSOR_AUTH_TOKEN").empty()) {
        meta["authToken"] = GetEnvUtf8("CURSOR_AUTH_TOKEN");
    } else if (!GetEnvUtf8("OPENAI_API_KEY").empty()) {
        meta["apiKey"] = GetEnvUtf8("OPENAI_API_KEY");
    }
    return meta;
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
               const std::string& cwdUtf8, std::string& error) {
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
        std::wstring envBlock = BuildEnvironmentBlock({
            {L"NO_COLOR", L"1"},
            {L"FORCE_COLOR", L"0"},
        });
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
            return eof_ || !lines_.empty();
        });
        if (!lines_.empty()) {
            outLine = std::move(lines_.front());
            lines_.pop_front();
            eof = false;
            return true;
        }
        eof = eof_;
        return false;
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
        while (true) {
            HANDLE h = stdoutRead_;
            if (!h) break;
            DWORD read = 0;
            if (!ReadFile(h, buf, sizeof(buf), &read, nullptr) || read == 0) break;
            carry.append(buf, read);
            size_t pos = 0;
            while (true) {
                size_t nl = carry.find('\n', pos);
                if (nl == std::string::npos) break;
                std::string line = carry.substr(pos, nl - pos);
                if (!line.empty() && line.back() == '\r') line.pop_back();
                pos = nl + 1;
                if (!line.empty()) {
                    std::lock_guard<std::mutex> lock(queueMutex_);
                    lines_.push_back(std::move(line));
                    cv_.notify_one();
                }
            }
            if (pos > 0) carry.erase(0, pos);
        }
        if (!carry.empty()) {
            std::lock_guard<std::mutex> lock(queueMutex_);
            lines_.push_back(std::move(carry));
        }
        {
            std::lock_guard<std::mutex> lock(queueMutex_);
            eof_ = true;
            cv_.notify_all();
        }
    }

    HANDLE job_ = nullptr;
    HANDLE proc_ = nullptr;
    HANDLE stdinWrite_ = nullptr;
    HANDLE stdoutRead_ = nullptr;
    std::mutex writeMutex_;
    std::mutex queueMutex_;
    std::condition_variable cv_;
    std::deque<std::string> lines_;
    bool eof_ = false;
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

json ProbeAgentAcp(const AgentExtension& ext, const std::string& cwd, bool loadModels) {
    ResolvedExe resolved = ResolveCommandTarget(ext.command);
    if (resolved.path.empty()) {
        return json{
            {"ok", false},
            {"error", UiText("未找到可执行命令：" + ext.command, "Command not found: " + ext.command)},
        };
    }

    AcpSubprocess proc;
    std::string startErr;
    if (!proc.Start(resolved, ext.acpArgs, cwd, startErr)) {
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
                {"terminal", true}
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
                };

                // Negotiate protocol-driven auth before session/new so Cursor /
                // Codex / Grok ACP adapters accept follow-up calls.
                std::string methodId = PickAuthMethodId(out["authMethods"]);
                out["selectedAuthMethod"] = methodId;
                int nextId = 1;
                if (!methodId.empty()) {
                    json authReq{
                        {"jsonrpc", "2.0"},
                        {"id", nextId},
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
                    auto authDeadline = std::chrono::steady_clock::now() + std::chrono::seconds(45);
                    bool authDone = false;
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
                                authMsg["id"] == nextId) {
                                authDone = true;
                                if (authMsg.contains("error")) {
                                    out["authError"] = authMsg["error"].value(
                                        "message", "ACP authenticate error");
                                    std::string loginHint = ext.loginCommand.empty()
                                                                ? ""
                                                                : ("\n" + UiText("请先在扩展页终端登录：",
                                                                                 "Log in from Extensions first: ") +
                                                                   ext.loginCommand);
                                    out["authError"] = out["authError"].get<std::string>() + loginHint;
                                    return out;
                                }
                                out["authenticated"] = true;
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
                    ++nextId;
                } else if (out["authMethods"].is_array() && !out["authMethods"].empty()) {
                    out["authError"] = UiText(
                        "该 ACP 仅支持交互式终端登录。请先在扩展页点击“终端登录”。",
                        "This ACP only supports interactive terminal login. Use Extensions → Terminal login first.");
                    if (!loadModels) return out;
                }

                if (!loadModels) return out;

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
                auto sessDeadline = std::chrono::steady_clock::now() + std::chrono::seconds(45);
                std::vector<std::string> sessLogs;
                while (std::chrono::steady_clock::now() < sessDeadline) {
                    std::string sessLine;
                    bool sessEof = false;
                    if (!proc.NextLine(sessLine, sessEof, 300)) {
                        if (sessEof) break;
                        continue;
                    }
                    try {
                        json sessMsg = json::parse(sessLine);
                        if (sessMsg.is_object() && sessMsg.contains("id") &&
                            sessMsg["id"] == nextId) {
                            if (sessMsg.contains("error")) {
                                out["configError"] =
                                    sessMsg["error"].value("message", "ACP session/new error");
                            } else {
                                json sessRes = sessMsg.value("result", json::object());
                                out["sessionId"] = sessRes.value("sessionId", "");
                                out["configOptions"] =
                                    sessRes.value("configOptions", json::array());
                            }
                            return out;
                        }
                    } catch (...) {
                        sessLogs.push_back(sessLine);
                    }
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
    std::string status = "starting";  // starting | running | waiting_permission | completed | failed | cancelled
    std::string createdAt;
    std::string updatedAt;
    long long startedTick = 0;
    long long durationMs = 0;
    std::string outputText;
    std::string thoughtText;
    std::string stopReason;
    std::string error;
    json steps = json::array();
    json pendingPermission = nullptr;
    json usage = nullptr;
    bool permissionAnswered = false;
    std::string permissionOutcome = "cancelled";
    std::string permissionOptionId;
    AgentExtension extension;
    std::string selectedText;
    std::atomic<bool> cancelRequested{false};
    std::condition_variable permCv;
    std::mutex permMutex;
    std::thread worker;
};

AgentTaskManager& AgentTaskManager::Instance() {
    static AgentTaskManager inst;
    return inst;
}

AgentTaskManager::~AgentTaskManager() {
    CancelAll();
}

void AgentTaskManager::SetEventSink(EventSink sink) {
    std::lock_guard<std::mutex> lock(mutex_);
    sink_ = std::move(sink);
}

void AgentTaskManager::EmitEvent(const std::string& eventName, const json& taskJson) {
    EventSink sinkCopy;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        sinkCopy = sink_;
    }
    if (sinkCopy) {
        sinkCopy(json{
            {"type", "agent-task-event"},
            {"event", eventName},
            {"task", taskJson},
        });
    }
}

json AgentTaskManager::TaskToJsonLocked(const TaskState& task) const {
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
        {"outputText", task.outputText},
        {"thoughtText", task.thoughtText},
        {"stopReason", task.stopReason},
        {"error", task.error},
        {"steps", task.steps},
        {"pendingPermission", task.pendingPermission},
        {"usage", task.usage},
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
                                 const json& mcpServers, const json& configValuesOverride) {
    if (!ext.enabled) {
        throw std::runtime_error(UiText("扩展 @" + ext.alias + " 尚未启用，请先在「扩展」页手动登录并启用。",
                                        "Extension @" + ext.alias + " is disabled. Enable and log in from the Extensions page first."));
    }
    if (Trim(prompt).empty()) {
        throw std::runtime_error(UiText("请输入要执行的操作指令。", "Please enter a prompt or command."));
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
    task->extension = ext;
    if (configValuesOverride.is_object()) {
        for (auto it = configValuesOverride.begin(); it != configValuesOverride.end(); ++it) {
            if (it.value().is_string()) {
                task->extension.configValues[it.key()] = it.value().get<std::string>();
            }
        }
    }
    task->status = "starting";
    task->createdAt = IsoNow();
    task->updatedAt = task->createdAt;
    task->startedTick = static_cast<long long>(GetTickCount64());
    task->selectedText = selectedText;

    json snapshot;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        tasks_[task->id] = task;
        order_.push_back(task->id);
        snapshot = TaskToJsonLocked(*task);
    }

    EmitEvent("created", snapshot);
    task->worker = std::thread([this, task]() { RunTaskWorker(task); });
    task->worker.detach();
    return snapshot;
}

json AgentTaskManager::FollowUpTask(const std::string& parentId, const std::string& prompt) {
    std::shared_ptr<TaskState> parent;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        parent = FindTaskLocked(parentId);
    }
    if (!parent) {
        throw std::runtime_error(UiText("找不到要追问的任务。", "Follow-up task not found."));
    }
    if (parent->status == "starting" || parent->status == "running" ||
        parent->status == "waiting_permission") {
        throw std::runtime_error(UiText("当前任务仍在执行，请等待完成后再追问。",
                                        "The task is still running; wait for it to finish."));
    }
    if (Trim(prompt).empty()) {
        throw std::runtime_error(UiText("请输入追问内容。", "Please enter a follow-up prompt."));
    }

    std::string lastRequest =
        parent->displayPrompt.empty() ? parent->prompt : parent->displayPrompt;
    std::string previousOutput = parent->outputText;
    constexpr size_t kMaxContext = 12000;
    if (previousOutput.size() > kMaxContext) {
        previousOutput = previousOutput.substr(previousOutput.size() - kMaxContext);
    }
    if (previousOutput.empty()) previousOutput = "(no textual output)";

    std::string context =
        "This is a follow-up to a previous task in the same workspace.\n\n"
        "Previous user request:\n" + lastRequest + "\n\n"
        "Previous assistant result:\n" + previousOutput + "\n\n"
        "Follow-up request:\n" + Trim(prompt);

    std::string threadId = parent->threadId.empty() ? parent->id : parent->threadId;
    return StartTask(parent->extension, parent->repoPath, context, parent->filePath,
                     parent->selectedText, parent->id, threadId, Trim(prompt));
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
    return true;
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
                              task.status == "cancelled";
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

void AgentTaskManager::RunTaskWorker(std::shared_ptr<TaskState> task) {
    auto updateAndEmit = [&](const std::string& eventName, const std::function<void()>& fn) {
        json snap;
        {
            std::lock_guard<std::mutex> lock(mutex_);
            fn();
            task->updatedAt = IsoNow();
            task->durationMs = static_cast<long long>(GetTickCount64()) - task->startedTick;
            snap = TaskToJsonLocked(*task);
        }
        EmitEvent(eventName, snap);
    };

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
    if (!proc.Start(resolved, task->extension.acpArgs, task->repoPath, startErr)) {
        updateAndEmit("failed", [&]() {
            task->status = "failed";
            task->error = startErr;
        });
        return;
    }

    auto waitResponse = [&](int reqId, std::string& errOut, json& resultOut,
                            int timeoutSec = 25) -> bool {
        auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(timeoutSec);
        while (!task->cancelRequested.load() && std::chrono::steady_clock::now() < deadline) {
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
        errOut = task->cancelRequested.load()
                     ? UiText("任务已取消。", "Task cancelled.")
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
                {"terminal", true}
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
        updateAndEmit(task->cancelRequested.load() ? "cancelled" : "failed", [&]() {
            task->status = task->cancelRequested.load() ? "cancelled" : "failed";
            task->error = stepErr;
        });
        return;
    }

    int nextRequestId = 2;
    std::string methodId = PickAuthMethodId(initRes.value("authMethods", json::array()));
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
            updateAndEmit(task->cancelRequested.load() ? "cancelled" : "failed", [&]() {
                task->status = task->cancelRequested.load() ? "cancelled" : "failed";
                task->error = stepErr + loginHint;
            });
            return;
        }
    } else if (initRes.contains("authMethods") && initRes["authMethods"].is_array() &&
               !initRes["authMethods"].empty()) {
        std::string loginHint = task->extension.loginCommand.empty()
                                    ? ""
                                    : ("\n" + UiText("请先执行：", "Run: ") + task->extension.loginCommand);
        updateAndEmit("failed", [&]() {
            task->status = "failed";
            task->error = UiText("该 ACP 需要交互式终端登录后才能调度。",
                                 "This ACP requires interactive terminal login before dispatch.") +
                          loginHint;
        });
        return;
    }

    // 2. session/new
    std::string cwd = task->repoPath.empty() ? fs::current_path().string() : task->repoPath;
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
    json sessRes;
    if (!waitResponse(sessionReqId, stepErr, sessRes, 45)) {
        std::string loginHint = task->extension.loginCommand.empty()
                                    ? ""
                                    : ("\n" + UiText("可尝试在扩展页点击“终端登录”执行：", "Try logging in via: ") +
                                       task->extension.loginCommand);
        updateAndEmit(task->cancelRequested.load() ? "cancelled" : "failed", [&]() {
            task->status = task->cancelRequested.load() ? "cancelled" : "failed";
            task->error = stepErr + loginHint;
        });
        return;
    }
    std::string sessionId = sessRes.value("sessionId", "");
    if (sessionId.empty()) {
        updateAndEmit("failed", [&]() {
            task->status = "failed";
            task->error = UiText("ACP 未返回有效 sessionId。", "ACP returned empty sessionId.");
        });
        return;
    }

    // Apply selected model / mode / reasoning effort before the first prompt.
    for (const auto& [configId, configValue] : task->extension.configValues) {
        if (configId.empty() || configValue.empty()) continue;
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

    int promptReqId = nextRequestId++;
    json promptReq{
        {"jsonrpc", "2.0"},
        {"id", promptReqId},
        {"method", "session/prompt"},
        {"params", {
            {"sessionId", sessionId},
            {"prompt", json::array({json{{"type", "text"}, {"text", fullPrompt}}})}
        }}
    };
    if (!proc.WriteJsonLine(promptReq)) {
        updateAndEmit("failed", [&]() {
            task->status = "failed";
            task->error = UiText("发送指令到 ACP 失败。", "Failed to send prompt to ACP.");
        });
        return;
    }

    fs::path repoRootPath = PathFromUtf8(cwd);

    // 4. Stream loop until the prompt request completes or cancellation
    while (!task->cancelRequested.load()) {
        std::string line;
        bool eof = false;
        if (!proc.NextLine(line, eof, 180)) {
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
            if (msg.contains("error")) {
                updateAndEmit("failed", [&]() {
                    task->status = "failed";
                    task->error = msg["error"].value("message", "ACP prompt failed");
                });
            } else {
                json res = msg.value("result", json::object());
                std::string stopReason = res.value("stopReason", "end_turn");
                updateAndEmit("completed", [&]() {
                    task->status = (stopReason == "cancelled") ? "cancelled" : "completed";
                    task->stopReason = stopReason;
                });
            }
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
                    updateAndEmit("chunk", [&]() {
                        task->outputText += chunk;
                    });
                }
            } else if (kind == "agent_thought_chunk") {
                std::string chunk = ExtractTextContent(upd.value("content", json()));
                if (!chunk.empty()) {
                    updateAndEmit("thought", [&]() {
                        task->thoughtText += chunk;
                    });
                }
            } else if (kind == "tool_call" || kind == "tool_call_update") {
                std::string title = upd.value("title", upd.value("kind", "tool"));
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
                        task->steps.push_back(json{
                            {"toolCallId", callId},
                            {"title", title},
                            {"status", st.empty() ? "running" : st},
                        });
                    }
                });
            } else if (kind == "usage_update") {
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
                json options = params.value("options", json::array());
                std::string firstAllowId;
                for (const auto& opt : options) {
                    std::string okind = opt.value("kind", "");
                    if (okind == "allow_once" || okind == "allow_always" || okind == "allow") {
                        firstAllowId = opt.value("optionId", "");
                        if (!firstAllowId.empty()) break;
                    }
                }
                if (firstAllowId.empty() && !options.empty() && options[0].is_object()) {
                    firstAllowId = options[0].value("optionId", "");
                }

                if (task->extension.permissionMode == "auto" && !firstAllowId.empty()) {
                    proc.WriteJsonLine(json{
                        {"jsonrpc", "2.0"},
                        {"id", rpcId},
                        {"result", {{"outcome", {{"outcome", "selected"}, {"optionId", firstAllowId}}}}}
                    });
                } else {
                    std::string permTitle = params.value("title", "");
                    if (permTitle.empty() && params.contains("toolCall") && params["toolCall"].is_object()) {
                        permTitle = params["toolCall"].value("title", params["toolCall"].value("name", "Permission required"));
                    }
                    {
                        std::lock_guard<std::mutex> plock(task->permMutex);
                        task->permissionAnswered = false;
                        task->permissionOutcome = "cancelled";
                        task->permissionOptionId.clear();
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
                        return task->permissionAnswered || task->cancelRequested.load();
                    });
                    std::string chosenOutcome = task->cancelRequested.load() ? "cancelled" : task->permissionOutcome;
                    std::string chosenOption = task->permissionOptionId;
                    plock.unlock();

                    updateAndEmit("running", [&]() {
                        task->status = task->cancelRequested.load() ? "cancelled" : "running";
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

    if (task->cancelRequested.load()) {
        updateAndEmit("cancelled", [&]() {
            task->status = "cancelled";
            task->pendingPermission = nullptr;
            if (task->error.empty()) task->error = UiText("任务已手动取消。", "Task cancelled by user.");
        });
    }
}

}  // namespace gs
