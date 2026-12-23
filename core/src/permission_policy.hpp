#pragma once

#include "common.hpp"

#include <initializer_list>
#include <string>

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

}  // namespace permission_detail

// Classify destructive permissions from the tool title/name/kind and shell
// command/rawInput command metadata only. File contents (Write/Edit payloads)
// are deliberately ignored: source code containing words like "shutdown" or
// "format " must not turn an ordinary edit into a destructive prompt.
inline bool LooksDestructivePermission(const json& params) {
    if (!params.is_object()) return false;
    std::string text = permission_detail::PermissionLabelText(params);
    permission_detail::CollectPermissionCommandText(params, text, 0);
    text = ToLower(text);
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

}  // namespace gs
