#pragma once

#include "config.hpp"
#include "git.hpp"
#include "platform.hpp"
#include "terminal.hpp"
#include "watcher.hpp"

#include <atomic>
#include <mutex>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

namespace gs {

class RpcError : public std::runtime_error {
public:
    RpcError(std::string code, std::string message)
        : std::runtime_error(std::move(message)), code_(std::move(code)) {}
    const std::string& Code() const { return code_; }

private:
    std::string code_;
};

extern Config g_config;
extern std::mutex g_configMutex;
extern std::string g_configPath;
extern std::string g_dataDir;
extern std::atomic<bool> g_shuttingDown;

void InitBackendState(const std::string& configPathOverride = {},
                      const std::string& hostKind = "core");
void Log(const std::string& message);
Config SnapshotConfig();
void SaveConfigLockedOrThrow();

bool IsAllowedImageExt(const std::string& ext);
bool IsVideoBackgroundExt(const std::string& ext);
bool IsAllowedBackgroundExt(const std::string& ext);
size_t BackgroundFileLimit(const std::string& ext);
std::string MakeBackgroundFileName(const std::string& ext);
fs::path PruneUnusedBackgroundFiles(const std::string& keepFileName = {});
void EnsureRepo(const std::string& path);

json Dispatch(const std::string& method, const json& params);
int SelfTest();

std::string PickPath(bool folder, bool imageOnly = false);
std::vector<std::string> PickPaths(bool imageOnly = false);
bool ShellOpen(const std::string& target);
bool ShellOpenLocalPathSafe(const std::string& targetRaw);
bool ShellOpenExternalHttpUrl(const std::string& urlRaw);
bool ShowInFolderSafe(const std::string& targetRaw);
bool OpenTerminalSafe(const std::string& targetRaw);
bool OpenEditorSafe(const std::string& targetRaw, const std::string& editorRaw);
bool LaunchDetached(const std::wstring& exe, const std::vector<std::wstring>& args,
                    const std::wstring& cwd, bool hidden);
json SaveAppearanceAsset(const std::string& bytes, const std::string& extRaw, bool isTerminal);

}  // namespace gs
