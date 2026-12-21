#include <winsock2.h>
#include <ws2tcpip.h>

#include "rpc_engine.hpp"
#include "agent_index.hpp"
#include "mcp_bridge.hpp"
#include "mcp_server.hpp"
#include "version.hpp"
#include "httplib.h"

#include <shlobj.h>
#include <shellapi.h>

#include <atomic>
#include <chrono>
#include <iostream>
#include <mutex>
#include <sstream>
#include <stdexcept>
#include <thread>

namespace gs {

namespace {

void WriteResponse(const json& response) {
    std::cout << JsonDump(response) << "\n";
    std::cout.flush();
}

// Browser app mode (C++ HTTP server + Chrome/Edge --app window)
// ------------------------------------------------------------

long long NowMs() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               std::chrono::steady_clock::now().time_since_epoch())
        .count();
}

json ParseBody(const httplib::Request& req) {
    if (req.body.empty()) return json::object();
    return json::parse(req.body);
}

int HexNibble(char ch) {
    if (ch >= '0' && ch <= '9') return ch - '0';
    if (ch >= 'a' && ch <= 'f') return ch - 'a' + 10;
    if (ch >= 'A' && ch <= 'F') return ch - 'A' + 10;
    return -1;
}

std::string PercentDecodeUtf8(const std::string& value) {
    std::string out;
    out.reserve(value.size());
    for (size_t i = 0; i < value.size(); ++i) {
        if (value[i] == '%' && i + 2 < value.size()) {
            int hi = HexNibble(value[i + 1]);
            int lo = HexNibble(value[i + 2]);
            if (hi >= 0 && lo >= 0) {
                out.push_back(static_cast<char>((hi << 4) | lo));
                i += 2;
                continue;
            }
        }
        out.push_back(value[i] == '+' ? ' ' : value[i]);
    }
    return out;
}

void JsonReply(httplib::Response& res, const json& value, int status = 200) {
    res.status = status;
    res.set_content(JsonDump(value), "application/json; charset=utf-8");
}

json TerminalInfoJson(const TerminalInfo& info) {
    return json{
        {"id", info.id},
        {"shell", info.shell},
        {"cwd", info.cwd},
        {"cols", info.cols},
        {"rows", info.rows},
        {"running", info.running},
        {"busy", info.busy},
        {"passthrough", info.passthrough},
        {"foregroundProcess", info.foregroundProcess},
    };
}

std::string MimeType(const fs::path& path) {
    std::string ext = ToLower(PathToUtf8(path.extension()));
    if (ext == ".html" || ext == ".htm") return "text/html; charset=utf-8";
    if (ext == ".js" || ext == ".mjs") return "application/javascript; charset=utf-8";
    if (ext == ".css") return "text/css; charset=utf-8";
    if (ext == ".json") return "application/json; charset=utf-8";
    if (ext == ".svg") return "image/svg+xml";
    if (ext == ".png") return "image/png";
    if (ext == ".jpg" || ext == ".jpeg") return "image/jpeg";
    if (ext == ".webp") return "image/webp";
    if (ext == ".avif") return "image/avif";
    if (ext == ".bmp") return "image/bmp";
    if (ext == ".gif") return "image/gif";
    if (ext == ".mp4" || ext == ".m4v") return "video/mp4";
    if (ext == ".webm") return "video/webm";
    if (ext == ".ogv" || ext == ".ogg") return "video/ogg";
    if (ext == ".ico") return "image/x-icon";
    if (ext == ".woff") return "font/woff";
    if (ext == ".woff2") return "font/woff2";
    if (ext == ".ttf") return "font/ttf";
    if (ext == ".map") return "application/json";
    return "application/octet-stream";
}

std::string InjectTokenMeta(std::string html, const std::string& authToken) {
    std::string meta = "<meta name=\"gitcore-token\" content=\"" + authToken + "\">";
    std::string lower = ToLower(html);
    size_t pos = lower.find("</head>");
    if (pos != std::string::npos) {
        html.insert(pos, meta);
        return html;
    }
    pos = lower.find("<body");
    if (pos != std::string::npos) {
        html.insert(pos, meta);
        return html;
    }
    return meta + html;
}

