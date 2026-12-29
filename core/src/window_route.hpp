#pragma once

#include <string>

namespace gs {

/**
 * Validate a route/hash passed from the renderer when opening a secondary
 * window. Only safe URL fragment characters are accepted; anything else is
 * rejected instead of being interpolated into the navigation URL.
 */
inline std::string SanitizeWindowRoute(const std::string& raw) {
    if (raw.empty()) return {};
    std::string route = raw[0] == '#' ? raw : ("#" + raw);
    if (route.size() > 256) route.resize(256);
    for (const unsigned char ch : route) {
        const bool allowed = (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') ||
                              (ch >= '0' && ch <= '9') || ch == '#' || ch == '=' ||
                              ch == '&' || ch == '?' || ch == '%' || ch == '.' ||
                              ch == '_' || ch == '-' || ch == '/';
        if (!allowed) return {};
    }
    return route;
}

}  // namespace gs
