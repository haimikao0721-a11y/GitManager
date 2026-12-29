#pragma once

#include "common.hpp"

#include <string>

namespace gs {

inline constexpr const char* kClientStateDbPrefix = "client_state:";
inline constexpr const char* kClientStateInitializedSetting = "client_state_initialized";
inline constexpr size_t kMaxClientStateKeys = 64;
inline constexpr size_t kMaxClientStateKeyBytes = 96;
inline constexpr size_t kMaxClientStateValueBytes = 2ULL * 1024ULL * 1024ULL;
inline constexpr size_t kMaxClientStateTotalBytes = 8ULL * 1024ULL * 1024ULL;

inline bool IsValidClientStateKey(const std::string& key) {
    if (key.empty() || key.size() > kMaxClientStateKeyBytes) return false;
    for (const unsigned char ch : key) {
        const bool ok = (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') ||
                         (ch >= '0' && ch <= '9') || ch == '.' || ch == '_' ||
                         ch == '-' || ch == ':';
        if (!ok) return false;
    }
    return true;
}

inline bool ValidateClientState(const json& state, std::string& error) {
    if (!state.is_object()) {
        error = "client state must be an object";
        return false;
    }
    if (state.size() > kMaxClientStateKeys) {
        error = "too many client state keys";
        return false;
    }
    size_t totalBytes = 0;
    for (auto it = state.begin(); it != state.end(); ++it) {
        if (!IsValidClientStateKey(it.key())) {
            error = "invalid client state key: " + it.key();
            return false;
        }
        if (!it.value().is_string()) {
            error = "client state value must be a string or null: " + it.key();
            return false;
        }
        const std::string& value = it.value().get_ref<const std::string&>();
        if (value.size() > kMaxClientStateValueBytes) {
            error = "client state value too large: " + it.key();
            return false;
        }
        totalBytes += it.key().size() + value.size();
        if (totalBytes > kMaxClientStateTotalBytes) {
            error = "client state too large";
            return false;
        }
    }
    return true;
}

}  // namespace gs