void ServeStaticFile(const fs::path& root, const httplib::Request& req, httplib::Response& res,
                     const std::string& authToken) {
    std::string path = req.path;
    if (path.empty() || path == "/") path = "/index.html";
    if (path.find("..") != std::string::npos || path.find('\\') != std::string::npos ||
        path.find('\0') != std::string::npos) {
        res.status = 403;
        res.set_content("Forbidden", "text/plain; charset=utf-8");
        return;
    }

    struct CachedStaticAsset {
        std::string body;
        std::string mime;
    };
    static std::mutex staticCacheMutex;
    static std::unordered_map<std::string, std::string> canonicalRootCache;
    static std::unordered_map<std::string, CachedStaticAsset> assetCache;

    std::string rawRootKey = PathToUtf8(root);
    std::string rootStr;
    {
        std::lock_guard<std::mutex> lock(staticCacheMutex);
        auto it = canonicalRootCache.find(rawRootKey);
        if (it != canonicalRootCache.end()) rootStr = it->second;
    }
    std::error_code ec;
    if (rootStr.empty()) {
        fs::path canonicalRoot = fs::weakly_canonical(root, ec);
        rootStr = ToLower(PathToUtf8(canonicalRoot));
        if (!rootStr.empty() && rootStr.back() != '\\' && rootStr.back() != '/') rootStr.push_back('\\');
        std::lock_guard<std::mutex> lock(staticCacheMutex);
        canonicalRootCache[rawRootKey] = rootStr;
    }

    const bool isImmutableAsset = StartsWith(path, "/assets/");
    if (isImmutableAsset) {
        std::lock_guard<std::mutex> lock(staticCacheMutex);
        auto cachedIt = assetCache.find(rawRootKey + "|" + path);
        if (cachedIt != assetCache.end()) {
            res.set_content(cachedIt->second.body, cachedIt->second.mime);
            res.set_header("Cache-Control", "public, max-age=31536000, immutable");
            res.set_header("X-Content-Type-Options", "nosniff");
            res.set_header("X-Frame-Options", "DENY");
            return;
        }
    }

    fs::path file = root / PathFromUtf8(path.substr(1));
    if (!fs::exists(file, ec) || !fs::is_regular_file(file, ec)) {
        if (path.find('.') == std::string::npos) {
            file = root / L"index.html";
        } else {
            res.status = 404;
            res.set_content("Not Found", "text/plain; charset=utf-8");
            return;
        }
    }

    fs::path canonicalFile = fs::weakly_canonical(file, ec);
    std::string fileStr = ToLower(PathToUtf8(canonicalFile));
    if (fileStr.rfind(rootStr, 0) != 0) {
        res.status = 403;
        res.set_content("Forbidden", "text/plain; charset=utf-8");
        return;
    }

    std::ifstream stream(file, std::ios::binary);
    if (!stream) {
        res.status = 404;
        res.set_content("Not Found", "text/plain; charset=utf-8");
        return;
    }
    std::ostringstream buffer;
    buffer << stream.rdbuf();
    std::string body = buffer.str();
    std::string mime = MimeType(file);
    std::string ext = ToLower(PathToUtf8(file.extension()));
    const bool isHtml = (ext == ".html" || ext == ".htm");
    if (isHtml) {
        body = InjectTokenMeta(std::move(body), authToken);
    } else if (isImmutableAsset && body.size() <= 8 * 1024 * 1024) {
        std::lock_guard<std::mutex> lock(staticCacheMutex);
        assetCache[rawRootKey + "|" + path] = CachedStaticAsset{body, mime};
    }
    res.set_content(body, mime);
    res.set_header("Cache-Control", isImmutableAsset ? "public, max-age=31536000, immutable" : "no-store");
    res.set_header("X-Content-Type-Options", "nosniff");
    res.set_header("X-Frame-Options", "DENY");
}


bool ConstantTimeEquals(const std::string& a, const std::string& b) {
    if (a.size() != b.size()) return false;
    unsigned char diff = 0;
    for (size_t i = 0; i < a.size(); ++i) {
        diff |= static_cast<unsigned char>(a[i]) ^ static_cast<unsigned char>(b[i]);
    }
    return diff == 0;
}

bool IsAllowedHost(const std::string& hostHeader, int port) {
    std::string host = ToLower(Trim(hostHeader));
    if (host.empty()) return false;
    std::string p = std::to_string(port);
    return host == ("127.0.0.1:" + p) || host == ("localhost:" + p) || host == ("[::1]:" + p);
}

bool IsAllowedOrigin(const std::string& originHeader, int port) {
    std::string origin = ToLower(Trim(originHeader));
    if (origin.empty()) return true;
    std::string p = std::to_string(port);
    return origin == ("http://127.0.0.1:" + p) || origin == ("http://localhost:" + p) ||
           origin == ("http://[::1]:" + p);
}

bool IsJsonContentType(const std::string& contentType) {
    size_t semi = contentType.find(';');
    std::string media = ToLower(Trim(semi == std::string::npos ? contentType : contentType.substr(0, semi)));
    return media == "application/json";
}

bool AuthorizeRequest(const httplib::Request& req, httplib::Response& res, int port,
                      const std::string& authToken, bool requireToken, bool requireJson,
                      bool allowQueryToken = false) {
    if (!IsAllowedHost(req.get_header_value("Host"), port)) {
        JsonReply(res, json{{"ok", false}, {"error", "Forbidden host."}}, 403);
        return false;
    }
    if (!IsAllowedOrigin(req.get_header_value("Origin"), port)) {
        JsonReply(res, json{{"ok", false}, {"error", "Forbidden origin."}}, 403);
        return false;
    }
    if (ToLower(Trim(req.get_header_value("Sec-Fetch-Site"))) == "cross-site") {
        JsonReply(res, json{{"ok", false}, {"error", "Forbidden cross-site request."}}, 403);
        return false;
    }
    if (requireJson && !IsJsonContentType(req.get_header_value("Content-Type"))) {
        JsonReply(res, json{{"ok", false}, {"error", "Content-Type must be application/json."}}, 415);
        return false;
    }
    if (requireToken) {
        std::string token = req.get_header_value("X-GitCore-Token");
        if (token.empty() && allowQueryToken && req.has_param("token")) {
            token = req.get_param_value("token");
        }
        if (!ConstantTimeEquals(token, authToken)) {
            JsonReply(res, json{{"ok", false}, {"error", "Unauthorized."}}, 401);
            return false;
        }
    }
    return true;
}


std::string FindBrowser() {
    std::string forced = GetEnvUtf8("GIT_SWITCHER_BROWSER");
    if (!forced.empty() && fs::exists(PathFromUtf8(forced))) return forced;

    std::vector<std::string> candidates;
    auto add = [&](const std::string& base, const std::string& suffix) {
        if (!base.empty()) candidates.push_back(base + "\\" + suffix);
    };
    add(GetEnvUtf8("PROGRAMFILES"), "Google\\Chrome\\Application\\chrome.exe");
    add(GetEnvUtf8("PROGRAMFILES(X86)"), "Google\\Chrome\\Application\\chrome.exe");
    add(GetEnvUtf8("LOCALAPPDATA"), "Google\\Chrome\\Application\\chrome.exe");
    add(GetEnvUtf8("PROGRAMFILES"), "Microsoft\\Edge\\Application\\msedge.exe");
    add(GetEnvUtf8("PROGRAMFILES(X86)"), "Microsoft\\Edge\\Application\\msedge.exe");

    for (const auto& candidate : candidates) {
        if (fs::exists(PathFromUtf8(candidate))) return candidate;
    }

    auto where = RunProcess(L"where.exe", {L"chrome.exe"}, L"", 10000);
    if (where.launched && where.exitCode == 0) {
        auto lines = SplitLines(where.output);
        if (!lines.empty()) return lines.front();
    }
    return {};
}

