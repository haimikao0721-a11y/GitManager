#pragma once

#include "agent_index.hpp"

#include "common.hpp"
#include "rpc_engine.hpp"
#include "version.hpp"

#include <sqlite3.h>

#include <bcrypt.h>
#include <psapi.h>
#include <windows.h>

#include <algorithm>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <fstream>
#include <functional>
#include <map>
#include <mutex>
#include <regex>
#include <set>
#include <sstream>
#include <stdexcept>
#include <thread>
#include <vector>

namespace gs {

namespace agent_index_detail {

inline constexpr long long kGrepTtlMs = 24LL * 60 * 60 * 1000;
inline constexpr long long kHostLeaseMs = 20LL * 1000;
inline constexpr long long kSlotLeaseMs = 20LL * 1000;
inline constexpr size_t kMaxStatusRamSampleEveryMs = 1000;

inline long long NowMs() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               std::chrono::system_clock::now().time_since_epoch())
        .count();
}

inline long long FileSizeSafe(const fs::path& path) {
    std::error_code ec;
    if (!fs::exists(path, ec) || !fs::is_regular_file(path, ec)) return 0;
    const auto size = fs::file_size(path, ec);
    return ec ? 0 : static_cast<long long>(size);
}

inline long long FileMtimeMs(const fs::path& path) {
    std::error_code ec;
    const auto ftime = fs::last_write_time(path, ec);
    if (ec) return 0;
    const auto sctp = std::chrono::time_point_cast<std::chrono::system_clock::duration>(
        ftime - fs::file_time_type::clock::now() + std::chrono::system_clock::now());
    return std::chrono::duration_cast<std::chrono::milliseconds>(sctp.time_since_epoch()).count();
}

inline bool SqliteBackupTo(sqlite3* source, const fs::path& target, std::string& error) {
    if (!source) {
        error = "source database is not open";
        return false;
    }
    if (target.has_parent_path()) EnsureDirectory(target.parent_path());
    std::error_code ec;
    if (fs::is_directory(target, ec)) {
        error = "backup target is a directory";
        return false;
    }
    fs::path temp = target;
    temp += L".tmp." + std::to_wstring(GetCurrentProcessId()) + L"." + Utf8ToWide(RandomId());
    sqlite3* dest = nullptr;
    const std::string tempUtf8 = PathToUtf8(temp);
    if (sqlite3_open_v2(tempUtf8.c_str(), &dest,
                        SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX,
                        nullptr) != SQLITE_OK) {
        error = std::string("cannot create backup file: ") + (dest ? sqlite3_errmsg(dest) : "open failed");
        if (dest) sqlite3_close(dest);
        fs::remove(temp, ec);
        return false;
    }
    bool ok = false;
    sqlite3_backup* backup = sqlite3_backup_init(dest, "main", source, "main");
    if (backup) {
        const int step = sqlite3_backup_step(backup, -1);
        const int finish = sqlite3_backup_finish(backup);
        ok = step == SQLITE_DONE && finish == SQLITE_OK;
        if (!ok) error = std::string("sqlite backup failed: ") + sqlite3_errmsg(dest);
    } else {
        error = std::string("sqlite backup init failed: ") + sqlite3_errmsg(dest);
    }
    const int closeRc = sqlite3_close(dest);
    if (ok && closeRc != SQLITE_OK) {
        ok = false;
        error = "failed to close backup file";
    }
    if (!ok) {
        fs::remove(temp, ec);
        return false;
    }
    if (!MoveFileExW(temp.c_str(), target.c_str(),
                     MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        error = "failed to move backup into place (Win32 " + std::to_string(GetLastError()) + ")";
        fs::remove(temp, ec);
        return false;
    }
    return true;
}

inline std::string JStr(const json& obj, const char* key, const std::string& fallback = {}) {
    if (!obj.is_object() || !obj.contains(key) || !obj[key].is_string()) return fallback;
    return obj[key].get<std::string>();
}

inline long long JInt(const json& obj, const char* key, long long fallback = 0) {
    if (!obj.is_object() || !obj.contains(key)) return fallback;
    const json& value = obj[key];
    if (value.is_number_unsigned()) return static_cast<long long>(value.get<unsigned long long>());
    if (value.is_number_integer()) return value.get<long long>();
    if (value.is_number_float()) return static_cast<long long>(value.get<double>());
    return fallback;
}

inline bool JBool(const json& obj, const char* key, bool fallback = false) {
    if (!obj.is_object() || !obj.contains(key) || !obj[key].is_boolean()) return fallback;
    return obj[key].get<bool>();
}

inline std::string TrimIncompleteUtf8TailCopy(std::string text) {
    if (text.empty()) return text;
    size_t index = text.size();
    size_t continuation = 0;
    while (index > 0 && continuation < 3) {
        const unsigned char byte = static_cast<unsigned char>(text[index - 1]);
        if ((byte & 0xC0) != 0x80) break;
        index -= 1;
        continuation += 1;
    }
    if (index == 0) return {};
    const unsigned char lead = static_cast<unsigned char>(text[index - 1]);
    size_t expected = 1;
    if ((lead & 0x80) == 0) expected = 1;
    else if ((lead & 0xE0) == 0xC0) expected = 2;
    else if ((lead & 0xF0) == 0xE0) expected = 3;
    else if ((lead & 0xF8) == 0xF0) expected = 4;
    else {
        text.resize(index - 1);
        return text;
    }
    if (text.size() - (index - 1) < expected) text.resize(index - 1);
    return text;
}

inline std::string SanitizeUtf8String(const std::string& input) {
    if (input.empty()) return {};
    // Fast path: most stored strings are already valid UTF-8.
    bool allAscii = true;
    size_t i = 0;
    while (i < input.size()) {
        const unsigned char lead = static_cast<unsigned char>(input[i]);
        if (lead < 0x80) {
            ++i;
            continue;
        }
        allAscii = false;
        size_t length = 0;
        unsigned int codePoint = 0;
        unsigned int minCodePoint = 0;
        if ((lead & 0xE0) == 0xC0) {
            length = 2;
            codePoint = lead & 0x1F;
            minCodePoint = 0x80;
        } else if ((lead & 0xF0) == 0xE0) {
            length = 3;
            codePoint = lead & 0x0F;
            minCodePoint = 0x800;
        } else if ((lead & 0xF8) == 0xF0) {
            length = 4;
            codePoint = lead & 0x07;
            minCodePoint = 0x10000;
        } else {
            break;
        }
        if (i + length > input.size()) break;
        bool valid = true;
        for (size_t k = 1; k < length; ++k) {
            const unsigned char continuation = static_cast<unsigned char>(input[i + k]);
            if ((continuation & 0xC0) != 0x80) {
                valid = false;
                break;
            }
            codePoint = (codePoint << 6) | (continuation & 0x3F);
        }
        if (!valid || codePoint < minCodePoint || codePoint > 0x10FFFF ||
            (codePoint >= 0xD800 && codePoint <= 0xDFFF)) {
            break;
        }
        i += length;
    }
    if (i == input.size()) return input;
    if (allAscii && i == input.size()) return input;

    std::string out;
    out.reserve(input.size() + 8);
    i = 0;
    while (i < input.size()) {
        const unsigned char lead = static_cast<unsigned char>(input[i]);
        if (lead < 0x80) {
            out.push_back(static_cast<char>(lead));
            ++i;
            continue;
        }
        size_t length = 0;
        unsigned int codePoint = 0;
        unsigned int minCodePoint = 0;
        if ((lead & 0xE0) == 0xC0) {
            length = 2;
            codePoint = lead & 0x1F;
            minCodePoint = 0x80;
        } else if ((lead & 0xF0) == 0xE0) {
            length = 3;
            codePoint = lead & 0x0F;
            minCodePoint = 0x800;
        } else if ((lead & 0xF8) == 0xF0) {
            length = 4;
            codePoint = lead & 0x07;
            minCodePoint = 0x10000;
        } else {
            out.append("\xEF\xBF\xBD");
            ++i;
            continue;
        }
        bool valid = i + length <= input.size();
        if (valid) {
            for (size_t k = 1; k < length; ++k) {
                const unsigned char continuation = static_cast<unsigned char>(input[i + k]);
                if ((continuation & 0xC0) != 0x80) {
                    valid = false;
                    break;
                }
                codePoint = (codePoint << 6) | (continuation & 0x3F);
            }
        }
        if (!valid || codePoint < minCodePoint || codePoint > 0x10FFFF ||
            (codePoint >= 0xD800 && codePoint <= 0xDFFF)) {
            out.append("\xEF\xBF\xBD");
            ++i;
            continue;
        }
        out.append(input, i, length);
        i += length;
    }
    return out;
}

inline std::string TrimUtf8Bytes(std::string value, size_t maxBytes) {
    value = SanitizeUtf8String(value);
    if (value.size() > maxBytes) {
        value.resize(maxBytes);
        value = TrimIncompleteUtf8TailCopy(std::move(value));
    }
    return value;
}

inline std::string IsoLocalFromMs(long long ms) {
    if (ms <= 0) ms = NowMs();
    std::time_t t = static_cast<std::time_t>(ms / 1000);
    std::tm tm{};
    localtime_s(&tm, &t);
    char buffer[32];
    std::strftime(buffer, sizeof(buffer), "%Y-%m-%dT%H:%M:%S", &tm);
    return buffer;
}

inline std::string DayLocalFromMs(long long ms) {
    if (ms <= 0) ms = NowMs();
    std::time_t t = static_cast<std::time_t>(ms / 1000);
    std::tm tm{};
    localtime_s(&tm, &t);
    char buffer[16];
    std::strftime(buffer, sizeof(buffer), "%Y-%m-%d", &tm);
    return buffer;
}

inline std::string LowerAscii(std::string value) {
    for (char& ch : value) {
        if (ch >= 'A' && ch <= 'Z') ch = static_cast<char>(ch - 'A' + 'a');
    }
    return value;
}

inline bool StartsWithText(const std::string& value, const std::string& prefix) {
    return value.size() >= prefix.size() && value.compare(0, prefix.size(), prefix) == 0;
}

inline std::string SafeComponent(const std::string& raw, size_t maxLen = 80) {
    std::string out;
    out.reserve(std::min(raw.size(), maxLen));
    for (unsigned char ch : raw) {
        if (out.size() >= maxLen) break;
        if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') ||
            ch == '-' || ch == '_' || ch == '.') {
            out.push_back(static_cast<char>(ch));
        } else {
            out.push_back('_');
        }
    }
    if (out.empty()) out = "item";
    return out;
}

inline std::string CamelKey(const std::string& raw) {
    std::string out;
    out.reserve(raw.size());
    bool upper = false;
    for (char ch : raw) {
        if (ch == '_') {
            upper = true;
            continue;
        }
        if (upper && ch >= 'a' && ch <= 'z') {
            out.push_back(static_cast<char>(ch - 'a' + 'A'));
        } else {
            out.push_back(ch);
        }
        upper = false;
    }
    return out;
}

inline std::string HexBytes(const unsigned char* data, size_t size) {
    static const char* digits = "0123456789abcdef";
    std::string out;
    out.resize(size * 2);
    for (size_t i = 0; i < size; ++i) {
        out[i * 2] = digits[(data[i] >> 4) & 0xF];
        out[i * 2 + 1] = digits[data[i] & 0xF];
    }
    return out;
}

inline std::string Sha256Buffer(const void* data, size_t size) {
    BCRYPT_ALG_HANDLE alg = nullptr;
    BCRYPT_HASH_HANDLE hash = nullptr;
    std::string out;
    if (BCryptOpenAlgorithmProvider(&alg, BCRYPT_SHA256_ALGORITHM, nullptr, 0) != 0) return out;
    DWORD objectSize = 0;
    DWORD hashSize = 0;
    DWORD resultSize = 0;
    BCryptGetProperty(alg, BCRYPT_OBJECT_LENGTH, reinterpret_cast<PUCHAR>(&objectSize),
                      sizeof(objectSize), &resultSize, 0);
    BCryptGetProperty(alg, BCRYPT_HASH_LENGTH, reinterpret_cast<PUCHAR>(&hashSize), sizeof(hashSize),
                      &resultSize, 0);
    std::vector<unsigned char> object(std::max<DWORD>(objectSize, 1));
    std::vector<unsigned char> digest(std::max<DWORD>(hashSize, 1));
    if (BCryptCreateHash(alg, &hash, object.data(), static_cast<ULONG>(object.size()), nullptr, 0,
                         0) == 0) {
        const unsigned char* bytes = static_cast<const unsigned char*>(data);
        size_t offset = 0;
        while (offset < size) {
            const ULONG chunk = static_cast<ULONG>(std::min<size_t>(size - offset, 1 << 20));
            if (BCryptHashData(hash, const_cast<PUCHAR>(bytes + offset), chunk, 0) != 0) break;
            offset += chunk;
        }
        if (offset == size && BCryptFinishHash(hash, digest.data(), hashSize, 0) == 0) {
            out = HexBytes(digest.data(), hashSize);
        }
        BCryptDestroyHash(hash);
    }
    BCryptCloseAlgorithmProvider(alg, 0);
    return out;
}

inline std::string Sha256String(const std::string& value) {
    return Sha256Buffer(value.data(), value.size());
}

