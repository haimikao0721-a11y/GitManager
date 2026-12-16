#pragma once

#include "common.hpp"

#include <atomic>
#include <mutex>
#include <set>
#include <thread>
#include <unordered_map>

namespace gs {

class McpBridge {
public:
    static McpBridge& Instance();

    void Start();
    bool Started() const;
    json Info(const std::string& coordinatorId = {}, const std::string& repoPath = {},
              const json& workerAliases = json::array(),
              const json& workerConfigs = json::object(),
              const std::string& autonomy = {});

private:
    struct CoordinatorPolicy {
        std::string repoPath;
        bool hasAllowlist = false;
        std::set<std::string> allowedWorkers;
        json workerConfigs = json::object();
        std::string autonomy;
    };

    McpBridge() = default;

    void ServerLoop();
    void HandleConnection(void* pipeHandle);
    json HandleRequest(const json& request);
    json HandleDispatch(const json& params);
    json HandleWait(const json& params);
    bool PolicyFor(const std::string& coordinatorId, CoordinatorPolicy& out) const;

    std::string pipeName_;
    std::string token_;
    std::atomic<bool> started_{false};
    std::mutex startMutex_;
    mutable std::mutex policyMutex_;
    std::unordered_map<std::string, CoordinatorPolicy> policies_;
};

int RunMcpBridgeClient(const std::string& pipeName, const std::string& token,
                       const std::string& coordinatorId, const std::string& repoPath);

}  // namespace gs
