#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#ifndef NTDDI_VERSION
#define NTDDI_VERSION 0x0A000006
#endif

#include "terminal.hpp"

#include <consoleapi.h>
#include <tlhelp32.h>

#include <algorithm>
#include <chrono>
#include <iterator>
#include <system_error>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace gs {

namespace {

constexpr size_t kMaxBufferedOutput = 4 * 1024 * 1024;
constexpr size_t kMaxReadBatch = 256 * 1024;

bool IsHelperConsoleProcess(const wchar_t* exeName) {
    std::string name = ToLower(WideToUtf8(exeName ? exeName : L""));
    // ConPTY hosts / helper consoles are implementation details, not
    // foreground programs started by the user.
    return name == "conhost.exe" || name == "openconsole.exe" ||
           name == "winpty-agent.exe";
}

bool IsPassthroughProcess(const std::string& lowerName) {
    static const std::unordered_set<std::string> kPassthrough = {
        "ssh.exe",
        "sftp.exe",
        "mosh-client.exe",
        "plink.exe",
        "telnet.exe",
        "wsl.exe",
        "vim.exe",
        "nvim.exe",
        "vi.exe",
        "nano.exe",
        "less.exe",
        "tmux.exe",
        "htop.exe",
        "btop.exe",
    };
    return kPassthrough.count(lowerName) > 0;
}

struct ShellChildSummary {
    bool busy = false;
    bool passthrough = false;
    std::string foregroundProcess;
};

struct ProcessTreeSnapshot {
    std::unordered_map<DWORD, std::vector<std::pair<DWORD, std::string>>> childrenByParent;

    static ProcessTreeSnapshot Capture() {
        ProcessTreeSnapshot snap;
        HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snapshot == INVALID_HANDLE_VALUE) return snap;
        PROCESSENTRY32W entry{};
        entry.dwSize = sizeof(entry);
        if (Process32FirstW(snapshot, &entry)) {
            do {
                if (entry.th32ProcessID == 0) continue;
                if (IsHelperConsoleProcess(entry.szExeFile)) continue;
                if (entry.th32ParentProcessID != 0 &&
                    entry.th32ParentProcessID != entry.th32ProcessID) {
                    snap.childrenByParent[entry.th32ParentProcessID].emplace_back(
                        entry.th32ProcessID, WideToUtf8(entry.szExeFile));
                }
            } while (Process32NextW(snapshot, &entry));
        }
        CloseHandle(snapshot);
        return snap;
    }

    ShellChildSummary Inspect(DWORD rootPid) const {
        ShellChildSummary summary;
        if (rootPid == 0) return summary;
        auto rootIt = childrenByParent.find(rootPid);
        if (rootIt == childrenByParent.end() || rootIt->second.empty()) return summary;

        summary.busy = true;
        summary.foregroundProcess = rootIt->second.front().second;

        std::unordered_set<DWORD> visited;
        std::vector<DWORD> stack;
        visited.insert(rootPid);
        for (const auto& [childPid, childName] : rootIt->second) {
            if (IsPassthroughProcess(ToLower(childName))) {
                summary.passthrough = true;
                summary.foregroundProcess = childName;
                return summary;
            }
            if (visited.insert(childPid).second) stack.push_back(childPid);
        }

        int steps = 0;
        while (!stack.empty() && steps < 64) {
            ++steps;
            DWORD pid = stack.back();
            stack.pop_back();
            auto it = childrenByParent.find(pid);
            if (it == childrenByParent.end()) continue;
            for (const auto& [childPid, childName] : it->second) {
                if (IsPassthroughProcess(ToLower(childName))) {
                    summary.passthrough = true;
                    summary.foregroundProcess = childName;
                    return summary;
                }
                if (visited.insert(childPid).second) stack.push_back(childPid);
            }
        }
        return summary;
    }
};

std::string WindowsError(const std::string& prefix) {
    return prefix + ": " +
           std::system_category().message(static_cast<int>(GetLastError()));
}

