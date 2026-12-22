#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif

#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <shellapi.h>

#include <algorithm>
#include <cctype>
#include <cstdio>
#include <cstdlib>
#include <cwchar>
#include <cwctype>
#include <filesystem>
#include <string>
#include <vector>

namespace fs = std::filesystem;

namespace {

constexpr wchar_t kAppTitle[] = L"Git\u7ba1\u7406\u5668";
constexpr char kExpectedAppId[] = "git-account-switcher-v2";

struct LauncherLayout {
    fs::path nativeExe;
    fs::path core;
    fs::path web;
    fs::path data;
    fs::path workDir;
    fs::path versionFile;
    std::string mode;
};

fs::path ExecutableDir() {
    wchar_t buf[MAX_PATH] = {};
    DWORD len = GetModuleFileNameW(nullptr, buf, MAX_PATH);
    if (len == 0) return fs::current_path();
    return fs::path(buf).parent_path();
}

bool Exists(const fs::path& p) {
    std::error_code ec;
    return fs::exists(p, ec);
}

std::wstring GetEnvWide(const wchar_t* name) {
    DWORD needed = GetEnvironmentVariableW(name, nullptr, 0);
    if (needed == 0) return {};
    std::wstring value(needed, L'\0');
    DWORD len = GetEnvironmentVariableW(name, value.data(), needed);
    if (len == 0) return {};
    value.resize(len);
    return value;
}

bool ShouldShowUi() {
    std::wstring val = GetEnvWide(L"GIT_SWITCHER_LAUNCHER_NO_UI");
    return val.empty() || val == L"0";
}

void ShowErrorBox(const wchar_t* message) {
    if (!ShouldShowUi()) return;
    MessageBoxW(nullptr, message, kAppTitle, MB_OK | MB_ICONERROR);
}

std::string WideToUtf8(const std::wstring& value) {
    if (value.empty()) return {};
    int size = WideCharToMultiByte(CP_UTF8, 0, value.data(), static_cast<int>(value.size()),
                                   nullptr, 0, nullptr, nullptr);
    if (size <= 0) return {};
    std::string out(static_cast<size_t>(size), '\0');
    WideCharToMultiByte(CP_UTF8, 0, value.data(), static_cast<int>(value.size()),
                        out.data(), size, nullptr, nullptr);
    return out;
}

std::wstring ToLowerWide(std::wstring value) {
    std::transform(value.begin(), value.end(), value.begin(),
                   [](wchar_t ch) { return static_cast<wchar_t>(std::towlower(ch)); });
    return value;
}

std::string TrimAscii(const std::string& value) {
    size_t start = 0;
    while (start < value.size() &&
           (value[start] == ' ' || value[start] == '\t' ||
            value[start] == '\r' || value[start] == '\n')) {
        ++start;
    }
    size_t end = value.size();
    while (end > start &&
           (value[end - 1] == ' ' || value[end - 1] == '\t' ||
            value[end - 1] == '\r' || value[end - 1] == '\n')) {
        --end;
    }
    return value.substr(start, end - start);
}

std::string ReadFileText(const fs::path& path) {
    HANDLE file = CreateFileW(path.c_str(), GENERIC_READ,
                              FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                              nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) return {};
    DWORD size = GetFileSize(file, nullptr);
    if (size == INVALID_FILE_SIZE || size == 0) {
        CloseHandle(file);
        return {};
    }
    std::string data(size, '\0');
    DWORD read = 0;
    BOOL ok = ReadFile(file, data.data(), size, &read, nullptr);
    CloseHandle(file);
    if (!ok) return {};
    data.resize(read);
    return data;
}

void LogNative(const fs::path& dataDir, const std::string& message) {
    try {
        fs::path logDir = dataDir / L"logs";
        std::error_code ec;
        fs::create_directories(logDir, ec);
        fs::path path = logDir / L"launcher-native.log";
        HANDLE file = CreateFileW(path.c_str(), FILE_APPEND_DATA, FILE_SHARE_READ,
                                  nullptr, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (file == INVALID_HANDLE_VALUE) return;
        SYSTEMTIME st{};
        GetLocalTime(&st);
        char prefix[64];
        std::snprintf(prefix, sizeof(prefix), "%04d-%02d-%02d %02d:%02d:%02d  ",
                      st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute, st.wSecond);
        std::string line = std::string(prefix) + message + "\r\n";
        DWORD written = 0;
        WriteFile(file, line.data(), static_cast<DWORD>(line.size()), &written, nullptr);
        CloseHandle(file);
    } catch (...) {
    }
}

size_t JsonFindValueStart(const std::string& text, const std::string& key) {
    bool inString = false;
    bool escape = false;
    for (size_t i = 0; i < text.size(); ++i) {
        char ch = text[i];
        if (inString) {
            if (escape) {
                escape = false;
            } else if (ch == '\\') {
                escape = true;
            } else if (ch == '"') {
                inString = false;
            }
            continue;
        }
        if (ch == '"') {
            size_t j = i + 1;
            std::string candidate;
            bool keyEscape = false;
            while (j < text.size()) {
                char kch = text[j];
                if (keyEscape) {
                    candidate.push_back(kch);
                    keyEscape = false;
                } else if (kch == '\\') {
                    keyEscape = true;
                } else if (kch == '"') {
                    break;
                } else {
                    candidate.push_back(kch);
                }
                ++j;
            }
            if (j < text.size() && candidate == key) {
                size_t k = j + 1;
                while (k < text.size() &&
                       (text[k] == ' ' || text[k] == '\t' ||
                        text[k] == '\r' || text[k] == '\n')) {
                    ++k;
                }
                if (k < text.size() && text[k] == ':') {
                    ++k;
                    while (k < text.size() &&
                           (text[k] == ' ' || text[k] == '\t' ||
                            text[k] == '\r' || text[k] == '\n')) {
                        ++k;
                    }
                    return k;
                }
            }
            i = j;
        }
    }
    return std::string::npos;
}

int JsonInt(const std::string& text, const std::string& key) {
    size_t pos = JsonFindValueStart(text, key);
    if (pos == std::string::npos) return 0;
    long long value = 0;
    bool digits = false;
    while (pos < text.size() && text[pos] >= '0' && text[pos] <= '9') {
        value = value * 10 + (text[pos] - '0');
        ++pos;
        digits = true;
    }
    return digits ? static_cast<int>(value) : 0;
}

std::string JsonString(const std::string& text, const std::string& key) {
    size_t pos = JsonFindValueStart(text, key);
    if (pos == std::string::npos || pos >= text.size() || text[pos] != '"') return {};
    ++pos;
    std::string out;
    bool escape = false;
    while (pos < text.size()) {
        char ch = text[pos];
        if (escape) {
            out.push_back(ch);
            escape = false;
        } else if (ch == '\\') {
            escape = true;
        } else if (ch == '"') {
            return out;
        } else {
            out.push_back(ch);
        }
        ++pos;
    }
    return {};
}

bool ResolveLayout(const fs::path& dir, LauncherLayout& out) {
    if (Exists(dir / L"GitNative.exe")) {
        out.nativeExe = dir / L"GitNative.exe";
        out.core = Exists(dir / L"gitcore.exe") ? (dir / L"gitcore.exe") : fs::path{};
        out.web = Exists(dir / L"web" / L"index.html") ? (dir / L"web") : fs::path{};
        out.data = dir / L"data";
        out.workDir = dir;
        out.versionFile = dir / L"VERSION";
        out.mode = "native-local";
    } else if (Exists(dir / L"core" / L"build" / L"GitNative.exe")) {
        out.nativeExe = dir / L"core" / L"build" / L"GitNative.exe";
        out.core = dir / L"core" / L"build" / L"gitcore.exe";
        out.web = dir / L"app" / L"out" / L"renderer";
        out.data = dir / L"core" / L"build" / L"data";
        out.workDir = dir;
        out.versionFile = dir / L"VERSION";
        out.mode = "native-repo-dev";
    } else if (Exists(dir / L"dist" / L"GitNative.exe")) {
        out.nativeExe = dir / L"dist" / L"GitNative.exe";
        out.core = dir / L"dist" / L"gitcore.exe";
        out.web = dir / L"dist" / L"web";
        out.data = dir / L"dist" / L"data";
        out.workDir = dir;
        out.versionFile = Exists(dir / L"dist" / L"VERSION") ? (dir / L"dist" / L"VERSION")
                                                            : (dir / L"VERSION");
        out.mode = "native-repo-dist";
    } else if (Exists(dir / L"gitcore.exe") && Exists(dir / L"web" / L"index.html")) {
        out.core = dir / L"gitcore.exe";
        out.web = dir / L"web";
        out.data = dir / L"data";
        out.workDir = dir;
        out.versionFile = dir / L"VERSION";
        out.mode = "dist-local";
    } else if (Exists(dir / L"core" / L"build" / L"gitcore.exe") &&
               Exists(dir / L"app" / L"out" / L"renderer" / L"index.html")) {
        out.core = dir / L"core" / L"build" / L"gitcore.exe";
        out.web = dir / L"app" / L"out" / L"renderer";
        out.data = dir / L"core" / L"build" / L"data";
        out.workDir = dir;
        out.versionFile = dir / L"VERSION";
        out.mode = "repo-dev";
    } else if (Exists(dir / L"dist" / L"gitcore.exe") &&
               Exists(dir / L"dist" / L"web" / L"index.html")) {
        out.core = dir / L"dist" / L"gitcore.exe";
        out.web = dir / L"dist" / L"web";
        out.data = dir / L"dist" / L"data";
        out.workDir = dir;
        out.versionFile = Exists(dir / L"dist" / L"VERSION") ? (dir / L"dist" / L"VERSION")
                                                            : (dir / L"VERSION");
        out.mode = "repo-dist";
    } else if (Exists(dir / L"gitcore.exe") &&
               Exists(dir / L".." / L".." / L"app" / L"out" / L"renderer" / L"index.html")) {
        std::error_code ec;
        fs::path webRoot = fs::weakly_canonical(dir / L".." / L".." / L"app" / L"out" / L"renderer", ec);
        if (ec || webRoot.empty()) {
            webRoot = dir / L".." / L".." / L"app" / L"out" / L"renderer";
        }
        out.core = dir / L"gitcore.exe";
        out.web = webRoot;
        out.data = dir / L"data";
        out.workDir = dir;
        out.versionFile = dir / L".." / L".." / L"VERSION";
        out.mode = "core-build";
    } else {
        return false;
    }

    std::wstring envData = GetEnvWide(L"GIT_SWITCHER_V2_DATA");
    if (!envData.empty()) {
        out.data = fs::path(envData);
    }
    return true;
}

std::string ReadExpectedVersion(const LauncherLayout& layout, const fs::path& exeDir) {
    if (!layout.versionFile.empty() && Exists(layout.versionFile)) {
        std::string v = TrimAscii(ReadFileText(layout.versionFile));
        if (!v.empty()) return v;
    }
    for (const auto& fallback : {exeDir / L"VERSION", exeDir / L".." / L".." / L"VERSION"}) {
        if (Exists(fallback)) {
            std::string v = TrimAscii(ReadFileText(fallback));
            if (!v.empty()) return v;
        }
    }
    return {};
}

bool ConnectLoopbackWithTimeout(SOCKET sock, int port, int timeoutMs) {
    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(static_cast<u_short>(port));
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);

    u_long nonBlocking = 1;
    ioctlsocket(sock, FIONBIO, &nonBlocking);

    int rc = connect(sock, reinterpret_cast<sockaddr*>(&addr), sizeof(addr));
    bool connected = false;
    if (rc == 0) {
        connected = true;
    } else if (WSAGetLastError() == WSAEWOULDBLOCK) {
        fd_set writeSet{};
        fd_set errSet{};
        FD_ZERO(&writeSet);
        FD_ZERO(&errSet);
        FD_SET(sock, &writeSet);
        FD_SET(sock, &errSet);
        timeval tv{};
        tv.tv_sec = timeoutMs / 1000;
        tv.tv_usec = (timeoutMs % 1000) * 1000;
        if (select(0, nullptr, &writeSet, &errSet, &tv) > 0 && FD_ISSET(sock, &writeSet)) {
            int sockErr = 0;
            int len = sizeof(sockErr);
            if (getsockopt(sock, SOL_SOCKET, SO_ERROR, reinterpret_cast<char*>(&sockErr), &len) == 0 &&
                sockErr == 0) {
                connected = true;
            }
        }
    }

    nonBlocking = 0;
    ioctlsocket(sock, FIONBIO, &nonBlocking);
    return connected;
}

bool ProbeAppServer(int port, const std::string& expectedVersion, std::string* outVersion = nullptr) {
    if (port <= 0 || port > 65535) return false;

    SOCKET sock = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (sock == INVALID_SOCKET) return false;

    if (!ConnectLoopbackWithTimeout(sock, port, 150)) {
        closesocket(sock);
        return false;
    }

    DWORD ioTimeoutMs = 500;
    setsockopt(sock, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char*>(&ioTimeoutMs),
               sizeof(ioTimeoutMs));
    setsockopt(sock, SOL_SOCKET, SO_SNDTIMEO, reinterpret_cast<const char*>(&ioTimeoutMs),
               sizeof(ioTimeoutMs));

    std::string request = "GET /api/version HTTP/1.1\r\nHost: 127.0.0.1:" +
                          std::to_string(port) + "\r\nConnection: close\r\n\r\n";
    size_t totalSent = 0;
    while (totalSent < request.size()) {
        int sent = send(sock, request.data() + totalSent,
                        static_cast<int>(request.size() - totalSent), 0);
        if (sent <= 0) {
            closesocket(sock);
            return false;
        }
        totalSent += static_cast<size_t>(sent);
    }

    std::string response;
    char buffer[2048];
    while (response.size() < 16384) {
        int got = recv(sock, buffer, sizeof(buffer), 0);
        if (got <= 0) break;
        response.append(buffer, static_cast<size_t>(got));
    }
    closesocket(sock);

    size_t headerEnd = response.find("\r\n\r\n");
    if (headerEnd == std::string::npos) return false;
    std::string statusLine = response.substr(0, response.find("\r\n"));
    if (statusLine.find(" 200") == std::string::npos) return false;

    std::string body = response.substr(headerEnd + 4);
    std::string version = JsonString(body, "version");
    if (version.empty()) return false;

    std::string app = JsonString(body, "app");
    if (!app.empty() && app != kExpectedAppId) return false;

    if (!expectedVersion.empty() && version != expectedVersion) return false;

    if (outVersion) *outVersion = version;
    return true;
}

void StopStaleCore(int pid, const fs::path& expectedCore, const fs::path& dataDir) {
    if (pid <= 0) return;
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE,
                                 FALSE, static_cast<DWORD>(pid));
    if (!process) return;
    wchar_t path[MAX_PATH] = {};
    DWORD size = MAX_PATH;
    if (QueryFullProcessImageNameW(process, 0, path, &size)) {
        if (_wcsicmp(path, expectedCore.c_str()) == 0) {
            LogNative(dataDir, "stopping stale or outdated core pid=" + std::to_string(pid));
            TerminateProcess(process, 0);
            WaitForSingleObject(process, 2000);
        }
    }
    CloseHandle(process);
}

