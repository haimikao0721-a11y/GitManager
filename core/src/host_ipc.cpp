#include "host_ipc.hpp"

#include "acp.hpp"
#include "agent_index.hpp"
#include "common.hpp"
#include "rpc_engine.hpp"

#include <windows.h>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <mutex>
#include <thread>
#include <vector>

namespace gs {

namespace {

constexpr DWORD kPipeBufferBytes = 256 * 1024;

bool WriteAllPipe(HANDLE pipe, const std::string& data) {
    size_t sent = 0;
    while (sent < data.size()) {
        DWORD written = 0;
        DWORD chunk = static_cast<DWORD>(std::min<size_t>(data.size() - sent, 64 * 1024));
        if (!WriteFile(pipe, data.data() + sent, chunk, &written, nullptr) || written == 0) {
            return false;
        }
        sent += written;
    }
    return true;
}

bool ReadPipeLine(HANDLE pipe, std::string& carry, std::string& line) {
    while (true) {
        const size_t newline = carry.find('\n');
        if (newline != std::string::npos) {
            line = carry.substr(0, newline);
            carry.erase(0, newline + 1);
            if (!line.empty() && line.back() == '\r') line.pop_back();
            return true;
        }
        char buffer[8192];
        DWORD read = 0;
        if (!ReadFile(pipe, buffer, sizeof(buffer), &read, nullptr) || read == 0) {
            if (!carry.empty()) {
                line = carry;
                carry.clear();
                if (!line.empty() && line.back() == '\r') line.pop_back();
                return true;
            }
            return false;
        }
        carry.append(buffer, read);
        if (carry.size() > 16 * 1024 * 1024) return false;
    }
}

std::mutex g_mirrorMutex;
std::condition_variable g_mirrorCv;
bool g_mirrorStarted = false;
bool g_mirrorStop = false;
std::thread g_mirrorThread;

struct MirrorJoiner {
    ~MirrorJoiner() {
        {
            std::lock_guard<std::mutex> lock(g_mirrorMutex);
            g_mirrorStop = true;
        }
        g_mirrorCv.notify_all();
        if (g_mirrorThread.joinable()) g_mirrorThread.join();
    }
};

// Constructed lazily after AgentIndex so it is destroyed before the index closes its DB.
MirrorJoiner& MirrorJoinerInstance() {
    static MirrorJoiner joiner;
    return joiner;
}

void StartTaskEventMirrorThread() {
    {
        std::lock_guard<std::mutex> lock(g_mirrorMutex);
        if (g_mirrorStarted) return;
        g_mirrorStarted = true;
        g_mirrorStop = false;
    }
    MirrorJoinerInstance();
    g_mirrorThread = std::thread([]() {
        long long lastSeq = AgentIndex::Instance().LatestTaskEventSeq();
        while (true) {
            {
                std::unique_lock<std::mutex> lock(g_mirrorMutex);
                if (g_mirrorCv.wait_for(lock, std::chrono::milliseconds(250),
                                        []() { return g_mirrorStop; })) {
                    break;
                }
            }
            if (g_shuttingDown.load()) break;
            try {
                const json result = AgentIndex::Instance().FetchTaskEventsAfter(lastSeq, 50, false);
                const json& events = result.is_object() && result.contains("events") && result["events"].is_array()
                                         ? result["events"]
                                         : json::array();
                if (events.empty()) {
                    lastSeq = std::max(lastSeq, AgentIndex::Instance().LatestTaskEventSeq());
                    continue;
                }
                for (const auto& event : events) {
                    if (!event.is_object()) continue;
                    const long long seq = event.value("seq", 0LL);
                    lastSeq = std::max(lastSeq, seq);
                    const std::string ownerHostId = event.value("ownerHostId", std::string{});
                    json task = event.contains("task") && event["task"].is_object() ? event["task"] : json();
                    if (!task.is_object() || task.empty()) continue;
                    if (!ownerHostId.empty()) {
                        task["ownerHostId"] = ownerHostId;
                        task["selfOwned"] = false;
                        task["crossHost"] = ownerHostId != AgentIndex::Instance().HostId();
                        std::string ownerKind;
                        bool ownerOnline = false;
                        if (AgentIndex::Instance().HostMeta(ownerHostId, ownerKind, ownerOnline)) {
                            task["ownerHostKind"] = ownerKind;
                            task["ownerHostOnline"] = ownerOnline;
                        } else {
                            task["ownerHostOnline"] = false;
                        }
                        task["controlAvailable"] = ownerOnline;
                    }
                    AgentTaskManager::Instance().EmitMirroredEvent(event.value("event", ""), task);
                }
            } catch (...) {
                // Mirroring is best-effort; the owner host remains authoritative.
            }
        }
    });
}

void HandleHostConnection(HANDLE pipe, const std::string& expectedToken) {
    std::string carry;
    std::string line;
    while (ReadPipeLine(pipe, carry, line)) {
        if (Trim(line).empty()) continue;
        json request;
        try {
            request = json::parse(line);
        } catch (...) {
            WriteAllPipe(pipe, "{\"ok\":false,\"error\":{\"code\":\"invalid_json\",\"message\":\"Invalid JSON\"}}\n");
            continue;
        }
        if (!request.is_object()) continue;
        const json id = request.contains("id") ? request["id"] : json(nullptr);
        const std::string token = request.value("token", "");
        if (token != expectedToken) {
            json response{{"id", id}, {"ok", false},
                          {"error", {{"code", "unauthorized"}, {"message", "Unauthorized host proxy request"}}}};
            WriteAllPipe(pipe, response.dump(-1, ' ', false, json::error_handler_t::replace) + "\n");
            continue;
        }
        const std::string method = request.value("method", "");
        const json params = request.contains("params") && request["params"].is_object()
                                ? request["params"]
                                : json::object();
        json response{{"id", id}, {"ok", true}};
        try {
            response["result"] = Dispatch(method, params);
        } catch (const RpcError& error) {
            response["ok"] = false;
            response["error"] = json{{"code", error.Code()}, {"message", error.what()}};
        } catch (const std::exception& error) {
            response["ok"] = false;
            response["error"] = json{{"code", "error"}, {"message", error.what()}};
        }
        if (!WriteAllPipe(pipe, response.dump(-1, ' ', false, json::error_handler_t::replace) + "\n")) break;
    }
    FlushFileBuffers(pipe);
    DisconnectNamedPipe(pipe);
    CloseHandle(pipe);
}

}  // namespace

void StartHostIpcService() {
    static std::atomic<bool> started{false};
    if (started.exchange(true)) return;
    auto& index = AgentIndex::Instance();
    if (!index.Ready()) return;
    const std::string kind = index.HostKind();
    if (kind != "desktop" && kind != "native-desktop" && kind != "mcp") {
        started.store(false);
        return;
    }
    const std::string pipeName =
        "\\\\.\\pipe\\gitmanager-host-" + std::to_string(GetCurrentProcessId()) + "-" + RandomId();
    const std::string token = RandomId() + RandomId();
    index.UpdateHostDiscovery(pipeName, token);
    StartTaskEventMirrorThread();
    std::thread([pipeName, token]() {
        const std::wstring widePipe = Utf8ToWide(pipeName);
        while (!g_shuttingDown.load()) {
            HANDLE pipe = CreateNamedPipeW(
                widePipe.c_str(), PIPE_ACCESS_DUPLEX,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                PIPE_UNLIMITED_INSTANCES, kPipeBufferBytes, kPipeBufferBytes, 0, nullptr);
            if (pipe == INVALID_HANDLE_VALUE) {
                std::this_thread::sleep_for(std::chrono::milliseconds(120));
                continue;
            }
            const BOOL connected = ConnectNamedPipe(pipe, nullptr);
            const DWORD error = connected ? ERROR_SUCCESS : GetLastError();
            if (!connected && error != ERROR_PIPE_CONNECTED) {
                CloseHandle(pipe);
                continue;
            }
            std::thread([pipe, token]() { HandleHostConnection(pipe, token); }).detach();
        }
    }).detach();
}

bool HostPipeRpc(const std::string& pipeName, const std::string& token,
                 const std::string& method, const json& params,
                 json& responseOut, std::string& error) {
    if (pipeName.empty()) {
        error = "empty host pipe";
        return false;
    }
    const std::wstring widePipe = Utf8ToWide(pipeName);
    HANDLE pipe = CreateFileW(widePipe.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr,
                              OPEN_EXISTING, 0, nullptr);
    if (pipe == INVALID_HANDLE_VALUE) {
        error = "cannot connect to host pipe (Win32 " + std::to_string(GetLastError()) + ")";
        return false;
    }
    const json request{{"id", 1}, {"token", token}, {"method", method}, {"params", params}};
    const std::string payload =
        request.dump(-1, ' ', false, json::error_handler_t::replace) + "\n";
    bool ok = WriteAllPipe(pipe, payload);
    if (!ok) {
        error = "failed to write host proxy request";
        CloseHandle(pipe);
        return false;
    }
    std::string carry;
    std::string line;
    ok = ReadPipeLine(pipe, carry, line);
    CloseHandle(pipe);
    if (!ok) {
        error = "failed to read host proxy response";
        return false;
    }
    try {
        responseOut = json::parse(line);
    } catch (...) {
        error = "invalid host proxy response";
        return false;
    }
    return true;
}

}  // namespace gs
