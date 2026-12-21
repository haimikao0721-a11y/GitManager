#pragma once

#include "common.hpp"

#include <string>

namespace gs {

// Starts the local named-pipe RPC broker so other processes (for example
// the desktop host or a standalone `gitcore --mcp-server` owning tasks) can
// receive proxied task control calls from other hosts.
void StartHostIpcService();

// Sends one newline-delimited JSON-RPC proxy request to a host pipe.
// Returns true when a protocol response was received; check response["ok"].
bool HostPipeRpc(const std::string& pipeName, const std::string& token,
                 const std::string& method, const json& params,
                 json& responseOut, std::string& error);

}  // namespace gs
