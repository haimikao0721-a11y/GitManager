#pragma once

#include "config.hpp"

namespace gs {

// Credentials (Windows Credential Manager)
json CredentialsList();
json CredentialGet(const std::string& target);
void CredentialDelete(const std::string& target);
bool IsGitHubCredential(const std::wstring& target, const std::wstring& userName);
void CredentialsClearGitHub();
void CredentialStore(const std::string& target, const std::string& userName,
                     const std::string& secret, bool localMachine = true);

// Git / system proxy
json GitProxyGet();
void GitProxySet(const std::string& url);
void GitProxyClear();
json SystemProxyGet();
void SystemProxySet(const std::string& server);
void SystemProxyClear();

// SSH
json SshList();
json SshGenerate(const std::string& keyPath, const std::string& comment, bool overwrite);
json SshUpsertConfig(const std::string& host, const std::string& hostName,
                     const std::string& user, const std::string& identityFile);
json SshOptimizeConfig(bool enabled, bool multiplex);
json SshTest(const std::string& host);

// Remote media helpers
json HttpGetJson(const std::string& url);
json ResolveSocialMediaUrl(const std::string& url);

// GitHub REST API
json GitHubTest(const std::string& token);
json GitHubListRepos(const std::string& token);
json GitHubCreateRepo(const std::string& token, const std::string& name, bool isPrivate,
                      const std::string& description, bool autoInit);

// System clipboard (Win32) — used by the WebView terminal when the browser
// Clipboard API is unavailable.
std::string ClipboardReadText();
void ClipboardWriteText(const std::string& text);
// Copied files stay at their original paths. A screenshot bitmap is written
// under dataDir/attachments. Returns {"paths":[...]} (empty when none).
json ClipboardCaptureMedia(const std::string& dataDir);
// Persists an uploaded image/media blob and returns its absolute path.
std::string SaveAttachmentFile(const std::string& dataDir, const std::string& bytes,
                               const std::string& ext, const std::string& originalName);

// Writes unhandled-exception details to <dataDir>/logs/crash.log.
void InstallCrashHandler(const std::string& dataDir);

// Environment diagnostics helpers
std::string ExpandHome(const std::string& path);
bool RefreshProcessPathFromRegistry();
bool PrependProcessPathDir(const std::wstring& dir);
json ProbeCommandTool(const std::wstring& exeName, const std::vector<std::wstring>& versionArgs,
                      const std::vector<std::wstring>& fallbackExePaths = {}, int timeoutMs = 4000);
json ProbeGhAuthStatus(const std::wstring& ghExePath);
std::vector<std::string> CheckInstalledFontFamilies(const std::vector<std::string>& families);

}  // namespace gs