std::wstring FindExecutable(const std::wstring& name) {
    wchar_t buffer[MAX_PATH * 4]{};
    DWORD length = SearchPathW(nullptr, name.c_str(), nullptr,
                               static_cast<DWORD>(std::size(buffer)), buffer, nullptr);
    if (length == 0 || length >= std::size(buffer)) return {};
    return std::wstring(buffer, length);
}

std::wstring ResolveShell(const std::string& requested, std::string& display,
                          std::string& error) {
    std::string option = ToLower(Trim(requested));
    if (option.empty()) option = "auto";

    auto resolve = [&](const wchar_t* exe) -> std::wstring {
        std::wstring path = FindExecutable(exe);
        if (!path.empty()) {
            display = PathToUtf8(fs::path(path).filename());
        }
        return path;
    };

    if (option == "auto") {
        for (const wchar_t* exe : {L"pwsh.exe", L"powershell.exe", L"cmd.exe"}) {
            std::wstring path = resolve(exe);
            if (!path.empty()) return path;
        }
        error = UiText("找不到可用的 PowerShell 或 cmd.exe。",
                       "Could not find an available PowerShell or cmd.exe.");
        return {};
    }
    if (option == "pwsh") {
        std::wstring path = resolve(L"pwsh.exe");
        if (path.empty()) error = UiText("找不到 pwsh.exe。", "pwsh.exe not found.");
        return path;
    }
    if (option == "powershell" || option == "windows-powershell") {
        std::wstring path = resolve(L"powershell.exe");
        if (path.empty()) error = UiText("找不到 powershell.exe。", "powershell.exe not found.");
        return path;
    }
    if (option == "cmd") {
        std::wstring path = resolve(L"cmd.exe");
        if (path.empty()) error = UiText("找不到 cmd.exe。", "cmd.exe not found.");
        return path;
    }
    if (option == "wsl" || option == "wsl.exe") {
        std::wstring path = resolve(L"wsl.exe");
        if (path.empty()) error = UiText("找不到 wsl.exe。", "wsl.exe not found.");
        return path;
    }
    if (option == "git-bash" || option == "gitbash" || option == "bash") {
        std::wstring path = resolve(L"bash.exe");
        if (path.empty()) {
            const std::string programFiles = GetEnvUtf8("PROGRAMFILES");
            const std::string localAppData = GetEnvUtf8("LOCALAPPDATA");
            std::vector<fs::path> candidates;
            if (!programFiles.empty()) {
                candidates.push_back(PathFromUtf8(programFiles) / L"Git" / L"bin" / L"bash.exe");
                candidates.push_back(PathFromUtf8(programFiles) / L"Git" / L"usr" / L"bin" / L"bash.exe");
            }
            if (!localAppData.empty()) {
                candidates.push_back(PathFromUtf8(localAppData) / L"Programs" / L"Git" / L"bin" / L"bash.exe");
            }
            for (const auto& candidate : candidates) {
                if (fs::exists(candidate)) {
                    path = candidate.wstring();
                    display = "bash.exe";
                    break;
                }
            }
        }
        if (path.empty()) error = UiText("找不到 Git Bash（bash.exe）。", "Git Bash (bash.exe) not found.");
        return path;
    }

    // Allow an explicit shell path such as C:\Tools\nu\bin\nu.exe.
    fs::path custom = PathFromUtf8(requested);
    std::error_code ec;
    if (custom.is_absolute() && fs::is_regular_file(custom, ec)) {
        display = PathToUtf8(custom.filename());
        return custom.wstring();
    }

    error = UiText("不支持的终端 Shell：" + requested, "Unsupported terminal shell: " + requested);
    return {};
}

int ClampCols(int cols) {
    if (cols < 2) return 2;
    if (cols > 400) return 400;
    return cols;
}

int ClampRows(int rows) {
    if (rows < 1) return 1;
    if (rows > 200) return 200;
    return rows;
}

}  // namespace