bool LaunchBrowser(int port, DWORD& processId, HANDLE& processHandle) {
    std::string browser = FindBrowser();
    std::string url = "http://127.0.0.1:" + std::to_string(port) + "/";
    if (browser.empty()) {
        Log("browser not found, opening default browser");
        ShellOpen(url);
        return false;
    }

    fs::path profile = PathFromUtf8(g_dataDir) / L"browser-profile";
    EnsureDirectory(profile);

    std::vector<std::wstring> args{
        L"--app=" + Utf8ToWide(url),
        L"--user-data-dir=" + profile.wstring(),
        L"--window-size=1460,940",
        L"--window-position=80,40",
        L"--no-first-run",
        L"--no-default-browser-check",
        L"--disable-background-mode",
        L"--disable-component-update",
        L"--disable-sync",
        L"--disable-extensions",
        L"--disable-default-apps",
        L"--disable-features=Translate,MediaRouter",
        L"--metrics-recording-only",
        L"--no-service-autorun",
        L"--hide-crash-restore-bubble",
    };

    std::wstring parameters;
    for (size_t i = 0; i < args.size(); ++i) {
        if (i) parameters.push_back(L' ');
        parameters += QuoteArg(args[i]);
    }

    std::wstring browserWide = Utf8ToWide(browser);
    SHELLEXECUTEINFOW execute{};
    execute.cbSize = sizeof(execute);
    execute.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_FLAG_NO_UI;
    execute.lpVerb = L"open";
    execute.lpFile = browserWide.c_str();
    execute.lpParameters = parameters.c_str();
    execute.nShow = SW_SHOWNORMAL;
    if (!ShellExecuteExW(&execute)) {
        DWORD error = GetLastError();
        Log("browser launch failed, error=" + std::to_string(error));
        ShellOpen(url);
        return false;
    }

    processHandle = execute.hProcess;
    processId = processHandle ? GetProcessId(processHandle) : 0;
    Log("browser launched: " + browser + " pid=" + std::to_string(processId));
    return true;
}

BOOL CALLBACK CloseAppWindowProc(HWND hwnd, LPARAM) {
    if (!IsWindowVisible(hwnd)) return TRUE;
    wchar_t title[512] = {};
    GetWindowTextW(hwnd, title, 512);
    std::wstring text(title);
    if (text.find(L"Git管理器") != std::wstring::npos ||
        text.find(L"Git Manager") != std::wstring::npos ||
        text.find(L"Git 账户切换器") != std::wstring::npos ||
        text.find(L"Git Account Switcher") != std::wstring::npos) {
        DWORD pid = 0;
        GetWindowThreadProcessId(hwnd, &pid);
        wchar_t processPath[MAX_PATH] = {};
        HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        if (process) {
            DWORD size = MAX_PATH;
            QueryFullProcessImageNameW(process, 0, processPath, &size);
            CloseHandle(process);
            std::wstring executable(processPath);
            std::wstring lower = executable;
            std::transform(lower.begin(), lower.end(), lower.begin(), ::towlower);
            if (lower.find(L"chrome.exe") != std::wstring::npos ||
                lower.find(L"msedge.exe") != std::wstring::npos) {
                PostMessageW(hwnd, WM_CLOSE, 0, 0);
            }
        }
    }
    return TRUE;
}

BOOL CALLBACK TerminateAppWindowProc(HWND hwnd, LPARAM) {
    if (!IsWindowVisible(hwnd)) return TRUE;
    wchar_t title[512] = {};
    GetWindowTextW(hwnd, title, 512);
    std::wstring text(title);
    if (text.find(L"Git管理器") == std::wstring::npos &&
        text.find(L"Git Manager") == std::wstring::npos &&
        text.find(L"Git 账户切换器") == std::wstring::npos &&
        text.find(L"Git Account Switcher") == std::wstring::npos) {
        return TRUE;
    }

    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    HANDLE process = OpenProcess(PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process) return TRUE;
    wchar_t processPath[MAX_PATH] = {};
    DWORD size = MAX_PATH;
    if (QueryFullProcessImageNameW(process, 0, processPath, &size)) {
        std::wstring lower(processPath);
        std::transform(lower.begin(), lower.end(), lower.begin(), ::towlower);
        if (lower.find(L"chrome.exe") != std::wstring::npos ||
            lower.find(L"msedge.exe") != std::wstring::npos) {
            TerminateProcess(process, 0);
        }
    }
    CloseHandle(process);
    return TRUE;
}

void CloseAppWindows() {
    EnumWindows(CloseAppWindowProc, 0);
    std::this_thread::sleep_for(std::chrono::milliseconds(500));
    EnumWindows(TerminateAppWindowProc, 0);
    std::this_thread::sleep_for(std::chrono::milliseconds(200));
}

