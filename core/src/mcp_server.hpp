#pragma once

#include <string>

namespace gs {

/**
 * Run a Model Context Protocol server over stdio (newline-delimited JSON-RPC).
 * Exposes repository inspection, synced terminal activity/evidence and local
 * ACP agent orchestration tools/resources to external clients such as IDEs.
 */
int RunMcpServer(const std::string& defaultRepo);

}  // namespace gs