std::shared_ptr<TerminalSession> TerminalSession::Create(
    const TerminalLaunchOptions& options, std::string& error) {
    auto session = std::shared_ptr<TerminalSession>(new TerminalSession());
    session->id_ = RandomId();
    if (!session->Start(options, error)) return nullptr;
    return session;
}

TerminalSession::~TerminalSession() {
    Close();
}

bool TerminalSession::Start(const TerminalLaunchOptions& options, std::string& error) {
    cols_ = ClampCols(options.cols);
    rows_ = ClampRows(options.rows);

    std::string cwd = Trim(options.cwd);
    std::error_code ec;
    if (cwd.empty() || !fs::is_directory(PathFromUtf8(cwd), ec)) {
        cwd = HomeDir();
    }
    if (cwd.empty() || !fs::is_directory(PathFromUtf8(cwd), ec)) {
        cwd = PathToUtf8(fs::current_path());
    }
    if (cwd.empty() || !fs::is_directory(PathFromUtf8(cwd), ec)) {
        error = UiText("终端工作目录无效。", "Invalid terminal working directory.");
        return false;
    }
    cwd_ = cwd;

    std::wstring shellPath = ResolveShell(options.shell, shell_, error);
    if (shellPath.empty()) return false;

    SECURITY_ATTRIBUTES sa{};
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = TRUE;

    HANDLE inputRead = nullptr;
    HANDLE inputWrite = nullptr;
    HANDLE outputRead = nullptr;
    HANDLE outputWrite = nullptr;
    HPCON pseudoConsole = nullptr;
    PROCESS_INFORMATION processInfo{};
    LPPROC_THREAD_ATTRIBUTE_LIST attributes = nullptr;
    std::vector<char> attributeStorage;

    auto cleanup = [&]() {
        if (processInfo.hProcess) CloseHandle(processInfo.hProcess);
        if (processInfo.hThread) CloseHandle(processInfo.hThread);
        if (attributes) DeleteProcThreadAttributeList(attributes);
        if (pseudoConsole) ClosePseudoConsole(pseudoConsole);
        if (inputRead) CloseHandle(inputRead);
        if (inputWrite) CloseHandle(inputWrite);
        if (outputRead) CloseHandle(outputRead);
        if (outputWrite) CloseHandle(outputWrite);
    };

    if (!CreatePipe(&inputRead, &inputWrite, &sa, 0)) {
        error = WindowsError(UiText("创建终端输入管道失败", "Failed to create terminal input pipe"));
        cleanup();
        return false;
    }
    if (!SetHandleInformation(inputWrite, HANDLE_FLAG_INHERIT, 0)) {
        error = WindowsError(UiText("配置终端输入管道失败", "Failed to configure terminal input pipe"));
        cleanup();
        return false;
    }
    if (!CreatePipe(&outputRead, &outputWrite, &sa, 0)) {
        error = WindowsError(UiText("创建终端输出管道失败", "Failed to create terminal output pipe"));
        cleanup();
        return false;
    }
    if (!SetHandleInformation(outputRead, HANDLE_FLAG_INHERIT, 0)) {
        error = WindowsError(UiText("配置终端输出管道失败", "Failed to configure terminal output pipe"));
        cleanup();
        return false;
    }

    COORD size{static_cast<SHORT>(cols_), static_cast<SHORT>(rows_)};
    HRESULT hr = CreatePseudoConsole(size, inputRead, outputWrite, 0, &pseudoConsole);
    CloseHandle(inputRead);
    inputRead = nullptr;
    CloseHandle(outputWrite);
    outputWrite = nullptr;
    if (FAILED(hr)) {
        error = UiText("创建 ConPTY 失败：" + std::to_string(static_cast<unsigned long>(hr)),
                       "Failed to create ConPTY: " + std::to_string(static_cast<unsigned long>(hr)));
        cleanup();
        return false;
    }

    SIZE_T attributeBytes = 0;
    InitializeProcThreadAttributeList(nullptr, 1, 0, &attributeBytes);
    attributeStorage.resize(attributeBytes);
    attributes = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attributeStorage.data());
    if (!InitializeProcThreadAttributeList(attributes, 1, 0, &attributeBytes)) {
        error = WindowsError(UiText("初始化终端进程属性失败", "Failed to initialize terminal process attributes"));
        cleanup();
        return false;
    }
    if (!UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
                                   pseudoConsole, sizeof(pseudoConsole), nullptr, nullptr)) {
        error = WindowsError(UiText("绑定 ConPTY 失败", "Failed to bind ConPTY"));
        cleanup();
        return false;
    }

    STARTUPINFOEXW startup{};
    startup.StartupInfo.cb = sizeof(startup);
    // Do not let the shell inherit core's redirected stdout/stderr. It must
    // use the pseudoconsole; otherwise its output can land in server.out.log.
    startup.StartupInfo.dwFlags |= STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = INVALID_HANDLE_VALUE;
    startup.StartupInfo.hStdOutput = INVALID_HANDLE_VALUE;
    startup.StartupInfo.hStdError = INVALID_HANDLE_VALUE;
    startup.lpAttributeList = attributes;

    std::vector<std::wstring> shellArgs;
    std::string shellLower = ToLower(shell_);
    if (shellLower == "pwsh.exe" || shellLower == "powershell.exe") {
        shellArgs.push_back(L"-NoLogo");
    }
    std::wstring commandLine = BuildCommandLine(shellPath, shellArgs);
    std::wstring environment = BuildEnvironmentBlock({
        {L"TERM", L"xterm-256color"},
        {L"COLORTERM", L"truecolor"},
        {L"CLICOLOR", L"1"},
    });
    std::wstring cwdWide = Utf8ToWide(cwd_);

    DWORD flags = EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT;
    if (!CreateProcessW(shellPath.c_str(), commandLine.data(), nullptr, nullptr, FALSE, flags,
                        environment.data(), cwdWide.c_str(), &startup.StartupInfo,
                        &processInfo)) {
        error = WindowsError(UiText("启动终端进程失败", "Failed to launch terminal process"));
        cleanup();
        return false;
    }
    DeleteProcThreadAttributeList(attributes);
    attributes = nullptr;
    attributeStorage.clear();
    CloseHandle(processInfo.hThread);
    processInfo.hThread = nullptr;

    HANDLE job = CreateJobObjectW(nullptr, nullptr);
    if (job) {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION jobInfo{};
        jobInfo.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(job, JobObjectExtendedLimitInformation, &jobInfo, sizeof(jobInfo));
        if (!AssignProcessToJobObject(job, processInfo.hProcess)) {
            CloseHandle(job);
            job = nullptr;
        }
    }

    pseudoConsole_ = pseudoConsole;
    inputWrite_ = inputWrite;
    outputRead_ = outputRead;
    process_ = processInfo.hProcess;
    processInfo.hProcess = nullptr;
    job_ = job;

    try {
        reader_ = std::thread([this]() { ReaderLoop(); });
    } catch (const std::exception& exception) {
        error = UiText(std::string("启动终端读取线程失败：") + exception.what(),
                       std::string("Failed to start terminal reader thread: ") + exception.what());
        Close();
        return false;
    }
    return true;
}