int RunWebMode(const std::string& webRoot, int preferredPort, bool openBrowser) {
    fs::path root = PathFromUtf8(webRoot);
    if (!fs::exists(root)) {
        Log("web root not found: " + webRoot);
        return 2;
    }



    std::wstring mutexName = L"Local\\GitAccountSwitcherV2";
    std::string instance = GetEnvUtf8("GIT_SWITCHER_V2_INSTANCE");
    if (!instance.empty()) mutexName += L"_" + Utf8ToWide(instance);
    HANDLE mutex = CreateMutexW(nullptr, TRUE, mutexName.c_str());
    bool alreadyRunning = mutex && GetLastError() == ERROR_ALREADY_EXISTS;
    fs::path runtimePath = PathFromUtf8(g_dataDir) / L"runtime.json";

    if (alreadyRunning) {
        int port = 0;
        try {
            json runtime = json::parse(ReadFileUtf8(runtimePath));
            port = runtime.value("port", 0);
        } catch (...) {
        }
        Log("existing instance detected, runtime port=" + std::to_string(port));
        if (port > 0) {
            DWORD pid = 0;
            HANDLE handle = nullptr;
            LaunchBrowser(port, pid, handle);
            if (handle) CloseHandle(handle);
        } else {
            HWND native = FindWindowW(L"GitManagerNativeD2DWindow", L"Git管理器");
            if (native) {
                ShowWindow(native, SW_RESTORE);
                SetForegroundWindow(native);
            }
        }
        CloseHandle(mutex);
        return 0;
    }

    httplib::Server server;
    server.set_read_timeout(60, 0);
    server.set_write_timeout(60, 0);
    // Background video and terminal media drops share this ceiling.
    server.set_payload_max_length(100 * 1024 * 1024);
    server.set_keep_alive_max_count(100);

    auto lastHeartbeat = std::make_shared<std::atomic<long long>>(0);
    auto stopRequested = std::make_shared<std::atomic<bool>>(false);
    const std::string authToken = RandomHexToken(16);
    std::string launchToken = GetEnvUtf8("GIT_SWITCHER_V2_LAUNCH_TOKEN");
    if (launchToken.empty()) launchToken = RandomHexToken(16);
    int port = 0;

    server.Post("/rpc", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        json id = nullptr;
        try {
            json request = ParseBody(req);
            if (!request.is_object()) {
                throw std::runtime_error(UiText("请求必须是 JSON 对象。", "Request must be a JSON object."));
            }
            if (request.contains("id")) id = request["id"];
            std::string method = request.value("method", "");
            if (method.empty()) throw std::runtime_error(UiText("缺少 method。", "Missing method."));
            json params = request.value("params", json::object());
            json result = Dispatch(method, params);
            JsonReply(res, json{{"id", id}, {"ok", true}, {"result", result}});
        } catch (const RpcError& error) {
            JsonReply(res, json{{"id", id}, {"ok", false},
                                {"error", json{{"code", error.Code()}, {"message", error.what()}}}});
        } catch (const std::exception& error) {
            JsonReply(res, json{{"id", id}, {"ok", false},
                                {"error", json{{"code", "error"}, {"message", error.what()}}}});
        }
    });

    server.Post("/dialog/folder", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        JsonReply(res, json{{"path", PickPath(true)}});
    });
    server.Post("/dialog/file", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        bool imageOnly = false;
        try {
            json body = ParseBody(req);
            imageOnly = body.value("imageOnly", false);
        } catch (...) {
        }
        JsonReply(res, json{{"path", PickPath(false, imageOnly)}});
    });
    server.Post("/dialog/files", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        bool imageOnly = false;
        try {
            json body = ParseBody(req);
            imageOnly = body.value("imageOnly", false);
        } catch (...) {
        }
        JsonReply(res, json{{"paths", PickPaths(imageOnly)}});
    });
    server.Post("/app/attachment", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, false)) return;
        try {
            std::string ext = req.get_header_value("X-File-Ext");
            std::string name = PercentDecodeUtf8(req.get_header_value("X-File-Name"));
            std::string saved = SaveAttachmentFile(g_dataDir, req.body, ext, name);
            fs::path savedPath = PathFromUtf8(saved);
            try {
                AgentIndex::Instance().IndexSourceAsset(saved, "attachment",
                                                        PathToUtf8(savedPath.filename()), "", "user", "");
            } catch (...) {
                // Source indexing is best-effort; attachment upload already succeeded.
            }
            JsonReply(res, json{
                {"ok", true},
                {"path", saved},
                {"name", PathToUtf8(savedPath.filename())},
            });
        } catch (const std::exception& error) {
            JsonReply(res, json{{"ok", false}, {"error", error.what()}}, 400);
        }
    });
    server.Post("/app/background", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, false)) return;
        try {
            if (req.body.empty()) throw std::runtime_error(UiText("背景内容为空。", "Background payload is empty."));
            std::string ext = ToLower(Trim(req.get_header_value("X-Image-Ext")));
            if (ext.empty()) ext = ".png";
            if (ext.front() != '.') ext = "." + ext;
            if (!IsAllowedBackgroundExt(ext)) {
                throw std::runtime_error(UiText("不支持的背景格式。", "Unsupported background format."));
            }
            if (req.body.size() > BackgroundFileLimit(ext)) {
                throw std::runtime_error(
                    IsVideoBackgroundExt(ext)
                        ? UiText("背景视频大小不能超过 100 MB。", "Background video size cannot exceed 100 MB.")
                        : UiText("背景图片大小不能超过 25 MB。", "Background image size cannot exceed 25 MB."));
            }
            fs::path dir = PathFromUtf8(g_dataDir) / L"appearance";
            EnsureDirectory(dir);
            std::string fileName = MakeBackgroundFileName(ext);
            fs::path dst = dir / PathFromUtf8(fileName);
            std::ofstream out(dst, std::ios::binary | std::ios::trunc);
            if (!out) throw std::runtime_error(UiText("写入背景文件失败。", "Failed to write background file."));
            out.write(req.body.data(), static_cast<std::streamsize>(req.body.size()));
            out.close();
            if (!out) throw std::runtime_error(UiText("写入背景文件失败。", "Failed to write background file."));
            std::lock_guard<std::mutex> lock(g_configMutex);
            g_config.settings.appearance.backgroundImage = fileName;
            SaveConfigLockedOrThrow();
            PruneUnusedBackgroundFiles(fileName);
            JsonReply(res, json{{"ok", true}, {"config", g_config.ToJson()}, {"fileName", fileName}});
        } catch (const std::exception& error) {
            JsonReply(res, json{{"ok", false}, {"error", error.what()}}, 400);
        }
    });
    server.Post("/app/terminal-background", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, false)) return;
        try {
            if (req.body.empty()) {
                throw std::runtime_error(UiText("终端底图内容为空。", "Terminal background image content is empty."));
            }
            std::string ext = ToLower(Trim(req.get_header_value("X-Image-Ext")));
            if (ext.empty()) ext = ".png";
            if (ext.front() != '.') ext = "." + ext;
            if (!IsAllowedImageExt(ext)) {
                throw std::runtime_error(UiText(
                    "终端底图仅支持 PNG、JPG、WebP、AVIF、GIF、BMP 或 SVG。",
                    "Terminal background only supports PNG, JPG, WebP, AVIF, GIF, BMP, or SVG."));
            }
            if (req.body.size() > BackgroundFileLimit(ext)) {
                throw std::runtime_error(UiText(
                    "终端底图大小不能超过 25 MB。",
                    "Terminal background size cannot exceed 25 MB."));
            }
            fs::path dir = PathFromUtf8(g_dataDir) / L"appearance";
            EnsureDirectory(dir);
            std::string fileName = MakeBackgroundFileName(ext);
            fs::path dst = dir / PathFromUtf8(fileName);
            std::ofstream out(dst, std::ios::binary | std::ios::trunc);
            if (!out) {
                throw std::runtime_error(UiText("写入终端底图文件失败。", "Failed to write terminal background file."));
            }
            out.write(req.body.data(), static_cast<std::streamsize>(req.body.size()));
            out.close();
            if (!out) {
                throw std::runtime_error(UiText("写入终端底图文件失败。", "Failed to write terminal background file."));
            }
            std::lock_guard<std::mutex> lock(g_configMutex);
            g_config.settings.terminalAppearance.backgroundImage = fileName;
            SaveConfigLockedOrThrow();
            PruneUnusedBackgroundFiles(fileName);
            JsonReply(res, json{{"ok", true}, {"config", g_config.ToJson()}, {"fileName", fileName}});
        } catch (const std::exception& error) {
            JsonReply(res, json{{"ok", false}, {"error", error.what()}}, 400);
        }
    });
    server.Post("/app/openPath", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        try {
            json body = ParseBody(req);
            bool ok = ShellOpenLocalPathSafe(body.value("target", ""));
            JsonReply(res, json{{"ok", ok}}, ok ? 200 : 400);
        } catch (const std::exception& error) {
            JsonReply(res, json{{"ok", false}, {"error", error.what()}}, 400);
        }
    });
    server.Post("/app/openExternal", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        try {
            json body = ParseBody(req);
            bool ok = ShellOpenExternalHttpUrl(body.value("url", ""));
            JsonReply(res, json{{"ok", ok}}, ok ? 200 : 400);
        } catch (const std::exception& error) {
            JsonReply(res, json{{"ok", false}, {"error", error.what()}}, 400);
        }
    });
    server.Post("/app/showInFolder", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        try {
            json body = ParseBody(req);
            bool ok = ShowInFolderSafe(body.value("target", ""));
            JsonReply(res, json{{"ok", ok}}, ok ? 200 : 400);
        } catch (const std::exception& error) {
            JsonReply(res, json{{"ok", false}, {"error", error.what()}}, 400);
        }
    });
    server.Post("/app/openTerminal", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        try {
            json body = ParseBody(req);
            JsonReply(res, json{{"ok", OpenTerminalSafe(body.value("target", g_dataDir))}});
        } catch (const std::exception& error) {
            JsonReply(res, json{{"ok", false}, {"error", error.what()}}, 400);
        }
    });
    server.Post("/app/openEditor", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        try {
            json body = ParseBody(req);
            std::string target = body.value("target", "");
            std::string editor = body.value("editor", "code");
            JsonReply(res, json{{"ok", OpenEditorSafe(target, editor)}});
        } catch (const std::exception& error) {
            JsonReply(res, json{{"ok", false}, {"error", error.what()}}, 400);
        }
    });
    server.Post("/app/heartbeat", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        lastHeartbeat->store(NowMs());
        JsonReply(res, json{{"ok", true}});
    });
    server.Post("/app/quit", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        g_shuttingDown.store(true);
        stopRequested->store(true);
        RepoWatcherManager::Instance().Shutdown();
        JsonReply(res, json{{"ok", true}});
        std::thread([]() {
            std::this_thread::sleep_for(std::chrono::milliseconds(400));
            TerminalManager::Instance().CloseAll();
            CloseAppWindows();
            std::this_thread::sleep_for(std::chrono::milliseconds(400));
            ExitProcess(0);
        }).detach();
    });

    server.Post("/terminal/start", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        try {
            json body = ParseBody(req);
            TerminalLaunchOptions options;
            options.cwd = body.value("cwd", g_dataDir);
            options.shell = body.value("shell", "auto");
            options.cols = body.value("cols", 120);
            options.rows = body.value("rows", 32);
            std::string error;
            auto session = TerminalManager::Instance().Start(options, error);
            if (!session) {
                JsonReply(res, json{{"ok", false}, {"error", error}}, 400);
                return;
            }
            JsonReply(res, json{{"ok", true}, {"terminal", TerminalInfoJson(session->Info())}});
        } catch (const std::exception& error) {
            JsonReply(res, json{{"ok", false}, {"error", error.what()}}, 400);
        }
    });
    server.Post("/terminal/input", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        try {
            json body = ParseBody(req);
            std::string id = body.value("id", "");
            std::string data = body.value("data", "");
            auto session = TerminalManager::Instance().Find(id);
            if (!session) {
                JsonReply(res, json{{"ok", false}, {"error", UiText("终端不存在。", "Terminal not found.")}}, 404);
                return;
            }
            if (!session->Write(data)) {
                JsonReply(res, json{{"ok", false}, {"error", UiText("终端已退出。", "Terminal has exited.")}}, 409);
                return;
            }
            JsonReply(res, json{{"ok", true}});
        } catch (const std::exception& error) {
            JsonReply(res, json{{"ok", false}, {"error", error.what()}}, 400);
        }
    });
    server.Post("/terminal/resize", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        try {
            json body = ParseBody(req);
            std::string id = body.value("id", "");
            int cols = body.value("cols", 0);
            int rows = body.value("rows", 0);
            auto session = TerminalManager::Instance().Find(id);
            if (!session) {
                JsonReply(res, json{{"ok", false}, {"error", UiText("终端不存在。", "Terminal not found.")}}, 404);
                return;
            }
            if (!session->Resize(cols, rows)) {
                JsonReply(res, json{{"ok", false}, {"error", UiText("调整终端尺寸失败。", "Failed to resize terminal.")}}, 409);
                return;
            }
            JsonReply(res, json{{"ok", true}});
        } catch (const std::exception& error) {
            JsonReply(res, json{{"ok", false}, {"error", error.what()}}, 400);
        }
    });
    server.Post("/terminal/close", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        try {
            json body = ParseBody(req);
            std::string id = body.value("id", "");
            TerminalManager::Instance().Close(id);
            JsonReply(res, json{{"ok", true}});
        } catch (const std::exception& error) {
            JsonReply(res, json{{"ok", false}, {"error", error.what()}}, 400);
        }
    });
    server.Get("/terminal/list", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, false)) return;
        json terminals = json::array();
        for (const auto& terminal : TerminalManager::Instance().List()) {
            terminals.push_back(TerminalInfoJson(terminal));
        }
        JsonReply(res, json{{"ok", true}, {"terminals", terminals}});
    });
    server.Post("/terminal/read", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, true)) return;
        try {
            json body = ParseBody(req);
            std::string id = body.value("id", "");
            int timeoutMs = body.value("timeoutMs", 25000);
            if (timeoutMs < 100) timeoutMs = 100;
            if (timeoutMs > 30000) timeoutMs = 30000;
            auto session = TerminalManager::Instance().Find(id);
            if (!session) {
                JsonReply(res, json{{"ok", false}, {"error", UiText("终端不存在。", "Terminal not found.")}}, 404);
                return;
            }
            std::string data;
            bool open = session->Read(data, timeoutMs);
            std::vector<unsigned char> bytes(data.begin(), data.end());
            JsonReply(res, json{
                {"ok", true},
                {"data", Base64Encode(bytes)},
                {"closed", !open},
            });
        } catch (const std::exception& error) {
            JsonReply(res, json{{"ok", false}, {"error", error.what()}}, 400);
        }
    });
    server.Get("/terminal/stream", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, false)) return;
        std::string id = Trim(req.get_param_value("id"));
        auto session = TerminalManager::Instance().Find(id);
        if (!session) {
            JsonReply(res, json{{"ok", false}, {"error", UiText("终端不存在。", "Terminal not found.")}}, 404);
            return;
        }
        if (!session->TryAttach()) {
            JsonReply(res, json{{"ok", false}, {"error", UiText("终端已经有活动的输出连接。", "Terminal already has an active output stream.")}}, 409);
            return;
        }
        res.set_header("Cache-Control", "no-store");
        res.set_header("X-Content-Type-Options", "nosniff");
        res.set_chunked_content_provider(
            "application/octet-stream",
            [session](size_t, httplib::DataSink& sink) {
                if (!sink.is_writable()) return false;
                std::string chunk;
                if (!session->Read(chunk, 100)) return false;
                if (chunk.empty()) return true;
                return sink.write(chunk.data(), chunk.size());
            },
            [session](bool) { session->Detach(); });
    });

    server.Get("/repo/events", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, true, false, true)) return;
        if (g_shuttingDown.load() || RepoWatcherManager::Instance().IsShuttingDown()) {
            JsonReply(res, json{{"ok", false}, {"error", "Server is shutting down."}}, 503);
            return;
        }
        std::string repoPath = Trim(req.get_param_value("path"));
        try {
            EnsureRepo(repoPath);
        } catch (const std::exception& error) {
            JsonReply(res, json{{"ok", false}, {"error", error.what()}}, 400);
            return;
        }

        std::string watchError;
        auto watcher = RepoWatcherManager::Instance().Acquire(repoPath, watchError);
        if (!watcher) {
            JsonReply(res,
                      json{{"ok", false},
                           {"error", watchError.empty() ? "Failed to watch repository." : watchError}},
                      500);
            return;
        }

        struct SseStreamState {
            std::shared_ptr<RepoWatcher> watcher;
            std::string repoPath;
            uint64_t lastSeq = 0;
            bool sentReady = false;
            std::chrono::steady_clock::time_point lastKeepalive = std::chrono::steady_clock::now();
        };
        auto state = std::make_shared<SseStreamState>();
        state->watcher = std::move(watcher);
        state->repoPath = repoPath;
        state->lastSeq = state->watcher->CurrentSeq();

        res.set_header("Cache-Control", "no-store");
        res.set_header("X-Content-Type-Options", "nosniff");
        res.set_header("X-Accel-Buffering", "no");

        res.set_chunked_content_provider(
            "text/event-stream; charset=utf-8",
            [state](size_t, httplib::DataSink& sink) {
                if (g_shuttingDown.load() || state->watcher->IsStopped() || !sink.is_writable()) {
                    return false;
                }
                if (!state->sentReady) {
                    state->sentReady = true;
                    state->lastKeepalive = std::chrono::steady_clock::now();
                    json readyPayload{
                        {"ok", true},
                        {"path", state->repoPath},
                        {"seq", state->lastSeq},
                    };
                    std::string frame =
                        "id: " + std::to_string(state->lastSeq) + "\n"
                        "event: ready\n"
                        "data: " + JsonDump(readyPayload) + "\n\n";
                    return sink.write(frame.data(), frame.size());
                }

                RepoChangeEvent event;
                if (state->watcher->WaitForEvent(state->lastSeq, event, 250)) {
                    if (g_shuttingDown.load() || state->watcher->IsStopped() || !sink.is_writable()) {
                        return false;
                    }
                    state->lastSeq = event.seq;
                    state->lastKeepalive = std::chrono::steady_clock::now();
                    json payload{
                        {"path", state->repoPath},
                        {"kind", event.kind},
                        {"headChanged", event.headChanged},
                        {"seq", event.seq},
                    };
                    std::string frame =
                        "id: " + std::to_string(event.seq) + "\n"
                        "event: repo-changed\n"
                        "data: " + JsonDump(payload) + "\n\n";
                    return sink.write(frame.data(), frame.size());
                }

                if (g_shuttingDown.load() || state->watcher->IsStopped() || !sink.is_writable()) {
                    return false;
                }

                auto now = std::chrono::steady_clock::now();
                if (now - state->lastKeepalive >= std::chrono::seconds(15)) {
                    state->lastKeepalive = now;
                    static const char kKeepalive[] = ": keepalive\n\n";
                    return sink.write(kKeepalive, sizeof(kKeepalive) - 1);
                }
                return true;
            },
            [state](bool) {
                RepoWatcherManager::Instance().Release(state->watcher);
            });
    });

    server.Get("/api/version", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, false, false)) return;
        JsonReply(res, json{{"version", GITMANAGER_VERSION},
                            {"pid", static_cast<long long>(GetCurrentProcessId())},
                            {"launchToken", launchToken}});
    });
    server.Get("/api/background", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, false, false)) return;
        std::string file = Trim(req.get_param_value("file"));
        if (file.empty() || file.find("..") != std::string::npos ||
            file.find('/') != std::string::npos || file.find('\\') != std::string::npos ||
            file.find('\0') != std::string::npos) {
            res.status = 400;
            res.set_content("Invalid file", "text/plain; charset=utf-8");
            return;
        }
        fs::path target = PathFromUtf8(g_dataDir) / L"appearance" / PathFromUtf8(file);
        std::error_code ec;
        if (!fs::exists(target, ec) || !fs::is_regular_file(target, ec)) {
            res.status = 404;
            res.set_content("Not Found", "text/plain; charset=utf-8");
            return;
        }
        std::string ext = ToLower(PathToUtf8(target.extension()));
        if (!IsAllowedBackgroundExt(ext)) {
            res.status = 403;
            res.set_content("Forbidden", "text/plain; charset=utf-8");
            return;
        }
        std::error_code sizeEc;
        size_t fileSize = static_cast<size_t>(fs::file_size(target, sizeEc));
        if (sizeEc) {
            res.status = 404;
            res.set_content("Not Found", "text/plain; charset=utf-8");
            return;
        }
        const std::string mime = MimeType(target);
        res.set_header("Cache-Control", "no-store");
        res.set_header("Accept-Ranges", "bytes");

        if (fileSize == 0) {
            res.set_content("", mime);
            return;
        }

        auto provider = [target](size_t offset, size_t length,
                                 httplib::DataSink& sink) {
            std::ifstream stream(target, std::ios::binary);
            if (!stream) return false;
            stream.seekg(static_cast<std::streamoff>(offset));
            if (!stream) return false;
            const size_t kChunk = 64 * 1024;
            std::string buffer(kChunk, '\0');
            size_t remaining = length;
            while (remaining > 0) {
                size_t want = remaining < kChunk ? remaining : kChunk;
                stream.read(buffer.data(), static_cast<std::streamsize>(want));
                std::streamsize got = stream.gcount();
                if (got <= 0) return false;
                if (!sink.write(buffer.data(), static_cast<size_t>(got))) return false;
                remaining -= static_cast<size_t>(got);
            }
            return true;
        };

        // httplib applies the Range header itself and calls the provider with the
        // requested offsets, so return the full logical content here.
        res.set_content_provider(fileSize, mime, provider);
    });
    server.Get("/.*", [&](const httplib::Request& req, httplib::Response& res) {
        if (!AuthorizeRequest(req, res, port, authToken, false, false)) return;
        ServeStaticFile(root, req, res, authToken);
    });

    for (int candidate = preferredPort; candidate < preferredPort + 30; ++candidate) {
        if (server.bind_to_port("127.0.0.1", candidate)) {
            port = candidate;
            break;
        }
    }
    if (port == 0) {
        Log("no free port for web app");
        if (mutex) CloseHandle(mutex);
        return 3;
    }

    try {
        WriteFileUtf8(runtimePath, json{{"port", port},
                                        {"pid", GetCurrentProcessId()},
                                        {"launchToken", launchToken}}
                                       .dump());
    } catch (...) {
    }

    std::thread serverThread([&]() { server.listen_after_bind(); });
    server.wait_until_ready();

    DWORD chromePid = 0;
    HANDLE chromeProcess = nullptr;
    if (openBrowser) {
        LaunchBrowser(port, chromePid, chromeProcess);
    }
    Log("web app listening on http://127.0.0.1:" + std::to_string(port));

    std::thread monitor([&]() {
        while (!stopRequested->load()) {
            std::this_thread::sleep_for(std::chrono::seconds(5));
            long long last = lastHeartbeat->load();
            if (last > 0 && NowMs() - last > 90000) {
                g_shuttingDown.store(true);
                RepoWatcherManager::Instance().Shutdown();
                TerminalManager::Instance().CloseAll();
                CloseAppWindows();
                ExitProcess(0);
            }
        }
    });

    serverThread.join();
    g_shuttingDown.store(true);
    stopRequested->store(true);
    RepoWatcherManager::Instance().Shutdown();
    if (monitor.joinable()) monitor.join();

    if (chromeProcess) {
        TerminateProcess(chromeProcess, 0);
        WaitForSingleObject(chromeProcess, 3000);
        CloseHandle(chromeProcess);
    }
    TerminalManager::Instance().CloseAll();
    CloseAppWindows();
    std::error_code ec;
    try {
        // Only remove the handshake file if it still belongs to this process.
        // An older core shutting down during an upgrade must not delete the
        // newer core's runtime.json.
        json runtime = json::parse(ReadFileUtf8(runtimePath));
        if (runtime.value("pid", 0) == static_cast<int>(GetCurrentProcessId())) {
            fs::remove(runtimePath, ec);
        }
    } catch (...) {
        fs::remove(runtimePath, ec);
    }
    if (mutex) {
        ReleaseMutex(mutex);
        CloseHandle(mutex);
    }
    Log("web app stopped");
    return 0;
}

}  // namespace

}  // namespace gs