inline std::string Sha256File(const fs::path& path, long long* sizeOut = nullptr) {
    std::ifstream in(path, std::ios::binary);
    if (!in) return {};
    BCRYPT_ALG_HANDLE alg = nullptr;
    BCRYPT_HASH_HANDLE hash = nullptr;
    std::string out;
    if (BCryptOpenAlgorithmProvider(&alg, BCRYPT_SHA256_ALGORITHM, nullptr, 0) != 0) return out;
    DWORD objectSize = 0;
    DWORD hashSize = 0;
    DWORD resultSize = 0;
    BCryptGetProperty(alg, BCRYPT_OBJECT_LENGTH, reinterpret_cast<PUCHAR>(&objectSize),
                      sizeof(objectSize), &resultSize, 0);
    BCryptGetProperty(alg, BCRYPT_HASH_LENGTH, reinterpret_cast<PUCHAR>(&hashSize), sizeof(hashSize),
                      &resultSize, 0);
    std::vector<unsigned char> object(std::max<DWORD>(objectSize, 1));
    std::vector<unsigned char> digest(std::max<DWORD>(hashSize, 1));
    if (BCryptCreateHash(alg, &hash, object.data(), static_cast<ULONG>(object.size()), nullptr, 0,
                         0) == 0) {
        std::vector<char> buffer(64 * 1024);
        long long total = 0;
        while (in) {
            in.read(buffer.data(), static_cast<std::streamsize>(buffer.size()));
            const std::streamsize got = in.gcount();
            if (got <= 0) break;
            total += got;
            if (BCryptHashData(hash, reinterpret_cast<PUCHAR>(buffer.data()),
                               static_cast<ULONG>(got), 0) != 0) {
                total = -1;
                break;
            }
        }
        if (total >= 0 && BCryptFinishHash(hash, digest.data(), hashSize, 0) == 0) {
            out = HexBytes(digest.data(), hashSize);
            if (sizeOut) *sizeOut = total;
        }
        BCryptDestroyHash(hash);
    }
    BCryptCloseAlgorithmProvider(alg, 0);
    return out;
}

inline std::string ReadWholeFile(const fs::path& path, long long maxBytes = 8LL * 1024 * 1024) {
    std::error_code ec;
    const auto size = fs::file_size(path, ec);
    if (ec || size > static_cast<uintmax_t>(maxBytes)) return {};
    return ReadFileUtf8(path);
}

inline std::string PreviewLine(const std::string& text, size_t maxBytes = 240) {
    std::string out;
    out.reserve(std::min(text.size(), maxBytes));
    bool lastSpace = false;
    for (unsigned char ch : text) {
        if (out.size() >= maxBytes) break;
        if (ch == '\r' || ch == '\n' || ch == '\t') {
            if (lastSpace) continue;
            out.push_back(' ');
            lastSpace = true;
        } else if (ch < 0x20) {
            continue;
        } else {
            out.push_back(static_cast<char>(ch));
            lastSpace = (ch == ' ');
        }
    }
    out = TrimUtf8Bytes(std::move(out), maxBytes);
    while (!out.empty() && (out.back() == ' ' || out.back() == '\n')) out.pop_back();
    return out;
}

struct SqliteStmt {
    sqlite3_stmt* stmt = nullptr;
    SqliteStmt() = default;
    ~SqliteStmt() {
        if (stmt) sqlite3_finalize(stmt);
    }
    SqliteStmt(const SqliteStmt&) = delete;
    SqliteStmt& operator=(const SqliteStmt&) = delete;
};

inline void BindText(sqlite3_stmt* stmt, int index, const std::string& value) {
    sqlite3_bind_text(stmt, index, value.c_str(), static_cast<int>(value.size()), SQLITE_TRANSIENT);
}

inline void BindNullableText(sqlite3_stmt* stmt, int index, const std::string& value, bool hasValue) {
    if (hasValue) BindText(stmt, index, value);
    else sqlite3_bind_null(stmt, index);
}

inline void BindInt64(sqlite3_stmt* stmt, int index, long long value) {
    sqlite3_bind_int64(stmt, index, value);
}

inline void BindNullableInt(sqlite3_stmt* stmt, int index, long long value, bool hasValue) {
    if (hasValue) sqlite3_bind_int64(stmt, index, value);
    else sqlite3_bind_null(stmt, index);
}

inline json ColumnValue(sqlite3_stmt* stmt, int index) {
    switch (sqlite3_column_type(stmt, index)) {
        case SQLITE_INTEGER:
            return static_cast<long long>(sqlite3_column_int64(stmt, index));
        case SQLITE_FLOAT:
            return sqlite3_column_double(stmt, index);
        case SQLITE_TEXT: {
            const unsigned char* text = sqlite3_column_text(stmt, index);
            const int size = sqlite3_column_bytes(stmt, index);
            return SanitizeUtf8String(
                std::string(reinterpret_cast<const char*>(text), static_cast<size_t>(size)));
        }
        case SQLITE_BLOB: {
            const void* blob = sqlite3_column_blob(stmt, index);
            const int size = sqlite3_column_bytes(stmt, index);
            return std::string(static_cast<const char*>(blob), static_cast<size_t>(size));
        }
        default:
            return nullptr;
    }
}

inline json RowJson(sqlite3_stmt* stmt) {
    json obj = json::object();
    const int count = sqlite3_column_count(stmt);
    for (int i = 0; i < count; ++i) {
        const char* name = sqlite3_column_name(stmt, i);
        if (!name) continue;
        obj[CamelKey(name)] = ColumnValue(stmt, i);
    }
    return obj;
}

inline std::string RowStr(sqlite3_stmt* stmt, int index) {
    const unsigned char* text = sqlite3_column_text(stmt, index);
    if (!text) return {};
    return SanitizeUtf8String(std::string(reinterpret_cast<const char*>(text),
                                          static_cast<size_t>(sqlite3_column_bytes(stmt, index))));
}

inline long long RowInt(sqlite3_stmt* stmt, int index) {
    return static_cast<long long>(sqlite3_column_int64(stmt, index));
}

inline unsigned long long QueryRegistryVramMb() {
    HKEY root = nullptr;
    const std::wstring subKey =
        L"SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}";
    if (RegOpenKeyExW(HKEY_LOCAL_MACHINE, subKey.c_str(), 0, KEY_READ, &root) != ERROR_SUCCESS) {
        return 0;
    }
    unsigned long long best = 0;
    for (DWORD index = 0;; ++index) {
        wchar_t name[64] = {};
        DWORD nameLen = static_cast<DWORD>(std::size(name));
        const LONG res = RegEnumKeyExW(root, index, name, &nameLen, nullptr, nullptr, nullptr, nullptr);
        if (res == ERROR_NO_MORE_ITEMS) break;
        if (res != ERROR_SUCCESS) continue;
        HKEY child = nullptr;
        if (RegOpenKeyExW(root, name, 0, KEY_READ, &child) != ERROR_SUCCESS) continue;
        auto readValue = [&](const wchar_t* valueName) -> unsigned long long {
            DWORD type = 0;
            DWORD bytes = 0;
            if (RegQueryValueExW(child, valueName, nullptr, &type, nullptr, &bytes) != ERROR_SUCCESS) {
                return 0;
            }
            if (bytes == 0 || bytes > 16) return 0;
            unsigned char buffer[16] = {};
            if (RegQueryValueExW(child, valueName, nullptr, &type, buffer, &bytes) != ERROR_SUCCESS) {
                return 0;
            }
            if (type == REG_QWORD && bytes >= 8) {
                unsigned long long value = 0;
                memcpy(&value, buffer, 8);
                return value;
            }
            if (type == REG_DWORD && bytes >= 4) {
                DWORD value = 0;
                memcpy(&value, buffer, 4);
                return value;
            }
            if (type == REG_BINARY) {
                unsigned long long value = 0;
                memcpy(&value, buffer, std::min<size_t>(bytes, 8));
                return value;
            }
            return 0;
        };
        const unsigned long long qw = readValue(L"HardwareInformation.qwMemorySize");
        const unsigned long long dword = qw == 0 ? readValue(L"HardwareInformation.MemorySize") : 0;
        best = std::max(best, qw > 0 ? qw : dword);
        RegCloseKey(child);
    }
    RegCloseKey(root);
    return best / (1024ULL * 1024ULL);
}

inline ResourceProfile DetectHardwareProfile() {
    ResourceProfile profile;
    MEMORYSTATUSEX status{};
    status.dwLength = sizeof(status);
    if (GlobalMemoryStatusEx(&status)) {
        profile.totalRamMb = static_cast<unsigned long long>(status.ullTotalPhys) / (1024ULL * 1024ULL);
        profile.availRamMb = static_cast<unsigned long long>(status.ullAvailPhys) / (1024ULL * 1024ULL);
        profile.commitAvailMb =
            static_cast<unsigned long long>(status.ullAvailPageFile) / (1024ULL * 1024ULL);
    }
    SYSTEM_INFO sysInfo{};
    GetSystemInfo(&sysInfo);
    profile.logicalCpus = static_cast<unsigned int>(std::max<DWORD>(1, sysInfo.dwNumberOfProcessors));
    profile.vramMb = QueryRegistryVramMb();
    profile.tier = profile.totalRamMb > 0 && profile.totalRamMb <= 8500
                       ? "low"
                       : (profile.totalRamMb >= 26000 ? "high" : "balanced");
    profile.lowVram = (profile.vramMb > 0 && profile.vramMb <= 2560) ||
                      (profile.vramMb == 0 && profile.tier == "low");
    ApplyResourceProfileTier(profile);
    return profile;
}

inline std::mutex g_profileMutex;
inline ResourceProfile g_profile = DetectHardwareProfile();
inline std::string g_profileOverride;

inline void RefreshProfileInternal() {
    std::lock_guard<std::mutex> lock(g_profileMutex);
    ResourceProfile next = DetectHardwareProfile();
    if (g_profileOverride == "low" || g_profileOverride == "balanced" ||
        g_profileOverride == "high") {
        next.tier = g_profileOverride;
        ApplyResourceProfileTier(next);
    }
    g_profile = next;
}