void TerminalSession::ReaderLoop() {
    char buffer[8192];
    HANDLE output = outputRead_;
    for (;;) {
        DWORD read = 0;
        if (!ReadFile(output, buffer, sizeof(buffer), &read, nullptr) || read == 0) break;
        {
            std::lock_guard<std::mutex> lock(mutex_);
            std::string chunk(buffer, read);
            if (chunk.size() > kMaxBufferedOutput) {
                chunk.erase(0, chunk.size() - kMaxBufferedOutput);
            }
            bufferedBytes_ += chunk.size();
            chunks_.push_back(std::move(chunk));
            while (bufferedBytes_ > kMaxBufferedOutput && chunks_.size() > 1) {
                bufferedBytes_ -= chunks_.front().size();
                chunks_.pop_front();
            }
            cv_.notify_one();
        }
    }
    {
        std::lock_guard<std::mutex> lock(mutex_);
        closed_ = true;
        cv_.notify_all();
    }
}

bool TerminalSession::Read(std::string& data, int timeoutMs) {
    std::unique_lock<std::mutex> lock(mutex_);
    data.clear();
    if (!closed_ && chunks_.empty()) {
        const auto wait = std::chrono::milliseconds(std::max(0, timeoutMs));
        cv_.wait_for(lock, wait, [this]() { return closed_ || !chunks_.empty(); });
    }
    if (chunks_.empty()) return !closed_;
    // Coalesce all queued chunks into one bounded batch. ConPTY emits 8 KB
    // pipe reads; forwarding each one as its own IPC message floods WebView2
    // and makes a fast build log feel like the whole UI is frozen.
    while (!chunks_.empty() && data.size() < kMaxReadBatch) {
        std::string& front = chunks_.front();
        const size_t room = kMaxReadBatch - data.size();
        if (front.size() <= room) {
            const size_t frontSize = front.size();
            data += std::move(front);
            bufferedBytes_ -= frontSize;
            chunks_.pop_front();
        } else {
            data.append(front.data(), room);
            front.erase(0, room);
            bufferedBytes_ -= room;
            break;
        }
    }
    return true;
}