HANDLE StartCore(const fs::path& workDir, const fs::path& core, const fs::path& web,
                 const fs::path& logDir) {
    std::error_code ec;
    fs::create_directories(logDir, ec);

    SECURITY_ATTRIBUTES sa{};
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = TRUE;
    HANDLE stdoutFile = CreateFileW((logDir / L"server.out.log").c_str(), GENERIC_WRITE,
                                    FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, CREATE_ALWAYS,
                                    FILE_ATTRIBUTE_NORMAL, nullptr);
    HANDLE stderrFile = CreateFileW((logDir / L"server.err.log").c_str(), GENERIC_WRITE,
                                    FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, CREATE_ALWAYS,
                                    FILE_ATTRIBUTE_NORMAL, nullptr);

    STARTUPINFOW si{};
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESHOWWINDOW;
    si.wShowWindow = SW_HIDE;
    bool redirect = stdoutFile != INVALID_HANDLE_VALUE && stderrFile != INVALID_HANDLE_VALUE;
    if (redirect) {
        si.dwFlags |= STARTF_USESTDHANDLES;
        si.hStdOutput = stdoutFile;
        si.hStdError = stderrFile;
    }

    std::wstring command = L"\"" + core.wstring() + L"\" --serve --no-open --web-root \"" +
                           web.wstring() + L"\"";
    PROCESS_INFORMATION pi{};
    BOOL created = CreateProcessW(nullptr, command.data(), nullptr, nullptr, redirect,
                                  CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
                                  nullptr, workDir.c_str(), &si, &pi);
    if (stdoutFile != INVALID_HANDLE_VALUE) CloseHandle(stdoutFile);
    if (stderrFile != INVALID_HANDLE_VALUE) CloseHandle(stderrFile);
    if (!created) return nullptr;
    CloseHandle(pi.hThread);
    return pi.hProcess;
}

