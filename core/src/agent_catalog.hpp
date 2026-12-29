#pragma once

#include "config.hpp"

#include <string>
#include <vector>

namespace gs {

struct AgentCatalogEntry {
    const char* id;
    /** Candidate executable names, most specific first. */
    std::vector<const char*> commands;
    /** Lower-case substrings that identify this agent in version/agentInfo text. */
    std::vector<const char*> identityHints;
    const char* desktopHintZh;
    const char* desktopHintEn;
};

inline const std::vector<AgentCatalogEntry>& AgentCatalog() {
    static const std::vector<AgentCatalogEntry> entries = {
        {"opencode", {"opencode"}, {"opencode"}, "", ""},
        {"dsh-harness", {"dsh"}, {"dsh", "deepseek"}, "", ""},
        {"antigravity", {"agy"}, {"antigravity", "agy"}, "", ""},
        {"cursor",
         {"cursor-agent", "agent"},
         {"cursor"},
         "Cursor 桌面端不是 ACP 入口；请安装 Cursor CLI（agent acp / cursor-agent acp）并完成登录。",
         "The Cursor desktop app is not an ACP endpoint; install Cursor CLI (agent acp / cursor-agent acp) and sign in."},
        {"grok", {"grok"}, {"grok"}, "", ""},
        {"devin", {"devin"}, {"devin"}, "", ""},
        {"claude-code",
         {"claude-agent-acp"},
         {"claude"},
         "Claude 桌面端/Claude Code 桌面端不是 ACP 入口；请安装 claude-agent-acp 并先运行 claude 登录。",
         "The Claude / Claude Code desktop apps are not ACP endpoints; install claude-agent-acp and sign in with claude first."},
        {"codex",
         {"codex-acp"},
         {"codex"},
         "Codex 桌面端不是 ACP 入口；请安装 codex-acp 并先运行 codex login 或配置 OPENAI_API_KEY。",
         "The Codex desktop app is not an ACP endpoint; install codex-acp and run codex login (or set OPENAI_API_KEY) first."},
        {"kimi",
         {"kimi"},
         {"kimi"},
         "Kimi 桌面端不是 ACP 入口；请安装 Kimi Code CLI 并先运行 kimi login。",
         "The Kimi desktop app is not an ACP endpoint; install Kimi Code CLI and run kimi login first."},
        {"minimax",
         {"mcode", "code-acp"},
         {"minimax", "mcode"},
         "MiniMax 桌面端不是 ACP 入口；请安装 MiniMax Code CLI 并先运行 mcode login。",
         "The MiniMax desktop app is not an ACP endpoint; install MiniMax Code CLI and run mcode login first."},
    };
    return entries;
}

inline const AgentCatalogEntry* FindAgentCatalogEntry(const std::string& id) {
    for (const auto& entry : AgentCatalog()) {
        if (IEquals(entry.id, id)) return &entry;
    }
    return nullptr;
}

/**
 * Commands to try for an extension: the user's configured command first, then
 * catalog candidates (for example Cursor CLI is shipped as both `agent` and
 * `cursor-agent` depending on version).
 */
inline std::vector<std::string> CandidateCommandsForExtension(const AgentExtension& ext) {
    std::vector<std::string> out;
    auto add = [&](const std::string& raw) {
        const std::string cmd = Trim(raw);
        if (cmd.empty()) return;
        for (const auto& existing : out) {
            if (IEquals(existing, cmd)) return;
        }
        out.push_back(cmd);
    };
    add(ext.command);
    if (const AgentCatalogEntry* entry = FindAgentCatalogEntry(ext.id)) {
        for (const char* candidate : entry->commands) add(candidate ? candidate : "");
    }
    return out;
}

inline std::string DesktopHintForExtension(const std::string& id) {
    const AgentCatalogEntry* entry = FindAgentCatalogEntry(id);
    if (!entry || !entry->desktopHintZh || !entry->desktopHintEn) return {};
    if (entry->desktopHintZh[0] == '\0') return {};
    return UiText(entry->desktopHintZh, entry->desktopHintEn);
}

/**
 * Returns true when a command's --version output clearly belongs to another
 * catalog entry (for example `agent` resolving to Grok when probing Cursor).
 * Agents whose version output has no identity text are left untouched.
 */
inline bool VersionSuggestsOtherCatalogAgent(const std::string& extId,
                                             const std::string& version) {
    const std::string lower = ToLower(version);
    if (lower.empty()) return false;
    const AgentCatalogEntry* self = FindAgentCatalogEntry(extId);
    if (self) {
        for (const char* hint : self->identityHints) {
            if (hint && hint[0] && lower.find(ToLower(hint)) != std::string::npos) {
                return false;
            }
        }
    }
    for (const auto& entry : AgentCatalog()) {
        if (IEquals(entry.id, extId)) continue;
        for (const char* hint : entry.identityHints) {
            if (hint && hint[0] && lower.find(ToLower(hint)) != std::string::npos) {
                return true;
            }
        }
    }
    return false;
}

}  // namespace gs
