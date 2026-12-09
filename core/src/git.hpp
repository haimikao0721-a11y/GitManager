#pragma once

#include "config.hpp"

namespace gs {

struct RemoteInfo {
    std::string raw;
    std::string protocol;
    std::string host;
    std::string user;
    std::string owner;
    std::string repo;
    bool isGitHub = false;
};

struct GitResult {
    bool ok = false;
    int exitCode = -1;
    bool timedOut = false;
    bool truncated = false;
    std::string output;

    std::string Text() const { return Trim(output); }
};

RemoteInfo ParseRemoteUrl(const std::string& url);
std::string BuildRemoteUrl(const Account& account, const std::string& protocol,
                           const std::string& owner, const std::string& repo);
const Account* FindAccountForRemote(const Config& config, const RemoteInfo& remote);

GitResult RunGit(const std::string& repoPath, const std::vector<std::string>& args,
                 bool allowPrompt = false, int timeoutMs = 180000);
GitResult RunGitRead(const std::string& repoPath, const std::vector<std::string>& args,
                     int timeoutMs = 180000);
GitResult RunGitGlobal(const std::vector<std::string>& args, int timeoutMs = 30000);
std::string ReadHeadBranch(const std::string& path, bool* detached = nullptr);
bool IsIndexLockError(const std::string& output);
bool IsLinkedWorktree(const std::string& path);
fs::path GitDirForRepo(const std::string& repoPath);
json RepoLockStatusJson(const std::string& path);
json ClearRepoLockJson(const std::string& path, bool force);
std::vector<std::string> SplitLines(const std::string& text);

json RepoInfoJson(const std::string& path, const Config& config, bool includeStatus = false);
json ScanRepos(const Config& config, const std::vector<std::string>& roots);
json RepoStatusJson(const std::string& path);
json RepoDiffJson(const std::string& path, bool staged, const std::string& file);
json RepoShowJson(const std::string& path, const std::string& hash, const std::string& file = {});
json RepoCommitDetailsJson(const std::string& path, const std::string& hash);
json RepoTreeJson(const std::string& path, const std::string& ref);
json RepoFileJson(const std::string& path, const std::string& ref, const std::string& file);
json RepoConflictInspectJson(const std::string& path, const std::string& file);
json SaveConflictResolutionJson(const std::string& path, const std::string& file, const std::string& content);
json ApplyPatchJson(const std::string& path, const std::string& patch, bool cached, bool reverse);
json RepoBranchesJson(const std::string& path);
json RepoWorktreesJson(const std::string& path);
json WorktreeAddJson(const std::string& path, const json& params, const Config& config);
json WorktreeRemoveJson(const std::string& path, const std::string& targetPath, bool force,
                        bool deleteBranch, const std::string& branchName);
json WorktreePruneJson(const std::string& path);
json SplitPatchToWorktreeJson(const std::string& path, const json& params, const Config& config);
json RepoStashesJson(const std::string& path);
json RepoStashDiffJson(const std::string& path, int index);
json RepoHistoryJson(const std::string& path, const std::string& filter, int limit);
json SwitchRepoAccount(const std::string& path, const Account& account, const std::string& protocol);
json RepoRemotesJson(const std::string& path);
json CheckGitVersion(bool refresh = false);
json GitGlobalEnvStatus();
json EnvSetupGit(const json& params);

}  // namespace gs
