#pragma once

#include "common.hpp"

#include <atomic>
#include <mutex>
#include <thread>

namespace gs {

class McpBridge {
public:
    static McpBridge& Instance();

    void Start();
    bool Started() const;
    json Info(const std::string& coordinatorId = {}, const std::string& repoPath = {});

private:
    McpBridge() = default;

    void ServerLoop();
    void HandleConnection(void* pipeHandle);
    json HandleRequest(const json& request);
    json HandleDispatch(const json& params);
    json HandleWait(const json& params);

    std::string pipeName_;
    std::string token_;
    std::atomic<bool> started_{false};
    std::mutex startMutex_;
};

int RunMcpBridgeClient(const std::string& pipeName, const std::string& token,
                       const std::string& coordinatorId, const std::string& repoPath);

}  // namespace gs