int WaitForServer(HANDLE coreProcess, const fs::path& runtimePath,
                  const std::string& expectedVersion, const fs::path& dataDir, int timeoutMs) {
    ULONGLONG deadline = GetTickCount64() + static_cast<ULONGLONG>(timeoutMs);
    while (GetTickCount64() < deadline) {
        if (coreProcess && WaitForSingleObject(coreProcess, 0) == WAIT_OBJECT_0) {
            DWORD exitCode = 0;
            GetExitCodeProcess(coreProcess, &exitCode);
            LogNative(dataDir, "core exited early code=" + std::to_string(exitCode));
            return 0;
        }
        std::string text = ReadFileText(runtimePath);
        int port = JsonInt(text, "port");
        if (port > 0 && ProbeAppServer(port, expectedVersion)) return port;
        Sleep(20);
    }
    return 0;
}

struct WindowSearch {
    HWND exactMatch = nullptr;
    HWND fallbackMatch = nullptr;
};

bool IsAppHostProcess(HWND hwnd) {
    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    if (pid == 0) return false;
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process) return false;
    wchar_t path[MAX_PATH] = {};
    DWORD size = MAX_PATH;
    bool matched = false;
    if (QueryFullProcessImageNameW(process, 0, path, &size)) {
        std::wstring lower = ToLowerWide(fs::path(path).filename().wstring());
        matched = (lower == L"msedge.exe" || lower == L"chrome.exe" ||
                   lower == L"gitmanager-tauri.exe");
    }
    CloseHandle(process);
    return matched;
}

