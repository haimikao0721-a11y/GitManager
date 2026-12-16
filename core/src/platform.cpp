#include "platform.hpp"
#include "git.hpp"

#include <dbghelp.h>
#include <shellapi.h>
#include <wincred.h>
#include <winhttp.h>

#include <cctype>
#include <cstring>
#include <cstdio>
#include <stdexcept>
#include <system_error>

// wininet.h and winhttp.h define conflicting types in MinGW, so declare the
// two refresh calls we need directly. The import still comes from wininet.lib.
extern "C" __declspec(dllimport) BOOL WINAPI InternetSetOptionW(
    HINTERNET hInternet, DWORD dwOption, LPVOID lpBuffer, DWORD dwBufferLength);

namespace gs {

namespace {

constexpr DWORD kInternetOptionRefresh = 37;
constexpr DWORD kInternetOptionSettingsChanged = 39;

std::string FileTimeToIso(const FILETIME& fileTime) {
    SYSTEMTIME st{};
    if (!FileTimeToSystemTime(&fileTime, &st)) return {};
    char buffer[40];
    std::snprintf(buffer, sizeof(buffer), "%04d-%02d-%02dT%02d:%02d:%02d",
                  st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute, st.wSecond);
    return buffer;
}

std::string CredentialTypeName(DWORD type) {
    switch (type) {
        case CRED_TYPE_GENERIC: return "generic";
        case CRED_TYPE_DOMAIN_PASSWORD: return "domain-password";
        case CRED_TYPE_DOMAIN_CERTIFICATE: return "domain-certificate";
        case CRED_TYPE_DOMAIN_VISIBLE_PASSWORD: return "domain-visible-password";
        default: return "unknown";
    }
}

std::string PersistName(DWORD persist) {
    switch (persist) {
        case CRED_PERSIST_SESSION: return "session";
        case CRED_PERSIST_LOCAL_MACHINE: return "local-machine";
        case CRED_PERSIST_ENTERPRISE: return "enterprise";
        default: return "unknown";
    }
}

std::string DecodeCredentialBlob(const std::vector<unsigned char>& blob) {
    if (blob.empty()) return {};
    size_t offset = 0;
    bool utf16 = false;
    if (blob.size() >= 2 && blob[0] == 0xFF && blob[1] == 0xFE) {
        utf16 = true;
        offset = 2;
    } else if (blob.size() >= 2 && blob.size() % 2 == 0) {
        size_t zeros = 0;
        size_t samples = 0;
        for (size_t i = 1; i < blob.size(); i += 2, ++samples) {
            if (blob[i] == 0) ++zeros;
        }
        utf16 = samples > 0 && zeros * 2 >= samples;
    }

    if (utf16) {
        std::wstring wide;
        wide.reserve((blob.size() - offset) / 2);
        for (size_t i = offset; i + 1 < blob.size(); i += 2) {
            wchar_t c = static_cast<wchar_t>(blob[i] | (blob[i + 1] << 8));
            if (c == 0) break;
            wide.push_back(c);
        }
        return Trim(WideToUtf8(wide));
    }
    std::string text(reinterpret_cast<const char*>(blob.data() + offset), blob.size() - offset);
    size_t nul = text.find('\0');
    if (nul != std::string::npos) text.resize(nul);
    return Trim(text);
}

std::vector<unsigned char> EncodeCredentialBlob(const std::string& secret) {
    std::wstring wide = Utf8ToWide(secret);
    std::vector<unsigned char> blob;
    blob.reserve(wide.size() * 2);
    for (wchar_t c : wide) {
        blob.push_back(static_cast<unsigned char>(c & 0xFF));
        blob.push_back(static_cast<unsigned char>((c >> 8) & 0xFF));
    }
    return blob;
}

bool IsGitHubHost(const std::string& rawHost) {
    std::string host = ToLower(Trim(rawHost));
    while (!host.empty() && host.back() == '.') host.pop_back();
    if (host.empty()) return false;
    return host == "github.com" || EndsWith(host, ".github.com");
}

std::string ExtractUrlHost(const std::string& input) {
    std::string value = Trim(input);
    if (StartsWith(ToLower(value), "git:")) value = value.substr(4);
    size_t schemeEnd = value.find("://");
    if (schemeEnd != std::string::npos) {
        value = value.substr(schemeEnd + 3);
    }
    size_t slash = value.find_first_of("/?#");
    std::string authority = slash == std::string::npos ? value : value.substr(0, slash);
    size_t at = authority.rfind('@');
    if (at != std::string::npos) authority = authority.substr(at + 1);
    size_t colon = authority.find(':');
    if (colon != std::string::npos) authority = authority.substr(0, colon);
    return ToLower(Trim(authority));
}

std::wstring RegistryString(HKEY key, const wchar_t* name) {
    DWORD type = 0;
    DWORD size = 0;
    if (RegQueryValueExW(key, name, nullptr, &type, nullptr, &size) != ERROR_SUCCESS) return {};
    if (type != REG_SZ && type != REG_EXPAND_SZ) return {};
    std::wstring value(size / sizeof(wchar_t) + 1, L'\0');
    if (RegQueryValueExW(key, name, nullptr, &type,
                         reinterpret_cast<LPBYTE>(value.data()), &size) != ERROR_SUCCESS) {
        return {};
    }
    value.resize(wcslen(value.c_str()));
    return value;
}

DWORD RegistryDword(HKEY key, const wchar_t* name, DWORD fallback = 0) {
    DWORD type = 0;
    DWORD value = fallback;
    DWORD size = sizeof(value);
    if (RegQueryValueExW(key, name, nullptr, &type,
                         reinterpret_cast<LPBYTE>(&value), &size) != ERROR_SUCCESS ||
        type != REG_DWORD) {
        return fallback;
    }
    return value;
}

HKEY OpenInternetSettings(bool write) {
    HKEY key = nullptr;
    RegOpenKeyExW(HKEY_CURRENT_USER,
                  L"Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
                  0, write ? KEY_READ | KEY_WRITE : KEY_READ, &key);
    return key;
}

json ReadSystemProxy() {
    json result{
        {"enabled", false},
        {"server", ""},
        {"autoConfig", ""},
        {"rawEnabled", 0},
    };
    HKEY key = OpenInternetSettings(false);
    if (!key) return result;
    DWORD enabled = RegistryDword(key, L"ProxyEnable", 0);
    std::wstring server = RegistryString(key, L"ProxyServer");
    std::wstring autoConfig = RegistryString(key, L"AutoConfigURL");
    RegCloseKey(key);
    result["enabled"] = enabled != 0;
    result["server"] = WideToUtf8(server);
    result["autoConfig"] = WideToUtf8(autoConfig);
    result["rawEnabled"] = enabled;
    return result;
}

void RefreshInternetSettings() {
    InternetSetOptionW(nullptr, kInternetOptionSettingsChanged, nullptr, 0);
    InternetSetOptionW(nullptr, kInternetOptionRefresh, nullptr, 0);
}

void BackupSystemProxy(const std::string& action) {
    try {
        json data{
            {"action", action},
            {"timestamp", IsoNow()},
            {"proxy", ReadSystemProxy()},
        };
        fs::path dir = PathFromUtf8(Config::DataDir()) / L"backups";
        EnsureDirectory(dir);
        fs::path file = dir / PathFromUtf8("system-proxy-" + TimestampForFile() + ".json");
        WriteFileUtf8(file, data.dump(2) + "\n");
    } catch (...) {
    }
}

std::string QuoteForConfig(const std::string& value) {
    if (value.find(' ') == std::string::npos) return value;
    return "\"" + value + "\"";
}

struct WinHttpHandle {
    HINTERNET handle = nullptr;
    ~WinHttpHandle() {
        if (handle) WinHttpCloseHandle(handle);
    }
    WinHttpHandle() = default;
    WinHttpHandle(const WinHttpHandle&) = delete;
    WinHttpHandle& operator=(const WinHttpHandle&) = delete;
};

struct HttpResponse {
    int status = 0;
    std::string body;
};

HttpResponse HttpRequest(const std::string& method, const std::string& url,
                         const std::string& token, const std::string& body,
                         const std::string& accept = "application/vnd.github+json") {
    std::wstring wideUrl = Utf8ToWide(url);
    URL_COMPONENTS components{};
    components.dwStructSize = sizeof(components);
    components.dwSchemeLength = static_cast<DWORD>(-1);
    components.dwHostNameLength = static_cast<DWORD>(-1);
    components.dwUrlPathLength = static_cast<DWORD>(-1);
    components.dwExtraInfoLength = static_cast<DWORD>(-1);
    if (!WinHttpCrackUrl(wideUrl.c_str(), static_cast<DWORD>(wideUrl.size()), 0, &components)) {
        throw std::runtime_error(UiText("无法解析 GitHub API 地址。", "Failed to parse GitHub API URL."));
    }
    std::wstring host(components.lpszHostName ? components.lpszHostName : L"",
                      components.dwHostNameLength);
    std::wstring path(components.lpszUrlPath ? components.lpszUrlPath : L"",
                      components.dwUrlPathLength);
    if (components.lpszExtraInfo && components.dwExtraInfoLength) {
        path.append(components.lpszExtraInfo, components.dwExtraInfoLength);
    }

    WinHttpHandle session;
    session.handle = WinHttpOpen(L"GitAccountSwitcherV2/2.0",
                                 WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
                                 WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
    if (!session.handle) {
        std::string sysMsg = std::system_category().message(static_cast<int>(GetLastError()));
        throw std::runtime_error(UiText("初始化 WinHTTP 失败：" + sysMsg,
                                        "Failed to initialize WinHTTP: " + sysMsg));
    }
    WinHttpSetTimeouts(session.handle, 15000, 15000, 15000, 30000);

    WinHttpHandle connect;
    connect.handle = WinHttpConnect(session.handle, host.c_str(), components.nPort, 0);
    if (!connect.handle) {
        DWORD error = GetLastError();
        std::string sysMsg = std::system_category().message(static_cast<int>(error));
        throw std::runtime_error(UiText(
            "连接网络服务失败（" + std::to_string(error) + "）：" + sysMsg,
            "Failed to connect to network service (" + std::to_string(error) + "): " + sysMsg));
    }

    DWORD flags = components.nScheme == INTERNET_SCHEME_HTTPS ? WINHTTP_FLAG_SECURE : 0;
    WinHttpHandle request;
    request.handle = WinHttpOpenRequest(connect.handle, Utf8ToWide(method).c_str(),
                                        path.c_str(), nullptr, WINHTTP_NO_REFERER,
                                        WINHTTP_DEFAULT_ACCEPT_TYPES, flags);
    if (!request.handle) {
        throw std::runtime_error(UiText("创建 GitHub API 请求失败。", "Failed to create GitHub API request."));
    }

    std::wstring headers =
        L"User-Agent: GitAccountSwitcherV2/2.0\r\n" L"Accept: " +
        Utf8ToWide(accept) + L"\r\n";
    if (accept == "application/vnd.github+json") {
        headers += L"X-GitHub-Api-Version: 2022-11-28\r\n";
    }
    if (!body.empty()) headers += L"Content-Type: application/json\r\n";
    if (!token.empty()) headers += L"Authorization: Bearer " + Utf8ToWide(token) + L"\r\n";

    BOOL sent = WinHttpSendRequest(
        request.handle, headers.c_str(), static_cast<DWORD>(-1),
        body.empty() ? nullptr : const_cast<char*>(body.data()),
        static_cast<DWORD>(body.size()), static_cast<DWORD>(body.size()), 0);
    if (!sent) {
        std::string sysMsg = std::system_category().message(static_cast<int>(GetLastError()));
        throw std::runtime_error(UiText("发送 GitHub API 请求失败：" + sysMsg,
                                        "Failed to send GitHub API request: " + sysMsg));
    }
    if (!WinHttpReceiveResponse(request.handle, nullptr)) {
        std::string sysMsg = std::system_category().message(static_cast<int>(GetLastError()));
        throw std::runtime_error(UiText("读取 GitHub API 响应失败：" + sysMsg,
                                        "Failed to read GitHub API response: " + sysMsg));
    }

    HttpResponse response;
    DWORD status = 0;
    DWORD statusSize = sizeof(status);
    DWORD headerIndex = 0;
    WinHttpQueryHeaders(request.handle,
                        WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
                        WINHTTP_HEADER_NAME_BY_INDEX, &status, &statusSize, &headerIndex);
    response.status = static_cast<int>(status);

    DWORD available = 0;
    do {
        if (!WinHttpQueryDataAvailable(request.handle, &available)) break;
        if (available == 0) break;
        std::string buffer(available, '\0');
        DWORD read = 0;
        if (!WinHttpReadData(request.handle, buffer.data(), available, &read)) break;
        buffer.resize(read);
        response.body += buffer;
    } while (available > 0);

    return response;
}

json ParseGitHubResponse(const HttpResponse& response) {
    if (response.status < 200 || response.status >= 300) {
        std::string message = response.body;
        try {
            json failed = json::parse(response.body);
            if (failed.contains("message") && failed["message"].is_string()) {
                message = failed["message"].get<std::string>();
            }
        } catch (...) {
        }
        throw std::runtime_error(UiText(
            "GitHub API 返回 " + std::to_string(response.status) + "：" + message,
            "GitHub API returned " + std::to_string(response.status) + ": " + message));
    }
    if (response.body.empty()) return json::object();
    return json::parse(response.body);
}

json SimplifyRepo(const json& repo) {
    if (!repo.is_object()) return json::object();
    json owner;
    if (repo.contains("owner") && repo["owner"].is_object()) {
        owner = json{
            {"login", repo["owner"].value("login", "")},
            {"avatarUrl", repo["owner"].value("avatar_url", "")},
        };
    }
    return json{
        {"id", repo.value("id", 0LL)},
        {"name", repo.value("name", "")},
        {"fullName", repo.value("full_name", "")},
        {"private", repo.value("private", false)},
        {"description", repo.value("description", "")},
        {"cloneUrl", repo.value("clone_url", "")},
        {"sshUrl", repo.value("ssh_url", "")},
        {"defaultBranch", repo.value("default_branch", "")},
        {"updatedAt", repo.value("updated_at", "")},
        {"owner", owner},
    };
}

}  // namespace

json HttpGetJson(const std::string& url) {
    HttpResponse response = HttpRequest("GET", url, "", "", "application/json");
    if (response.status < 200 || response.status >= 300) {
        throw std::runtime_error(UiText(
            "网络请求返回 " + std::to_string(response.status),
            "HTTP request returned " + std::to_string(response.status)));
    }
    if (response.body.empty()) return json::object();
    try {
        return json::parse(response.body);
    } catch (...) {
        throw std::runtime_error(UiText("远程响应不是有效 JSON。", "Remote response is not valid JSON."));
    }
}

namespace {

std::string UrlHost(const std::string& url) {
    size_t scheme = url.find("://");
    if (scheme == std::string::npos) return {};
    size_t start = scheme + 3;
    size_t end = url.find('/', start);
    std::string host = ToLower(url.substr(start, end == std::string::npos ? std::string::npos
                                                                         : end - start));
    size_t colon = host.find(':');
    if (colon != std::string::npos) host = host.substr(0, colon);
    return host;
}

bool IsHostOrSubdomain(const std::string& host, const std::string& domain) {
    if (host == domain) return true;
    return host.size() > domain.size() + 1 &&
           host.compare(host.size() - domain.size() - 1, domain.size() + 1,
                        "." + domain) == 0;
}

bool LooksLikeVideoUrl(const std::string& raw) {
    std::string value = ToLower(raw);
    size_t cut = value.find_first_of("?#");
    if (cut != std::string::npos) value = value.substr(0, cut);
    size_t dot = value.find_last_of('.');
    if (dot == std::string::npos) return false;
    std::string ext = value.substr(dot);
    return ext == ".mp4" || ext == ".m4v" || ext == ".webm" || ext == ".ogv" ||
           ext == ".ogg";
}

json SocialMediaResult(const std::string& mediaUrl, const std::string& mediaType,
                       const std::string& title) {
    std::string type = ToLower(mediaType);
    const bool video = type == "video" || type == "gif" || LooksLikeVideoUrl(mediaUrl);
    return json{
        {"url", mediaUrl},
        {"kind", video ? "video" : "image"},
        {"title", title},
    };
}

}  // namespace

json ResolveSocialMediaUrl(const std::string& rawUrl) {
    std::string url = Trim(rawUrl);
    std::string host = UrlHost(url);
    if (!IsHostOrSubdomain(host, "x.com") && !IsHostOrSubdomain(host, "twitter.com")) {
        throw std::runtime_error(UiText("该链接不是 X/Twitter 帖子链接。",
                                        "URL is not an X/Twitter post link."));
    }

    std::string lower = ToLower(url);
    size_t statusPos = lower.find("/status/");
    if (statusPos == std::string::npos) {
        throw std::runtime_error(UiText("X/Twitter 链接里没有帖子 ID。",
                                        "X/Twitter link does not contain a post ID."));
    }
    size_t idStart = statusPos + 8;
    size_t idEnd = idStart;
    while (idEnd < url.size() && std::isdigit(static_cast<unsigned char>(url[idEnd]))) {
        ++idEnd;
    }
    if (idEnd == idStart) {
        throw std::runtime_error(UiText("X/Twitter 帖子 ID 无效。",
                                        "Invalid X/Twitter post ID."));
    }
    std::string id = url.substr(idStart, idEnd - idStart);

    // X media URLs can select a specific item with /photo/3 or /video/1.
    size_t mediaIndex = 0;
    size_t mediaMarker = lower.find("/photo/", idEnd);
    if (mediaMarker == std::string::npos) {
        mediaMarker = lower.find("/video/", idEnd);
    }
    if (mediaMarker != std::string::npos) {
        size_t numberStart = mediaMarker + 7;
        size_t numberEnd = numberStart;
        while (numberEnd < lower.size() &&
               std::isdigit(static_cast<unsigned char>(lower[numberEnd]))) {
            ++numberEnd;
        }
        if (numberEnd > numberStart) {
            unsigned long long index = std::stoull(url.substr(numberStart, numberEnd - numberStart));
            if (index > 0) mediaIndex = static_cast<size_t>(index - 1);
        }
    }

    std::string firstError;
    try {
        json doc = HttpGetJson("https://api.fxtwitter.com/i/status/" + id);
        json tweet = doc.value("tweet", json::object());
        json media = tweet.value("media", json::object());
        json all = media.value("all", json::array());
        if (all.is_array() && !all.empty()) {
            size_t index = mediaIndex < all.size() ? mediaIndex : all.size() - 1;
            json item = all[index];
            if (!item.is_object() && all[0].is_object()) item = all[0];
            if (item.is_object()) {
                std::string mediaUrl = item.value("url", "");
                if (mediaUrl.empty() && item.contains("variants") &&
                    item["variants"].is_array()) {
                    for (const auto& variant : item["variants"]) {
                        if (variant.is_object()) {
                            std::string candidate = variant.value("url", "");
                            if (!candidate.empty()) {
                                mediaUrl = candidate;
                                break;
                            }
                        }
                    }
                }
                if (!mediaUrl.empty()) {
                    return SocialMediaResult(mediaUrl, item.value("type", ""),
                                             tweet.value("text", ""));
                }
            }
        }
    } catch (const std::exception& error) {
        firstError = error.what();
    }

    try {
        json doc = HttpGetJson("https://api.vxtwitter.com/i/status/" + id);
        json urls = doc.value("mediaURLs", json::array());
        if (urls.is_array() && !urls.empty()) {
            size_t index = mediaIndex < urls.size() ? mediaIndex : urls.size() - 1;
            if (!urls[index].is_string() && urls[0].is_string()) index = 0;
            if (urls[index].is_string()) {
                std::string mediaUrl = urls[index].get<std::string>();
                std::string type;
                json extended = doc.value("media_extended", json::array());
                if (extended.is_array() && index < extended.size() &&
                    extended[index].is_object()) {
                    type = extended[index].value("type", "");
                }
                return SocialMediaResult(mediaUrl, type, doc.value("text", ""));
            }
        }
    } catch (const std::exception& error) {
        if (firstError.empty()) firstError = error.what();
    }

    std::string message = UiText("无法解析该 X/Twitter 帖子中的图片或视频。",
                               "Unable to resolve image or video from this X/Twitter post.");
    if (!firstError.empty()) message += " " + firstError;
    throw std::runtime_error(message);
}

bool IsGitHubCredential(const std::wstring& target, const std::wstring& userName) {
    (void)userName;
    std::string t = ToLower(Trim(WideToUtf8(target)));
    if (t.empty()) return false;
    if (StartsWith(t, "gitaccountswitcherv2:github")) return true;
    if (StartsWith(t, "gh:")) {
        std::string host = t.substr(3);
        size_t slash = host.find('/');
        if (slash != std::string::npos) host = host.substr(0, slash);
        size_t colon = host.find(':');
        if (colon != std::string::npos) host = host.substr(0, colon);
        return IsGitHubHost(host);
    }
    if (StartsWith(t, "git:") || t.find("://") != std::string::npos) {
        return IsGitHubHost(ExtractUrlHost(t));
    }
    return IsGitHubHost(t);
}

json CredentialsList() {
    PCREDENTIALW* credentials = nullptr;
    DWORD count = 0;
    if (!CredEnumerateW(nullptr, 0, &count, &credentials)) {
        DWORD error = GetLastError();
        if (error == ERROR_NOT_FOUND) return json{{"credentials", json::array()}, {"count", 0}};
        std::string sysMsg = std::system_category().message(static_cast<int>(error));
        throw std::runtime_error(UiText("枚举 Windows 凭据失败：" + sysMsg,
                                        "Failed to enumerate Windows credentials: " + sysMsg));
    }

    json list = json::array();
    for (DWORD i = 0; i < count; ++i) {
        if (!credentials[i]) continue;
        const CREDENTIALW& cred = *credentials[i];
        std::wstring target = cred.TargetName ? cred.TargetName : L"";
        std::wstring userName = cred.UserName ? cred.UserName : L"";
        std::string targetUtf8 = WideToUtf8(target);
        std::string userUtf8 = WideToUtf8(userName);
        list.push_back(json{
            {"target", targetUtf8},
            {"userName", userUtf8},
            {"type", CredentialTypeName(cred.Type)},
            {"rawType", cred.Type},
            {"persisted", PersistName(cred.Persist)},
            {"comment", cred.Comment ? WideToUtf8(cred.Comment) : ""},
            {"lastWritten", FileTimeToIso(cred.LastWritten)},
            {"isGitHub", IsGitHubCredential(target, userName)},
        });
    }
    CredFree(credentials);

    std::sort(list.begin(), list.end(), [](const json& a, const json& b) {
        return ToLower(a.value("target", "")) < ToLower(b.value("target", ""));
    });
    return json{{"credentials", list}, {"count", list.size()}};
}

json CredentialGet(const std::string& target) {
    std::wstring targetWide = Utf8ToWide(target);
    PCREDENTIALW credential = nullptr;
    if (!CredReadW(targetWide.c_str(), CRED_TYPE_GENERIC, 0, &credential)) {
        DWORD error = GetLastError();
        std::string sysMsg = std::system_category().message(static_cast<int>(error));
        throw std::runtime_error(UiText("读取凭据失败：" + sysMsg,
                                        "Failed to read credential: " + sysMsg));
    }
    std::vector<unsigned char> blob;
    if (credential->CredentialBlob && credential->CredentialBlobSize > 0) {
        blob.assign(credential->CredentialBlob,
                    credential->CredentialBlob + credential->CredentialBlobSize);
    }
    json result{
        {"target", target},
        {"userName", credential->UserName ? WideToUtf8(credential->UserName) : ""},
        {"type", CredentialTypeName(credential->Type)},
        {"persisted", PersistName(credential->Persist)},
        {"comment", credential->Comment ? WideToUtf8(credential->Comment) : ""},
        {"lastWritten", FileTimeToIso(credential->LastWritten)},
        {"secret", DecodeCredentialBlob(blob)},
    };
    CredFree(credential);
    return result;
}

void CredentialDelete(const std::string& target) {
    std::wstring targetWide = Utf8ToWide(target);
    DWORD type = CRED_TYPE_GENERIC;

    PCREDENTIALW* credentials = nullptr;
    DWORD count = 0;
    if (CredEnumerateW(nullptr, 0, &count, &credentials)) {
        for (DWORD i = 0; i < count; ++i) {
            if (credentials[i] && credentials[i]->TargetName &&
                _wcsicmp(credentials[i]->TargetName, targetWide.c_str()) == 0) {
                type = credentials[i]->Type;
                break;
            }
        }
        CredFree(credentials);
    }

    if (!CredDeleteW(targetWide.c_str(), type, 0)) {
        DWORD error = GetLastError();
        if (error != ERROR_NOT_FOUND) {
            std::string sysMsg = std::system_category().message(static_cast<int>(error));
            throw std::runtime_error(UiText("删除凭据失败：" + sysMsg,
                                            "Failed to delete credential: " + sysMsg));
        }
    }
}

void CredentialsClearGitHub() {
    PCREDENTIALW* credentials = nullptr;
    DWORD count = 0;
    if (!CredEnumerateW(nullptr, 0, &count, &credentials)) {
        if (GetLastError() == ERROR_NOT_FOUND) return;
        throw std::runtime_error(UiText("枚举 Windows 凭据失败。",
                                        "Failed to enumerate Windows credentials."));
    }
    std::vector<std::pair<std::wstring, DWORD>> targets;
    for (DWORD i = 0; i < count; ++i) {
        if (!credentials[i]) continue;
        std::wstring target = credentials[i]->TargetName ? credentials[i]->TargetName : L"";
        std::wstring user = credentials[i]->UserName ? credentials[i]->UserName : L"";
        if (IsGitHubCredential(target, user)) targets.emplace_back(target, credentials[i]->Type);
    }
    CredFree(credentials);

    for (const auto& [target, type] : targets) {
        CredDeleteW(target.c_str(), type, 0);
    }
}

void CredentialStore(const std::string& target, const std::string& userName,
                     const std::string& secret, bool localMachine) {
    std::vector<unsigned char> blob = EncodeCredentialBlob(secret);
    std::wstring targetWide = Utf8ToWide(target);
    std::wstring userWide = Utf8ToWide(userName);
    CREDENTIALW credential{};
    credential.Type = CRED_TYPE_GENERIC;
    credential.TargetName = targetWide.data();
    credential.UserName = userWide.data();
    credential.CredentialBlobSize = static_cast<DWORD>(blob.size());
    credential.CredentialBlob = blob.empty() ? nullptr : blob.data();
    credential.Persist = localMachine ? CRED_PERSIST_LOCAL_MACHINE : CRED_PERSIST_SESSION;
    credential.Comment = const_cast<LPWSTR>(L"Managed by Git Account Switcher v2");
    if (!CredWriteW(&credential, 0)) {
        std::string sysMsg = std::system_category().message(static_cast<int>(GetLastError()));
        throw std::runtime_error(UiText("写入凭据失败：" + sysMsg,
                                        "Failed to write credential: " + sysMsg));
    }
}

json GitProxyGet() {
    auto get = [](const std::string& key) -> std::string {
        auto result = RunGitGlobal({"config", "--global", "--get", key}, 15000);
        return result.ok ? Trim(result.output) : "";
    };
    return json{
        {"http", get("http.proxy")},
        {"https", get("https.proxy")},
    };
}

void GitProxySet(const std::string& url) {
    if (Trim(url).empty()) {
        GitProxyClear();
        return;
    }
    auto http = RunGitGlobal({"config", "--global", "--replace-all", "http.proxy", url}, 15000);
    if (!http.ok) {
        throw std::runtime_error(UiText("设置 Git http.proxy 失败：" + http.Text(),
                                        "Failed to set Git http.proxy: " + http.Text()));
    }
    auto https = RunGitGlobal({"config", "--global", "--replace-all", "https.proxy", url}, 15000);
    if (!https.ok) {
        throw std::runtime_error(UiText("设置 Git https.proxy 失败：" + https.Text(),
                                        "Failed to set Git https.proxy: " + https.Text()));
    }
}

void GitProxyClear() {
    RunGitGlobal({"config", "--global", "--unset-all", "http.proxy"}, 15000);
    RunGitGlobal({"config", "--global", "--unset-all", "https.proxy"}, 15000);
}

json SystemProxyGet() { return ReadSystemProxy(); }

void SystemProxySet(const std::string& server) {
    if (Trim(server).empty()) {
        SystemProxyClear();
        return;
    }
    BackupSystemProxy("set");
    HKEY key = OpenInternetSettings(true);
    if (!key) {
        throw std::runtime_error(UiText("打开 Windows 系统代理注册表失败。",
                                        "Failed to open Windows system proxy registry key."));
    }
    DWORD enabled = 1;
    std::wstring serverWide = Utf8ToWide(server);
    LONG setEnabled = RegSetValueExW(key, L"ProxyEnable", 0, REG_DWORD,
                                     reinterpret_cast<const BYTE*>(&enabled), sizeof(enabled));
    LONG setServer = RegSetValueExW(key, L"ProxyServer", 0, REG_SZ,
                                    reinterpret_cast<const BYTE*>(serverWide.c_str()),
                                    static_cast<DWORD>((serverWide.size() + 1) * sizeof(wchar_t)));
    RegDeleteValueW(key, L"AutoConfigURL");
    RegCloseKey(key);
    RefreshInternetSettings();
    if (setEnabled != ERROR_SUCCESS || setServer != ERROR_SUCCESS) {
        throw std::runtime_error(UiText("写入 Windows 系统代理失败。",
                                        "Failed to write Windows system proxy settings."));
    }
}

void SystemProxyClear() {
    BackupSystemProxy("clear");
    HKEY key = OpenInternetSettings(true);
    if (!key) {
        throw std::runtime_error(UiText("打开 Windows 系统代理注册表失败。",
                                        "Failed to open Windows system proxy registry key."));
    }
    DWORD enabled = 0;
    RegSetValueExW(key, L"ProxyEnable", 0, REG_DWORD,
                   reinterpret_cast<const BYTE*>(&enabled), sizeof(enabled));
    RegDeleteValueW(key, L"ProxyServer");
    RegDeleteValueW(key, L"AutoConfigURL");
    RegCloseKey(key);
    RefreshInternetSettings();
}

json SshList() {
    fs::path sshDir = PathFromUtf8(HomeDir()) / L".ssh";
    json result{
        {"sshDir", PathToUtf8(sshDir)},
        {"configPath", PathToUtf8(sshDir / L"config")},
        {"configText", ""},
        {"keys", json::array()},
        {"privateKeys", json::array()},
    };
    if (!fs::exists(sshDir)) return result;

    constexpr const char* kSshSpeedupStart = "# >>> GitManager SSH Speedup >>>";
    constexpr const char* kSshSpeedupEnd = "# <<< GitManager SSH Speedup <<<";

    std::string configText = ReadFileUtf8(sshDir / L"config");
    result["configText"] = configText;

    bool speedupEnabled = false;
    bool multiplexEnabled = false;
    {
        size_t startPos = configText.find(kSshSpeedupStart);
        if (startPos != std::string::npos) {
            size_t endPos = configText.find(kSshSpeedupEnd, startPos);
            if (endPos != std::string::npos) {
                speedupEnabled = true;
                std::string blockText = ToLower(configText.substr(startPos, endPos - startPos));
                multiplexEnabled = blockText.find("controlmaster auto") != std::string::npos;
            }
        }
    }
    result["speedupEnabled"] = speedupEnabled;
    result["multiplexEnabled"] = multiplexEnabled;

    std::error_code ec;
    for (const auto& entry : fs::directory_iterator(sshDir, fs::directory_options::skip_permission_denied, ec)) {
        if (!entry.is_regular_file(ec) || ec) continue;
        std::string name = PathToUtf8(entry.path().filename());
        std::string lower = ToLower(name);
        if (EndsWith(lower, ".pub")) {
            std::string content = Trim(ReadFileUtf8(entry.path()));
            auto parts = SplitWhitespace(content);
            result["keys"].push_back(json{
                {"name", name},
                {"path", PathToUtf8(entry.path())},
                {"type", parts.size() > 0 ? parts[0] : ""},
                {"comment", parts.size() > 2 ? Join(std::vector<std::string>(parts.begin() + 2, parts.end()), " ") : ""},
                {"publicKey", content},
            });
        } else if (lower != "config" && lower != "known_hosts" && lower != "known_hosts.old" &&
                   lower != "authorized_keys" && !StartsWith(lower, ".") &&
                   !EndsWith(lower, ".bak")) {
            result["privateKeys"].push_back(json{
                {"name", name},
                {"path", PathToUtf8(entry.path())},
            });
        }
    }
    return result;
}

json SshGenerate(const std::string& keyPath, const std::string& comment, bool overwrite) {
    std::string path = ExpandHome(keyPath);
    if (path.empty()) throw std::runtime_error(UiText("SSH Key 路径不能为空。", "SSH key path cannot be empty."));
    fs::path keyFile = PathFromUtf8(path);
    if (fs::exists(keyFile) && !overwrite) {
        throw std::runtime_error(UiText("SSH Key 已存在：" + path, "SSH key already exists: " + path));
    }
    if (keyFile.has_parent_path()) EnsureDirectory(keyFile.parent_path());

    std::string publicPath = path + ".pub";
    fs::path pubFile = PathFromUtf8(publicPath);

    fs::path keyBackup;
    fs::path pubBackup;
    auto restoreBackups = [&]() {
        std::error_code restoreEc;
        if (!keyBackup.empty() && fs::exists(keyBackup, restoreEc)) {
            fs::copy_file(keyBackup, keyFile, fs::copy_options::overwrite_existing, restoreEc);
        }
        if (!pubBackup.empty() && fs::exists(pubBackup, restoreEc)) {
            fs::copy_file(pubBackup, pubFile, fs::copy_options::overwrite_existing, restoreEc);
        }
    };

    if (overwrite) {
        fs::path backupDir = PathFromUtf8(Config::DataDir()) / L"backups" / L"ssh-keys";
        if (!EnsureDirectory(backupDir)) {
            throw std::runtime_error(UiText("无法创建 SSH Key 备份目录。",
                                            "Failed to create SSH key backup directory."));
        }
        std::string stamp = TimestampForFile() + "-" + RandomHexToken(4);
        std::error_code ec;
        if (fs::exists(keyFile, ec)) {
            keyBackup = backupDir / (keyFile.filename().wstring() + L".bak-" + Utf8ToWide(stamp));
            fs::copy_file(keyFile, keyBackup, fs::copy_options::overwrite_existing, ec);
            if (ec) {
                throw std::runtime_error(UiText("备份现有 SSH 私钥失败，已中止覆盖。",
                                                "Failed to back up existing SSH private key; overwrite aborted."));
            }
        }
        if (fs::exists(pubFile, ec)) {
            pubBackup = backupDir / (pubFile.filename().wstring() + L".bak-" + Utf8ToWide(stamp));
            fs::copy_file(pubFile, pubBackup, fs::copy_options::overwrite_existing, ec);
            if (ec) {
                throw std::runtime_error(UiText("备份现有 SSH 公钥失败，已中止覆盖。",
                                                "Failed to back up existing SSH public key; overwrite aborted."));
            }
        }
        if (fs::exists(pubFile, ec)) fs::remove(pubFile, ec);
        if (fs::exists(keyFile, ec)) fs::remove(keyFile, ec);
    }

    std::vector<std::wstring> args{
        L"-t", L"ed25519",
        L"-C", Utf8ToWide(comment.empty() ? "GitAccountSwitcherV2" : comment),
        L"-f", Utf8ToWide(path),
        L"-N", L"",
    };
    auto result = RunProcess(L"ssh-keygen.exe", args, L"", 30000);
    if (!result.launched || result.exitCode != 0) {
        restoreBackups();
        throw std::runtime_error(UiText(
            "生成 SSH Key 失败：" + Trim(result.output) + (result.timedOut ? "（超时）" : ""),
            "Failed to generate SSH key: " + Trim(result.output) + (result.timedOut ? " (timed out)" : "")));
    }
    std::string publicKey = Trim(ReadFileUtf8(pubFile));
    return json{
        {"privatePath", path},
        {"publicPath", publicPath},
        {"publicKey", publicKey},
    };
}

namespace {

bool HasControlOrNewline(const std::string& value) {
    for (unsigned char ch : value) {
        if (ch < 0x20 || ch == 0x7F) return true;
    }
    return false;
}

}  // namespace

json SshUpsertConfig(const std::string& host, const std::string& hostName,
                     const std::string& user, const std::string& identityFile) {
    std::string cleanHost = Trim(host);
    std::string cleanHostName = Trim(hostName);
    std::string cleanUser = Trim(user);
    std::string cleanIdentity = Trim(identityFile);

    static const std::regex hostPattern(R"(^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$)");
    static const std::regex hostNamePattern(R"(^[A-Za-z0-9._:-]{1,253}$)");
    static const std::regex userPattern(R"(^[A-Za-z0-9._-]{1,64}$)");

    if (HasControlOrNewline(cleanHost) || !std::regex_match(cleanHost, hostPattern)) {
        throw std::runtime_error(UiText(
            "SSH Host 别名格式无效（仅允许字母、数字及 ._-）。",
            "Invalid SSH Host alias (only letters, digits, and ._- allowed)."));
    }
    if (!cleanHostName.empty() &&
        (HasControlOrNewline(cleanHostName) || !std::regex_match(cleanHostName, hostNamePattern))) {
        throw std::runtime_error(UiText("SSH HostName 格式无效。", "Invalid SSH HostName format."));
    }
    if (!cleanUser.empty() &&
        (HasControlOrNewline(cleanUser) || !std::regex_match(cleanUser, userPattern))) {
        throw std::runtime_error(UiText("SSH User 格式无效。", "Invalid SSH User format."));
    }
    if (!cleanIdentity.empty() &&
        (HasControlOrNewline(cleanIdentity) || cleanIdentity.find('"') != std::string::npos)) {
        throw std::runtime_error(UiText("IdentityFile 路径包含非法字符。", "IdentityFile path contains invalid characters."));
    }

    fs::path sshDir = PathFromUtf8(HomeDir()) / L".ssh";
    EnsureDirectory(sshDir);
    fs::path configPath = sshDir / L"config";

    std::string existing = ReadFileUtf8(configPath);
    std::string normalized = ReplaceAll(existing, "\r\n", "\n");
    std::vector<std::string> lines;
    {
        std::istringstream stream(normalized);
        std::string line;
        while (std::getline(stream, line)) lines.push_back(line);
    }

    std::vector<std::string> block;
    block.push_back("Host " + cleanHost);
    if (!cleanHostName.empty()) block.push_back("    HostName " + cleanHostName);
    if (!cleanUser.empty()) block.push_back("    User " + cleanUser);
    if (!cleanIdentity.empty()) block.push_back("    IdentityFile " + QuoteForConfig(cleanIdentity));
    block.push_back("    IdentitiesOnly yes");

    int start = -1;
    int end = static_cast<int>(lines.size());
    for (size_t i = 0; i < lines.size(); ++i) {
        std::string trimmed = Trim(lines[i]);
        std::string lower = ToLower(trimmed);
        if (StartsWith(lower, "host ")) {
            auto patterns = SplitWhitespace(trimmed.substr(5));
            bool matches = false;
            for (const auto& pattern : patterns) {
                if (IEquals(pattern, cleanHost)) {
                    matches = true;
                    break;
                }
            }
            if (matches) {
                start = static_cast<int>(i);
                for (size_t j = i + 1; j < lines.size(); ++j) {
                    if (StartsWith(ToLower(Trim(lines[j])), "host ")) {
                        end = static_cast<int>(j);
                        break;
                    }
                }
                break;
            }
        }
    }

    std::vector<std::string> output;
    if (start >= 0) {
        output.insert(output.end(), lines.begin(), lines.begin() + start);
        output.insert(output.end(), block.begin(), block.end());
        output.insert(output.end(), lines.begin() + end, lines.end());
    } else {
        output = lines;
        if (!output.empty() && !Trim(output.back()).empty()) output.push_back("");
        output.insert(output.end(), block.begin(), block.end());
    }

    if (fs::exists(configPath)) {
        fs::path backup = sshDir / PathFromUtf8("config.backup-" + TimestampForFile());
        std::error_code ec;
        fs::copy_file(configPath, backup, fs::copy_options::overwrite_existing, ec);
        if (ec) {
            throw std::runtime_error(UiText("备份 SSH 配置失败，已中止写入。",
                                            "Failed to back up SSH config; write aborted."));
        }
    }

    std::string content;
    for (const auto& line : output) content += line + "\r\n";
    if (!WriteFileUtf8(configPath, content)) {
        throw std::runtime_error(UiText("写入 SSH 配置失败。", "Failed to write SSH config."));
    }

    return json{
        {"path", PathToUtf8(configPath)},
        {"host", cleanHost},
        {"text", content},
    };
}

json SshOptimizeConfig(bool enabled, bool multiplex) {
    constexpr const char* kStartMarker = "# >>> GitManager SSH Speedup >>>";
    constexpr const char* kEndMarker = "# <<< GitManager SSH Speedup <<<";

    fs::path sshDir = PathFromUtf8(HomeDir()) / L".ssh";
    EnsureDirectory(sshDir);
    fs::path configPath = sshDir / L"config";

    std::string existing = ReadFileUtf8(configPath);
    std::string normalized = ReplaceAll(existing, "\r\n", "\n");
    std::vector<std::string> lines;
    {
        std::istringstream stream(normalized);
        std::string line;
        while (std::getline(stream, line)) lines.push_back(line);
    }

    std::vector<std::string> output;
    bool insideManaged = false;
    for (const auto& line : lines) {
        std::string trimmed = Trim(line);
        if (trimmed == kStartMarker) {
            insideManaged = true;
            continue;
        }
        if (insideManaged) {
            if (trimmed == kEndMarker) insideManaged = false;
            continue;
        }
        output.push_back(line);
    }
    while (!output.empty() && Trim(output.back()).empty()) output.pop_back();

    bool effectiveMultiplex = enabled && multiplex;
    if (enabled) {
        if (!output.empty()) output.push_back("");
        output.push_back(kStartMarker);
        output.push_back("Host *");
        output.push_back("    GSSAPIAuthentication no");
        output.push_back("    PreferredAuthentications publickey,keyboard-interactive,password");
        output.push_back("    TCPKeepAlive yes");
        output.push_back("    ServerAliveInterval 30");
        output.push_back("    ServerAliveCountMax 3");
        if (effectiveMultiplex) {
            output.push_back("    ControlMaster auto");
            output.push_back("    ControlPath ~/.ssh/cm-%r@%h:%p");
            output.push_back("    ControlPersist 10m");
        }
        output.push_back(kEndMarker);
    }

    if (fs::exists(configPath)) {
        fs::path backup = sshDir / PathFromUtf8("config.backup-" + TimestampForFile());
        std::error_code ec;
        fs::copy_file(configPath, backup, fs::copy_options::overwrite_existing, ec);
        if (ec) {
            throw std::runtime_error(UiText("备份 SSH 配置失败，已中止写入。",
                                            "Failed to back up SSH config; write aborted."));
        }
    }

    std::string content;
    for (const auto& line : output) content += line + "\r\n";
    if (!WriteFileUtf8(configPath, content)) {
        throw std::runtime_error(UiText("写入 SSH 配置失败。", "Failed to write SSH config."));
    }

    return json{
        {"path", PathToUtf8(configPath)},
        {"enabled", enabled},
        {"multiplex", effectiveMultiplex},
        {"text", content},
    };
}

json SshTest(const std::string& host) {
    std::string targetHost = host.empty() ? "github.com" : host;
    std::vector<std::wstring> args{
        L"-o", L"BatchMode=yes",
        L"-o", L"StrictHostKeyChecking=accept-new",
        L"-o", L"ConnectTimeout=10",
        L"-T", L"git@" + Utf8ToWide(targetHost),
    };
    auto result = RunProcess(L"ssh.exe", args, L"", 30000);
    std::string output = Trim(result.output);
    std::string lower = ToLower(output);
    bool success = lower.find("successfully authenticated") != std::string::npos ||
                   (result.exitCode == 0 && lower.find("permission denied") == std::string::npos);
    return json{
        {"success", success},
        {"host", targetHost},
        {"exitCode", result.exitCode},
        {"timedOut", result.timedOut},
        {"output", output},
    };
}

json GitHubTest(const std::string& token) {
    if (Trim(token).empty()) throw std::runtime_error(UiText("GitHub Token 不能为空。", "GitHub token cannot be empty."));
    HttpResponse response = HttpRequest("GET", "https://api.github.com/user", Trim(token), "");
    json user = ParseGitHubResponse(response);
    return json{
        {"login", user.value("login", "")},
        {"name", user.value("name", "")},
        {"id", user.value("id", 0LL)},
        {"avatarUrl", user.value("avatar_url", "")},
        {"htmlUrl", user.value("html_url", "")},
        {"publicRepos", user.value("public_repos", 0)},
        {"totalPrivateRepos", user.value("total_private_repos", 0)},
    };
}

json GitHubListRepos(const std::string& token) {
    if (Trim(token).empty()) throw std::runtime_error(UiText("GitHub Token 不能为空。", "GitHub token cannot be empty."));
    HttpResponse response = HttpRequest(
        "GET",
        "https://api.github.com/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member",
        Trim(token), "");
    json repos = ParseGitHubResponse(response);
    json list = json::array();
    if (repos.is_array()) {
        for (const auto& repo : repos) list.push_back(SimplifyRepo(repo));
    }
    return json{{"repos", list}, {"count", list.size()}};
}

json GitHubCreateRepo(const std::string& token, const std::string& name, bool isPrivate,
                      const std::string& description, bool autoInit) {
    if (Trim(token).empty()) throw std::runtime_error(UiText("GitHub Token 不能为空。", "GitHub token cannot be empty."));
    if (Trim(name).empty()) throw std::runtime_error(UiText("仓库名不能为空。", "Repository name cannot be empty."));
    json body{
        {"name", Trim(name)},
        {"private", isPrivate},
        {"description", description},
        {"auto_init", autoInit},
    };
    HttpResponse response = HttpRequest("POST", "https://api.github.com/user/repos",
                                        Trim(token), body.dump());
    json repo = ParseGitHubResponse(response);
    return SimplifyRepo(repo);
}

namespace {

std::mutex& PathEnvMutex() {
    static std::mutex m;
    return m;
}

std::wstring ExpandEnvVars(const std::wstring& input) {
    if (input.empty()) return {};
    DWORD needed = ExpandEnvironmentStringsW(input.c_str(), nullptr, 0);
    if (needed == 0) return input;
    std::wstring out(needed + 1, L'\0');
    DWORD written = ExpandEnvironmentStringsW(input.c_str(), out.data(), needed + 1);
    if (written == 0) return input;
    out.resize(wcslen(out.c_str()));
    return out;
}

void AppendUniquePathSegments(const std::wstring& rawList, std::vector<std::wstring>& ordered,
                              std::vector<std::wstring>& seenLower) {
    size_t start = 0;
    while (start <= rawList.size()) {
        size_t semi = rawList.find(L';', start);
        std::wstring seg = (semi == std::wstring::npos) ? rawList.substr(start)
                                                        : rawList.substr(start, semi - start);
        while (!seg.empty() && (seg.front() == L' ' || seg.front() == L'\t' || seg.front() == L'"')) {
            seg.erase(seg.begin());
        }
        while (!seg.empty() &&
               (seg.back() == L' ' || seg.back() == L'\t' || seg.back() == L'"' || seg.back() == L'\\')) {
            if (seg.size() <= 3 && seg.size() >= 2 && seg[1] == L':' && seg.back() == L'\\') break;
            seg.pop_back();
        }
        if (!seg.empty()) {
            std::wstring lower = seg;
            for (wchar_t& ch : lower) ch = static_cast<wchar_t>(towlower(ch));
            if (std::find(seenLower.begin(), seenLower.end(), lower) == seenLower.end()) {
                seenLower.push_back(lower);
                ordered.push_back(seg);
            }
        }
        if (semi == std::wstring::npos) break;
        start = semi + 1;
    }
}

std::wstring ReadRegistryPathValue(HKEY root, const wchar_t* subKey) {
    HKEY key = nullptr;
    if (RegOpenKeyExW(root, subKey, 0, KEY_READ, &key) != ERROR_SUCCESS) return {};
    std::wstring val = RegistryString(key, L"Path");
    RegCloseKey(key);
    return ExpandEnvVars(val);
}

std::string FirstNonEmptyLine(const std::string& text) {
    size_t start = 0;
    while (start < text.size()) {
        size_t end = text.find_first_of("\r\n", start);
        std::string line = Trim(end == std::string::npos ? text.substr(start)
                                                         : text.substr(start, end - start));
        if (!line.empty()) return line;
        if (end == std::string::npos) break;
        start = end + 1;
    }
    return {};
}

struct FontProbeCtx {
    bool found = false;
};

int CALLBACK EnumFontProc(const LOGFONTW*, const TEXTMETRICW*, DWORD, LPARAM lparam) {
    auto* ctx = reinterpret_cast<FontProbeCtx*>(lparam);
    if (ctx) ctx->found = true;
    return 0;  // stop on first match
}

}  // namespace

std::string ExpandHome(const std::string& path) {
    if (path.empty()) return path;
    if (path[0] == '~') {
        std::string home = HomeDir();
        if (path.size() == 1) return home;
        if (path[1] == '/' || path[1] == '\\') return home + path.substr(1);
    }
    return path;
}

bool RefreshProcessPathFromRegistry() {
    std::lock_guard<std::mutex> lock(PathEnvMutex());
    DWORD curSize = GetEnvironmentVariableW(L"PATH", nullptr, 0);
    std::wstring current(curSize > 0 ? curSize + 1 : 1, L'\0');
    if (curSize > 0) {
        GetEnvironmentVariableW(L"PATH", current.data(), static_cast<DWORD>(current.size()));
        current.resize(wcslen(current.c_str()));
    } else {
        current.clear();
    }

    std::vector<std::wstring> ordered;
    std::vector<std::wstring> seenLower;
    AppendUniquePathSegments(current, ordered, seenLower);
    AppendUniquePathSegments(
        ReadRegistryPathValue(HKEY_LOCAL_MACHINE,
                              L"SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment"),
        ordered, seenLower);
    AppendUniquePathSegments(ReadRegistryPathValue(HKEY_CURRENT_USER, L"Environment"), ordered, seenLower);

    std::wstring joined;
    for (size_t i = 0; i < ordered.size(); ++i) {
        if (i > 0) joined += L";";
        joined += ordered[i];
    }
    if (joined == current || joined.empty()) return false;
    return SetEnvironmentVariableW(L"PATH", joined.c_str()) != FALSE;
}

bool PrependProcessPathDir(const std::wstring& dir) {
    if (dir.empty()) return false;
    std::lock_guard<std::mutex> lock(PathEnvMutex());
    DWORD curSize = GetEnvironmentVariableW(L"PATH", nullptr, 0);
    std::wstring current(curSize > 0 ? curSize + 1 : 1, L'\0');
    if (curSize > 0) {
        GetEnvironmentVariableW(L"PATH", current.data(), static_cast<DWORD>(current.size()));
        current.resize(wcslen(current.c_str()));
    } else {
        current.clear();
    }
    std::vector<std::wstring> ordered;
    std::vector<std::wstring> seenLower;
    AppendUniquePathSegments(dir, ordered, seenLower);
    AppendUniquePathSegments(current, ordered, seenLower);
    std::wstring joined;
    for (size_t i = 0; i < ordered.size(); ++i) {
        if (i > 0) joined += L";";
        joined += ordered[i];
    }
    return SetEnvironmentVariableW(L"PATH", joined.c_str()) != FALSE;
}

json ProbeCommandTool(const std::wstring& exeName, const std::vector<std::wstring>& versionArgs,
                      const std::vector<std::wstring>& fallbackExePaths, int timeoutMs) {
    std::wstring resolvedPath;
    auto where = RunProcess(L"where.exe", {exeName}, L"", timeoutMs);
    if (where.launched && where.exitCode == 0) {
        std::string first = FirstNonEmptyLine(where.output);
        if (!first.empty()) resolvedPath = Utf8ToWide(first);
    }
    if (resolvedPath.empty()) {
        for (const auto& candidate : fallbackExePaths) {
            std::wstring expanded = ExpandEnvVars(candidate);
            std::error_code ec;
            if (!expanded.empty() && fs::exists(fs::path(expanded), ec) &&
                fs::is_regular_file(fs::path(expanded), ec)) {
                resolvedPath = expanded;
                PrependProcessPathDir(fs::path(expanded).parent_path().wstring());
                break;
            }
        }
    }

    if (resolvedPath.empty()) {
        return json{{"installed", false}, {"path", ""}, {"version", ""}};
    }

    auto ver = RunProcess(resolvedPath, versionArgs, L"", timeoutMs);
    std::string verText = FirstNonEmptyLine(ver.output);
    return json{
        {"installed", ver.launched && ver.exitCode == 0},
        {"path", WideToUtf8(resolvedPath)},
        {"version", verText},
    };
}

json ProbeGhAuthStatus(const std::wstring& ghExePath) {
    if (ghExePath.empty()) {
        return json{{"authenticated", false}, {"account", ""}, {"output", ""}};
    }
    auto res = RunProcess(ghExePath, {L"auth", L"status"}, L"", 4000);
    std::string text = Trim(res.output);
    bool authed = res.launched && res.exitCode == 0;
    std::string account;
    static const std::regex accountRegex(R"(account\s+([^\s(]+))", std::regex::icase);
    std::smatch m;
    if (std::regex_search(text, m, accountRegex) && m.size() > 1) {
        account = Trim(m[1].str());
    }
    return json{
        {"authenticated", authed},
        {"account", account},
        {"output", text},
    };
}

std::vector<std::string> CheckInstalledFontFamilies(const std::vector<std::string>& families) {
    std::vector<std::string> installed;
    HDC hdc = GetDC(nullptr);
    if (!hdc) return installed;
    for (const auto& family : families) {
        std::wstring wide = Utf8ToWide(family);
        if (wide.empty() || wide.size() >= LF_FACESIZE) continue;
        LOGFONTW lf{};
        lf.lfCharSet = DEFAULT_CHARSET;
        wcsncpy(lf.lfFaceName, wide.c_str(), LF_FACESIZE - 1);
        FontProbeCtx ctx;
        EnumFontFamiliesExW(hdc, &lf, EnumFontProc, reinterpret_cast<LPARAM>(&ctx), 0);
        if (ctx.found) installed.push_back(family);
    }
    ReleaseDC(nullptr, hdc);
    return installed;
}

std::string ClipboardReadText() {
    if (!OpenClipboard(nullptr)) {
        throw std::runtime_error(UiText("无法打开剪切板。", "Failed to open clipboard."));
    }
    std::string out;
    HANDLE handle = GetClipboardData(CF_UNICODETEXT);
    if (handle) {
        if (const wchar_t* text = static_cast<const wchar_t*>(GlobalLock(handle))) {
            out = WideToUtf8(text);
            GlobalUnlock(handle);
        }
    }
    CloseClipboard();
    return out;
}

void ClipboardWriteText(const std::string& text) {
    std::wstring wide = Utf8ToWide(text);
    const SIZE_T bytes = (wide.size() + 1) * sizeof(wchar_t);
    HGLOBAL handle = GlobalAlloc(GMEM_MOVEABLE, bytes);
    if (!handle) {
        throw std::runtime_error(UiText("无法分配剪切板内存。", "Failed to allocate clipboard memory."));
    }
    void* locked = GlobalLock(handle);
    if (!locked) {
        GlobalFree(handle);
        throw std::runtime_error(UiText("无法锁定剪切板内存。", "Failed to lock clipboard memory."));
    }
    std::memcpy(locked, wide.c_str(), bytes);
    GlobalUnlock(handle);

    if (!OpenClipboard(nullptr)) {
        GlobalFree(handle);
        throw std::runtime_error(UiText("无法打开剪切板。", "Failed to open clipboard."));
    }
    EmptyClipboard();
    if (!SetClipboardData(CF_UNICODETEXT, handle)) {
        CloseClipboard();
        GlobalFree(handle);
        throw std::runtime_error(UiText("写入剪切板失败。", "Failed to write clipboard."));
    }
    CloseClipboard();
}

namespace {

constexpr size_t kMaxImageBytes = 30ULL * 1024 * 1024;
constexpr size_t kMaxAudioBytes = 25ULL * 1024 * 1024;
constexpr size_t kMaxVideoBytes = 100ULL * 1024 * 1024;
constexpr size_t kMaxOtherBytes = 25ULL * 1024 * 1024;

void AppendLe32(std::string& out, uint32_t value) {
    out.push_back(static_cast<char>(value & 0xff));
    out.push_back(static_cast<char>((value >> 8) & 0xff));
    out.push_back(static_cast<char>((value >> 16) & 0xff));
    out.push_back(static_cast<char>((value >> 24) & 0xff));
}

std::string NormalizeAttachmentExt(std::string ext) {
    ext = ToLower(Trim(ext));
    if (ext.empty()) return {};
    if (ext.front() != '.') ext.insert(ext.begin(), '.');
    if (ext.size() < 2 || ext.size() > 12) return {};
    for (size_t i = 1; i < ext.size(); ++i) {
        unsigned char ch = static_cast<unsigned char>(ext[i]);
        if (!std::isalnum(ch)) return {};
    }
    return ext;
}

bool IsDeniedAttachmentExt(const std::string& ext) {
    return ext == ".exe" || ext == ".bat" || ext == ".cmd" || ext == ".com" ||
           ext == ".scr" || ext == ".dll" || ext == ".msi" || ext == ".cpl" ||
           ext == ".sys";
}

bool IsImageExt(const std::string& ext) {
    return ext == ".png" || ext == ".jpg" || ext == ".jpeg" || ext == ".gif" ||
           ext == ".webp" || ext == ".bmp" || ext == ".svg" || ext == ".avif" ||
           ext == ".tif" || ext == ".tiff" || ext == ".heic";
}

bool IsAudioExt(const std::string& ext) {
    return ext == ".mp3" || ext == ".wav" || ext == ".m4a" || ext == ".aac" ||
           ext == ".ogg" || ext == ".flac" || ext == ".opus";
}

bool IsVideoExt(const std::string& ext) {
    return ext == ".mp4" || ext == ".webm" || ext == ".mov" || ext == ".m4v" ||
           ext == ".ogv" || ext == ".avi" || ext == ".mkv";
}

size_t AttachmentByteLimit(const std::string& ext) {
    if (IsVideoExt(ext)) return kMaxVideoBytes;
    if (IsAudioExt(ext)) return kMaxAudioBytes;
    if (IsImageExt(ext)) return kMaxImageBytes;
    return kMaxOtherBytes;
}

std::string SniffAttachmentExt(const std::string& bytes) {
    if (bytes.size() >= 8 &&
        std::memcmp(bytes.data(), "\x89PNG\r\n\x1a\n", 8) == 0) {
        return ".png";
    }
    if (bytes.size() >= 3 &&
        static_cast<unsigned char>(bytes[0]) == 0xFF &&
        static_cast<unsigned char>(bytes[1]) == 0xD8 &&
        static_cast<unsigned char>(bytes[2]) == 0xFF) {
        return ".jpg";
    }
    if (bytes.size() >= 6 &&
        (bytes.compare(0, 6, "GIF87a") == 0 || bytes.compare(0, 6, "GIF89a") == 0)) {
        return ".gif";
    }
    if (bytes.size() >= 12 && bytes.compare(0, 4, "RIFF") == 0 &&
        bytes.compare(8, 4, "WEBP") == 0) {
        return ".webp";
    }
    if (bytes.size() >= 12 && bytes.compare(0, 4, "RIFF") == 0 &&
        bytes.compare(8, 4, "WAVE") == 0) {
        return ".wav";
    }
    if (bytes.size() >= 2 && bytes[0] == 'B' && bytes[1] == 'M') return ".bmp";
    if (bytes.size() >= 5 && bytes.compare(0, 5, "%PDF-") == 0) return ".pdf";
    if (bytes.size() >= 12 && bytes.compare(4, 4, "ftyp") == 0) return ".mp4";
    if (bytes.size() >= 4 &&
        std::memcmp(bytes.data(), "\x1a\x45\xdf\xa3", 4) == 0) {
        return ".webm";
    }
    return {};
}

size_t PngPayloadSize(const std::string& data) {
    static const unsigned char kSig[] = {137, 80, 78, 71, 13, 10, 26, 10};
    if (data.size() < 8 || std::memcmp(data.data(), kSig, 8) != 0) return 0;
    size_t pos = 8;
    while (pos + 12 <= data.size()) {
        uint32_t len = (static_cast<unsigned char>(data[pos]) << 24) |
                       (static_cast<unsigned char>(data[pos + 1]) << 16) |
                       (static_cast<unsigned char>(data[pos + 2]) << 8) |
                       static_cast<unsigned char>(data[pos + 3]);
        if (pos + 12 + static_cast<size_t>(len) > data.size()) return 0;
        bool iend = data[pos + 4] == 'I' && data[pos + 5] == 'E' &&
                    data[pos + 6] == 'N' && data[pos + 7] == 'D';
        pos += 12 + static_cast<size_t>(len);
        if (iend) return pos;
    }
    return 0;
}

std::string ReadGlobalBytes(HANDLE handle) {
    if (!handle) return {};
    SIZE_T size = GlobalSize(handle);
    if (size == 0) return {};
    const void* locked = GlobalLock(handle);
    if (!locked) return {};
    std::string out(static_cast<const char*>(locked), size);
    GlobalUnlock(handle);
    return out;
}

std::string DibToBmp(const std::string& dib) {
    if (dib.size() < sizeof(BITMAPINFOHEADER)) return {};
    BITMAPINFOHEADER header{};
    std::memcpy(&header, dib.data(), sizeof(header));
    if (header.biSize < sizeof(BITMAPINFOHEADER) || header.biSize > dib.size()) return {};
    if (header.biWidth == 0 || header.biHeight == 0) return {};
    if (header.biCompression == BI_JPEG || header.biCompression == BI_PNG) return {};
    size_t extra = 0;
    if (header.biBitCount <= 8) {
        uint32_t colors = header.biClrUsed ? header.biClrUsed : (1u << header.biBitCount);
        extra = static_cast<size_t>(colors) * 4;
    } else if (header.biCompression == BI_BITFIELDS &&
               header.biSize == sizeof(BITMAPINFOHEADER)) {
        extra = 12;
    }
    if (static_cast<size_t>(header.biSize) + extra > dib.size()) return {};
    if (14 + dib.size() > kMaxImageBytes) return {};
    std::string out;
    out.reserve(14 + dib.size());
    out.push_back('B');
    out.push_back('M');
    AppendLe32(out, static_cast<uint32_t>(14 + dib.size()));
    AppendLe32(out, 0);
    AppendLe32(out, static_cast<uint32_t>(14 + header.biSize + extra));
    out.append(dib);
    return out;
}

std::string AttachmentStem(const std::string& originalName) {
    std::string base = originalName;
    auto slash = base.find_last_of("/\\");
    if (slash != std::string::npos) base = base.substr(slash + 1);
    std::wstring wide = Utf8ToWide(base);
    auto dot = wide.find_last_of(L'.');
    if (dot != std::wstring::npos && dot > 0) wide = wide.substr(0, dot);
    std::wstring cleaned;
    for (wchar_t ch : wide) {
        if (ch < 32 || ch == L'<' || ch == L'>' || ch == L':' || ch == L'"' ||
            ch == L'|' || ch == L'?' || ch == L'*' || ch == L'/' || ch == L'\\') {
            continue;
        }
        cleaned.push_back(ch);
        if (cleaned.size() >= 40) break;
    }
    while (!cleaned.empty() && (cleaned.back() == L' ' || cleaned.back() == L'.')) {
        cleaned.pop_back();
    }
    if (cleaned.empty()) return "clipboard";
    return WideToUtf8(cleaned);
}

void PruneOldAttachments(const fs::path& dir) {
    std::error_code ec;
    if (!fs::exists(dir, ec)) return;
    FILETIME now{};
    GetSystemTimeAsFileTime(&now);
    ULARGE_INTEGER nowTicks;
    nowTicks.LowPart = now.dwLowDateTime;
    nowTicks.HighPart = now.dwHighDateTime;
    const ULONGLONG maxAge = 14ULL * 24 * 60 * 60 * 10000000ULL;
    for (const auto& entry : fs::directory_iterator(dir, ec)) {
        std::error_code fileEc;
        if (ec || !entry.is_regular_file(fileEc)) continue;
        WIN32_FILE_ATTRIBUTE_DATA info{};
        if (!GetFileAttributesExW(entry.path().c_str(), GetFileExInfoStandard, &info)) continue;
        ULARGE_INTEGER written;
        written.LowPart = info.ftLastWriteTime.dwLowDateTime;
        written.HighPart = info.ftLastWriteTime.dwHighDateTime;
        if (nowTicks.QuadPart > written.QuadPart &&
            nowTicks.QuadPart - written.QuadPart > maxAge) {
            std::error_code removeEc;
            fs::remove(entry.path(), removeEc);
        }
    }
}

}  // namespace

std::string SaveAttachmentFile(const std::string& dataDir, const std::string& bytes,
                               const std::string& ext, const std::string& originalName) {
    if (bytes.empty()) {
        throw std::runtime_error(UiText("附件内容为空。", "Attachment content is empty."));
    }
    std::string normalized = NormalizeAttachmentExt(ext);
    if (normalized.empty()) normalized = SniffAttachmentExt(bytes);
    if (normalized.empty() || IsDeniedAttachmentExt(normalized)) {
        throw std::runtime_error(UiText(
            "不支持的文件类型。请拖入图片、音视频或文档。",
            "Unsupported file type. Drop an image, audio, video, or document."));
    }
    if (bytes.size() > AttachmentByteLimit(normalized)) {
        throw std::runtime_error(UiText(
            "文件过大，无法加入终端附件。",
            "File is too large to attach in the terminal."));
    }
    fs::path dir = PathFromUtf8(dataDir) / L"attachments";
    if (!EnsureDirectory(dir)) {
        throw std::runtime_error(UiText("无法创建附件目录。", "Failed to create the attachment directory."));
    }
    PruneOldAttachments(dir);
    std::string fileName = TimestampForFile() + "_" + RandomId().substr(0, 6) + "_" +
                           AttachmentStem(originalName) + normalized;
    fs::path dest = dir / PathFromUtf8(fileName);
    if (!WriteFileUtf8(dest, bytes)) {
        throw std::runtime_error(UiText("写入附件失败。", "Failed to write the attachment."));
    }
    std::error_code ec;
    fs::path absolute = fs::absolute(dest, ec);
    return PathToUtf8(ec ? dest : absolute);
}

void InstallCrashHandler(const std::string& dataDir) {
    static std::string crashPath;
    static std::string dumpDir;
    if (!dataDir.empty()) {
        crashPath = dataDir + "\\logs\\crash.log";
        dumpDir = dataDir + "\\logs";
    }
    static auto filter = [](EXCEPTION_POINTERS* info) -> LONG {
        try {
            if (!dumpDir.empty() && info) {
                EnsureDirectory(PathFromUtf8(dumpDir));
                SYSTEMTIME now{};
                GetLocalTime(&now);
                char name[160]{};
                std::snprintf(name, sizeof(name), "crash-%04d%02d%02d-%02d%02d%02d-%lu.dmp",
                              now.wYear, now.wMonth, now.wDay, now.wHour, now.wMinute,
                              now.wSecond, static_cast<unsigned long>(GetCurrentProcessId()));
                HANDLE dump = CreateFileW((PathFromUtf8(dumpDir) / PathFromUtf8(name)).c_str(),
                                          GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS,
                                          FILE_ATTRIBUTE_NORMAL, nullptr);
                if (dump != INVALID_HANDLE_VALUE) {
                    MINIDUMP_EXCEPTION_INFORMATION infoBlock{};
                    infoBlock.ThreadId = GetCurrentThreadId();
                    infoBlock.ExceptionPointers = info;
                    infoBlock.ClientPointers = FALSE;
                    MiniDumpWriteDump(GetCurrentProcess(), GetCurrentProcessId(), dump,
                                      MiniDumpNormal, &infoBlock, nullptr, nullptr);
                    CloseHandle(dump);
                }
            }
            if (!crashPath.empty()) {
                EnsureDirectory(PathFromUtf8(crashPath).parent_path());
                std::ofstream file(PathFromUtf8(crashPath), std::ios::app);
                if (file) {
                    const DWORD code = info && info->ExceptionRecord
                                           ? info->ExceptionRecord->ExceptionCode
                                           : 0;
                    const void* address = info && info->ExceptionRecord
                                              ? info->ExceptionRecord->ExceptionAddress
                                              : nullptr;
                    char detail[256]{};
                    std::snprintf(detail, sizeof(detail), "code=0x%08lX address=%p",
                                  static_cast<unsigned long>(code), address);
                    file << IsoNow() << "  unhandled exception " << detail << "\n";
                }
            }
        } catch (...) {
        }
        return EXCEPTION_EXECUTE_HANDLER;
    };
    SetUnhandledExceptionFilter(filter);
}

json ClipboardCaptureMedia(const std::string& dataDir) {
    if (!OpenClipboard(nullptr)) {
        throw std::runtime_error(UiText("无法打开剪切板。", "Failed to open clipboard."));
    }

    json paths = json::array();
    HANDLE dropHandle = GetClipboardData(CF_HDROP);
    const bool sawFiles = dropHandle != nullptr;
    if (dropHandle) {
        auto drop = static_cast<HDROP>(dropHandle);
        UINT count = DragQueryFileW(drop, 0xFFFFFFFF, nullptr, 0);
        for (UINT index = 0; index < count && paths.size() < 32; ++index) {
            UINT length = DragQueryFileW(drop, index, nullptr, 0);
            if (length == 0) continue;
            std::wstring buffer(static_cast<size_t>(length) + 1, L'\0');
            if (DragQueryFileW(drop, index, buffer.data(), length + 1) == 0) continue;
            buffer.resize(length);
            fs::path path(buffer);
            std::error_code ec;
            if (!fs::is_regular_file(path, ec)) continue;
            std::string ext = NormalizeAttachmentExt(PathToUtf8(path.extension()));
            if (IsDeniedAttachmentExt(ext)) continue;
            fs::path absolute = fs::absolute(path, ec);
            paths.push_back(PathToUtf8(ec ? path : absolute));
        }
    }

    std::string imageBytes;
    std::string imageExt;
    if (paths.empty() && !sawFiles) {
        UINT pngFormat = RegisterClipboardFormatW(L"PNG");
        if (pngFormat) {
            std::string png = ReadGlobalBytes(GetClipboardData(pngFormat));
            size_t pngSize = PngPayloadSize(png);
            if (pngSize > 0) {
                imageBytes = png.substr(0, pngSize);
                imageExt = ".png";
            }
        }
        if (imageBytes.empty()) {
            std::string dib = ReadGlobalBytes(GetClipboardData(CF_DIB));
            if (dib.empty()) dib = ReadGlobalBytes(GetClipboardData(CF_DIBV5));
            std::string bmp = DibToBmp(dib);
            if (!bmp.empty()) {
                imageBytes = std::move(bmp);
                imageExt = ".bmp";
            }
        }
    }
    CloseClipboard();

    if (!paths.empty()) return json{{"paths", paths}};
    if (!imageBytes.empty()) {
        std::string saved = SaveAttachmentFile(dataDir, imageBytes, imageExt, "clipboard");
        return json{{"paths", json::array({saved})}};
    }
    return json{{"paths", json::array()}};
}

}  // namespace gs
