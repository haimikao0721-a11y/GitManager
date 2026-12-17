#pragma once

#include "common.hpp"

#include <map>

namespace gs {

struct Account {
    std::string id;
    std::string name;
    std::string githubUser;
    std::string gitName;
    std::string email;
    std::string httpsUser;
    std::string sshHost;
    std::string sshKey;
    std::string defaultOwner;
    std::string note;
    std::string authType = "https";
    bool isDefault = false;
    std::string worktreeRoot;
    std::string branchPrefix;
    std::string quickMode = "safe";

    json ToJson() const;
    static Account FromJson(const json& value);
    std::string EffectiveGitName() const;
    std::string EffectiveOwner() const;
};

struct AppearanceSettings {
    std::string backgroundImage;
    int backgroundOpacity = 45;
    int backgroundBlur = 0;
    std::string backgroundFit = "cover";
    int backgroundScale = 100;
    int backgroundPositionX = 50;
    int backgroundPositionY = 50;
    bool backgroundMuted = true;
    int backgroundVolume = 50;
    int backgroundOverlayOpacity = 35;
    int panelOpacity = 84;
    int panelBlur = 12;
    std::string accentColor;
    bool customPaletteEnabled = false;
    std::string bgColor;
    std::string panelColor;
    std::string textColor;
    std::string borderColor;

    json ToJson() const;
    static AppearanceSettings FromJson(const json& value);
    void Normalize();
};

struct ThemeCombo {
    std::string id;
    std::string name;
    std::string theme = "dark";
    AppearanceSettings appearance;

    json ToJson() const;
    static ThemeCombo FromJson(const json& value);
    void Normalize();
};

struct TerminalAppearanceSettings {
    std::string fontFamily = "'Cascadia Code', 'JetBrains Mono', Consolas, monospace";
    int fontSize = 13;
    double lineHeight = 1.2;
    int letterSpacing = 0;
    int opacity = 100;
    int scrollback = 8000;
    std::string colorScheme;
    std::string foreground;
    std::string background;
    std::string cursor;
    std::string selectionBackground;
    std::string ansiRed;
    std::string ansiGreen;
    std::string ansiYellow;
    std::string ansiBlue;
    std::string ansiMagenta;
    std::string ansiCyan;
    std::string backgroundImage;
    std::string skin = "auto";
    bool skinMotion = true;

    json ToJson() const;
    static TerminalAppearanceSettings FromJson(const json& value);
    void Normalize();
};

struct AgentExtension {
    std::string id;
    std::string alias;
    std::string name;
    std::string protocol = "acp";
    std::string command;
    std::vector<std::string> acpArgs;
    std::string installCommand;
    std::string loginCommand;
    std::string versionArgs = "--version";
    std::string description;
    bool enabled = false;
    bool acpConfigured = false;
    bool autoListen = false;
    std::string permissionMode = "ask";
    bool builtin = false;
    bool allowAutoTest = true;
    std::map<std::string, std::string> configValues;

    json ToJson() const;
    static AgentExtension FromJson(const json& value);
    void Normalize();
};

struct Settings {
    std::string theme = "dark";
    std::string language = "zh-CN";
    bool confirmDestructive = true;
    std::string editor = "code";
    std::string terminal = "wt";
    int terminalLimit = 4;
    int historyLimit = 2000;
    TerminalAppearanceSettings terminalAppearance;
    AppearanceSettings appearance;
    std::vector<ThemeCombo> themeCombos;
    std::map<std::string, std::string> shortcuts;
    json ToJson() const;
    static Settings FromJson(const json& value);
};

struct Config {
    int version = 2;
    std::vector<std::string> scanRoots;
    std::vector<Account> accounts;
    std::unordered_map<std::string, std::string> repoAccountBindings;
    std::vector<AgentExtension> agentExtensions;
    Settings settings;

    json ToJson() const;
    static Config FromJson(const json& value);
    static Config Default();
    static Config Load(const std::string& path);
    bool Save(const std::string& path) const;
    Account* FindAccount(const std::string& id);
    const Account* FindAccount(const std::string& id) const;
    Account* DefaultAccount();
    const Account* DefaultAccount() const;
    void Normalize();

    static std::string DefaultConfigPath();
    static std::string DataDir();
};

}  // namespace gs