BOOL CALLBACK FindAppWindowProc(HWND hwnd, LPARAM lparam) {
    if (!IsWindowVisible(hwnd)) return TRUE;
    wchar_t title[512] = {};
    int len = GetWindowTextW(hwnd, title, 512);
    if (len <= 0) return TRUE;
    std::wstring text(title, static_cast<size_t>(len));

    bool exact = (text == kAppTitle || text == L"Git Manager");
    bool prefixed = (text.rfind(std::wstring(kAppTitle) + L" -", 0) == 0 ||
                     text.rfind(L"Git Manager -", 0) == 0);
    if (!exact && !prefixed) return TRUE;
    if (!IsAppHostProcess(hwnd)) return TRUE;

    auto* search = reinterpret_cast<WindowSearch*>(lparam);
    if (exact && !search->exactMatch) {
        search->exactMatch = hwnd;
        return FALSE;
    }
    if (!search->fallbackMatch) {
        search->fallbackMatch = hwnd;
    }
    return TRUE;
}

HWND FindExistingAppWindow() {
    WindowSearch search;
    EnumWindows(FindAppWindowProc, reinterpret_cast<LPARAM>(&search));
    return search.exactMatch ? search.exactMatch : search.fallbackMatch;
}

bool FocusExistingApp() {
    HWND window = FindExistingAppWindow();
    if (!window) return false;
    if (IsIconic(window)) ShowWindow(window, SW_RESTORE);
    ShowWindow(window, SW_SHOW);
    SetForegroundWindow(window);
    BringWindowToTop(window);
    return true;
}

