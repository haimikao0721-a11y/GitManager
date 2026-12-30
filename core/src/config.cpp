#include "config.hpp"

#include <cmath>
#include <ctime>
#include <iostream>

namespace gs {

namespace {

std::string GitGlobalValue(const std::string& key) {
    auto result = RunProcess(
        L"git.exe",
        {L"config", L"--global", L"--get", Utf8ToWide(key)},
        L"",
        10000);
    if (result.exitCode != 0) return {};
    return Trim(result.output);
}

std::string NormalizeAuthType(const std::string& value) {
    return IEquals(value, "ssh") ? "ssh" : "https";
}

std::string SafeString(const json& value, const std::string& key, const std::string& fallback = {}) {
    if (!value.is_object() || !value.contains(key) || !value[key].is_string()) return fallback;
    return value[key].get<std::string>();
}

bool SafeBool(const json& value, const std::string& key, bool fallback = false) {
    if (!value.is_object() || !value.contains(key) || !value[key].is_boolean()) return fallback;
    return value[key].get<bool>();
}

int SafeInt(const json& value, const std::string& key, int fallback = 0) {
    if (!value.is_object() || !value.contains(key) || !value[key].is_number_integer()) return fallback;
    return value[key].get<int>();
}

double SafeDouble(const json& value, const std::string& key, double fallback = 0) {
    if (!value.is_object() || !value.contains(key) || !value[key].is_number()) return fallback;
    return value[key].get<double>();
}

bool IsWritableDataDir(const fs::path& dir) {
    if (!EnsureDirectory(dir)) return false;
    fs::path probe = dir / L".write-test";
    bool ok = WriteFileUtf8(probe, "ok");
    if (ok) DeleteFileW(probe.c_str());
    return ok;
}

fs::path ExecutableDir() {
    wchar_t modulePath[MAX_PATH] = {};
    DWORD length = GetModuleFileNameW(nullptr, modulePath, MAX_PATH);
    if (length == 0) return fs::current_path();
    return fs::path(modulePath).parent_path();
}

std::string ResolveDataDir() {
    std::string overridePath = GetEnvUtf8("GIT_SWITCHER_V2_DATA");
    if (!overridePath.empty() && IsWritableDataDir(PathFromUtf8(overridePath))) {
        return overridePath;
    }

    std::vector<fs::path> candidates;
    std::string appData = GetEnvUtf8("APPDATA");
    if (!appData.empty()) candidates.push_back(PathFromUtf8(appData) / L"GitAccountSwitcherV2");
    std::string localAppData = GetEnvUtf8("LOCALAPPDATA");
    if (!localAppData.empty()) candidates.push_back(PathFromUtf8(localAppData) / L"GitAccountSwitcherV2");
    candidates.push_back(ExecutableDir() / L"data");
    std::string home = HomeDir();
    if (!home.empty()) candidates.push_back(PathFromUtf8(home) / L"GitAccountSwitcherV2");
    std::error_code ec;
    fs::path temp = fs::temp_directory_path(ec);
    if (!ec) candidates.push_back(temp / L"GitAccountSwitcherV2");

    for (const auto& candidate : candidates) {
        if (IsWritableDataDir(candidate)) return PathToUtf8(candidate);
    }
    return PathToUtf8(ExecutableDir() / L"data");
}

std::vector<AgentExtension> BuiltinAgentExtensions() {
    std::vector<AgentExtension> out;

    AgentExtension opencode;
    opencode.id = "opencode";
    opencode.alias = "opencode";
    opencode.name = "OpenCode";
    opencode.protocol = "acp";
    opencode.command = "opencode";
    opencode.acpArgs = {"acp"};
    opencode.installCommand = "npm install -g opencode-ai";
    opencode.loginCommand = "opencode auth login";
    opencode.versionArgs = "--version";
    opencode.description = "开源终端与 IDE 编程代理，原生内置标准 ACP (stdio JSON-RPC) 服务。";
    opencode.builtin = true;
    opencode.allowAutoTest = true;
    out.push_back(opencode);

    AgentExtension dsh;
    dsh.id = "dsh-harness";
    dsh.alias = "dsh";
    dsh.name = "DeepSeek Harness (dsh)";
    dsh.protocol = "acp";
    dsh.command = "dsh";
    dsh.acpArgs = {"--profile", "acp"};
    dsh.installCommand = "npm install -g @deepseek-ai/dsh";
    dsh.loginCommand = "dsh";
    dsh.versionArgs = "--version";
    dsh.description = "DeepSeek Harness 开源代理框架，支持 --profile acp 标准 JSON-RPC 调度。";
    dsh.builtin = true;
    dsh.allowAutoTest = true;
    out.push_back(dsh);

    AgentExtension antigravity;
    antigravity.id = "antigravity";
    antigravity.alias = "agy";
    antigravity.name = "Google Antigravity";
    antigravity.protocol = "acp";
    antigravity.command = "agy";
    antigravity.acpArgs = {"acp"};
    antigravity.installCommand = "irm https://antigravity.google/cli/install.ps1 | iex";
    antigravity.loginCommand = "agy acp --login";
    antigravity.versionArgs = "--version";
    antigravity.description =
        "Google Antigravity 官方 CLI，内置 agy acp 标准 ACP stdio 服务；安装与登录均走官方 CLI。";
    antigravity.builtin = true;
    antigravity.allowAutoTest = true;
    out.push_back(antigravity);

    AgentExtension cursor;
    cursor.id = "cursor";
    cursor.alias = "cursor";
    cursor.name = "Cursor CLI (ACP)";
    cursor.protocol = "acp";
    cursor.command = "agent";
    cursor.acpArgs = {"--trust", "acp"};
    cursor.installCommand =
        "irm 'https://cursor.com/install?win32=true' | iex;  # or: npm i -g @cursor/cli";
    cursor.loginCommand = "agent login";
    cursor.versionArgs = "--version";
    cursor.description =
        "Cursor 官方 CLI 的 ACP 入口（agent acp）。桌面 GUI 请用设置里的编辑器命令 cursor 打开仓库；后台调度走本 ACP stdio。";
    cursor.builtin = true;
    cursor.allowAutoTest = true;
    out.push_back(cursor);

    AgentExtension grok;
    grok.id = "grok";
    grok.alias = "grok";
    grok.name = "Grok CLI (ACP)";
    grok.protocol = "acp";
    grok.command = "grok";
    grok.acpArgs = {"agent", "stdio"};
    grok.installCommand = "irm https://x.ai/cli/unified/install.ps1 | iex";
    grok.loginCommand = "grok login";
    grok.versionArgs = "--version";
    grok.description =
        "xAI Grok / Cursor Cloud 官方 CLI，使用 grok agent stdio 标准 ACP；复用本机 CLI 登录态或 XAI_API_KEY。";
    grok.builtin = true;
    grok.allowAutoTest = true;
    out.push_back(grok);

    AgentExtension devin;
    devin.id = "devin";
    devin.alias = "devin";
    devin.name = "Devin CLI";
    devin.protocol = "acp";
    devin.command = "devin";
    devin.acpArgs = {"acp"};
    devin.installCommand = "irm https://static.devin.ai/cli/setup.ps1 | iex";
    devin.loginCommand = "devin auth login";
    devin.versionArgs = "--version";
    devin.description =
        "Devin 官方 CLI，内置 devin acp 标准 ACP stdio 服务；通过 devin auth login 独立登录，不走私有 Token。";
    devin.builtin = true;
    devin.allowAutoTest = true;
    out.push_back(devin);

    AgentExtension claude;
    claude.id = "claude-code";
    claude.alias = "claude";
    claude.name = "Claude Code (ACP Adapter)";
    claude.protocol = "acp";
    claude.command = "claude-agent-acp";
    claude.acpArgs = {};
    claude.installCommand = "npm install -g @agentclientprotocol/claude-agent-acp";
    claude.loginCommand = "claude";
    claude.versionArgs = "--version";
    claude.description = "仅提供标准 ACP 适配配置与独立终端登录引导，不触碰或转发账户凭据，需手动启用后使用。";
    claude.builtin = true;
    claude.allowAutoTest = false;
    out.push_back(claude);

    AgentExtension codex;
    codex.id = "codex";
    codex.alias = "codex";
    codex.name = "OpenAI Codex (ACP Adapter)";
    codex.protocol = "acp";
    codex.command = "codex-acp";
    codex.acpArgs = {};
    codex.installCommand = "npm install -g @agentclientprotocol/codex-acp";
    codex.loginCommand = "codex login";
    codex.versionArgs = "--version";
    codex.description =
        "Codex ACP 桥接（stdio JSON-RPC）。先 codex login 或配置 OPENAI_API_KEY；桌面 Codex/VS Code 扩展不走此通道，后台调度用本适配器。";
    codex.builtin = true;
    codex.allowAutoTest = true;
    out.push_back(codex);

    AgentExtension kimi;
    kimi.id = "kimi";
    kimi.alias = "kimi";
    kimi.name = "Kimi Code (ACP)";
    kimi.protocol = "acp";
    kimi.command = "kimi";
    kimi.acpArgs = {"acp"};
    kimi.installCommand = "irm https://code.kimi.com/kimi-code/install.ps1 | iex";
    kimi.loginCommand = "kimi login";
    kimi.versionArgs = "--version";
    kimi.description =
        "Kimi Code CLI 官方 ACP 入口（kimi acp）。先运行 kimi login 完成登录；桌面端 GUI 不走此通道，后台调度使用本 CLI ACP。";
    kimi.builtin = true;
    kimi.allowAutoTest = true;
    out.push_back(kimi);

    AgentExtension minimax;
    minimax.id = "minimax";
    minimax.alias = "minimax";
    minimax.name = "MiniMax Code (ACP)";
    minimax.protocol = "acp";
    minimax.command = "mcode";
    minimax.acpArgs = {"acp"};
    minimax.installCommand = "irm https://filecdn.minimax.chat/public/install.ps1 | iex";
    minimax.loginCommand = "mcode login";
    minimax.versionArgs = "--version";
    minimax.description =
        "MiniMax Code CLI 官方 ACP 入口（mcode acp）。先运行 mcode login 完成登录（国际区可加 --region global）；桌面端 GUI 不走此通道。";
    minimax.builtin = true;
    minimax.allowAutoTest = true;
    out.push_back(minimax);

    return out;
}

std::string NormalizeExtensionAlias(const std::string& raw) {
    std::string out;
    for (unsigned char ch : raw) {
        if (std::isalnum(ch) || ch == '-' || ch == '_') {
            out.push_back(static_cast<char>(std::tolower(ch)));
        }
    }
    return out;
}

}  // namespace

json AgentExtension::ToJson() const {
    return json{
        {"id", id},
        {"alias", alias},
        {"name", name},
        {"protocol", protocol},
        {"command", command},
        {"acpArgs", acpArgs},
        {"installCommand", installCommand},
        {"loginCommand", loginCommand},
        {"versionArgs", versionArgs},
        {"description", description},
        {"enabled", enabled},
        {"acpConfigured", acpConfigured},
        {"autoListen", autoListen},
        {"permissionMode", permissionMode},
        {"builtin", builtin},
        {"allowAutoTest", allowAutoTest},
        {"configValues", configValues},
    };
}

AgentExtension AgentExtension::FromJson(const json& value) {
    AgentExtension ext;
    if (!value.is_object()) return ext;
    ext.id = SafeString(value, "id", "");
    ext.alias = SafeString(value, "alias", "");
    ext.name = SafeString(value, "name", "");
    ext.protocol = SafeString(value, "protocol", "acp");
    ext.command = SafeString(value, "command", "");
    if (value.contains("acpArgs") && value["acpArgs"].is_array()) {
        for (const auto& item : value["acpArgs"]) {
            if (item.is_string()) ext.acpArgs.push_back(item.get<std::string>());
        }
    }
    ext.installCommand = SafeString(value, "installCommand", "");
    ext.loginCommand = SafeString(value, "loginCommand", "");
    ext.versionArgs = SafeString(value, "versionArgs", "--version");
    ext.description = SafeString(value, "description", "");
    ext.enabled = SafeBool(value, "enabled", false);
    ext.acpConfigured = SafeBool(value, "acpConfigured", false);
    ext.autoListen = SafeBool(value, "autoListen", false);
    ext.permissionMode = SafeString(value, "permissionMode", "ask");
    ext.builtin = SafeBool(value, "builtin", false);
    ext.allowAutoTest = SafeBool(value, "allowAutoTest", true);
    if (value.contains("configValues") && value["configValues"].is_object()) {
        for (auto it = value["configValues"].begin(); it != value["configValues"].end(); ++it) {
            if (it.value().is_string()) {
                ext.configValues[it.key()] = it.value().get<std::string>();
            }
        }
    }
    ext.Normalize();
    return ext;
}

void AgentExtension::Normalize() {
    id = Trim(id);
    alias = NormalizeExtensionAlias(Trim(alias));
    name = Trim(name);
    if (protocol != "acp") protocol = "acp";
    command = Trim(command);
    if (permissionMode != "ask" && permissionMode != "auto") permissionMode = "ask";
    if (versionArgs.empty()) versionArgs = "--version";
    if (id.empty() && !alias.empty()) id = alias;
    if (id.empty()) id = RandomId();
    if (alias.empty()) alias = NormalizeExtensionAlias(id);
    if (name.empty()) name = alias;
    std::map<std::string, std::string> normalizedConfigValues;
    for (const auto& [rawKey, rawValue] : configValues) {
        std::string key = Trim(rawKey);
        std::string value = Trim(rawValue);
        if (key.empty() || key.size() > 64 || value.size() > 4096) continue;
        normalizedConfigValues[key] = value;
        if (normalizedConfigValues.size() >= 16) break;
    }
    configValues = std::move(normalizedConfigValues);
}

json Account::ToJson() const {
    return json{
        {"id", id},
        {"name", name},
        {"githubUser", githubUser},
        {"gitName", gitName},
        {"email", email},
        {"httpsUser", httpsUser},
        {"sshHost", sshHost},
        {"sshKey", sshKey},
        {"defaultOwner", defaultOwner},
        {"note", note},
        {"authType", authType},
        {"isDefault", isDefault},
        {"worktreeRoot", worktreeRoot},
        {"branchPrefix", branchPrefix},
        {"quickMode", quickMode == "fast" ? "fast" : "safe"},
    };
}

Account Account::FromJson(const json& value) {
    Account account;
    account.id = SafeString(value, "id");
    account.name = SafeString(value, "name");
    account.githubUser = SafeString(value, "githubUser");
    account.gitName = SafeString(value, "gitName");
    account.email = SafeString(value, "email");
    account.httpsUser = SafeString(value, "httpsUser");
    account.sshHost = SafeString(value, "sshHost");
    account.sshKey = SafeString(value, "sshKey");
    account.defaultOwner = SafeString(value, "defaultOwner");
    account.note = SafeString(value, "note");
    account.authType = NormalizeAuthType(SafeString(value, "authType", "https"));
    account.isDefault = SafeBool(value, "isDefault", false);
    account.worktreeRoot = SafeString(value, "worktreeRoot");
    account.branchPrefix = SafeString(value, "branchPrefix");
    account.quickMode = SafeString(value, "quickMode", "safe") == "fast" ? "fast" : "safe";
    return account;
}

std::string Account::EffectiveGitName() const {
    if (!gitName.empty()) return gitName;
    if (!githubUser.empty()) return githubUser;
    if (!name.empty()) return name;
    return "Git User";
}

std::string Account::EffectiveOwner() const {
    if (!defaultOwner.empty()) return defaultOwner;
    if (!githubUser.empty()) return githubUser;
    if (!httpsUser.empty()) return httpsUser;
    return {};
}

std::string NormalizeHexColor(const std::string& raw) {
    std::string v = ToLower(Trim(raw));
    if (v.empty()) return {};
    if (v.size() == 4 && v[0] == '#') {
        auto isHex = [](char ch) {
            return (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f');
        };
        if (isHex(v[1]) && isHex(v[2]) && isHex(v[3])) {
            return std::string("#") + v[1] + v[1] + v[2] + v[2] + v[3] + v[3];
        }
        return {};
    }
    if (v.size() != 7 || v[0] != '#') return {};
    for (size_t i = 1; i < 7; ++i) {
        char ch = v[i];
        if (!((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f'))) return {};
    }
    return v;
}

int ClampInt(int value, int minValue, int maxValue) {
    return std::max(minValue, std::min(maxValue, value));
}

json AppearanceSettings::ToJson() const {
    return json{
        {"backgroundImage", backgroundImage},
        {"backgroundOpacity", backgroundOpacity},
        {"backgroundBlur", backgroundBlur},
        {"backgroundFit", backgroundFit},
        {"backgroundScale", backgroundScale},
        {"backgroundPositionX", backgroundPositionX},
        {"backgroundPositionY", backgroundPositionY},
        {"backgroundMuted", backgroundMuted},
        {"backgroundVolume", backgroundVolume},
        {"backgroundOverlayOpacity", backgroundOverlayOpacity},
        {"panelOpacity", panelOpacity},
        {"panelBlur", panelBlur},
        {"accentColor", accentColor},
        {"customPaletteEnabled", customPaletteEnabled},
        {"bgColor", bgColor},
        {"panelColor", panelColor},
        {"textColor", textColor},
        {"borderColor", borderColor},
    };
}

AppearanceSettings AppearanceSettings::FromJson(const json& value) {
    AppearanceSettings item;
    if (!value.is_object()) return item;
    item.backgroundImage = SafeString(value, "backgroundImage", "");
    item.backgroundOpacity = SafeInt(value, "backgroundOpacity", 45);
    item.backgroundBlur = SafeInt(value, "backgroundBlur", 0);
    item.backgroundFit = SafeString(value, "backgroundFit", "cover");
    item.backgroundScale = SafeInt(value, "backgroundScale", 100);
    item.backgroundPositionX = SafeInt(value, "backgroundPositionX", 50);
    item.backgroundPositionY = SafeInt(value, "backgroundPositionY", 50);
    item.backgroundMuted = SafeBool(value, "backgroundMuted", true);
    item.backgroundVolume = SafeInt(value, "backgroundVolume", 50);
    item.backgroundOverlayOpacity = SafeInt(value, "backgroundOverlayOpacity", 35);
    item.panelOpacity = SafeInt(value, "panelOpacity", 84);
    item.panelBlur = SafeInt(value, "panelBlur", 12);
    item.accentColor = SafeString(value, "accentColor", "");
    item.customPaletteEnabled = SafeBool(value, "customPaletteEnabled", false);
    item.bgColor = SafeString(value, "bgColor", "");
    item.panelColor = SafeString(value, "panelColor", "");
    item.textColor = SafeString(value, "textColor", "");
    item.borderColor = SafeString(value, "borderColor", "");
    item.Normalize();
    return item;
}

void AppearanceSettings::Normalize() {
    backgroundImage = Trim(backgroundImage);
    const std::string lowerBackground = ToLower(backgroundImage);
    const bool remote =
        lowerBackground.rfind("http://", 0) == 0 || lowerBackground.rfind("https://", 0) == 0;
    if (remote) {
        bool invalid = backgroundImage.size() > 2048;
        for (char ch : backgroundImage) {
            if (static_cast<unsigned char>(ch) < 0x20) {
                invalid = true;
                break;
            }
        }
        if (invalid) backgroundImage.clear();
    } else if (backgroundImage.find("..") != std::string::npos ||
               backgroundImage.find('/') != std::string::npos ||
               backgroundImage.find('\\') != std::string::npos) {
        if (backgroundImage.rfind("preset:", 0) != 0) backgroundImage.clear();
    }
    backgroundOpacity = ClampInt(backgroundOpacity, 0, 100);
    backgroundBlur = ClampInt(backgroundBlur, 0, 32);
    if (backgroundFit != "cover" && backgroundFit != "contain" && backgroundFit != "fill" &&
        backgroundFit != "tile") {
        backgroundFit = "cover";
    }
    backgroundScale = ClampInt(backgroundScale, 50, 200);
    backgroundPositionX = ClampInt(backgroundPositionX, 0, 100);
    backgroundPositionY = ClampInt(backgroundPositionY, 0, 100);
    backgroundVolume = ClampInt(backgroundVolume, 0, 100);
    backgroundOverlayOpacity = ClampInt(backgroundOverlayOpacity, 0, 90);
    panelOpacity = ClampInt(panelOpacity, 0, 100);
    panelBlur = ClampInt(panelBlur, 0, 24);
    accentColor = NormalizeHexColor(accentColor);
    bgColor = NormalizeHexColor(bgColor);
    panelColor = NormalizeHexColor(panelColor);
    textColor = NormalizeHexColor(textColor);
    borderColor = NormalizeHexColor(borderColor);
}

json TerminalAppearanceSettings::ToJson() const {
    return json{
        {"fontFamily", fontFamily},
        {"fontSize", fontSize},
        {"lineHeight", lineHeight},
        {"letterSpacing", letterSpacing},
        {"opacity", opacity},
        {"scrollback", scrollback},
        {"colorScheme", colorScheme},
        {"foreground", foreground},
        {"background", background},
        {"cursor", cursor},
        {"selectionBackground", selectionBackground},
        {"ansiRed", ansiRed},
        {"ansiGreen", ansiGreen},
        {"ansiYellow", ansiYellow},
        {"ansiBlue", ansiBlue},
        {"ansiMagenta", ansiMagenta},
        {"ansiCyan", ansiCyan},
        {"backgroundImage", backgroundImage},
        {"skin", skin},
        {"skinMotion", skinMotion},
    };
}

TerminalAppearanceSettings TerminalAppearanceSettings::FromJson(const json& value) {
    TerminalAppearanceSettings item;
    if (!value.is_object()) return item;
    item.fontFamily = SafeString(value, "fontFamily", item.fontFamily);
    item.fontSize = SafeInt(value, "fontSize", 13);
    item.lineHeight = SafeDouble(value, "lineHeight", 1.2);
    item.letterSpacing = SafeInt(value, "letterSpacing", 0);
    item.opacity = SafeInt(value, "opacity", 100);
    item.scrollback = SafeInt(value, "scrollback", 8000);
    item.colorScheme = SafeString(value, "colorScheme", "");
    item.foreground = SafeString(value, "foreground", "");
    item.background = SafeString(value, "background", "");
    item.cursor = SafeString(value, "cursor", "");
    item.selectionBackground = SafeString(value, "selectionBackground", "");
    item.ansiRed = SafeString(value, "ansiRed", "");
    item.ansiGreen = SafeString(value, "ansiGreen", "");
    item.ansiYellow = SafeString(value, "ansiYellow", "");
    item.ansiBlue = SafeString(value, "ansiBlue", "");
    item.ansiMagenta = SafeString(value, "ansiMagenta", "");
    item.ansiCyan = SafeString(value, "ansiCyan", "");
    item.backgroundImage = SafeString(value, "backgroundImage", "");
    item.skin = SafeString(value, "skin", "auto");
    item.skinMotion = SafeBool(value, "skinMotion", true);
    item.Normalize();
    return item;
}

void TerminalAppearanceSettings::Normalize() {
    fontFamily.erase(std::remove_if(fontFamily.begin(), fontFamily.end(),
                                    [](unsigned char ch) {
                                        return ch == ';' || ch == '{' || ch == '}' ||
                                               ch == '<' || ch == '>' || ch < 0x20;
                                    }),
                     fontFamily.end());
    fontFamily = Trim(fontFamily);
    if (fontFamily.empty()) {
        fontFamily = "'Cascadia Code', 'JetBrains Mono', Consolas, monospace";
    }
    if (fontFamily.size() > 160) fontFamily.resize(160);
    fontSize = ClampInt(fontSize, 12, 24);
    if (!std::isfinite(lineHeight)) lineHeight = 1.2;
    lineHeight = std::max(1.0, std::min(2.0, lineHeight));
    lineHeight = std::round(lineHeight * 100.0) / 100.0;
    letterSpacing = ClampInt(letterSpacing, -2, 4);
    opacity = ClampInt(opacity, 0, 100);
    scrollback = ClampInt(scrollback, 1000, 100000);
    colorScheme = ToLower(Trim(colorScheme));
    if (colorScheme.size() > 48) colorScheme.resize(48);
    foreground = NormalizeHexColor(foreground);
    background = NormalizeHexColor(background);
    cursor = NormalizeHexColor(cursor);
    selectionBackground = NormalizeHexColor(selectionBackground);
    ansiRed = NormalizeHexColor(ansiRed);
    ansiGreen = NormalizeHexColor(ansiGreen);
    ansiYellow = NormalizeHexColor(ansiYellow);
    ansiBlue = NormalizeHexColor(ansiBlue);
    ansiMagenta = NormalizeHexColor(ansiMagenta);
    ansiCyan = NormalizeHexColor(ansiCyan);
    backgroundImage = Trim(backgroundImage);
    if (backgroundImage.size() > 2048) backgroundImage.resize(2048);
    skin = ToLower(Trim(skin));
    if (!(skin.empty() || skin == "auto" || skin == "christmas" || skin == "spring" ||
          skin == "midautumn" || skin == "halloween" || skin == "sakura" || skin == "starry")) {
        skin = "auto";
    }
    skinMotion = skinMotion ? true : false;
}

json ThemeCombo::ToJson() const {
    return json{
        {"id", id},
        {"name", name},
        {"theme", theme},
        {"appearance", appearance.ToJson()},
    };
}

ThemeCombo ThemeCombo::FromJson(const json& value) {
    ThemeCombo combo;
    if (!value.is_object()) return combo;
    combo.id = SafeString(value, "id", "");
    combo.name = SafeString(value, "name", "");
    combo.theme = SafeString(value, "theme", "dark");
    if (value.contains("appearance")) {
        combo.appearance = AppearanceSettings::FromJson(value["appearance"]);
    }
    combo.Normalize();
    return combo;
}

void ThemeCombo::Normalize() {
    id = Trim(id);
    name = Trim(name);
    if (theme != "dark" && theme != "light" && theme != "sepia") {
        theme = "dark";
    }
    appearance.Normalize();
}

json Settings::ToJson() const {
    json combosJson = json::array();
    for (const auto& combo : themeCombos) combosJson.push_back(combo.ToJson());
    json shortcutsJson = json::object();
    for (const auto& [actionId, combo] : shortcuts) {
        if (!actionId.empty()) shortcutsJson[actionId] = combo;
    }
    return json{
        {"theme", theme},
        {"language", language},
        {"confirmDestructive", confirmDestructive},
        {"editor", editor},
        {"terminal", terminal},
        {"terminalLimit", terminalLimit},
        {"historyLimit", historyLimit},
        {"terminalAppearance", terminalAppearance.ToJson()},
        {"appearance", appearance.ToJson()},
        {"themeCombos", combosJson},
        {"shortcuts", shortcutsJson},
    };
}

Settings Settings::FromJson(const json& value) {
    Settings settings;
    settings.theme = SafeString(value, "theme", "dark");
    settings.language = SafeString(value, "language", "zh-CN");
    settings.confirmDestructive = SafeBool(value, "confirmDestructive", true);
    settings.editor = SafeString(value, "editor", "code");
    settings.terminal = SafeString(value, "terminal", "wt");
    settings.terminalLimit = SafeInt(value, "terminalLimit", 4);
    settings.historyLimit = SafeInt(value, "historyLimit", 2000);
    if (value.is_object() && value.contains("terminalAppearance")) {
        settings.terminalAppearance = TerminalAppearanceSettings::FromJson(value["terminalAppearance"]);
    }
    if (value.is_object() && value.contains("appearance")) {
        settings.appearance = AppearanceSettings::FromJson(value["appearance"]);
    }
    if (value.is_object() && value.contains("themeCombos") && value["themeCombos"].is_array()) {
        for (const auto& item : value["themeCombos"]) {
            if (item.is_object()) settings.themeCombos.push_back(ThemeCombo::FromJson(item));
        }
    }
    if (value.is_object() && value.contains("shortcuts") && value["shortcuts"].is_object()) {
        int count = 0;
        for (auto it = value["shortcuts"].begin(); it != value["shortcuts"].end() && count < 64; ++it) {
            const std::string key = Trim(it.key());
            if (key.empty() || key.size() > 64 || !it.value().is_string()) continue;
            std::string combo = Trim(it.value().get<std::string>());
            if (combo.size() > 64) combo.resize(64);
            settings.shortcuts[key] = combo;
            ++count;
        }
    }
    return settings;
}

json Config::ToJson() const {
    json accountsJson = json::array();
    for (const auto& account : accounts) accountsJson.push_back(account.ToJson());
    json rootsJson = json::array();
    for (const auto& root : scanRoots) rootsJson.push_back(root);
    json bindingsJson = json::object();
    for (const auto& [repoKey, accountId] : repoAccountBindings) {
        if (!repoKey.empty() && !accountId.empty()) bindingsJson[repoKey] = accountId;
    }
    json extensionsJson = json::array();
    for (const auto& ext : agentExtensions) extensionsJson.push_back(ext.ToJson());
    return json{
        {"version", version},
        {"scanRoots", rootsJson},
        {"accounts", accountsJson},
        {"repoAccountBindings", bindingsJson},
        {"agentExtensions", extensionsJson},
        {"settings", settings.ToJson()},
        {"updatedAt", IsoNow()},
    };
}

Config Config::FromJson(const json& value) {
    Config config;
    config.version = 2;
    if (value.is_object() && value.contains("scanRoots") && value["scanRoots"].is_array()) {
        for (const auto& root : value["scanRoots"]) {
            if (root.is_string()) {
                std::string text = Trim(root.get<std::string>());
                if (!text.empty()) config.scanRoots.push_back(text);
            }
        }
    }
    if (value.is_object() && value.contains("accounts") && value["accounts"].is_array()) {
        for (const auto& item : value["accounts"]) {
            if (item.is_object()) config.accounts.push_back(Account::FromJson(item));
        }
    }
    if (value.is_object() && value.contains("repoAccountBindings") &&
        value["repoAccountBindings"].is_object()) {
        for (const auto& [k, v] : value["repoAccountBindings"].items()) {
            if (v.is_string()) {
                std::string key = NormalizeRepoKey(k);
                std::string acct = Trim(v.get<std::string>());
                if (!key.empty() && !acct.empty()) config.repoAccountBindings[key] = acct;
            }
        }
    }
    if (value.is_object() && value.contains("agentExtensions") &&
        value["agentExtensions"].is_array()) {
        for (const auto& item : value["agentExtensions"]) {
            if (item.is_object()) config.agentExtensions.push_back(AgentExtension::FromJson(item));
        }
    }
    if (value.is_object() && value.contains("settings") && value["settings"].is_object()) {
        config.settings = Settings::FromJson(value["settings"]);
    }
    config.Normalize();
    return config;
}

Config Config::Default() {
    Config config;
    config.version = 2;
    std::string desktop = DesktopDir();
    if (!desktop.empty() && fs::exists(PathFromUtf8(desktop))) config.scanRoots.push_back(desktop);

    std::string userName = GitGlobalValue("user.name");
    std::string email = GitGlobalValue("user.email");
    std::string login = GetGitHubLoginFromEmail(email);
    if (login.empty()) login = userName;

    Account account;
    account.id = RandomId();
    account.name = login.empty() ? "主账号" : ("主账号（" + login + "）");
    account.githubUser = login;
    account.gitName = userName.empty() ? login : userName;
    account.email = email;
    account.httpsUser = login;
    account.sshHost = "github.com";
    account.defaultOwner = login;
    account.note = "从当前全局 Git 配置自动生成";
    account.authType = "https";
    account.isDefault = true;
    config.accounts.push_back(account);
    config.settings = Settings{};
    config.Normalize();
    return config;
}

std::string Config::DefaultConfigPath() {
    fs::path dir = PathFromUtf8(ResolveDataDir());
    return PathToUtf8(dir / L"config.json");
}

std::string Config::DataDir() {
    return ResolveDataDir();
}

Config Config::Load(const std::string& path) {
    fs::path configPath = PathFromUtf8(path);
    if (!fs::exists(configPath)) return Default();

    std::string content = ReadFileUtf8(configPath);
    if (Trim(content).empty()) return Default();

    try {
        json parsed = json::parse(content);
        Config config = FromJson(parsed);
        return config;
    } catch (const std::exception&) {
        std::string backup = path + ".broken-" + TimestampForFile();
        std::error_code ec;
        fs::copy_file(configPath, PathFromUtf8(backup), fs::copy_options::overwrite_existing, ec);
        return Default();
    }
}

namespace {
void PruneConfigBackups(const fs::path& backupDir, size_t keep) {
    std::error_code ec;
    std::vector<std::pair<fs::file_time_type, fs::path>> files;
    for (const auto& entry : fs::directory_iterator(backupDir, ec)) {
        if (ec || !entry.is_regular_file(ec)) continue;
        std::string name = PathToUtf8(entry.path().filename());
        if (!StartsWith(ToLower(name), "config-") || entry.path().extension() != L".json") continue;
        files.emplace_back(fs::last_write_time(entry.path(), ec), entry.path());
    }
    if (files.size() <= keep) return;
    std::sort(files.begin(), files.end(), [](const auto& a, const auto& b) {
        return a.first < b.first;
    });
    const size_t removeCount = files.size() - keep;
    for (size_t i = 0; i < removeCount; ++i) {
        std::error_code removeEc;
        fs::remove(files[i].second, removeEc);
    }
}
}  // namespace

bool Config::Save(const std::string& path) const {
    fs::path configPath = PathFromUtf8(path);
    fs::path dataDir = configPath.parent_path();
    if (!EnsureDirectory(dataDir)) return false;

    if (GetFileAttributesW(configPath.c_str()) != INVALID_FILE_ATTRIBUTES) {
        fs::path backupDir = dataDir / L"backups";
        if (!EnsureDirectory(backupDir)) return false;
        fs::path backup = backupDir / PathFromUtf8("config-" + TimestampForFile() + ".json");
        if (!CopyFileW(configPath.c_str(), backup.c_str(), FALSE)) {
            return false;
        }
    }

    bool saved = WriteFileAtomic(configPath, ToJson().dump(2) + "\n");
    if (saved) {
        PruneConfigBackups(dataDir / L"backups", 30);
    }
    return saved;
}

Account* Config::FindAccount(const std::string& id) {
    for (auto& account : accounts) {
        if (account.id == id) return &account;
    }
    return nullptr;
}

const Account* Config::FindAccount(const std::string& id) const {
    for (const auto& account : accounts) {
        if (account.id == id) return &account;
    }
    return nullptr;
}

Account* Config::DefaultAccount() {
    for (auto& account : accounts) {
        if (account.isDefault) return &account;
    }
    return accounts.empty() ? nullptr : &accounts.front();
}

const Account* Config::DefaultAccount() const {
    for (const auto& account : accounts) {
        if (account.isDefault) return &account;
    }
    return accounts.empty() ? nullptr : &accounts.front();
}

void Config::Normalize() {
    version = 2;
    if (scanRoots.empty()) {
        std::string desktop = DesktopDir();
        if (!desktop.empty()) scanRoots.push_back(desktop);
    }

    std::vector<std::string> uniqueRoots;
    for (auto& root : scanRoots) {
        root = Trim(root);
        if (root.empty()) continue;
        bool exists = false;
        for (const auto& existing : uniqueRoots) {
            if (IEquals(existing, root)) {
                exists = true;
                break;
            }
        }
        if (!exists) uniqueRoots.push_back(root);
    }
    scanRoots = uniqueRoots;

    if (accounts.empty()) {
        Account account;
        account.id = RandomId();
        account.name = "主账号";
        account.sshHost = "github.com";
        account.authType = "https";
        account.isDefault = true;
        accounts.push_back(account);
    }

    bool hasDefault = false;
    for (auto& account : accounts) {
        if (account.id.empty()) account.id = RandomId();
        if (account.name.empty()) {
            account.name = account.githubUser.empty()
                               ? UiText("未命名账号", "Unnamed Account")
                               : account.githubUser;
        }
        if (account.sshHost.empty()) account.sshHost = "github.com";
        account.authType = NormalizeAuthType(account.authType);
        if (account.isDefault && !hasDefault) {
            hasDefault = true;
        } else if (account.isDefault) {
            account.isDefault = false;
        }
    }
    if (!hasDefault) accounts.front().isDefault = true;

    if (settings.theme != "dark" && settings.theme != "light" && settings.theme != "sepia") {
        settings.theme = "dark";
    }
    if (settings.language != "zh-CN" && settings.language != "en") {
        settings.language = "zh-CN";
    }
    SetEnglishUi(settings.language == "en");
    if (settings.historyLimit < 100) settings.historyLimit = 100;
    if (settings.historyLimit > 20000) settings.historyLimit = 20000;
    if (settings.editor.empty()) settings.editor = "code";
    if (settings.terminal.empty()) settings.terminal = "wt";
    if (settings.terminalLimit < 1) settings.terminalLimit = 1;
    if (settings.terminalLimit > 8) settings.terminalLimit = 8;
    settings.terminalAppearance.Normalize();
    settings.appearance.Normalize();
    std::vector<ThemeCombo> normalizedCombos;
    for (auto& combo : settings.themeCombos) {
        combo.Normalize();
        if (combo.id.empty()) combo.id = RandomId();
        if (combo.name.empty()) combo.name = UiText("未命名组合", "Untitled Combo");
        normalizedCombos.push_back(combo);
        if (normalizedCombos.size() >= 20) break;
    }
    settings.themeCombos = normalizedCombos;

    auto builtins = BuiltinAgentExtensions();
    std::vector<AgentExtension> mergedExtensions;
    for (auto& def : builtins) {
        auto it = std::find_if(agentExtensions.begin(), agentExtensions.end(),
                               [&](const AgentExtension& saved) { return saved.id == def.id; });
        if (it != agentExtensions.end()) {
            // Keep user prefs (enabled / permission / models) but always refresh the
            // builtin launch recipe so ACP command upgrades (Cursor agent acp, etc.) ship.
            AgentExtension merged = def;
            if (!it->alias.empty()) merged.alias = it->alias;
            merged.enabled = it->enabled;
            merged.acpConfigured = it->acpConfigured;
            merged.autoListen = it->autoListen;
            merged.permissionMode = it->permissionMode;
            merged.configValues = it->configValues;
            merged.Normalize();
            mergedExtensions.push_back(std::move(merged));
        } else {
            mergedExtensions.push_back(def);
        }
    }
    for (auto& custom : agentExtensions) {
        if (custom.builtin) continue;
        bool isBuiltinId = std::any_of(builtins.begin(), builtins.end(),
                                       [&](const AgentExtension& b) { return b.id == custom.id; });
        if (isBuiltinId) continue;
        custom.Normalize();
        mergedExtensions.push_back(custom);
    }
    agentExtensions = std::move(mergedExtensions);
}

}  // namespace gs