inline const char* kSchemaSql = R"SQL(
CREATE TABLE IF NOT EXISTS index_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS hosts (
    host_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    pid INTEGER NOT NULL,
    pipe_name TEXT NOT NULL DEFAULT '',
    pipe_token TEXT NOT NULL DEFAULT '',
    started_at INTEGER NOT NULL,
    heartbeat_at INTEGER NOT NULL,
    lease_expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS runtime_locks (
    name TEXT PRIMARY KEY,
    owner_host_id TEXT NOT NULL,
    epoch INTEGER NOT NULL DEFAULT 1,
    expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS task_slots (
    slot INTEGER PRIMARY KEY,
    task_id TEXT NOT NULL,
    host_id TEXT NOT NULL,
    lease_expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS storage_roots (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    root_path TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS content_index (
    id TEXT PRIMARY KEY,
    sha256 TEXT NOT NULL DEFAULT '',
    root_id TEXT NOT NULL REFERENCES storage_roots(id),
    rel_path TEXT NOT NULL,
    kind TEXT NOT NULL,
    mime TEXT NOT NULL DEFAULT '',
    size_bytes INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    last_accessed_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_content_root_path ON content_index(root_id, rel_path);
CREATE INDEX IF NOT EXISTS idx_content_sha ON content_index(sha256);
CREATE TABLE IF NOT EXISTS content_links (
    content_id TEXT NOT NULL REFERENCES content_index(id),
    owner_type TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    role TEXT NOT NULL,
    expires_at INTEGER,
    archived INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (content_id, owner_type, owner_id, role)
);
CREATE INDEX IF NOT EXISTS idx_content_links_owner ON content_links(owner_type, owner_id);
CREATE INDEX IF NOT EXISTS idx_content_links_expiry ON content_links(expires_at);
CREATE TABLE IF NOT EXISTS source_assets (
    id TEXT PRIMARY KEY,
    sha256 TEXT NOT NULL DEFAULT '',
    root_id TEXT NOT NULL REFERENCES storage_roots(id),
    rel_path TEXT NOT NULL,
    kind TEXT NOT NULL,
    mime TEXT NOT NULL DEFAULT '',
    size_bytes INTEGER NOT NULL DEFAULT 0,
    width INTEGER,
    height INTEGER,
    duration_ms INTEGER,
    owner_type TEXT NOT NULL DEFAULT '',
    owner_id TEXT NOT NULL DEFAULT '',
    author_alias TEXT NOT NULL DEFAULT '',
    author_model TEXT NOT NULL DEFAULT '',
    tags_summary TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    archived_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_source_assets_owner ON source_assets(owner_type, owner_id);
CREATE INDEX IF NOT EXISTS idx_source_assets_expiry ON source_assets(expires_at);
CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY,
    repo_path TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    summary TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_activity_at INTEGER NOT NULL,
    expires_at INTEGER,
    archived_at INTEGER
);
CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id),
    parent_task_id TEXT NOT NULL DEFAULT '',
    root_task_id TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT 'subagent',
    alias TEXT NOT NULL DEFAULT '',
    extension_id TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    repo_path TEXT NOT NULL DEFAULT '',
    worktree_path TEXT NOT NULL DEFAULT '',
    branch TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'queued',
    stop_reason TEXT NOT NULL DEFAULT '',
    error TEXT NOT NULL DEFAULT '',
    prompt_ref TEXT,
    output_ref TEXT,
    thought_ref TEXT,
    summary TEXT NOT NULL DEFAULT '',
    prompt_preview TEXT NOT NULL DEFAULT '',
    payload_state TEXT NOT NULL DEFAULT 'full',
    autonomy TEXT NOT NULL DEFAULT 'collaborate',
    auto_approve INTEGER NOT NULL DEFAULT 0,
    owner_host_id TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    payload_expires_at INTEGER,
    expires_at INTEGER,
    retention_override_ms INTEGER,
    archived_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_tasks_thread ON tasks(thread_id, created_at);
CREATE INDEX IF NOT EXISTS idx_tasks_expiry ON tasks(expires_at);
CREATE INDEX IF NOT EXISTS idx_tasks_payload_expiry ON tasks(payload_expires_at);
CREATE TABLE IF NOT EXISTS nodes (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id),
    task_id TEXT NOT NULL DEFAULT '',
    parent_node_id TEXT NOT NULL DEFAULT '',
    seq INTEGER NOT NULL,
    depth INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'completed',
    title TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL DEFAULT '',
    actor_type TEXT NOT NULL DEFAULT 'agent',
    role TEXT NOT NULL DEFAULT '',
    alias TEXT NOT NULL DEFAULT '',
    extension_id TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    content_ref TEXT,
    input_ref TEXT,
    output_ref TEXT,
    diff_ref TEXT,
    checkpoint_id TEXT,
    context_snapshot_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    expires_at INTEGER,
    archived_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_nodes_thread ON nodes(thread_id, seq);
CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(parent_node_id);
CREATE INDEX IF NOT EXISTS idx_nodes_task ON nodes(task_id);
CREATE INDEX IF NOT EXISTS idx_nodes_expiry ON nodes(expires_at);
CREATE TABLE IF NOT EXISTS node_relations (
    src_node_id TEXT NOT NULL REFERENCES nodes(id),
    dst_node_id TEXT NOT NULL,
    relation TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (src_node_id, dst_node_id, relation)
);
CREATE TABLE IF NOT EXISTS checkpoints (
    id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL DEFAULT '',
    thread_id TEXT NOT NULL DEFAULT '',
    task_id TEXT NOT NULL DEFAULT '',
    git_head_oid TEXT NOT NULL DEFAULT '',
    git_branch TEXT NOT NULL DEFAULT '',
    worktree_path TEXT NOT NULL DEFAULT '',
    snapshot_ref TEXT,
    dirty_patch_ref TEXT,
    staged_patch_ref TEXT,
    context_snapshot_id TEXT,
    restore_available INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    archived_at INTEGER
);
CREATE TABLE IF NOT EXISTS context_snapshots (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    node_id TEXT NOT NULL DEFAULT '',
    pinned_ref TEXT,
    digest_ref TEXT,
    covered_ids TEXT NOT NULL DEFAULT '[]',
    turns INTEGER NOT NULL DEFAULT 0,
    token_estimate INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    archived_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_context_thread ON context_snapshots(thread_id);
CREATE TABLE IF NOT EXISTS compaction_records (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    from_node_id TEXT NOT NULL DEFAULT '',
    to_node_id TEXT NOT NULL DEFAULT '',
    folded_node_ids TEXT NOT NULL DEFAULT '[]',
    digest_ref TEXT,
    tokens_before INTEGER NOT NULL DEFAULT 0,
    tokens_after INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    expires_at INTEGER,
    archived_at INTEGER
);
CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    thread_id TEXT NOT NULL DEFAULT '',
    task_id TEXT NOT NULL DEFAULT '',
    node_id TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT '',
    verdict TEXT NOT NULL DEFAULT '',
    author_type TEXT NOT NULL DEFAULT '',
    author_alias TEXT NOT NULL DEFAULT '',
    author_extension_id TEXT NOT NULL DEFAULT '',
    author_model TEXT NOT NULL DEFAULT '',
    source_task_id TEXT NOT NULL DEFAULT '',
    payload_state TEXT NOT NULL DEFAULT 'full',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    expires_at INTEGER,
    archived_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_artifacts_owner ON artifacts(thread_id, task_id);
CREATE INDEX IF NOT EXISTS idx_artifacts_kind ON artifacts(kind);
CREATE INDEX IF NOT EXISTS idx_artifacts_expiry ON artifacts(expires_at);
CREATE TABLE IF NOT EXISTS tags (
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    namespace TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (entity_type, entity_id, namespace, value)
);
CREATE INDEX IF NOT EXISTS idx_tags_lookup ON tags(namespace, value);
CREATE TABLE IF NOT EXISTS entity_relations (
    src_type TEXT NOT NULL,
    src_id TEXT NOT NULL,
    relation TEXT NOT NULL,
    dst_type TEXT NOT NULL,
    dst_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (src_type, src_id, relation, dst_type, dst_id)
);
CREATE TABLE IF NOT EXISTS usage_records (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL DEFAULT '',
    thread_id TEXT NOT NULL DEFAULT '',
    alias TEXT NOT NULL DEFAULT '',
    extension_id TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    repo_path TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT '',
    duration_ms INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    context_size INTEGER NOT NULL DEFAULT 0,
    cost_amount REAL NOT NULL DEFAULT 0,
    currency TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    expires_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_usage_task ON usage_records(task_id);
CREATE TABLE IF NOT EXISTS usage_daily (
    day TEXT NOT NULL,
    alias TEXT NOT NULL DEFAULT '',
    extension_id TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    repo_path TEXT NOT NULL DEFAULT '',
    tasks INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    cost_amount REAL NOT NULL DEFAULT 0,
    currency TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (day, alias, extension_id, model, repo_path)
);
CREATE TABLE IF NOT EXISTS grep_docs (
    rid INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    source_type TEXT NOT NULL,
    source_id TEXT NOT NULL DEFAULT '',
    root_id TEXT NOT NULL DEFAULT 'data',
    rel_path TEXT NOT NULL,
    sha256 TEXT NOT NULL DEFAULT '',
    bytes INTEGER NOT NULL DEFAULT 0,
    line_count INTEGER NOT NULL DEFAULT 0,
    mime TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_grep_docs_expiry ON grep_docs(expires_at);
CREATE INDEX IF NOT EXISTS idx_grep_docs_source ON grep_docs(source_type, source_id);
CREATE VIRTUAL TABLE IF NOT EXISTS grep_fts USING fts5(
    content,
    content='',
    contentless_delete=1,
    tokenize='unicode61'
);
CREATE TABLE IF NOT EXISTS task_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    owner_host_id TEXT NOT NULL DEFAULT '',
    event TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT '{}',
    payload_ref TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_task_events_task ON task_events(task_id, seq);
CREATE INDEX IF NOT EXISTS idx_task_events_expiry ON task_events(expires_at);
CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at INTEGER NOT NULL,
    note TEXT NOT NULL DEFAULT ''
);
)SQL";

}  // namespace agent_index_detail

using namespace agent_index_detail;

struct AgentIndex::Impl {
    sqlite3* db = nullptr;
    mutable std::recursive_mutex mtx;
    bool ready = false;
    std::string dataDir;
    std::string hostId;
    std::string hostKind = "core";
    std::string pipeName;
    std::string pipeToken;
    std::thread maintenanceThread;
    std::mutex waitMutex;
    std::condition_variable waitCv;
    bool stop = false;

    // ------------------------------------------------------------------ basics
    bool Exec(const std::string& sql) {
        if (!db) return false;
        char* err = nullptr;
        const int rc = sqlite3_exec(db, sql.c_str(), nullptr, nullptr, &err);
        if (rc != SQLITE_OK) {
            const std::string message = err ? err : sqlite3_errmsg(db);
            if (err) sqlite3_free(err);
            Log("agent_index sql error: " + message);
            return false;
        }
        return true;
    }

    bool Prepare(const std::string& sql, SqliteStmt& out) {
        if (!db) return false;
        if (sqlite3_prepare_v2(db, sql.c_str(), -1, &out.stmt, nullptr) != SQLITE_OK) {
            Log("agent_index prepare error: " + std::string(sqlite3_errmsg(db)) + " SQL=" + sql);
            out.stmt = nullptr;
            return false;
        }
        return true;
    }

    std::string GetSetting(const std::string& key, const std::string& fallback = {}) {
        SqliteStmt st;
        if (!Prepare("SELECT value FROM index_settings WHERE key=?", st)) return fallback;
        BindText(st.stmt, 1, key);
        if (sqlite3_step(st.stmt) == SQLITE_ROW) return RowStr(st.stmt, 0);
        return fallback;
    }

    void SetSetting(const std::string& key, const std::string& value) {
        SqliteStmt st;
        if (!Prepare("INSERT INTO index_settings(key,value) VALUES(?,?) "
                     "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                     st))
            return;
        BindText(st.stmt, 1, key);
        BindText(st.stmt, 2, value);
        sqlite3_step(st.stmt);
    }

    long long GetSettingInt(const std::string& key, long long fallback) {
        const std::string raw = GetSetting(key);
        if (raw.empty()) return fallback;
        try {
            return std::stoll(raw);
        } catch (...) {
            return fallback;
        }
    }

    RetentionPolicy LoadRetention() {
        RetentionPolicy policy;
        policy.subagentPayloadMs =
            std::max(100LL, GetSettingInt("subagentPayloadMs", policy.subagentPayloadMs));
        policy.mainPayloadMs = std::max(100LL, GetSettingInt("mainPayloadMs", policy.mainPayloadMs));
        policy.skeletonMs = std::max(100LL, GetSettingInt("skeletonMs", policy.skeletonMs));
        policy.graceMs = std::max(0LL, GetSettingInt("graceMs", policy.graceMs));
        policy.grepMaxDocBytes =
            std::clamp(GetSettingInt("grepMaxDocBytes", policy.grepMaxDocBytes), 1024LL,
                       64LL * 1024 * 1024);
        policy.grepQuotaBytes =
            std::clamp(GetSettingInt("grepQuotaBytes", policy.grepQuotaBytes), 4096LL,
                       1024LL * 1024 * 1024);
        policy.maxConcurrentAgents =
            static_cast<int>(std::clamp(GetSettingInt("maxConcurrentAgents", 0), 0LL, 16LL));
        policy.admissionMinFreeMb =
            static_cast<int>(std::clamp(GetSettingInt("admissionMinFreeMb", 0), 0LL, 65536LL));
        policy.taskMemoryLimitMb =
            static_cast<int>(std::clamp(GetSettingInt("taskMemoryLimitMb", 0), 0LL, 262144LL));
        policy.maxTranscriptBytes =
            static_cast<int>(std::clamp(GetSettingInt("maxTranscriptBytes", 0), 0LL,
                                         1024LL * 1024LL * 1024LL));
        policy.openCodeOutputTokenMax =
            static_cast<int>(std::clamp(GetSettingInt("openCodeOutputTokenMax", 0), 0LL,
                                         2000000LL));
        policy.subagentContextTokens =
            static_cast<int>(std::clamp(GetSettingInt("subagentContextTokens", 0), 0LL,
                                         2000000LL));
        policy.profileOverride = GetSetting("profileOverride");
        return policy;
    }

    json RetentionJson(const RetentionPolicy& policy) const {
        const ResourceProfile& profile = GetResourceProfile();
        const int effectiveConcurrency =
            policy.maxConcurrentAgents > 0 ? policy.maxConcurrentAgents : profile.maxConcurrentAgents;
        const int effectiveMinFree =
            policy.admissionMinFreeMb > 0 ? policy.admissionMinFreeMb : profile.minFreeRamMb;
        const int effectiveTaskLimit =
            policy.taskMemoryLimitMb > 0 ? policy.taskMemoryLimitMb : profile.taskMemoryLimitMb;
        const int effectiveTranscriptLimit =
            policy.maxTranscriptBytes > 0 ? policy.maxTranscriptBytes : profile.maxTranscriptBytes;
        const int effectiveOpenCodeOutputTokenMax =
            policy.openCodeOutputTokenMax > 0 ? policy.openCodeOutputTokenMax : 131072;
        const int effectiveSubagentContextTokens =
            policy.subagentContextTokens > 0 ? policy.subagentContextTokens : 256000;
        return json{
            {"subagentPayloadMs", policy.subagentPayloadMs},
            {"mainPayloadMs", policy.mainPayloadMs},
            {"skeletonMs", policy.skeletonMs},
            {"graceMs", policy.graceMs},
            {"grepTtlMs", kGrepTtlMs},
            {"grepMaxDocBytes", policy.grepMaxDocBytes},
            {"grepQuotaBytes", policy.grepQuotaBytes},
            {"maxConcurrentAgents", policy.maxConcurrentAgents},
            {"effectiveMaxConcurrentAgents", effectiveConcurrency},
            {"admissionMinFreeMb", policy.admissionMinFreeMb},
            {"effectiveAdmissionMinFreeMb", effectiveMinFree},
            {"taskMemoryLimitMb", policy.taskMemoryLimitMb},
            {"effectiveTaskMemoryLimitMb", effectiveTaskLimit},
            {"maxTranscriptBytes", policy.maxTranscriptBytes},
            {"effectiveMaxTranscriptBytes", effectiveTranscriptLimit},
            {"openCodeOutputTokenMax", policy.openCodeOutputTokenMax},
            {"effectiveOpenCodeOutputTokenMax", effectiveOpenCodeOutputTokenMax},
            {"subagentContextTokens", policy.subagentContextTokens},
            {"effectiveSubagentContextTokens", effectiveSubagentContextTokens},
            {"profileOverride", policy.profileOverride},
        };
    }

    long long PayloadTtlForRole(const RetentionPolicy& policy, const std::string& role) const {
        return role == "subagent" ? policy.subagentPayloadMs : policy.mainPayloadMs;
    }

    // Called when a task reaches a terminal state. If the thread has no other
    // active tasks, anchor every terminal task's payload expiry to now + its
    // role TTL so Fusion workers stay readable for the whole Fusion run plus
    // the configured TTL instead of expiring per-worker mid-run.
    void RefreshThreadPayloadExpiryLocked(const std::string& threadId, long long now,
                                           const RetentionPolicy& policy) {
        if (threadId.empty()) return;
        {
            SqliteStmt active;
            if (Prepare("SELECT COUNT(*) FROM tasks WHERE thread_id=? AND status IN "
                         "('queued','starting','running','waiting_permission')",
                         active)) {
                BindText(active.stmt, 1, threadId);
                if (sqlite3_step(active.stmt) == SQLITE_ROW && RowInt(active.stmt, 0) > 0) {
                    return;
                }
            }
        }
        auto updateForRole = [&](const char* roleClause, long long deadline) {
            SqliteStmt upd;
            if (Prepare(std::string("UPDATE tasks SET payload_expires_at=? WHERE thread_id=? "
                                     "AND archived_at IS NULL AND payload_state='full' AND ") +
                             roleClause,
                         upd)) {
                BindInt64(upd.stmt, 1, deadline);
                BindText(upd.stmt, 2, threadId);
                sqlite3_step(upd.stmt);
            }
            SqliteStmt linkUpd;
            if (Prepare(std::string("UPDATE content_links SET expires_at=? WHERE archived=0 AND "
                                     "owner_type='task' AND owner_id IN (SELECT id FROM tasks WHERE "
                                     "thread_id=? AND ") +
                             roleClause + ")",
                         linkUpd)) {
                BindInt64(linkUpd.stmt, 1, deadline);
                BindText(linkUpd.stmt, 2, threadId);
                sqlite3_step(linkUpd.stmt);
            }
            SqliteStmt nodeLinkUpd;
            if (Prepare(std::string("UPDATE content_links SET expires_at=? WHERE archived=0 AND "
                                     "owner_type='node' AND owner_id IN (SELECT id FROM nodes WHERE "
                                     "thread_id=? AND ") +
                             roleClause + ")",
                         nodeLinkUpd)) {
                BindInt64(nodeLinkUpd.stmt, 1, deadline);
                BindText(nodeLinkUpd.stmt, 2, threadId);
                sqlite3_step(nodeLinkUpd.stmt);
            }
        };
        updateForRole("role='subagent'", now + policy.subagentPayloadMs);
        updateForRole("role<>'subagent'", now + policy.mainPayloadMs);
    }

    std::string RelDataPath(const fs::path& path) const {
        std::error_code ec;
        fs::path root = PathFromUtf8(dataDir);
        fs::path relative = fs::relative(path, root, ec);
        if (ec) return PathToUtf8(path);
        return PathToUtf8(relative);
    }

    fs::path DataPath(const std::string& relPath) const {
        return PathFromUtf8(dataDir) / PathFromUtf8(relPath);
    }

    void EnsureRoots() {
        SqliteStmt st;
        if (!Prepare("INSERT OR IGNORE INTO storage_roots(id,kind,label,root_path,created_at) "
                     "VALUES('data','data','数据目录',?,?)",
                     st))
            return;
        BindText(st.stmt, 1, dataDir);
        BindInt64(st.stmt, 2, NowMs());
        sqlite3_step(st.stmt);
    }

    // Register an existing file under dataDir into content_index (dedup by root_path).
    std::string RegisterContentLocked(const std::string& relPath, const std::string& kind,
                                      const std::string& mime) {
        const fs::path full = DataPath(relPath);
        std::error_code ec;
        const auto size = fs::exists(full, ec) ? fs::file_size(full, ec) : 0;
        if (ec) return {};
        long long hashedSize = 0;
        const std::string sha = Sha256File(full, &hashedSize);
        const long long now = NowMs();
        std::string existingId;
        {
            SqliteStmt sel;
            if (Prepare("SELECT id FROM content_index WHERE root_id='data' AND rel_path=?", sel)) {
                BindText(sel.stmt, 1, relPath);
                if (sqlite3_step(sel.stmt) == SQLITE_ROW) existingId = RowStr(sel.stmt, 0);
            }
        }
        if (!existingId.empty()) {
            SqliteStmt upd;
            if (Prepare("UPDATE content_index SET sha256=?, kind=?, mime=?, size_bytes=?, "
                        "last_accessed_at=? WHERE id=?",
                        upd)) {
                BindText(upd.stmt, 1, sha);
                BindText(upd.stmt, 2, kind);
                BindText(upd.stmt, 3, mime);
                BindInt64(upd.stmt, 4, hashedSize >= 0 ? hashedSize : static_cast<long long>(size));
                BindInt64(upd.stmt, 5, now);
                BindText(upd.stmt, 6, existingId);
                sqlite3_step(upd.stmt);
            }
            return existingId;
        }
        const std::string id = "c_" + RandomId();
        SqliteStmt ins;
        if (!Prepare("INSERT INTO content_index(id,sha256,root_id,rel_path,kind,mime,size_bytes,"
                     "created_at,last_accessed_at) VALUES(?,?,'data',?,?,?,?,?,?)",
                     ins))
            return {};
        BindText(ins.stmt, 1, id);
        BindText(ins.stmt, 2, sha);
        BindText(ins.stmt, 3, relPath);
        BindText(ins.stmt, 4, kind);
        BindText(ins.stmt, 5, mime);
        BindInt64(ins.stmt, 6, hashedSize >= 0 ? hashedSize : static_cast<long long>(size));
        BindInt64(ins.stmt, 7, now);
        BindInt64(ins.stmt, 8, now);
        if (sqlite3_step(ins.stmt) != SQLITE_DONE) return {};
        return id;
    }

    std::string RegisterTextContentLocked(const std::string& relPath, const std::string& content,
                                          const std::string& kind, const std::string& mime) {
        const fs::path full = DataPath(relPath);
        if (!WriteFileAtomic(full, content)) return {};
        return RegisterContentLocked(relPath, kind, mime);
    }

    void LinkContentLocked(const std::string& contentId, const std::string& ownerType,
                           const std::string& ownerId, const std::string& role,
                           bool hasExpiry, long long expiresAt, bool archived) {
        if (contentId.empty()) return;
        SqliteStmt st;
        if (!Prepare("INSERT INTO content_links(content_id,owner_type,owner_id,role,expires_at,archived) "
                     "VALUES(?,?,?,?,?,?) ON CONFLICT(content_id,owner_type,owner_id,role) DO UPDATE "
                     "SET expires_at=excluded.expires_at, archived=excluded.archived",
                     st))
            return;
        BindText(st.stmt, 1, contentId);
        BindText(st.stmt, 2, ownerType);
        BindText(st.stmt, 3, ownerId);
        BindText(st.stmt, 4, role);
        BindNullableInt(st.stmt, 5, expiresAt, hasExpiry);
        sqlite3_bind_int(st.stmt, 6, archived ? 1 : 0);
        sqlite3_step(st.stmt);
    }

    std::string ReadContentFileByRefLocked(const std::string& contentId) {
        if (contentId.empty()) return {};
        SqliteStmt st;
        if (!Prepare("SELECT r.root_path, c.rel_path FROM content_index c "
                     "JOIN storage_roots r ON r.id=c.root_id WHERE c.id=?",
                     st))
            return {};
        BindText(st.stmt, 1, contentId);
        if (sqlite3_step(st.stmt) != SQLITE_ROW) return {};
        fs::path root = PathFromUtf8(RowStr(st.stmt, 0));
        const std::string rel = RowStr(st.stmt, 1);
        return ReadWholeFile(root / PathFromUtf8(rel));
    }

    std::string ContentSliceByRefLocked(const std::string& contentId, bool tail, size_t maxBytes,
                                        long long* totalSizeOut = nullptr) {
        if (totalSizeOut) *totalSizeOut = 0;
        if (contentId.empty()) return {};
        SqliteStmt st;
        if (!Prepare("SELECT r.root_path, c.rel_path FROM content_index c "
                     "JOIN storage_roots r ON r.id=c.root_id WHERE c.id=?",
                     st))
            return {};
        BindText(st.stmt, 1, contentId);
        if (sqlite3_step(st.stmt) != SQLITE_ROW) return {};
        const fs::path path = PathFromUtf8(RowStr(st.stmt, 0)) / PathFromUtf8(RowStr(st.stmt, 1));
        std::error_code ec;
        const auto size = fs::exists(path, ec) ? static_cast<long long>(fs::file_size(path, ec)) : 0;
        if (ec || size <= 0) return {};
        if (totalSizeOut) *totalSizeOut = size;
        const long long want = static_cast<long long>(maxBytes);
        const long long start = tail ? std::max<long long>(0, size - want) : 0;
        const long long count = std::min<long long>(want, size - start);
        if (count <= 0) return {};
        std::ifstream in(path, std::ios::binary);
        if (!in) return {};
        in.seekg(static_cast<std::streamoff>(start));
        std::string out(static_cast<size_t>(count), '\0');
        in.read(out.data(), static_cast<std::streamsize>(count));
        out.resize(static_cast<size_t>(std::max<std::streamsize>(0, in.gcount())));
        if (tail && start > 0) {
            // Drop a possibly partial UTF-8 sequence at the cut boundary.
            size_t skip = 0;
            while (skip < out.size() && skip < 3 &&
                   (static_cast<unsigned char>(out[skip]) & 0xC0) == 0x80) {
                ++skip;
            }
            if (skip > 0) out.erase(0, skip);
        }
        return out;
    }

    json BuildTaskUiRowLocked(sqlite3_stmt* st) {
        const std::string id = RowStr(st, 0);
        const std::string threadId = RowStr(st, 1);
        const std::string parentId = RowStr(st, 2);
        const std::string role = RowStr(st, 3);
        const std::string alias = RowStr(st, 4);
        const std::string extensionId = RowStr(st, 5);
        const std::string model = RowStr(st, 6);
        const std::string repoPath = RowStr(st, 7);
        const std::string status = RowStr(st, 8);
        const std::string stopReason = RowStr(st, 9);
        const std::string error = RowStr(st, 10);
        const std::string summary = RowStr(st, 11);
        std::string payloadState = RowStr(st, 12);
        if (payloadState.empty()) payloadState = "full";
        const std::string autonomy = RowStr(st, 13);
        const bool autoApprove = sqlite3_column_type(st, 14) != SQLITE_NULL && RowInt(st, 14) != 0;
        const long long createdAtMs = RowInt(st, 15);
        const long long finishedAtMs =
            sqlite3_column_type(st, 16) != SQLITE_NULL ? RowInt(st, 16) : 0;
        const long long durationMs = RowInt(st, 17);
        const std::string promptRef = RowStr(st, 18);
        const std::string outputRef = RowStr(st, 19);
        const std::string thoughtRef = RowStr(st, 20);
        const bool archived = sqlite3_column_type(st, 21) != SQLITE_NULL;
        const long long archivedAt = archived ? RowInt(st, 21) : 0;
        const bool hasExpiry = sqlite3_column_type(st, 22) != SQLITE_NULL;
        const long long expiresAt = hasExpiry ? RowInt(st, 22) : 0;
        const bool hasPayloadExpiry = sqlite3_column_type(st, 23) != SQLITE_NULL;
        const long long payloadExpiresAt = hasPayloadExpiry ? RowInt(st, 23) : 0;
        const long long totalTokens =
            sqlite3_column_type(st, 24) != SQLITE_NULL ? RowInt(st, 24) : 0;
        const long long contextSize =
            sqlite3_column_type(st, 25) != SQLITE_NULL ? RowInt(st, 25) : 0;
        const double costAmount =
            sqlite3_column_type(st, 26) != SQLITE_NULL ? sqlite3_column_double(st, 26) : 0.0;
        const std::string currency = RowStr(st, 27);
        const std::string ownerHostId = RowStr(st, 28);
        const std::string ownerHostKindRaw = RowStr(st, 29);
        const bool hasOwnerLease = sqlite3_column_type(st, 30) != SQLITE_NULL;
        const long long ownerLease = hasOwnerLease ? RowInt(st, 30) : 0;
        const bool ownerHasPipe = !RowStr(st, 31).empty();
        const bool selfOwned = !ownerHostId.empty() && ownerHostId == hostId;
        const bool ownerOnline =
            selfOwned || (!ownerHostId.empty() && ownerHasPipe && ownerLease >= NowMs());
        const bool crossHost = !ownerHostId.empty() && !selfOwned;
        const bool controlAvailable = selfOwned || (!ownerHostId.empty() && ownerOnline);

        std::string prompt;
        if (!promptRef.empty()) prompt = ContentSliceByRefLocked(promptRef, false, 8192);
        if (prompt.empty()) prompt = TrimUtf8Bytes(summary, 8192);
        std::string outputText;
        std::string thoughtText;
        long long outputSize = 0;
        long long thoughtSize = 0;
        if (payloadState == "full") {
            if (!outputRef.empty()) {
                outputText = ContentSliceByRefLocked(outputRef, true, 64 * 1024, &outputSize);
            }
            if (!thoughtRef.empty()) {
                thoughtText = ContentSliceByRefLocked(thoughtRef, true, 16 * 1024, &thoughtSize);
            }
        }
        const bool transcriptAvailable = payloadState == "full" && !outputRef.empty() &&
                                         (outputSize > 0 || !outputText.empty());
        const std::string updatedIso = IsoLocalFromMs(finishedAtMs > 0 ? finishedAtMs : createdAtMs);
        return json{
            {"id", id},
            {"alias", alias},
            {"extensionId", extensionId},
            {"extensionName", alias},
            {"repoPath", repoPath},
            {"filePath", ""},
            {"prompt", prompt},
            {"parentId", parentId},
            {"threadId", threadId},
            {"role", role},
            {"configValues", model.empty() ? json::object() : json{{"model", model}}},
            {"status", status},
            {"createdAt", IsoLocalFromMs(createdAtMs)},
            {"updatedAt", updatedIso},
            {"durationMs", durationMs},
            {"generationMs", 0},
            {"outputText", outputText},
            {"thoughtText", thoughtText},
            {"stopReason", stopReason},
            {"error", error},
            {"steps", json::array()},
            {"attachments", json::array()},
            {"pendingPermission", nullptr},
            {"autoApprove", autoApprove},
            {"acpSessionId", ""},
            {"autonomy", autonomy.empty() ? "collaborate" : autonomy},
            {"autoContinues", 0},
            {"maxAutoContinues", 0},
            {"usage", json{{"used", totalTokens},
                           {"size", contextSize},
                           {"cost", json{{"amount", costAmount}, {"currency", currency}}}}},
            {"summary", summary},
            {"payloadState", payloadState},
            {"ownerHostId", ownerHostId},
            {"ownerHostKind", ownerHostId.empty() ? std::string() : (selfOwned ? hostKind : ownerHostKindRaw)},
            {"ownerHostOnline", ownerOnline},
            {"selfOwned", selfOwned},
            {"crossHost", crossHost},
            {"controlAvailable", controlAvailable},
            {"archivedAt", archivedAt > 0 ? json(archivedAt) : json(nullptr)},
            {"expiresAt", expiresAt > 0 ? json(expiresAt) : json(nullptr)},
            {"payloadExpiresAt", payloadExpiresAt > 0 ? json(payloadExpiresAt) : json(nullptr)},
            {"transcriptAvailable", transcriptAvailable},
            {"outputTruncated", outputSize > static_cast<long long>(outputText.size())},
            {"thoughtTruncated", thoughtSize > static_cast<long long>(thoughtText.size())},
            {"indexed", true},
        };
    }

    const char* kTaskUiSelect =
        "SELECT t.id,t.thread_id,t.parent_task_id,t.role,t.alias,t.extension_id,t.model,"
        "t.repo_path,t.status,t.stop_reason,t.error,t.summary,t.payload_state,t.autonomy,"
        "t.auto_approve,t.created_at,t.finished_at,t.duration_ms,t.prompt_ref,t.output_ref,"
        "t.thought_ref,t.archived_at,t.expires_at,t.payload_expires_at,"
        "u.total_tokens,u.context_size,u.cost_amount,u.currency,"
        "t.owner_host_id,h.kind AS owner_host_kind,h.lease_expires_at AS owner_host_lease,"
        "h.pipe_name AS owner_host_pipe "
        "FROM tasks t LEFT JOIN usage_records u ON u.id=t.id "
        "LEFT JOIN hosts h ON h.host_id=t.owner_host_id ";

    json TasksForUiLocked(const json& params) {
        const std::string repoPath = Trim(JStr(params, "repoPath"));
        const std::string threadId = Trim(JStr(params, "threadId"));
        const std::string status = Trim(JStr(params, "status"));
        const std::string query = Trim(JStr(params, "query"));
        const bool includeArchived = JBool(params, "includeArchived", true);
        const int limit = static_cast<int>(std::clamp<long long>(JInt(params, "limit", 60), 1, 500));
        const int offset = static_cast<int>(std::clamp<long long>(JInt(params, "offset", 0), 0, 1000000));
        std::string where = "WHERE 1=1";
        std::vector<std::string> bindings;
        auto addTextBind = [&](const std::string& value) { bindings.push_back(value); };
        if (!repoPath.empty()) {
            where += " AND t.repo_path=?";
            addTextBind(repoPath);
        }
        if (!threadId.empty()) {
            where += " AND t.thread_id=?";
            addTextBind(threadId);
        }
        if (status == "running") {
            where += " AND t.status IN ('queued','starting','running','waiting_permission')";
        } else if (status == "failed") {
            where += " AND t.status IN ('failed','cancelled')";
        } else if (!status.empty()) {
            where += " AND t.status=?";
            addTextBind(status);
        }
        if (!includeArchived) where += " AND t.archived_at IS NULL";
        if (!query.empty()) {
            const std::string like = "%" + query + "%";
            where += " AND (t.id LIKE ? OR t.alias LIKE ? OR t.repo_path LIKE ? OR t.summary LIKE ? "
                     "OR t.error LIKE ? OR t.model LIKE ? OR t.prompt_preview LIKE ?)";
            for (int i = 0; i < 7; ++i) addTextBind(like);
        }
        long long total = 0;
        {
            SqliteStmt cnt;
            if (!Prepare("SELECT COUNT(*) FROM tasks t " + where, cnt)) {
                throw std::runtime_error("failed to count indexed tasks");
            }
            int idx = 1;
            for (const auto& binding : bindings) BindText(cnt.stmt, idx++, binding);
            if (sqlite3_step(cnt.stmt) == SQLITE_ROW) total = RowInt(cnt.stmt, 0);
        }
        std::string sql = kTaskUiSelect;
        sql += where;
        sql += " ORDER BY COALESCE(t.finished_at,t.created_at) DESC, t.id DESC LIMIT ? OFFSET ?";
        SqliteStmt st;
        if (!Prepare(sql, st)) throw std::runtime_error("failed to query indexed tasks");
        int idx = 1;
        for (const auto& binding : bindings) BindText(st.stmt, idx++, binding);
        sqlite3_bind_int(st.stmt, idx++, limit);
        sqlite3_bind_int(st.stmt, idx, offset);
        json tasks = json::array();
        while (sqlite3_step(st.stmt) == SQLITE_ROW) tasks.push_back(BuildTaskUiRowLocked(st.stmt));
        return json{{"tasks", tasks},
                    {"total", total},
                    {"shown", tasks.size()},
                    {"offset", offset},
                    {"limit", limit},
                    {"hasMore", static_cast<long long>(offset) + static_cast<long long>(tasks.size()) < total}};
    }

    json GetTaskForUiLocked(const std::string& taskId) {
        if (taskId.empty()) return nullptr;
        std::string sql = kTaskUiSelect;
        sql += "WHERE t.id=? LIMIT 1";
        SqliteStmt st;
        if (!Prepare(sql, st)) return nullptr;
        BindText(st.stmt, 1, taskId);
        if (sqlite3_step(st.stmt) != SQLITE_ROW) return nullptr;
        return BuildTaskUiRowLocked(st.stmt);
    }

    void RecomputeResourceProfileLocked() {
        g_profileOverride = GetSetting("profileOverride");
        RefreshResourceProfile();
    }

    // ------------------------------------------------------------------ host / maintenance
    void RegisterHostLocked() {
        const long long now = NowMs();
        SqliteStmt st;
        if (!Prepare("INSERT INTO hosts(host_id,kind,pid,pipe_name,pipe_token,started_at,heartbeat_at,"
                     "lease_expires_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(host_id) DO UPDATE SET "
                     "kind=excluded.kind, pid=excluded.pid, pipe_name=excluded.pipe_name, "
                     "pipe_token=excluded.pipe_token, heartbeat_at=excluded.heartbeat_at, "
                     "lease_expires_at=excluded.lease_expires_at",
                     st))
            return;
        BindText(st.stmt, 1, hostId);
        BindText(st.stmt, 2, hostKind);
        BindInt64(st.stmt, 3, static_cast<long long>(GetCurrentProcessId()));
        BindText(st.stmt, 4, pipeName);
        BindText(st.stmt, 5, pipeToken);
        BindInt64(st.stmt, 6, now);
        BindInt64(st.stmt, 7, now);
        BindInt64(st.stmt, 8, now + kHostLeaseMs);
        sqlite3_step(st.stmt);
    }

    void HeartbeatLocked() {
        const long long now = NowMs();
        RegisterHostLocked();
        SqliteStmt st;
        if (Prepare("UPDATE task_slots SET lease_expires_at=? WHERE host_id=?", st)) {
            BindInt64(st.stmt, 1, now + kSlotLeaseMs);
            BindText(st.stmt, 2, hostId);
            sqlite3_step(st.stmt);
        }
        SqliteStmt delHost;
        if (Prepare("DELETE FROM hosts WHERE lease_expires_at < ? AND host_id<>?", delHost)) {
            BindInt64(delHost.stmt, 1, now);
            BindText(delHost.stmt, 2, hostId);
            sqlite3_step(delHost.stmt);
        }
        SqliteStmt delSlot;
        if (Prepare("DELETE FROM task_slots WHERE lease_expires_at < ?", delSlot)) {
            BindInt64(delSlot.stmt, 1, now);
            sqlite3_step(delSlot.stmt);
        }
    }

    bool TryAcquireSweeperLeaseLocked(long long now) {
        SqliteStmt st;
        if (!Prepare("INSERT INTO runtime_locks(name,owner_host_id,epoch,expires_at) "
                     "VALUES('sweeper',?,1,?) ON CONFLICT(name) DO UPDATE SET "
                     "owner_host_id=excluded.owner_host_id, epoch=runtime_locks.epoch+1, "
                     "expires_at=excluded.expires_at WHERE runtime_locks.owner_host_id=excluded.owner_host_id "
                     "OR runtime_locks.expires_at <= ?",
                     st))
            return false;
        BindText(st.stmt, 1, hostId);
        BindInt64(st.stmt, 2, now + 30000);
        BindInt64(st.stmt, 3, now);
        if (sqlite3_step(st.stmt) != SQLITE_DONE) return false;
        return sqlite3_changes(db) > 0;
    }

    void MaintenanceTickLocked() {
        if (!ready) return;
        const long long now = NowMs();
        HeartbeatLocked();
        if (TryAcquireSweeperLeaseLocked(now)) {
            SweepLocked(now, true, false);
        }
    }

    void MaintenanceLoop() {
        while (true) {
            {
                std::unique_lock<std::mutex> lock(waitMutex);
                if (waitCv.wait_for(lock, std::chrono::seconds(5), [this]() { return stop; })) break;
            }
            try {
                std::lock_guard<std::recursive_mutex> lock(mtx);
                MaintenanceTickLocked();
            } catch (const std::exception& error) {
                Log(std::string("agent_index maintenance error: ") + error.what());
            }
        }
    }

    // ------------------------------------------------------------------ global state
    json BuildGlobalStateLocked() {
        const long long epoch = GetSettingInt("state_epoch", 0) + 1;
        const RetentionPolicy policy = LoadRetention();
        json state{
            {"version", 1},
            {"schemaVersion", 1},
            {"stateEpoch", epoch},
            {"generatedAt", IsoNow()},
            {"index",
             json{
                 {"dbPath", PathToUtf8(PathFromUtf8(dataDir) / L"gitmanager.db")},
                 {"dataDir", dataDir},
                 {"storageRoot", PathToUtf8(PathFromUtf8(dataDir) / L"storage")},
                 {"transcriptDir", PathToUtf8(PathFromUtf8(dataDir) / L"storage" / L"transcripts")},
                 {"grepCacheDir", PathToUtf8(PathFromUtf8(dataDir) / L"cache" / L"grep")},
                 {"globalStatePath", PathToUtf8(PathFromUtf8(dataDir) / L"state" / L"global-state.json")},
             }},
            {"profile", ResourceProfileJson()},
            {"retention", RetentionJson(policy)},
        };
        json hostsArr = json::array();
        {
            SqliteStmt st;
            if (Prepare("SELECT host_id, kind, pid, pipe_name, started_at, heartbeat_at, lease_expires_at "
                        "FROM hosts WHERE lease_expires_at >= ? ORDER BY started_at",
                        st)) {
                BindInt64(st.stmt, 1, NowMs());
                while (sqlite3_step(st.stmt) == SQLITE_ROW) hostsArr.push_back(RowJson(st.stmt));
            }
        }
        state["hosts"] = hostsArr;
        json counts{
            {"threads", ScalarInt("SELECT COUNT(*) FROM threads")},
            {"tasks", ScalarInt("SELECT COUNT(*) FROM tasks")},
            {"nodes", ScalarInt("SELECT COUNT(*) FROM nodes")},
            {"artifacts", ScalarInt("SELECT COUNT(*) FROM artifacts")},
            {"archivedThreads", ScalarInt("SELECT COUNT(*) FROM threads WHERE archived_at IS NOT NULL")},
            {"archivedTasks", ScalarInt("SELECT COUNT(*) FROM tasks WHERE archived_at IS NOT NULL")},
            {"archivedArtifacts", ScalarInt("SELECT COUNT(*) FROM artifacts WHERE archived_at IS NOT NULL")},
            {"contentFiles", ScalarInt("SELECT COUNT(*) FROM content_index")},
            {"sourceAssets", ScalarInt("SELECT COUNT(*) FROM source_assets")},
            {"grepDocs", ScalarInt("SELECT COUNT(*) FROM grep_docs WHERE expires_at > ?", NowMs(), true)},
        };
        state["counts"] = counts;
        json threads = json::array();
        {
            SqliteStmt st;
            if (Prepare("SELECT id, repo_path, title, status, summary, updated_at, last_activity_at, "
                        "expires_at, archived_at FROM threads ORDER BY last_activity_at DESC LIMIT 12",
                        st)) {
                while (sqlite3_step(st.stmt) == SQLITE_ROW) {
                    json entry = RowJson(st.stmt);
                    const std::string threadId = RowStr(st.stmt, 0);
                    json keyNodes = json::array();
                    SqliteStmt nodeSt;
                    if (Prepare("SELECT id, kind, status, title, summary, task_id, alias, model, "
                                "checkpoint_id, context_snapshot_id, created_at FROM nodes "
                                "WHERE thread_id=? ORDER BY seq DESC LIMIT 6",
                                nodeSt)) {
                        BindText(nodeSt.stmt, 1, threadId);
                        while (sqlite3_step(nodeSt.stmt) == SQLITE_ROW) keyNodes.push_back(RowJson(nodeSt.stmt));
                    }
                    entry["keyNodes"] = keyNodes;
                    SqliteStmt cpSt;
                    if (Prepare("SELECT id, git_head_oid, git_branch, worktree_path, restore_available "
                                "FROM checkpoints WHERE thread_id=? ORDER BY created_at DESC LIMIT 1",
                                cpSt)) {
                        BindText(cpSt.stmt, 1, threadId);
                        if (sqlite3_step(cpSt.stmt) == SQLITE_ROW) entry["latestCheckpoint"] = RowJson(cpSt.stmt);
                    }
                    SqliteStmt ctxSt;
                    if (Prepare("SELECT id, turns, token_estimate, created_at FROM context_snapshots "
                                "WHERE thread_id=? ORDER BY created_at DESC LIMIT 1",
                                ctxSt)) {
                        BindText(ctxSt.stmt, 1, threadId);
                        if (sqlite3_step(ctxSt.stmt) == SQLITE_ROW) entry["latestContextSnapshot"] = RowJson(ctxSt.stmt);
                    }
                    threads.push_back(std::move(entry));
                }
            }
        }
        state["recentThreads"] = threads;
        const std::string path = PathToUtf8(PathFromUtf8(dataDir) / L"state" / L"global-state.json");
        state["path"] = path;
        return state;
    }

    long long ScalarInt(const std::string& sql, long long param = 0, bool hasParam = false) {
        SqliteStmt st;
        if (!Prepare(sql, st)) return 0;
        if (hasParam) BindInt64(st.stmt, 1, param);
        if (sqlite3_step(st.stmt) == SQLITE_ROW) return RowInt(st.stmt, 0);
        return 0;
    }

    bool WriteGlobalStateLocked() {
        if (!ready) return false;
        const long long epoch = GetSettingInt("state_epoch", 0) + 1;
        SetSetting("state_epoch", std::to_string(epoch));
        json state = BuildGlobalStateLocked();
        const fs::path path = PathFromUtf8(dataDir) / L"state" / L"global-state.json";
        return WriteFileAtomic(path, state.dump(2, ' ', false, json::error_handler_t::replace));
    }

    // ------------------------------------------------------------------ content GC / sweep
    bool IsAppContentPath(const std::string& relPath) const {
        return StartsWithText(relPath, "storage/") || StartsWithText(relPath, "cache/grep/");
    }

    int DeleteContentRowLocked(const std::string& contentId) {
        if (contentId.empty()) return 0;
        long long refs = 0;
        {
            SqliteStmt cnt;
            if (Prepare("SELECT COUNT(*) FROM content_links WHERE content_id=?", cnt)) {
                BindText(cnt.stmt, 1, contentId);
                if (sqlite3_step(cnt.stmt) == SQLITE_ROW) refs = RowInt(cnt.stmt, 0);
            }
        }
        if (refs > 0) return 0;
        std::string rel;
        {
            SqliteStmt sel;
            if (Prepare("SELECT rel_path FROM content_index WHERE id=?", sel)) {
                BindText(sel.stmt, 1, contentId);
                if (sqlite3_step(sel.stmt) == SQLITE_ROW) rel = RowStr(sel.stmt, 0);
            }
        }
        SqliteStmt del;
        if (Prepare("DELETE FROM content_index WHERE id=?", del)) {
            BindText(del.stmt, 1, contentId);
            sqlite3_step(del.stmt);
        }
        int deleted = 0;
        if (!rel.empty() && IsAppContentPath(rel)) {
            std::error_code ec;
            const fs::path file = DataPath(rel);
            if (fs::exists(file, ec) && fs::is_regular_file(file, ec) && fs::remove(file, ec)) {
                deleted = 1;
            }
        }
        return deleted;
    }

    json SweepLocked(long long nowMs, bool includeGrep, bool writeState) {
        const long long now = nowMs > 0 ? nowMs : NowMs();
        const RetentionPolicy policy = LoadRetention();
        const long long grace = policy.graceMs;
        json stats{
            {"now", now},
            {"payloadCleared", 0},
            {"filesDeleted", 0},
            {"tasksDeleted", 0},
            {"nodesDeleted", 0},
            {"artifactsDeleted", 0},
            {"threadsDeleted", 0},
            {"contextSnapshotsDeleted", 0},
            {"compactionsDeleted", 0},
            {"checkpointsDeleted", 0},
            {"grepDocsDeleted", 0},
            {"usageDeleted", 0},
            {"eventsDeleted", 0},
            {"sourceAssetsDeleted", 0},
            {"contentGarbage", 0},
        };
        if (!ready || !Exec("BEGIN IMMEDIATE")) return stats;
        std::set<std::string> candidateContents;

        auto clearOwnerLinks = [&](const std::string& ownerType, const std::string& ownerId,
                                   const std::string& roleFilter = {}) {
            std::vector<std::string> contentIds;
            {
                SqliteStmt sel;
                std::string sql = "SELECT content_id FROM content_links WHERE owner_type=? AND owner_id=? "
                                  "AND archived=0";
                if (!roleFilter.empty()) sql += " AND role=?";
                if (Prepare(sql, sel)) {
                    BindText(sel.stmt, 1, ownerType);
                    BindText(sel.stmt, 2, ownerId);
                    if (!roleFilter.empty()) BindText(sel.stmt, 3, roleFilter);
                    while (sqlite3_step(sel.stmt) == SQLITE_ROW) contentIds.push_back(RowStr(sel.stmt, 0));
                }
            }
            SqliteStmt del;
            std::string sql = "DELETE FROM content_links WHERE owner_type=? AND owner_id=? AND archived=0";
            if (!roleFilter.empty()) sql += " AND role=?";
            if (Prepare(sql, del)) {
                BindText(del.stmt, 1, ownerType);
                BindText(del.stmt, 2, ownerId);
                if (!roleFilter.empty()) BindText(del.stmt, 3, roleFilter);
                sqlite3_step(del.stmt);
            }
            for (const auto& id : contentIds) candidateContents.insert(id);
        };

        // 1. Task payload expiry -> skeleton.
        {
            std::vector<std::pair<std::string, std::string>> expiredTasks;
            SqliteStmt sel;
            if (Prepare("SELECT id, role FROM tasks WHERE archived_at IS NULL AND payload_state='full' "
                        "AND payload_expires_at IS NOT NULL AND payload_expires_at + ? <= ? "
                        "AND status IN ('completed','failed','cancelled','paused') "
                        "AND NOT EXISTS (SELECT 1 FROM tasks active WHERE active.thread_id=tasks.thread_id "
                        "AND active.status IN ('queued','starting','running','waiting_permission'))",
                        sel)) {
                BindInt64(sel.stmt, 1, grace);
                BindInt64(sel.stmt, 2, now);
                while (sqlite3_step(sel.stmt) == SQLITE_ROW) {
                    expiredTasks.emplace_back(RowStr(sel.stmt, 0), RowStr(sel.stmt, 1));
                }
            }
            for (const auto& [taskId, role] : expiredTasks) {
                clearOwnerLinks("task", taskId);
                SqliteStmt upd;
                if (Prepare("UPDATE tasks SET prompt_ref=NULL, output_ref=NULL, thought_ref=NULL, "
                            "payload_state='skeleton' WHERE id=?",
                            upd)) {
                    BindText(upd.stmt, 1, taskId);
                    sqlite3_step(upd.stmt);
                }
                // Nodes of the task: drop payload links; keep skeleton node rows.
                std::vector<std::string> nodeIds;
                SqliteStmt nodeSel;
                if (Prepare("SELECT id FROM nodes WHERE task_id=?", nodeSel)) {
                    BindText(nodeSel.stmt, 1, taskId);
                    while (sqlite3_step(nodeSel.stmt) == SQLITE_ROW) nodeIds.push_back(RowStr(nodeSel.stmt, 0));
                }
                for (const auto& nodeId : nodeIds) {
                    clearOwnerLinks("node", nodeId);
                    SqliteStmt nodeUpd;
                    if (Prepare("UPDATE nodes SET content_ref=NULL, input_ref=NULL, output_ref=NULL, "
                                "diff_ref=NULL WHERE id=?",
                                nodeUpd)) {
                        BindText(nodeUpd.stmt, 1, nodeId);
                        sqlite3_step(nodeUpd.stmt);
                    }
                }
                SqliteStmt cpUpd;
                if (Prepare("UPDATE checkpoints SET snapshot_ref=NULL, dirty_patch_ref=NULL, staged_patch_ref=NULL, "
                            "restore_available=0 WHERE task_id=?",
                            cpUpd)) {
                    BindText(cpUpd.stmt, 1, taskId);
                    sqlite3_step(cpUpd.stmt);
                }
                stats["payloadCleared"] = stats["payloadCleared"].get<long long>() + 1;
            }
        }

        // 2. Generic expired content links (artifacts, context snapshots, checkpoints).
        {
            SqliteStmt sel;
            if (Prepare("SELECT content_id, owner_type, owner_id FROM content_links "
                        "WHERE archived=0 AND expires_at IS NOT NULL AND expires_at + ? <= ? "
                        "AND NOT EXISTS (SELECT 1 FROM tasks active WHERE active.status IN "
                        "('queued','starting','running','waiting_permission') AND ("
                        "(content_links.owner_type='task' AND active.thread_id=(SELECT t.thread_id "
                        "FROM tasks t WHERE t.id=content_links.owner_id)) OR "
                        "(content_links.owner_type='node' AND active.thread_id=(SELECT n.thread_id "
                        "FROM nodes n WHERE n.id=content_links.owner_id))))",
                        sel)) {
                BindInt64(sel.stmt, 1, grace);
                BindInt64(sel.stmt, 2, now);
                std::vector<std::tuple<std::string, std::string, std::string>> expired;
                while (sqlite3_step(sel.stmt) == SQLITE_ROW) {
                    expired.emplace_back(RowStr(sel.stmt, 0), RowStr(sel.stmt, 1), RowStr(sel.stmt, 2));
                }
                std::set<std::pair<std::string, std::string>> owners;
                for (const auto& [cid, ownerType, ownerId] : expired) {
                    candidateContents.insert(cid);
                    owners.emplace(ownerType, ownerId);
                    SqliteStmt del;
                    if (Prepare("DELETE FROM content_links WHERE content_id=? AND owner_type=? AND owner_id=?",
                                del)) {
                        BindText(del.stmt, 1, cid);
                        BindText(del.stmt, 2, ownerType);
                        BindText(del.stmt, 3, ownerId);
                        sqlite3_step(del.stmt);
                    }
                }
                for (const auto& [ownerType, ownerId] : owners) {
                    if (ownerType == "task") {
                        SqliteStmt upd;
                        if (Prepare("UPDATE tasks SET prompt_ref=NULL, output_ref=NULL, thought_ref=NULL, "
                                    "payload_state='skeleton' WHERE id=?",
                                    upd)) {
                            BindText(upd.stmt, 1, ownerId);
                            sqlite3_step(upd.stmt);
                        }
                    } else if (ownerType == "node") {
                        SqliteStmt upd;
                        if (Prepare("UPDATE nodes SET content_ref=NULL, input_ref=NULL, output_ref=NULL, "
                                    "diff_ref=NULL WHERE id=?",
                                    upd)) {
                            BindText(upd.stmt, 1, ownerId);
                            sqlite3_step(upd.stmt);
                        }
                    } else if (ownerType == "checkpoint") {
                        SqliteStmt upd;
                        if (Prepare("UPDATE checkpoints SET snapshot_ref=NULL, dirty_patch_ref=NULL, "
                                    "staged_patch_ref=NULL, restore_available=0 WHERE id=?",
                                    upd)) {
                            BindText(upd.stmt, 1, ownerId);
                            sqlite3_step(upd.stmt);
                        }
                    }
                }
            }
        }

        // 3. Expired usage rows + expired source-asset index rows (source files are never deleted).
        {
            SqliteStmt st;
            if (Prepare("DELETE FROM usage_records WHERE expires_at IS NOT NULL AND expires_at + ? <= ?",
                        st)) {
                BindInt64(st.stmt, 1, grace);
                BindInt64(st.stmt, 2, now);
                sqlite3_step(st.stmt);
                const int changed = sqlite3_changes(db);
                stats["usageDeleted"] = changed;
            }
        }
        {
            SqliteStmt st;
            if (Prepare("DELETE FROM source_assets WHERE archived_at IS NULL AND expires_at IS NOT NULL "
                        "AND expires_at + ? <= ?",
                        st)) {
                BindInt64(st.stmt, 1, grace);
                BindInt64(st.stmt, 2, now);
                sqlite3_step(st.stmt);
                stats["sourceAssetsDeleted"] = sqlite3_changes(db);
            }
        }

        // 4. Expired task skeletons (non-archived terminal tasks).
        {
            std::vector<std::string> taskIds;
            SqliteStmt sel;
            if (Prepare("SELECT id FROM tasks WHERE archived_at IS NULL AND expires_at IS NOT NULL "
                        "AND expires_at + ? <= ? AND status IN ('completed','failed','cancelled','paused')",
                        sel)) {
                BindInt64(sel.stmt, 1, grace);
                BindInt64(sel.stmt, 2, now);
                while (sqlite3_step(sel.stmt) == SQLITE_ROW) taskIds.push_back(RowStr(sel.stmt, 0));
            }
            for (const auto& taskId : taskIds) {
                std::vector<std::string> nodeIds;
                SqliteStmt nodeSel;
                if (Prepare("SELECT id FROM nodes WHERE task_id=? AND archived_at IS NULL", nodeSel)) {
                    BindText(nodeSel.stmt, 1, taskId);
                    while (sqlite3_step(nodeSel.stmt) == SQLITE_ROW) nodeIds.push_back(RowStr(nodeSel.stmt, 0));
                }
                for (const auto& nodeId : nodeIds) {
                    clearOwnerLinks("node", nodeId);
                    SqliteStmt delN;
                    if (Prepare("DELETE FROM node_relations WHERE src_node_id=? OR dst_node_id=?", delN)) {
                        BindText(delN.stmt, 1, nodeId);
                        BindText(delN.stmt, 2, nodeId);
                        sqlite3_step(delN.stmt);
                    }
                    SqliteStmt delN2;
                    if (Prepare("DELETE FROM nodes WHERE id=?", delN2)) {
                        BindText(delN2.stmt, 1, nodeId);
                        sqlite3_step(delN2.stmt);
                    }
                    stats["nodesDeleted"] = stats["nodesDeleted"].get<long long>() + 1;
                }
                clearOwnerLinks("task", taskId);
                SqliteStmt delCp;
                if (Prepare("DELETE FROM checkpoints WHERE task_id=? AND archived_at IS NULL", delCp)) {
                    BindText(delCp.stmt, 1, taskId);
                    sqlite3_step(delCp.stmt);
                }
                SqliteStmt delUsage;
                if (Prepare("DELETE FROM usage_records WHERE task_id=? OR id=?", delUsage)) {
                    BindText(delUsage.stmt, 1, taskId);
                    BindText(delUsage.stmt, 2, taskId);
                    sqlite3_step(delUsage.stmt);
                }
                SqliteStmt delTags;
                if (Prepare("DELETE FROM tags WHERE entity_type='task' AND entity_id=?", delTags)) {
                    BindText(delTags.stmt, 1, taskId);
                    sqlite3_step(delTags.stmt);
                }
                SqliteStmt delTask;
                if (Prepare("DELETE FROM tasks WHERE id=?", delTask)) {
                    BindText(delTask.stmt, 1, taskId);
                    sqlite3_step(delTask.stmt);
                }
                stats["tasksDeleted"] = stats["tasksDeleted"].get<long long>() + 1;
            }
        }

        // 5. Expired standalone nodes / artifacts / context / compactions / checkpoints.
        {
            std::vector<std::string> ids;
            SqliteStmt sel;
            if (Prepare("SELECT id FROM nodes WHERE archived_at IS NULL AND expires_at IS NOT NULL "
                        "AND expires_at + ? <= ?",
                        sel)) {
                BindInt64(sel.stmt, 1, grace);
                BindInt64(sel.stmt, 2, now);
                while (sqlite3_step(sel.stmt) == SQLITE_ROW) ids.push_back(RowStr(sel.stmt, 0));
            }
            for (const auto& id : ids) {
                clearOwnerLinks("node", id);
                SqliteStmt del;
                if (Prepare("DELETE FROM node_relations WHERE src_node_id=? OR dst_node_id=?", del)) {
                    BindText(del.stmt, 1, id);
                    BindText(del.stmt, 2, id);
                    sqlite3_step(del.stmt);
                }
                SqliteStmt delN;
                if (Prepare("DELETE FROM nodes WHERE id=?", delN)) {
                    BindText(delN.stmt, 1, id);
                    sqlite3_step(delN.stmt);
                }
                stats["nodesDeleted"] = stats["nodesDeleted"].get<long long>() + 1;
            }
        }
        {
            std::vector<std::string> ids;
            SqliteStmt sel;
            if (Prepare("SELECT id FROM artifacts WHERE archived_at IS NULL AND expires_at IS NOT NULL "
                        "AND expires_at + ? <= ?",
                        sel)) {
                BindInt64(sel.stmt, 1, grace);
                BindInt64(sel.stmt, 2, now);
                while (sqlite3_step(sel.stmt) == SQLITE_ROW) ids.push_back(RowStr(sel.stmt, 0));
            }
            for (const auto& id : ids) {
                clearOwnerLinks("artifact", id);
                SqliteStmt delTags;
                if (Prepare("DELETE FROM tags WHERE entity_type='artifact' AND entity_id=?", delTags)) {
                    BindText(delTags.stmt, 1, id);
                    sqlite3_step(delTags.stmt);
                }
                SqliteStmt del;
                if (Prepare("DELETE FROM artifacts WHERE id=?", del)) {
                    BindText(del.stmt, 1, id);
                    sqlite3_step(del.stmt);
                }
                stats["artifactsDeleted"] = stats["artifactsDeleted"].get<long long>() + 1;
            }
        }
        {
            std::vector<std::string> ids;
            SqliteStmt sel;
            if (Prepare("SELECT id FROM context_snapshots WHERE archived_at IS NULL AND expires_at IS NOT NULL "
                        "AND expires_at + ? <= ?",
                        sel)) {
                BindInt64(sel.stmt, 1, grace);
                BindInt64(sel.stmt, 2, now);
                while (sqlite3_step(sel.stmt) == SQLITE_ROW) ids.push_back(RowStr(sel.stmt, 0));
            }
            for (const auto& id : ids) {
                clearOwnerLinks("context_snapshot", id);
                SqliteStmt del;
                if (Prepare("DELETE FROM context_snapshots WHERE id=?", del)) {
                    BindText(del.stmt, 1, id);
                    sqlite3_step(del.stmt);
                }
                stats["contextSnapshotsDeleted"] = stats["contextSnapshotsDeleted"].get<long long>() + 1;
            }
        }
        {
            std::vector<std::string> ids;
            SqliteStmt sel;
            if (Prepare("SELECT id FROM compaction_records WHERE archived_at IS NULL AND expires_at IS NOT NULL "
                        "AND expires_at + ? <= ?",
                        sel)) {
                BindInt64(sel.stmt, 1, grace);
                BindInt64(sel.stmt, 2, now);
                while (sqlite3_step(sel.stmt) == SQLITE_ROW) ids.push_back(RowStr(sel.stmt, 0));
            }
            for (const auto& id : ids) {
                SqliteStmt del;
                if (Prepare("DELETE FROM compaction_records WHERE id=?", del)) {
                    BindText(del.stmt, 1, id);
                    sqlite3_step(del.stmt);
                }
                stats["compactionsDeleted"] = stats["compactionsDeleted"].get<long long>() + 1;
            }
        }
        {
            std::vector<std::string> ids;
            SqliteStmt sel;
            if (Prepare("SELECT id FROM checkpoints WHERE archived_at IS NULL AND expires_at IS NOT NULL "
                        "AND expires_at + ? <= ?",
                        sel)) {
                BindInt64(sel.stmt, 1, grace);
                BindInt64(sel.stmt, 2, now);
                while (sqlite3_step(sel.stmt) == SQLITE_ROW) ids.push_back(RowStr(sel.stmt, 0));
            }
            for (const auto& id : ids) {
                clearOwnerLinks("checkpoint", id);
                SqliteStmt del;
                if (Prepare("DELETE FROM checkpoints WHERE id=?", del)) {
                    BindText(del.stmt, 1, id);
                    sqlite3_step(del.stmt);
                }
                stats["checkpointsDeleted"] = stats["checkpointsDeleted"].get<long long>() + 1;
            }
        }

        // 6. Expired threads (skip if archived descendants exist).
        {
            std::vector<std::string> ids;
            SqliteStmt sel;
            if (Prepare("SELECT id FROM threads WHERE archived_at IS NULL AND expires_at IS NOT NULL "
                        "AND expires_at + ? <= ? AND NOT EXISTS (SELECT 1 FROM tasks WHERE tasks.thread_id=threads.id "
                        "AND tasks.archived_at IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM nodes WHERE nodes.thread_id=threads.id "
                        "AND nodes.archived_at IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM artifacts WHERE artifacts.thread_id=threads.id "
                        "AND artifacts.archived_at IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM context_snapshots WHERE "
                        "context_snapshots.thread_id=threads.id AND context_snapshots.archived_at IS NOT NULL) "
                        "AND NOT EXISTS (SELECT 1 FROM tasks WHERE tasks.thread_id=threads.id AND tasks.expires_at IS NULL "
                        "AND tasks.archived_at IS NULL)",
                        sel)) {
                BindInt64(sel.stmt, 1, grace);
                BindInt64(sel.stmt, 2, now);
                while (sqlite3_step(sel.stmt) == SQLITE_ROW) ids.push_back(RowStr(sel.stmt, 0));
            }
            for (const auto& threadId : ids) {
                // Delete remaining content links + children.
                auto collectOwner = [&](const std::string& ownerType, const std::string& ownerId) {
                    clearOwnerLinks(ownerType, ownerId);
                };
                std::vector<std::string> taskIds;
                SqliteStmt taskSel;
                if (Prepare("SELECT id FROM tasks WHERE thread_id=?", taskSel)) {
                    BindText(taskSel.stmt, 1, threadId);
                    while (sqlite3_step(taskSel.stmt) == SQLITE_ROW) taskIds.push_back(RowStr(taskSel.stmt, 0));
                }
                for (const auto& taskId : taskIds) {
                    collectOwner("task", taskId);
                    SqliteStmt delUsage;
                    if (Prepare("DELETE FROM usage_records WHERE task_id=? OR id=?", delUsage)) {
                        BindText(delUsage.stmt, 1, taskId);
                        BindText(delUsage.stmt, 2, taskId);
                        sqlite3_step(delUsage.stmt);
                    }
                    stats["tasksDeleted"] = stats["tasksDeleted"].get<long long>() + 1;
                }
                std::vector<std::string> nodeIds;
                SqliteStmt nodeSel;
                if (Prepare("SELECT id FROM nodes WHERE thread_id=?", nodeSel)) {
                    BindText(nodeSel.stmt, 1, threadId);
                    while (sqlite3_step(nodeSel.stmt) == SQLITE_ROW) nodeIds.push_back(RowStr(nodeSel.stmt, 0));
                }
                for (const auto& nodeId : nodeIds) collectOwner("node", nodeId);
                std::vector<std::string> artifactIds;
                SqliteStmt artSel;
                if (Prepare("SELECT id FROM artifacts WHERE thread_id=?", artSel)) {
                    BindText(artSel.stmt, 1, threadId);
                    while (sqlite3_step(artSel.stmt) == SQLITE_ROW) artifactIds.push_back(RowStr(artSel.stmt, 0));
                }
                for (const auto& artifactId : artifactIds) collectOwner("artifact", artifactId);
                std::vector<std::string> ctxIds;
                SqliteStmt ctxSel;
                if (Prepare("SELECT id FROM context_snapshots WHERE thread_id=?", ctxSel)) {
                    BindText(ctxSel.stmt, 1, threadId);
                    while (sqlite3_step(ctxSel.stmt) == SQLITE_ROW) ctxIds.push_back(RowStr(ctxSel.stmt, 0));
                }
                for (const auto& id : ctxIds) collectOwner("context_snapshot", id);
                SqliteStmt delRel;
                if (Prepare("DELETE FROM node_relations WHERE src_node_id IN (SELECT id FROM nodes WHERE thread_id=?) "
                            "OR dst_node_id IN (SELECT id FROM nodes WHERE thread_id=?)",
                            delRel)) {
                    BindText(delRel.stmt, 1, threadId);
                    BindText(delRel.stmt, 2, threadId);
                    sqlite3_step(delRel.stmt);
                }
                SqliteStmt delNodes;
                if (Prepare("DELETE FROM nodes WHERE thread_id=?", delNodes)) {
                    BindText(delNodes.stmt, 1, threadId);
                    sqlite3_step(delNodes.stmt);
                }
                SqliteStmt delArts;
                if (Prepare("DELETE FROM artifacts WHERE thread_id=?", delArts)) {
                    BindText(delArts.stmt, 1, threadId);
                    sqlite3_step(delArts.stmt);
                }
                SqliteStmt delCtx;
                if (Prepare("DELETE FROM context_snapshots WHERE thread_id=?", delCtx)) {
                    BindText(delCtx.stmt, 1, threadId);
                    sqlite3_step(delCtx.stmt);
                }
                SqliteStmt delComp;
                if (Prepare("DELETE FROM compaction_records WHERE thread_id=?", delComp)) {
                    BindText(delComp.stmt, 1, threadId);
                    sqlite3_step(delComp.stmt);
                }
                SqliteStmt delCp;
                if (Prepare("DELETE FROM checkpoints WHERE thread_id=?", delCp)) {
                    BindText(delCp.stmt, 1, threadId);
                    sqlite3_step(delCp.stmt);
                }
                SqliteStmt delTasks;
                if (Prepare("DELETE FROM tasks WHERE thread_id=?", delTasks)) {
                    BindText(delTasks.stmt, 1, threadId);
                    sqlite3_step(delTasks.stmt);
                }
                SqliteStmt delTags;
                if (Prepare("DELETE FROM tags WHERE entity_id IN (SELECT id FROM threads WHERE id=?) "
                            "OR entity_id IN (SELECT id FROM tasks WHERE thread_id=?)",
                            delTags)) {
                    // Task rows are already gone; use thread tag cleanup first.
                }
                SqliteStmt delThread;
                if (Prepare("DELETE FROM threads WHERE id=?", delThread)) {
                    BindText(delThread.stmt, 1, threadId);
                    sqlite3_step(delThread.stmt);
                }
                stats["threadsDeleted"] = stats["threadsDeleted"].get<long long>() + 1;
            }
        }

        // 7. GC content rows/files with zero refs (from candidates and orphans).
        {
            // Re-query candidates that may have had links removed.
            std::vector<std::string> toCheck(candidateContents.begin(), candidateContents.end());
            // Also include all content_index rows with no links (orphans).
            {
                SqliteStmt sel;
                if (Prepare("SELECT id FROM content_index WHERE id NOT IN (SELECT DISTINCT content_id FROM content_links)",
                            sel)) {
                    while (sqlite3_step(sel.stmt) == SQLITE_ROW) toCheck.push_back(RowStr(sel.stmt, 0));
                }
            }
            std::set<std::string> unique(toCheck.begin(), toCheck.end());
            for (const auto& contentId : unique) {
                const int deleted = DeleteContentRowLocked(contentId);
                stats["filesDeleted"] = stats["filesDeleted"].get<long long>() + deleted;
            }
        }

        // 7b. Expired cross-host task events.
        {
            SqliteStmt st;
            if (Prepare("DELETE FROM task_events WHERE expires_at IS NOT NULL AND expires_at <= ?", st)) {
                BindInt64(st.stmt, 1, now);
                sqlite3_step(st.stmt);
                stats["eventsDeleted"] = sqlite3_changes(db);
            }
        }

        // 7c. Empty transcript files left by terminal tasks that produced no
        // output/thought. Only terminal tasks are touched, so a running task's
        // open file is never removed before its first chunk.
        {
            SqliteStmt sel;
            if (Prepare("SELECT id, output_ref, thought_ref FROM tasks WHERE "
                        "status IN ('completed','failed','cancelled','paused') AND "
                        "payload_state='full' AND (output_ref IS NULL OR thought_ref IS NULL)",
                        sel)) {
                while (sqlite3_step(sel.stmt) == SQLITE_ROW) {
                    const std::string taskId = RowStr(sel.stmt, 0);
                    if (taskId.empty()) continue;
                    const std::string safe = SafeComponent(taskId, 60);
                    const bool outputMissing = sqlite3_column_type(sel.stmt, 1) == SQLITE_NULL;
                    const bool thoughtMissing = sqlite3_column_type(sel.stmt, 2) == SQLITE_NULL;
                    auto prune = [&](const char* kind) {
                        std::error_code ec;
                        const fs::path file =
                            DataPath("storage/transcripts/" + safe + "." + kind + ".log");
                        if (fs::exists(file, ec) && fs::is_regular_file(file, ec) &&
                            fs::file_size(file, ec) == 0) {
                            fs::remove(file, ec);
                            if (!ec) {
                                stats["filesDeleted"] =
                                    stats["filesDeleted"].get<long long>() + 1;
                            }
                        }
                    };
                    if (outputMissing) prune("output");
                    if (thoughtMissing) prune("thought");
                }
            }
        }

        // 8. Expired grep docs (hard 24h TTL).
        if (includeGrep) {
            struct GrepRow {
                long long rid;
                std::string rel;
            };
            std::vector<GrepRow> rows;
            SqliteStmt sel;
            if (Prepare("SELECT rid, rel_path FROM grep_docs WHERE expires_at <= ?", sel)) {
                BindInt64(sel.stmt, 1, now);
                while (sqlite3_step(sel.stmt) == SQLITE_ROW) rows.push_back(GrepRow{RowInt(sel.stmt, 0), RowStr(sel.stmt, 1)});
            }
            for (const auto& row : rows) {
                SqliteStmt delFts;
                if (Prepare("DELETE FROM grep_fts WHERE rowid=?", delFts)) {
                    BindInt64(delFts.stmt, 1, row.rid);
                    sqlite3_step(delFts.stmt);
                }
                SqliteStmt delDoc;
                if (Prepare("DELETE FROM grep_docs WHERE rid=?", delDoc)) {
                    BindInt64(delDoc.stmt, 1, row.rid);
                    sqlite3_step(delDoc.stmt);
                }
                if (!row.rel.empty() && StartsWithText(row.rel, "cache/grep/")) {
                    std::error_code ec;
                    const fs::path path = DataPath(row.rel);
                    if (fs::exists(path, ec)) fs::remove(path, ec);
                }
                stats["grepDocsDeleted"] = stats["grepDocsDeleted"].get<long long>() + 1;
            }
        }

        if (!Exec("COMMIT")) {
            Exec("ROLLBACK");
            return stats;
        }
        // Remove tags / relations whose owner rows no longer exist.
        Exec("DELETE FROM tags WHERE (entity_type='task' AND entity_id NOT IN (SELECT id FROM tasks)) "
             "OR (entity_type='node' AND entity_id NOT IN (SELECT id FROM nodes)) "
             "OR (entity_type='artifact' AND entity_id NOT IN (SELECT id FROM artifacts)) "
             "OR (entity_type='thread' AND entity_id NOT IN (SELECT id FROM threads))");
        SetSetting("last_sweep_at", std::to_string(now));
        SetSetting("last_sweep_json", stats.dump());
        if (writeState) WriteGlobalStateLocked();
        return stats;
    }

    // ------------------------------------------------------------------ thread helpers
    void EnsureThreadLocked(const std::string& threadId, const std::string& repoPath,
                            const std::string& title, const RetentionPolicy& policy) {
        if (threadId.empty()) return;
        const long long now = NowMs();
        const long long skeletonDeadline = now + policy.skeletonMs;
        SqliteStmt ins;
        if (!Prepare("INSERT OR IGNORE INTO threads(id,repo_path,title,status,summary,created_at,updated_at,"
                     "last_activity_at,expires_at,archived_at) VALUES(?,?,?,'active','',?,?,?,?,NULL)",
                     ins)) {
            return;
        }
        BindText(ins.stmt, 1, threadId);
        BindText(ins.stmt, 2, repoPath);
        BindText(ins.stmt, 3, title);
        BindInt64(ins.stmt, 4, now);
        BindInt64(ins.stmt, 5, now);
        BindInt64(ins.stmt, 6, now);
        BindInt64(ins.stmt, 7, skeletonDeadline);
        sqlite3_step(ins.stmt);
        SqliteStmt upd;
        if (Prepare("UPDATE threads SET last_activity_at=?, updated_at=?, "
                    "repo_path=CASE WHEN repo_path='' THEN ? ELSE repo_path END, "
                    "title=CASE WHEN title='' THEN ? ELSE title END, "
                    "expires_at=CASE WHEN archived_at IS NULL THEN ? ELSE NULL END WHERE id=?",
                    upd)) {
            BindInt64(upd.stmt, 1, now);
            BindInt64(upd.stmt, 2, now);
            BindText(upd.stmt, 3, repoPath);
            BindText(upd.stmt, 4, title);
            BindInt64(upd.stmt, 5, skeletonDeadline);
            BindText(upd.stmt, 6, threadId);
            sqlite3_step(upd.stmt);
        }
    }

    long long NextNodeSeqLocked(const std::string& threadId) {
        long long seq = 0;
        SqliteStmt sel;
        if (Prepare("SELECT COALESCE(MAX(seq),0) FROM nodes WHERE thread_id=?", sel)) {
            BindText(sel.stmt, 1, threadId);
            if (sqlite3_step(sel.stmt) == SQLITE_ROW) seq = RowInt(sel.stmt, 0);
        }
        return seq + 1;
    }

    void UpsertNodeLocked(const std::string& id, const std::string& threadId,
                          const std::string& taskId, const std::string& parentNodeId,
                          const std::string& kind, const std::string& status,
                          const std::string& title, const std::string& summary,
                          const std::string& role, const std::string& alias,
                          const std::string& extensionId, const std::string& model,
                          const std::string& contentRef, const std::string& outputRef,
                          long long now, long long expiresAt, bool hasExpiry) {
        const long long seq = NextNodeSeqLocked(threadId);
        SqliteStmt st;
        if (!Prepare("INSERT INTO nodes(id,thread_id,task_id,parent_node_id,seq,depth,kind,status,title,"
                     "summary,actor_type,role,alias,extension_id,model,content_ref,output_ref,created_at,"
                     "updated_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,'agent',?,?,?,?,?,?,?,?,?) "
                     "ON CONFLICT(id) DO UPDATE SET status=excluded.status,title=excluded.title,"
                     "summary=excluded.summary,content_ref=excluded.content_ref,output_ref=excluded.output_ref,"
                     "updated_at=excluded.updated_at,expires_at=excluded.expires_at",
                     st))
            return;
        BindText(st.stmt, 1, id);
        BindText(st.stmt, 2, threadId);
        BindText(st.stmt, 3, taskId);
        BindText(st.stmt, 4, parentNodeId);
        BindInt64(st.stmt, 5, seq);
        sqlite3_bind_int(st.stmt, 6, 0);
        BindText(st.stmt, 7, kind);
        BindText(st.stmt, 8, status);
        BindText(st.stmt, 9, title);
        BindText(st.stmt, 10, summary);
        BindText(st.stmt, 11, role);
        BindText(st.stmt, 12, alias);
        BindText(st.stmt, 13, extensionId);
        BindText(st.stmt, 14, model);
        BindNullableText(st.stmt, 15, contentRef, !contentRef.empty());
        BindNullableText(st.stmt, 16, outputRef, !outputRef.empty());
        BindInt64(st.stmt, 17, now);
        BindInt64(st.stmt, 18, now);
        BindNullableInt(st.stmt, 19, expiresAt, hasExpiry);
        sqlite3_step(st.stmt);
    }

    // ------------------------------------------------------------------ grep helpers
    void DeleteGrepRowLocked(long long rid, const std::string& relPath) {
        SqliteStmt delFts;
        if (Prepare("DELETE FROM grep_fts WHERE rowid=?", delFts)) {
            BindInt64(delFts.stmt, 1, rid);
            sqlite3_step(delFts.stmt);
        }
        SqliteStmt delDoc;
        if (Prepare("DELETE FROM grep_docs WHERE rid=?", delDoc)) {
            BindInt64(delDoc.stmt, 1, rid);
            sqlite3_step(delDoc.stmt);
        }
        if (!relPath.empty() && StartsWithText(relPath, "cache/grep/")) {
            std::error_code ec;
            fs::remove(DataPath(relPath), ec);
        }
    }

    json GrepIndexLocked(const std::string& sourceType, const std::string& sourceId,
                         const std::string& titleIn, const std::string& textIn,
                         const std::string& mime) {
        if (!ready) return json{{"ok", false}, {"error", "index not ready"}};
        const RetentionPolicy policy = LoadRetention();
        if (textIn.empty()) return json{{"ok", false}, {"error", "text is empty"}};
        std::string text = textIn;
        const size_t maxDocBytes = static_cast<size_t>(
            std::max<long long>(1024, std::min(policy.grepMaxDocBytes, policy.grepQuotaBytes)));
        if (text.size() > maxDocBytes) text = TrimUtf8Bytes(text, maxDocBytes);
        const long long now = NowMs();
        const long long expiresAt = now + kGrepTtlMs;
        // Replace an existing document for the same source.
        {
            std::vector<std::pair<long long, std::string>> old;
            SqliteStmt sel;
            if (Prepare("SELECT rid, rel_path FROM grep_docs WHERE source_type=? AND source_id=? AND source_id<>''",
                        sel)) {
                BindText(sel.stmt, 1, sourceType);
                BindText(sel.stmt, 2, sourceId);
                while (sqlite3_step(sel.stmt) == SQLITE_ROW) {
                    old.emplace_back(RowInt(sel.stmt, 0), RowStr(sel.stmt, 1));
                }
            }
            for (const auto& [rid, rel] : old) DeleteGrepRowLocked(rid, rel);
        }
        std::time_t t = static_cast<std::time_t>(now / 1000);
        std::tm tm{};
        localtime_s(&tm, &t);
        char dayBuf[16] = {};
        std::strftime(dayBuf, sizeof(dayBuf), "%Y%m%d", &tm);
        const std::string fileId = "g_" + RandomId();
        const std::string relPath = std::string("cache/grep/") + dayBuf + "/" + fileId + ".txt";
        if (!WriteFileAtomic(DataPath(relPath), text)) {
            return json{{"ok", false}, {"error", "failed to write grep cache file"}};
        }
        long long lineCount = 1;
        for (char ch : text) {
            if (ch == '\n') ++lineCount;
        }
        const std::string docId = "gdoc_" + RandomId();
        SqliteStmt ins;
        if (!Prepare("INSERT INTO grep_docs(id,source_type,source_id,root_id,rel_path,sha256,bytes,line_count,"
                     "mime,title,created_at,expires_at) VALUES(?,?,?,'data',?,?,?,?,?,?,?,?)",
                     ins)) {
            std::error_code ec;
            fs::remove(DataPath(relPath), ec);
            return json{{"ok", false}, {"error", "failed to insert grep doc"}};
        }
        BindText(ins.stmt, 1, docId);
        BindText(ins.stmt, 2, sourceType);
        BindText(ins.stmt, 3, sourceId);
        BindText(ins.stmt, 4, relPath);
        BindText(ins.stmt, 5, Sha256String(text));
        BindInt64(ins.stmt, 6, static_cast<long long>(text.size()));
        BindInt64(ins.stmt, 7, lineCount);
        BindText(ins.stmt, 8, mime);
        BindText(ins.stmt, 9, titleIn);
        BindInt64(ins.stmt, 10, now);
        BindInt64(ins.stmt, 11, expiresAt);
        if (sqlite3_step(ins.stmt) != SQLITE_DONE) {
            std::error_code ec;
            fs::remove(DataPath(relPath), ec);
            return json{{"ok", false}, {"error", "failed to insert grep doc row"}};
        }
        const long long rid = static_cast<long long>(sqlite3_last_insert_rowid(db));
        SqliteStmt fts;
        if (Prepare("INSERT INTO grep_fts(rowid,content) VALUES(?,?)", fts)) {
            BindInt64(fts.stmt, 1, rid);
            BindText(fts.stmt, 2, text);
            sqlite3_step(fts.stmt);
        }
        // Enforce total quota by LRU eviction (oldest first).
        while (ScalarInt("SELECT COALESCE(SUM(bytes),0) FROM grep_docs") >
               policy.grepQuotaBytes) {
            long long oldestRid = -1;
            std::string oldestRel;
            {
                SqliteStmt sel;
                if (Prepare("SELECT rid, rel_path FROM grep_docs ORDER BY created_at ASC, rid ASC LIMIT 1", sel)) {
                    if (sqlite3_step(sel.stmt) == SQLITE_ROW) {
                        oldestRid = RowInt(sel.stmt, 0);
                        oldestRel = RowStr(sel.stmt, 1);
                    }
                }
            }
            if (oldestRid < 0) break;
            DeleteGrepRowLocked(oldestRid, oldestRel);
            if (oldestRid == rid) break;
        }
        return json{
            {"ok", true},
            {"id", docId},
            {"rid", rid},
            {"expiresAt", expiresAt},
            {"bytes", text.size()},
            {"relPath", relPath},
        };
    }
};

}  // namespace gs