std::wstring ReadRegistryAppPath(HKEY root, const wchar_t* exeName) {
    std::wstring subKey = std::wstring(L"SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\") + exeName;
    HKEY key = nullptr;
    if (RegOpenKeyExW(root, subKey.c_str(), 0, KEY_READ, &key) != ERROR_SUCCESS) {
        return {};
    }
    wchar_t buffer[1024] = {};
    DWORD type = 0;
    DWORD bytes = sizeof(buffer);
    LONG rc = RegQueryValueExW(key, nullptr, nullptr, &type, reinterpret_cast<BYTE*>(buffer), &bytes);
    RegCloseKey(key);
    if (rc != ERROR_SUCCESS || (type != REG_SZ && type != REG_EXPAND_SZ)) {
        return {};
    }
    std::wstring raw(buffer);
    if (raw.size() >= 2 && raw.front() == L'"' && raw.back() == L'"') {
        raw = raw.substr(1, raw.size() - 2);
    }
    if (type == REG_EXPAND_SZ) {
        wchar_t expanded[1024] = {};
        DWORD expLen = ExpandEnvironmentStringsW(raw.c_str(), expanded, 1024);
        if (expLen > 0 && expLen <= 1024) {
            return std::wstring(expanded);
        }
    }
    return raw;
}

std::vector<fs::path> BrowserCandidates() {
    std::vector<fs::path> candidates;
    auto addCandidate = [&](const fs::path& p) {
        if (p.empty() || !Exists(p)) return;
        std::wstring norm = ToLowerWide(p.lexically_normal().wstring());
        for (const auto& existing : candidates) {
            if (ToLowerWide(existing.lexically_normal().wstring()) == norm) return;
        }
        candidates.push_back(p);
    };

    std::wstring forced = GetEnvWide(L"GIT_SWITCHER_BROWSER");
    if (!forced.empty()) {
        addCandidate(fs::path(forced));
    }

    // Edge first: Chrome can crash (0x80000003) when launched from a minimized
    // or hidden parent process on Windows. Never pass --user-data-dir.
    addCandidate(ReadRegistryAppPath(HKEY_CURRENT_USER, L"msedge.exe"));
    addCandidate(ReadRegistryAppPath(HKEY_LOCAL_MACHINE, L"msedge.exe"));
    std::wstring pf86 = GetEnvWide(L"ProgramFiles(x86)");
    std::wstring pf = GetEnvWide(L"ProgramFiles");
    std::wstring localAppData = GetEnvWide(L"LOCALAPPDATA");
    if (!pf86.empty()) addCandidate(fs::path(pf86) / L"Microsoft" / L"Edge" / L"Application" / L"msedge.exe");
    if (!pf.empty()) addCandidate(fs::path(pf) / L"Microsoft" / L"Edge" / L"Application" / L"msedge.exe");
    if (!localAppData.empty()) addCandidate(fs::path(localAppData) / L"Microsoft" / L"Edge" / L"Application" / L"msedge.exe");

    addCandidate(ReadRegistryAppPath(HKEY_CURRENT_USER, L"chrome.exe"));
    addCandidate(ReadRegistryAppPath(HKEY_LOCAL_MACHINE, L"chrome.exe"));
    if (!pf.empty()) addCandidate(fs::path(pf) / L"Google" / L"Chrome" / L"Application" / L"chrome.exe");
    if (!pf86.empty()) addCandidate(fs::path(pf86) / L"Google" / L"Chrome" / L"Application" / L"chrome.exe");
    if (!localAppData.empty()) addCandidate(fs::path(localAppData) / L"Google" / L"Chrome" / L"Application" / L"chrome.exe");

    return candidates;
}

std::wstring QuoteArg(const std::wstring& arg) {
    if (arg.find_first_of(L" \t\"") == std::wstring::npos && !arg.empty()) {
        return arg;
    }
    std::wstring out = L"\"";
    for (wchar_t ch : arg) {
        if (ch == L'"') out += L"\\\"";
        else out.push_back(ch);
    }
    out.push_back(L'"');
    return out;
}

bool StartAppBrowser(const fs::path& exe, const std::wstring& url, const fs::path& dataDir) {
    std::vector<std::wstring> args{
        L"--app=" + url,
        L"--window-size=1460,940",
        L"--window-position=80,40",
        L"--no-first-run",
        L"--no-default-browser-check",
    };

    std::wstring debugPort = GetEnvWide(L"GIT_SWITCHER_DEBUG_PORT");
    if (!debugPort.empty()) {
        args.push_back(L"--remote-debugging-address=127.0.0.1");
        args.push_back(L"--remote-debugging-port=" + debugPort);
    }

    std::wstring command = QuoteArg(exe.wstring());
    for (const auto& arg : args) {
        command.push_back(L' ');
        command += QuoteArg(arg);
    }

    STARTUPINFOW si{};
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESHOWWINDOW;
    si.wShowWindow = SW_SHOWNORMAL;

    PROCESS_INFORMATION pi{};
    LogNative(dataDir, "opening app browser: " + WideToUtf8(exe.wstring()));
    BOOL created = CreateProcessW(exe.c_str(), command.data(), nullptr, nullptr, FALSE,
                                  CREATE_UNICODE_ENVIRONMENT, nullptr, nullptr, &si, &pi);
    if (!created) {
        LogNative(dataDir, "browser launch failed err=" + std::to_string(GetLastError()));
        return false;
    }
    CloseHandle(pi.hThread);

    DWORD waitRc = WaitForSingleObject(pi.hProcess, 500);
    if (waitRc == WAIT_TIMEOUT) {
        LogNative(dataDir, "browser running pid=" + std::to_string(pi.dwProcessId));
        CloseHandle(pi.hProcess);
        return true;
    }

    DWORD exitCode = 1;
    GetExitCodeProcess(pi.hProcess, &exitCode);
    CloseHandle(pi.hProcess);
    if (exitCode == 0) {
        LogNative(dataDir, "browser handed off to existing instance");
        return true;
    }

    char codeBuf[32];
    std::snprintf(codeBuf, sizeof(codeBuf), "0x%08lX", static_cast<unsigned long>(exitCode));
    LogNative(dataDir, std::string("browser exited early code=") + codeBuf);
    return false;
}

bool OpenDefaultBrowserFallback(const std::wstring& url, const fs::path& dataDir) {
    LogNative(dataDir, "no --app browser worked, opening default browser");
    // Open the URL through the shell's registered browser handler. Do NOT
    // start explorer.exe here: spawning a second Explorer can fail with
    // 0xc0000142 on this machine and leaves a blocking error dialog.
    HINSTANCE openResult = ShellExecuteW(nullptr, L"open", url.c_str(), nullptr, nullptr,
                                         SW_SHOWNORMAL);
    bool opened = reinterpret_cast<INT_PTR>(openResult) > 32;
    if (!opened) {
        LogNative(dataDir, "ShellExecute URL failed, trying rundll32");
        std::wstring command = L"rundll32.exe url.dll,FileProtocolHandler " + url;
        STARTUPINFOW si{};
        si.cb = sizeof(si);
        si.dwFlags = STARTF_USESHOWWINDOW;
        si.wShowWindow = SW_HIDE;
        PROCESS_INFORMATION pi{};
        opened = CreateProcessW(nullptr, command.data(), nullptr, nullptr, FALSE,
                                CREATE_NO_WINDOW, nullptr, nullptr, &si, &pi) != FALSE;
        if (opened) {
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
        }
    }
    LogNative(dataDir, opened ? "default browser open requested"
                              : "default browser open failed");
    return opened;
}

}  // namespace

