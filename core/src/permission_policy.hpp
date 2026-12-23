#pragma once

#include "common.hpp"

#include <cwctype>
#include <filesystem>
#include <initializer_list>
#include <string>
#include <vector>

namespace gs {

namespace permission_detail {

inline bool IsPermissionContentKey(const std::string& key) {
    return key == "content" || key == "contents" || key == "text" ||
           key == "filetext" || key == "file_text" || key == "newtext" ||
           key == "new_text" || key == "oldtext" || key == "old_text" ||
           key == "newstring" || key == "new_string" || key == "oldstring" ||
           key == "old_string" || key == "patch" || key == "diff" ||
           key == "body" || key == "source" || key == "code" ||
           key == "filecontent" || key == "file_content" || key == "message" ||
           key == "prompt" || key == "description" || key == "selection" ||
           key == "selectedtext" || key == "selected_text";
}

inline bool IsPermissionCommandKey(const std::string& key) {
    return key == "command" || key == "cmd" || key == "commandline" ||
           key == "command_line" || key == "shellcommand" ||
           key == "shell_command" || key == "script" || key == "argv" ||
           key == "exec" || key == "executable" || key == "program";
}

inline bool IsPermissionWrapperKey(const std::string& key) {
    return key == "rawinput" || key == "raw_input" || key == "input" ||
           key == "arguments" || key == "args" || key == "toolcall" ||
           key == "tool_call" || key == "params";
}

inline void AppendCommandValue(const json& value, std::string& out, int depth) {
    if (depth > 5) return;
    if (value.is_string()) {
        out += value.get<std::string>();
        out.push_back('\n');
        return;
    }
    if (value.is_array()) {
        for (const auto& item : value) AppendCommandValue(item, out, depth + 1);
        return;
    }
    if (!value.is_object()) return;
    for (auto it = value.begin(); it != value.end(); ++it) {
        const std::string key = ToLower(it.key());
        if (IsPermissionContentKey(key)) continue;
        if (IsPermissionCommandKey(key) || IsPermissionWrapperKey(key)) {
            AppendCommandValue(it.value(), out, depth + 1);
        }
    }
}

inline void CollectPermissionCommandText(const json& value, std::string& out, int depth) {
    if (depth > 5 || !value.is_object()) return;
    for (auto it = value.begin(); it != value.end(); ++it) {
        const std::string key = ToLower(it.key());
        if (IsPermissionContentKey(key)) continue;
        if (IsPermissionCommandKey(key) || IsPermissionWrapperKey(key)) {
            AppendCommandValue(it.value(), out, depth + 1);
        }
    }
}

inline void AppendLabelValue(const json& object, const char* key, std::string& out) {
    if (!object.is_object() || !object.contains(key)) return;
    const json& value = object[key];
    if (value.is_string()) {
        out += value.get<std::string>();
        out.push_back('\n');
    }
}

inline std::string FirstWordLower(const std::string& text) {
    size_t start = 0;
    while (start < text.size() && static_cast<unsigned char>(text[start]) <= ' ') ++start;
    size_t end = start;
    while (end < text.size()) {
        const unsigned char ch = static_cast<unsigned char>(text[end]);
        if (ch <= ' ' || ch == ':' || ch == '`') break;
        ++end;
    }
    return ToLower(text.substr(start, end - start));
}

inline bool IsFileEditingTool(const json& params, const json& tool) {
    auto matchesKind = [](std::string value) {
        value = ToLower(value);
        return value.find("edit") != std::string::npos ||
               value.find("write") != std::string::npos ||
               value.find("create") != std::string::npos ||
               value.find("patch") != std::string::npos ||
               value.find("read") != std::string::npos ||
               value.find("search") != std::string::npos ||
               value.find("grep") != std::string::npos;
    };
    auto checkObject = [&](const json& obj) {
        if (!obj.is_object()) return false;
        for (const char* key : {"kind", "name", "toolName", "tool_name"}) {
            if (obj.contains(key) && obj[key].is_string() &&
                matchesKind(obj[key].get<std::string>())) {
                return true;
            }
        }
        if (obj.contains("title") && obj["title"].is_string()) {
            const std::string word = FirstWordLower(obj["title"].get<std::string>());
            if (word == "write" || word == "edit" || word == "create" || word == "patch" ||
                word == "apply" || word == "save" || word == "read" || word == "search" ||
                word == "grep") {
                return true;
            }
        }
        return false;
    };
    return checkObject(params) || checkObject(tool);
}

inline std::string PermissionLabelText(const json& params) {
    std::string out;
    const json tool =
        params.contains("toolCall") && params["toolCall"].is_object() ? params["toolCall"]
                                                                      : json::object();
    const bool fileEditing = IsFileEditingTool(params, tool);
    for (const char* key : {"name", "toolName", "tool_name", "action", "operation"}) {
        AppendLabelValue(params, key, out);
    }
    AppendLabelValue(params, "kind", out);
    // For Write/Edit/Read-style tools the title usually embeds the repository
    // path (``Write `path/to/file```). A path containing words like
    // "shutdown" or "format " is not a destructive command; only the tool kind
    // and explicit command metadata are relevant.
    if (!fileEditing) AppendLabelValue(params, "title", out);
    if (!tool.is_null()) {
        for (const char* key : {"name", "kind", "toolName", "tool_name"}) {
            AppendLabelValue(tool, key, out);
        }
        if (!fileEditing) AppendLabelValue(tool, "title", out);
    }
    return out;
}

inline std::string PermissionAuditText(const json& params) {
    std::string text = PermissionLabelText(params);
    CollectPermissionCommandText(params, text, 0);
    return ToLower(text);
}

inline bool IsPermissionPathKey(const std::string& key) {
    return key == "path" || key == "file_path" || key == "filepath" ||
           key == "target_file" || key == "targetfile" || key == "directory" ||
           key == "dir" || key == "cwd" || key == "workdir" ||
           key == "working_directory" || key == "notebook_path";
}

inline void CollectPermissionPaths(const json& value, std::vector<std::string>& out, int depth) {
    if (depth > 5) return;
    if (value.is_array()) {
        for (const auto& item : value) CollectPermissionPaths(item, out, depth + 1);
        return;
    }
    if (!value.is_object()) return;
    for (auto it = value.begin(); it != value.end(); ++it) {
        const std::string key = ToLower(it.key());
        if (IsPermissionContentKey(key)) continue;
        if (IsPermissionPathKey(key)) {
            if (it.value().is_string()) {
                const std::string path = Trim(it.value().get<std::string>());
                if (!path.empty()) out.push_back(path);
            }
            continue;
        }
        if (IsPermissionWrapperKey(key) || key == "locations" || key == "location" ||
            key == "context" || key == "metadata") {
            CollectPermissionPaths(it.value(), out, depth + 1);
        }
    }
}

inline bool IsPathBearingTool(const json& params, const json& tool) {
    auto matchesKind = [](std::string value) {
        value = ToLower(value);
        return value == "edit" || value == "delete" || value == "move" ||
               value == "read" || value == "search" ||
               value.find("write") != std::string::npos ||
               value.find("create") != std::string::npos ||
               value.find("patch") != std::string::npos ||
               value.find("rename") != std::string::npos ||
               value.find("copy") != std::string::npos ||
               value.find("grep") != std::string::npos ||
               value.find("glob") != std::string::npos ||
               value.find("search") != std::string::npos;
    };
    auto checkObject = [&](const json& obj) {
        if (!obj.is_object()) return false;
        for (const char* key : {"kind", "name", "toolName", "tool_name"}) {
            if (obj.contains(key) && obj[key].is_string() &&
                matchesKind(obj[key].get<std::string>())) {
                return true;
            }
        }
        if (obj.contains("title") && obj["title"].is_string()) {
            const std::string word = FirstWordLower(obj["title"].get<std::string>());
            return word == "write" || word == "edit" || word == "create" ||
                   word == "patch" || word == "apply" || word == "save" ||
                   word == "read" || word == "delete" || word == "remove" ||
                   word == "move" || word == "rename" || word == "copy" ||
                   word == "glob" || word == "grep" || word == "search" ||
                   word == "list";
        }
        return false;
    };
    return checkObject(params) || checkObject(tool);
}

inline void CollectBacktickSegments(const std::string& title, std::vector<std::string>& out) {
    size_t pos = 0;
    while (pos < title.size()) {
        const size_t start = title.find('`', pos);
        if (start == std::string::npos) break;
        const size_t end = title.find('`', start + 1);
        if (end == std::string::npos) break;
        const std::string segment = Trim(title.substr(start + 1, end - start - 1));
        if (!segment.empty()) out.push_back(segment);
        pos = end + 1;
    }
}

inline std::wstring NormalizeWidePath(const fs::path& path) {
    std::wstring value = path.lexically_normal().wstring();
    for (wchar_t& ch : value) {
        if (ch == L'/') ch = L'\\';
        ch = static_cast<wchar_t>(towlower(ch));
    }
    while (value.size() > 1 && value.back() == L'\\' &&
           !(value.size() == 3 && value[1] == L':')) {
        value.pop_back();
    }
    return value;
}

inline bool IsPathWithinRepoRoot(const std::string& repoRootUtf8, const std::string& candidateUtf8) {
    if (repoRootUtf8.empty() || candidateUtf8.empty()) return true;
    // Explicit home-directory expansion (~/...) points outside the workspace.
    if (candidateUtf8[0] == '~') return false;
    std::error_code ec;
    fs::path root = fs::weakly_canonical(PathFromUtf8(repoRootUtf8), ec);
    if (ec) {
        ec.clear();
        root = fs::absolute(PathFromUtf8(repoRootUtf8), ec).lexically_normal();
    }
    if (ec || root.empty()) return true;
    fs::path candidate = PathFromUtf8(candidateUtf8);
    if (candidate.is_relative()) candidate = root / candidate;
    fs::path resolved = fs::weakly_canonical(candidate, ec);
    if (ec) {
        ec.clear();
        resolved = fs::absolute(candidate, ec).lexically_normal();
    }
    if (ec || resolved.empty()) return false;
    const std::wstring rootNorm = NormalizeWidePath(root);
    const std::wstring candidateNorm = NormalizeWidePath(resolved);
    if (rootNorm.empty()) return true;
    if (candidateNorm == rootNorm) return true;
    std::wstring prefix = rootNorm;
    if (prefix.back() != L'\\') prefix.push_back(L'\\');
    return candidateNorm.rfind(prefix, 0) == 0;
}

inline bool PermissionPathsWithinRepo(const json& params, const std::string& repoRoot) {
    if (repoRoot.empty() || !params.is_object()) return true;
    std::vector<std::string> paths;
    CollectPermissionPaths(params, paths, 0);
    const json tool = params.contains("toolCall") && params["toolCall"].is_object()
                          ? params["toolCall"]
                          : json::object();
    if (IsPathBearingTool(params, tool)) {
        auto collectTitle = [&](const json& obj) {
            if (obj.is_object() && obj.contains("title") && obj["title"].is_string()) {
                CollectBacktickSegments(obj["title"].get<std::string>(), paths);
            }
        };
        collectTitle(params);
        collectTitle(tool);
    }
    for (const auto& path : paths) {
        if (!IsPathWithinRepoRoot(repoRoot, path)) return false;
    }
    return true;
}

inline bool LooksLikeSensitivePermission(const json& params) {
    const std::string text = PermissionAuditText(params);
    for (const char* needle : {
             "curl ", "curl.exe", "wget ", "wget.exe", "invoke-webrequest",
             "invoke-restmethod", "iwr ", "irm ", "ncat ", "netcat ",
             "ssh ", "scp ", "sftp ", "ftp ", "telnet ", "certutil ",
             "bitsadmin ", "invoke-expression", "iex(", "downloadstring",
             "downloadfile", "frombase64string", "base64 -d",
             "git push", "git remote add", "git remote set-url", "git remote remove",
             "npm publish", "pnpm publish", "yarn publish", "twine upload",
             "id_rsa", ".ssh/", ".aws/credentials", ".git-credentials", "auth.json",
             "gh auth token", "git credential",
         }) {
        if (text.find(needle) != std::string::npos) return true;
    }
    return false;
}

}  // namespace permission_detail

enum class PermissionRisk { Safe, Confirm, Destructive };

// Classify destructive permissions from the tool title/name/kind and shell
// command/rawInput command metadata only. File contents (Write/Edit payloads)
// are deliberately ignored: source code containing words like "shutdown" or
// "format " must not turn an ordinary edit into a destructive prompt.
inline bool LooksDestructivePermission(const json& params) {
    if (!params.is_object()) return false;
    const std::string text = permission_detail::PermissionAuditText(params);
    for (const char* needle : {
             "rm -rf", "rm -fr", "rmdir /s", "rd /s", "del /f", "del /s",
             "erase /f", "git reset --hard", "git clean -fd", "git clean -fdx",
             "push --force", "push -f", "force push", "drop database", "drop table",
             "truncate table", "remove-item -recurse", "remove-item -force",
             "reg delete", "format ", "mkfs", "dd if=", "shutdown", "stop-computer",
             "diskpart", "删除", "格式化", "强推", "重置 --hard", "清空工作区",
         }) {
        if (text.find(needle) != std::string::npos) return true;
    }
    return false;
}

// Central guardrail decision for auto-approved ACP permissions:
// - Destructive commands always require explicit approval.
// - File operations outside the task repository require explicit approval.
// - Outbound network / remote mutation / credential-sensitive commands
//   require explicit approval instead of being silently auto-approved.
inline PermissionRisk ClassifyPermissionRisk(const json& params,
                                             const std::string& repoRoot = {}) {
    if (!params.is_object()) return PermissionRisk::Safe;
    if (LooksDestructivePermission(params)) return PermissionRisk::Destructive;
    if (!permission_detail::PermissionPathsWithinRepo(params, repoRoot)) {
        return PermissionRisk::Confirm;
    }
    if (permission_detail::LooksLikeSensitivePermission(params)) {
        return PermissionRisk::Confirm;
    }
    return PermissionRisk::Safe;
}

}  // namespace gs