int main(int argc, char** argv) {
    using namespace gs;

    bool serve = false;
    bool openBrowser = false;
    bool selfTest = false;
    bool mcpBridge = false;
    bool mcpServer = false;
    McpPolicyOptions mcpPolicy;
    int webPort = 17893;
    std::string webRoot;
    std::string mcpPipe;
    std::string mcpToken;
    std::string mcpCoordinator;
    std::string mcpRepo;

    std::vector<std::string> args;
    int wargc = 0;
    if (LPWSTR* wargv = CommandLineToArgvW(GetCommandLineW(), &wargc)) {
        args.reserve(static_cast<size_t>(wargc));
        for (int i = 0; i < wargc; ++i) {
            args.push_back(WideToUtf8(wargv[i]));
        }
        LocalFree(wargv);
    } else {
        args.reserve(static_cast<size_t>(argc));
        for (int i = 0; i < argc; ++i) {
            args.emplace_back(argv[i]);
        }
    }

    for (size_t i = 1; i < args.size(); ++i) {
        const std::string& arg = args[i];
        if (arg == "--config" && i + 1 < args.size()) {
            g_configPath = args[++i];
        } else if (arg == "--serve") {
            serve = true;
        } else if (arg == "--open") {
            openBrowser = true;
        } else if (arg == "--no-open") {
            openBrowser = false;
        } else if (arg == "--selftest") {
            selfTest = true;
        } else if (arg == "--mcp-bridge") {
            mcpBridge = true;
        } else if (arg == "--mcp-server") {
            mcpServer = true;
        } else if (arg == "--mcp-read-only" || arg == "--mcp-ro") {
            mcpPolicy.readOnly = true;
        } else if (arg == "--mcp-no-redact") {
            mcpPolicy.redact = false;
        } else if (arg == "--mcp-allow-repo" && i + 1 < args.size()) {
            const std::string allowPath = Trim(args[++i]);
            if (!allowPath.empty()) mcpPolicy.allowedRepos.push_back(allowPath);
        } else if (arg == "--mcp-allow-repos" && i + 1 < args.size()) {
            std::istringstream stream(args[++i]);
            std::string item;
            while (std::getline(stream, item, ';')) {
                item = Trim(item);
                if (!item.empty()) mcpPolicy.allowedRepos.push_back(item);
            }
        } else if (arg == "--pipe" && i + 1 < args.size()) {
            mcpPipe = args[++i];
        } else if (arg == "--token" && i + 1 < args.size()) {
            mcpToken = args[++i];
        } else if (arg == "--coordinator" && i + 1 < args.size()) {
            mcpCoordinator = args[++i];
        } else if (arg == "--repo" && i + 1 < args.size()) {
            mcpRepo = args[++i];
        } else if (arg == "--web-root" && i + 1 < args.size()) {
            webRoot = args[++i];
        } else if (arg == "--port" && i + 1 < args.size()) {
            try {
                webPort = std::stoi(args[++i]);
            } catch (...) {
            }
        } else if (arg == "--version") {
            std::cout << GITMANAGER_VERSION << "\n";
            return 0;
        }
    }

    if (mcpServer) {
        const std::string envRepos = GetEnvUtf8("GITMGR_MCP_ALLOW_REPOS");
        if (!envRepos.empty()) {
            std::istringstream stream(envRepos);
            std::string item;
            while (std::getline(stream, item, ';')) {
                item = Trim(item);
                if (!item.empty()) mcpPolicy.allowedRepos.push_back(item);
            }
        }
        const std::string envReadOnly = ToLower(Trim(GetEnvUtf8("GITMGR_MCP_READ_ONLY")));
        if (envReadOnly == "1" || envReadOnly == "true" || envReadOnly == "yes" || envReadOnly == "on") {
            mcpPolicy.readOnly = true;
        }
        const std::string envRedact = ToLower(Trim(GetEnvUtf8("GITMGR_MCP_REDACT")));
        if (envRedact == "0" || envRedact == "false" || envRedact == "no" || envRedact == "off") {
            mcpPolicy.redact = false;
        }
    }

    if (mcpBridge) {
        return RunMcpBridgeClient(mcpPipe, mcpToken, mcpCoordinator, mcpRepo);
    }

    InitBackendState({}, mcpServer ? "mcp" : "desktop");

    if (mcpServer) return RunMcpServer(mcpRepo, mcpPolicy);

    if (selfTest) return SelfTest();

    if (serve) {
        if (webRoot.empty()) {
            wchar_t modulePath[MAX_PATH] = {};
            DWORD length = GetModuleFileNameW(nullptr, modulePath, MAX_PATH);
            fs::path exeDir = length > 0 ? fs::path(modulePath).parent_path() : fs::current_path();
            std::vector<fs::path> candidates{
                exeDir / L"web",
                exeDir / L".." / L"web",
                exeDir / L".." / L".." / L"app" / L"out" / L"renderer",
                fs::current_path() / L"app" / L"out" / L"renderer",
            };
            for (const auto& candidate : candidates) {
                if (fs::exists(candidate / L"index.html")) {
                    webRoot = PathToUtf8(candidate);
                    break;
                }
            }
            if (webRoot.empty()) webRoot = PathToUtf8(candidates.front());
        }
        return RunWebMode(webRoot, webPort, openBrowser);
    }

    std::ios::sync_with_stdio(false);
    std::string line;
    while (std::getline(std::cin, line)) {
        if (Trim(line).empty()) continue;
        json id = nullptr;
        try {
            json request = json::parse(line);
            if (!request.is_object()) {
                throw std::runtime_error(UiText("请求必须是 JSON 对象。", "Request must be a JSON object."));
            }
            if (request.contains("id")) id = request["id"];
            std::string method = request.value("method", "");
            if (method.empty()) throw std::runtime_error(UiText("缺少 method。", "Missing method."));
            json params = request.value("params", json::object());
            json result = Dispatch(method, params);
            WriteResponse(json{{"id", id}, {"ok", true}, {"result", result}});
        } catch (const RpcError& error) {
            WriteResponse(json{
                {"id", id},
                {"ok", false},
                {"error", json{{"code", error.Code()}, {"message", error.what()}}},
            });
        } catch (const std::exception& error) {
            WriteResponse(json{
                {"id", id},
                {"ok", false},
                {"error", json{{"code", "error"}, {"message", error.what()}}},
            });
        }
    }
    return 0;
}