int WINAPI WinMain(HINSTANCE, HINSTANCE, LPSTR, int) {
    fs::path dir = ExecutableDir();
    LauncherLayout layout;
    bool layoutOk = ResolveLayout(dir, layout);
    std::string expectedVersion = layoutOk ? ReadExpectedVersion(layout, dir)
                                           : ReadExpectedVersion(LauncherLayout{}, dir);

    int wargc = 0;
    LPWSTR* wargv = CommandLineToArgvW(GetCommandLineW(), &wargc);
    bool checkLayout = false;
    bool forceWeb = false;
    int probePort = 0;
    std::vector<std::wstring> passthroughArgs;
    if (wargv) {
        for (int i = 1; i < wargc; ++i) {
            std::wstring arg = wargv[i];
            if (arg == L"--check-layout") {
                checkLayout = true;
            } else if (arg == L"--web") {
                forceWeb = true;
            } else if (arg == L"--probe" && i + 1 < wargc) {
                probePort = std::wcstol(wargv[++i], nullptr, 10);
            } else {
                passthroughArgs.push_back(arg);
            }
        }
        LocalFree(wargv);
    }

    if (checkLayout) {
        return layoutOk ? 0 : 1;
    }

    bool preferWeb = forceWeb || (GetEnvWide(L"GIT_SWITCHER_PREFER_WEB") == L"1");
    if (!preferWeb && probePort <= 0 && layoutOk && !layout.nativeExe.empty() && Exists(layout.nativeExe)) {
        std::error_code ec;
        fs::create_directories(layout.data, ec);
        fs::path logDir = layout.data / L"logs";
        fs::create_directories(logDir, ec);
        SetEnvironmentVariableW(L"GIT_SWITCHER_V2_DATA", layout.data.c_str());

        HWND existing = FindWindowW(L"GitManagerNativeD2DWindow", nullptr);
        if (existing) {
            if (IsIconic(existing)) ShowWindow(existing, SW_RESTORE);
            ShowWindow(existing, SW_SHOW);
            SetForegroundWindow(existing);
            BringWindowToTop(existing);
            LogNative(layout.data, "focused existing GitNative window");
            return 0;
        }

        std::wstring cmd = QuoteArg(layout.nativeExe.wstring());
        for (const auto& pArg : passthroughArgs) {
            cmd.push_back(L' ');
            cmd += QuoteArg(pArg);
        }
        STARTUPINFOW si{};
        si.cb = sizeof(si);
        si.dwFlags = STARTF_USESHOWWINDOW;
        si.wShowWindow = SW_SHOWNORMAL;
        PROCESS_INFORMATION pi{};
        if (CreateProcessW(layout.nativeExe.c_str(), cmd.data(), nullptr, nullptr, FALSE,
                           CREATE_UNICODE_ENVIRONMENT, nullptr, layout.workDir.c_str(), &si, &pi)) {
            CloseHandle(pi.hThread);
            const DWORD waitRc = WaitForSingleObject(pi.hProcess, 1200);
            if (waitRc == WAIT_TIMEOUT) {
                CloseHandle(pi.hProcess);
                LogNative(layout.data, "launched native Direct2D UI (browser-free) exe=" +
                                           WideToUtf8(layout.nativeExe.wstring()));
                return 0;
            }
            DWORD childExit = 1;
            GetExitCodeProcess(pi.hProcess, &childExit);
            CloseHandle(pi.hProcess);
            if (childExit == 0) {
                LogNative(layout.data, "native UI handed off or exited cleanly");
                return 0;
            }
            char exitBuf[32];
            std::snprintf(exitBuf, sizeof(exitBuf), "0x%08lX",
                          static_cast<unsigned long>(childExit));
            LogNative(layout.data, "native UI exited early code=" + std::string(exitBuf) +
                                       "; falling back to web UI");
        } else {
            LogNative(layout.data, "failed to launch GitNative.exe err=" + std::to_string(GetLastError()));
        }
    }

    WSADATA wsa{};
    WSAStartup(MAKEWORD(2, 2), &wsa);

    if (probePort > 0) {
        bool ok = ProbeAppServer(probePort, expectedVersion);
        WSACleanup();
        return ok ? 0 : 1;
    }

    if (!layoutOk) {
        ShowErrorBox(L"\u627e\u4e0d\u5230 gitcore.exe \u6216 web\\index.html\uff0c\u8bf7\u5148\u8fd0\u884c\u6784\u5efa\u811a\u672c\u3002");
        WSACleanup();
        return 1;
    }

    std::error_code ec;
    fs::create_directories(layout.data, ec);
    fs::path logDir = layout.data / L"logs";
    fs::create_directories(logDir, ec);
    SetEnvironmentVariableW(L"GIT_SWITCHER_V2_DATA", layout.data.c_str());
    LogNative(layout.data, "launcher start mode=" + layout.mode +
                               " core=" + WideToUtf8(layout.core.wstring()) +
                               " expectedVersion=" + expectedVersion);

    fs::path runtimePath = layout.data / L"runtime.json";
    int port = 0;
    int pid = 0;
    {
        std::string runtime = ReadFileText(runtimePath);
        port = JsonInt(runtime, "port");
        pid = JsonInt(runtime, "pid");
    }

    bool serverReady = (port > 0 && ProbeAppServer(port, expectedVersion));
    if (!serverReady) {
        if (port > 0 || pid > 0) {
            LogNative(layout.data, "stale or outdated runtime port=" + std::to_string(port) +
                                       " pid=" + std::to_string(pid));
            StopStaleCore(pid, layout.core, layout.data);
            DeleteFileW(runtimePath.c_str());
            port = 0;
        }

        HANDLE coreProcess = StartCore(layout.workDir, layout.core, layout.web, logDir);
        if (!coreProcess) {
            ShowErrorBox(L"\u65e0\u6cd5\u542f\u52a8 gitcore.exe\u3002");
            WSACleanup();
            return 1;
        }
        port = WaitForServer(coreProcess, runtimePath, expectedVersion, layout.data, 15000);
        CloseHandle(coreProcess);
    }

    if (port <= 0) {
        ShowErrorBox(L"C++ \u6838\u5fc3\u542f\u52a8\u5931\u8d25\u3002\n\u8bf7\u67e5\u770b data\\logs\\core.log \u548c data\\logs\\server.err.log\u3002");
        WSACleanup();
        return 1;
    }

    std::wstring url = L"http://127.0.0.1:" + std::to_wstring(port) + L"/";
    LogNative(layout.data, "server ready port=" + std::to_string(port));

    if (FocusExistingApp()) {
        LogNative(layout.data, "existing app window focused");
        WSACleanup();
        return 0;
    }

    bool opened = false;
    for (const auto& candidate : BrowserCandidates()) {
        if (StartAppBrowser(candidate, url, layout.data)) {
            opened = true;
            break;
        }
    }
    if (!opened) {
        OpenDefaultBrowserFallback(url, layout.data);
    }

    bool focused = false;
    for (int i = 0; i < 50; ++i) {
        Sleep(100);
        if (FocusExistingApp()) {
            focused = true;
            break;
        }
    }
    LogNative(layout.data, focused ? "app window focused"
                                   : "url opened, app window not detected yet");
    WSACleanup();
    return 0;
}
