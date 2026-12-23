#pragma once

#include <string>

namespace gs {

// Shared by RPC argument checks and unit tests. Production behavior is unchanged:
// reject empty values, values longer than 512, a leading '-', ASCII control
// characters, spaces, and tabs.
inline bool IsSafeGitArg(const std::string& value) {
    if (value.empty() || value.size() > 512) return false;
    if (value.front() == '-') return false;
    for (unsigned char ch : value) {
        if (ch < 0x20 || ch == 0x7f || ch == ' ' || ch == '\t') return false;
    }
    return true;
}

}  // namespace gs