bool TerminalSession::Write(const std::string& data) {
    if (data.empty()) return true;
    std::lock_guard<std::mutex> ioLock(ioMutex_);
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (closed_ || !inputWrite_) return false;
    }
    size_t offset = 0;
    while (offset < data.size()) {
        DWORD written = 0;
        DWORD chunk = static_cast<DWORD>(std::min<size_t>(data.size() - offset, 64 * 1024));
        if (!WriteFile(inputWrite_, data.data() + offset, chunk, &written, nullptr) ||
            written == 0) {
            return false;
        }
        offset += written;
    }
    return true;
}

bool TerminalSession::Resize(int cols, int rows) {
    std::lock_guard<std::mutex> ioLock(ioMutex_);
    HPCON pseudoConsole = nullptr;
    int nextCols = 0;
    int nextRows = 0;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (closed_ || !pseudoConsole_) return false;
        pseudoConsole = pseudoConsole_;
        nextCols = ClampCols(cols);
        nextRows = ClampRows(rows);
    }
    COORD size{static_cast<SHORT>(nextCols), static_cast<SHORT>(nextRows)};
    if (!SUCCEEDED(ResizePseudoConsole(pseudoConsole, size))) return false;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        cols_ = nextCols;
        rows_ = nextRows;
    }
    return true;
}

bool TerminalSession::TryAttach() {
    std::lock_guard<std::mutex> lock(mutex_);
    if (closed_ || attached_) return false;
    attached_ = true;
    return true;
}

void TerminalSession::Detach() {
    std::lock_guard<std::mutex> lock(mutex_);
    attached_ = false;
}

bool TerminalSession::IsClosed() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return closed_;
}

bool TerminalSession::IsDrained() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return closed_ && chunks_.empty();
}

void TerminalSession::Close() {
    std::lock_guard<std::mutex> ioLock(ioMutex_);
    HPCON pseudoConsole = nullptr;
    HANDLE input = nullptr;
    HANDLE output = nullptr;
    HANDLE process = nullptr;
    HANDLE job = nullptr;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        pseudoConsole = pseudoConsole_;
        input = inputWrite_;
        output = outputRead_;
        process = process_;
        job = job_;
        pseudoConsole_ = nullptr;
        inputWrite_ = nullptr;
        outputRead_ = nullptr;
        process_ = nullptr;
        job_ = nullptr;
        if (!closed_) {
            closed_ = true;
            cv_.notify_all();
        }
    }

    if (job) TerminateJobObject(job, 0);
    if (process) TerminateProcess(process, 0);
    if (pseudoConsole) ClosePseudoConsole(pseudoConsole);
    if (input) CloseHandle(input);
    if (output) {
        if (reader_.joinable()) {
            CancelSynchronousIo(reinterpret_cast<HANDLE>(reader_.native_handle()));
        }
        CloseHandle(output);
    }
    if (process) CloseHandle(process);
    if (job) CloseHandle(job);

    if (reader_.joinable()) reader_.join();
}

