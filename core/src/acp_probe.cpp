#include "acp_internal.hpp"
#include "agent_catalog.hpp"

namespace gs {

json DetectAgentExtension(const AgentExtension& ext) {
    const std::vector<std::string> candidates = CandidateCommandsForExtension(ext);
    const std::string desktopHint = DesktopHintForExtension(ext.id);

    std::string firstResolvedPath;
    std::string firstError;
    bool sawBrokenVersion = false;
    bool sawCandidate = false;

    for (const auto& candidate : candidates) {
        ResolvedExe resolved = ResolveCommandTarget(candidate);
        if (resolved.path.empty()) continue;
        sawCandidate = true;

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
            std::vector<std::wstring> psArgs{L"-NoProfile", L"-ExecutionPolicy", L"Bypass",
                                              L"-File", resolved.path};
            psArgs.insert(psArgs.end(), vArgs.begin(), vArgs.end());
            ver = RunProcess(L"powershell.exe", psArgs, L"", 5000);
        } else {
            ver = RunProcess(resolved.path, vArgs, L"", 5000);
        }

        const bool ok = ver.launched && ver.exitCode == 0;
        const std::string firstLine = FirstNonEmptyLine(ver.output);
        if (ok) {
            if (VersionSuggestsOtherCatalogAgent(ext.id, firstLine)) {
                if (firstResolvedPath.empty()) {
                    firstResolvedPath = WideToUtf8(resolved.path);
                    firstError = UiText("检测到的命令看起来属于其他 Agent：" + firstLine,
                                         "Detected command looks like another agent: " + firstLine);
                }
                continue;
            }
            return json{
                {"id", ext.id},
                {"alias", ext.alias},
                {"installed", true},
                {"brokenShim", false},
                {"resolvedPath", WideToUtf8(resolved.path)},
                {"version", firstLine},
                {"error", ""},
                {"matchedCommand", candidate},
                {"desktopHint", desktopHint},
            };
        }
        sawBrokenVersion = true;
        if (firstResolvedPath.empty()) {
            firstResolvedPath = WideToUtf8(resolved.path);
            firstError = firstLine;
        }
    }

    return json{
        {"id", ext.id},
        {"alias", ext.alias},
        {"installed", false},
        {"brokenShim", sawBrokenVersion},
        {"resolvedPath", firstResolvedPath},
        {"version", ""},
        {"error", sawCandidate ? firstError : ""},
        {"matchedCommand", ""},
        {"desktopHint", desktopHint},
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
                   const std::string& requestedAuthMethod, bool authOnly, int timeoutSec) {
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

    const int effectiveTimeoutSec = std::max(1, timeoutSec);
    auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(effectiveTimeoutSec);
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
                    const int authTimeout = authOnly ? 180 : effectiveTimeoutSec;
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
                auto sessDeadline =
                    std::chrono::steady_clock::now() + std::chrono::seconds(effectiveTimeoutSec);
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
                             ? UiText("ACP 握手超时（" + std::to_string(effectiveTimeoutSec) +
                                          " 秒内未收到 initialize 响应）。",
                                      "ACP handshake timed out waiting for initialize response (" +
                                          std::to_string(effectiveTimeoutSec) + "s).")
                             : Join(nonJsonLogs, "\n");
    return json{{"ok", false}, {"resolvedPath", WideToUtf8(resolved.path)}, {"error", detail}};
}

json AutoConfigureAgentExtension(const AgentExtension& ext, const std::string& cwd) {
    json attempts = json::array();
    const std::vector<std::string> candidates = CandidateCommandsForExtension(ext);
    for (const auto& candidate : candidates) {
        ResolvedExe resolved = ResolveCommandTarget(candidate);
        if (resolved.path.empty()) continue;
        AgentExtension probeExt = ext;
        probeExt.command = candidate;
        json result = ProbeAgentAcp(probeExt, cwd, false, "", false, 12);
        const bool ok = result.value("ok", false);
        const bool authenticated = result.value("authenticated", false);
        const std::string authError = result.value("authError", "");
        const std::string error = result.value("error", "");
        attempts.push_back(json{
            {"command", candidate},
            {"resolvedPath", WideToUtf8(resolved.path)},
            {"ok", ok},
            {"authenticated", authenticated},
            {"authError", authError},
            {"error", error},
            {"agentInfo", result.value("agentInfo", json::object())},
        });
        if (ok && authenticated) {
            return json{
                {"ok", true},
                {"command", candidate},
                {"resolvedPath", WideToUtf8(resolved.path)},
                {"probe", result},
                {"attempts", attempts},
            };
        }
    }
    return json{
        {"ok", false},
        {"command", ""},
        {"resolvedPath", ""},
        {"attempts", attempts},
    };
}

}  // namespace gs
