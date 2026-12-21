#pragma once

#include <string>
#include <vector>

namespace gs {

struct McpPolicyOptions {
    bool readOnly = false;
    bool redact = true;
    std::vector<std::string> allowedRepos;
};

/**
 * Run a Model Context Protocol server over stdio (newline-delimited JSON-RPC).
 * Exposes repository inspection, synced terminal activity/evidence and local
 * ACP agent orchestration tools/resources to external clients such as IDEs.
 */
int RunMcpServer(const std::string& defaultRepo, const McpPolicyOptions& policy = {});

}  // namespace gs
