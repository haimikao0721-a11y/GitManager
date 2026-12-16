#pragma once

#include "common.hpp"

#include <condition_variable>
#include <deque>
#include <memory>
#include <mutex>
#include <thread>

namespace gs {

struct TerminalLaunchOptions {
    std::string cwd;
    std::string shell = "auto";
    int cols = 120;
    int rows = 32;
};

struct TerminalInfo {
    std::string id;
    std::string shell;
    std::string cwd;
    int cols = 0;
    int rows = 0;
    bool running = false;
    // True when the root shell has a live child process (for example a nested
    // CLI/TUI). The renderer uses this to stop intercepting @alias / slash
    // commands while another interactive program owns the terminal input.
    bool busy = false;
    // True when a descendant process is an interactive SSH/TUI/WSL program
    // where local interception, ConPTY repaint jitter, and resize deferral
    // should be bypassed to prevent double-PTY redraw conflicts.
    bool passthrough = false;
    std::string foregroundProcess;
};

class TerminalSession {
public:
    static std::shared_ptr<TerminalSession> Create(const TerminalLaunchOptions& options,
                                                   std::string& error);

    TerminalSession(const TerminalSession&) = delete;
    TerminalSession& operator=(const TerminalSession&) = delete;
    ~TerminalSession();

    TerminalInfo Info(bool includeBusy = true) const;
    DWORD ShellProcessId() const;
    bool Write(const std::string& data);
    bool Resize(int cols, int rows);
    void Close();
    bool Read(std::string& data, int timeoutMs);
    bool TryAttach();
    void Detach();
    bool IsClosed() const;
    bool IsDrained() const;

private:
    TerminalSession() = default;
    bool Start(const TerminalLaunchOptions& options, std::string& error);
    void ReaderLoop();
    void ReleaseHandles();

    mutable std::mutex mutex_;
    std::mutex ioMutex_;
    std::condition_variable cv_;
    std::deque<std::string> chunks_;
    size_t bufferedBytes_ = 0;
    bool closed_ = false;
    bool attached_ = false;

    std::string id_;
    std::string shell_;
    std::string cwd_;
    int cols_ = 120;
    int rows_ = 32;

    HPCON pseudoConsole_ = nullptr;
    HANDLE inputWrite_ = nullptr;
    HANDLE outputRead_ = nullptr;
    HANDLE process_ = nullptr;
    HANDLE job_ = nullptr;
    std::thread reader_;
};

class TerminalManager {
public:
    static TerminalManager& Instance();

    std::shared_ptr<TerminalSession> Start(const TerminalLaunchOptions& options,
                                           std::string& error);
    std::shared_ptr<TerminalSession> Find(const std::string& id) const;
    bool Close(const std::string& id);
    std::vector<TerminalInfo> List() const;
    void CloseAll();

private:
    TerminalManager() = default;
    mutable std::mutex mutex_;
    std::unordered_map<std::string, std::shared_ptr<TerminalSession>> sessions_;
};

}  // namespace gs
