#pragma once

#include "common.hpp"

#include <string>

namespace gs {

// Starts the local named-pipe RPC broker so other processes (for example
// `gitcore --mcp-server`) can proxy task control calls to this desktop host.
void StartHostIpcService();

// Sends one newline-delimited JSON-RPC proxy request to a host pipe.
// Returns true when a protocol response was received; check response["ok"].
bool HostPipeRpc(const std::string& pipeName, const std::string& token,
                 const std::string& method, const json& params,
                 json& responseOut, std::string& error);

}  // namespace gs