TerminalInfo TerminalSession::Info(bool includeBusy) const {
    TerminalInfo info;
    DWORD shellPid = 0;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        info.id = id_;
        info.shell = shell_;
        info.cwd = cwd_;
        info.cols = cols_;
        info.rows = rows_;
        info.running = !closed_ && process_ != nullptr &&
                       WaitForSingleObject(process_, 0) == WAIT_TIMEOUT;
        if (info.running && process_) shellPid = GetProcessId(process_);
    }
    if (includeBusy && info.running && shellPid != 0) {
        const auto summary = ProcessTreeSnapshot::Capture().Inspect(shellPid);
        info.busy = summary.busy;
        info.passthrough = summary.passthrough;
        info.foregroundProcess = summary.foregroundProcess;
    }
    return info;
}

DWORD TerminalSession::ShellProcessId() const {
    std::lock_guard<std::mutex> lock(mutex_);
    if (closed_ || !process_) return 0;
    return GetProcessId(process_);
}

TerminalManager& TerminalManager::Instance() {
    static TerminalManager manager;
    return manager;
}

std::shared_ptr<TerminalSession> TerminalManager::Start(
    const TerminalLaunchOptions& options, std::string& error) {
    {
        std::lock_guard<std::mutex> lock(mutex_);
        for (auto it = sessions_.begin(); it != sessions_.end();) {
            if (it->second && it->second->IsDrained()) {
                it = sessions_.erase(it);
            } else {
                ++it;
            }
        }
        if (sessions_.size() >= 16) {
            error = UiText("终端数量已达上限（16 个）。", "Maximum terminal count reached (16).");
            return nullptr;
        }
    }
    auto session = TerminalSession::Create(options, error);
    if (!session) return nullptr;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        sessions_[session->Info().id] = session;
    }
    return session;
}

std::shared_ptr<TerminalSession> TerminalManager::Find(const std::string& id) const {
    std::lock_guard<std::mutex> lock(mutex_);
    auto it = sessions_.find(id);
    return it == sessions_.end() ? nullptr : it->second;
}

bool TerminalManager::Close(const std::string& id) {
    std::shared_ptr<TerminalSession> session;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        auto it = sessions_.find(id);
        if (it == sessions_.end()) return false;
        session = it->second;
        sessions_.erase(it);
    }
    session->Close();
    return true;
}

std::vector<TerminalInfo> TerminalManager::List() const {
    std::vector<std::shared_ptr<TerminalSession>> sessions;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        for (const auto& [id, session] : sessions_) {
            (void)id;
            sessions.push_back(session);
        }
    }
    const auto tree = ProcessTreeSnapshot::Capture();
    std::vector<TerminalInfo> result;
    result.reserve(sessions.size());
    for (const auto& session : sessions) {
        TerminalInfo info = session->Info(false);
        if (info.running) {
            const auto summary = tree.Inspect(session->ShellProcessId());
            info.busy = summary.busy;
            info.passthrough = summary.passthrough;
            info.foregroundProcess = summary.foregroundProcess;
        }
        result.push_back(std::move(info));
    }
    return result;
}

void TerminalManager::CloseAll() {
    std::vector<std::shared_ptr<TerminalSession>> sessions;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        for (auto& [id, session] : sessions_) {
            (void)id;
            sessions.push_back(session);
        }
        sessions_.clear();
    }
    for (const auto& session : sessions) session->Close();
}

}  // namespace gs
