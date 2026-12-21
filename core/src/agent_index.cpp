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

namespace {

constexpr long long kGrepTtlMs = 24LL * 60 * 60 * 1000;
constexpr long long kHostLeaseMs = 20LL * 1000;
constexpr long long kSlotLeaseMs = 20LL * 1000;
constexpr size_t kMaxStatusRamSampleEveryMs = 1000;

long long NowMs() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               std::chrono::system_clock::now().time_since_epoch())
        .count();
}

long long FileSizeSafe(const fs::path& path) {
    std::error_code ec;
    if (!fs::exists(path, ec) || !fs::is_regular_file(path, ec)) return 0;
    const auto size = fs::file_size(path, ec);
    return ec ? 0 : static_cast<long long>(size);
}

long long FileMtimeMs(const fs::path& path) {
    std::error_code ec;
    const auto ftime = fs::last_write_time(path, ec);
    if (ec) return 0;
    const auto sctp = std::chrono::time_point_cast<std::chrono::system_clock::duration>(
        ftime - fs::file_time_type::clock::now() + std::chrono::system_clock::now());
    return std::chrono::duration_cast<std::chrono::milliseconds>(sctp.time_since_epoch()).count();
}

bool SqliteBackupTo(sqlite3* source, const fs::path& target, std::string& error) {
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

std::string JStr(const json& obj, const char* key, const std::string& fallback = {}) {
    if (!obj.is_object() || !obj.contains(key) || !obj[key].is_string()) return fallback;
    return obj[key].get<std::string>();
}

long long JInt(const json& obj, const char* key, long long fallback = 0) {
    if (!obj.is_object() || !obj.contains(key)) return fallback;
    const json& value = obj[key];
    if (value.is_number_unsigned()) return static_cast<long long>(value.get<unsigned long long>());
    if (value.is_number_integer()) return value.get<long long>();
    if (value.is_number_float()) return static_cast<long long>(value.get<double>());
    return fallback;
}

bool JBool(const json& obj, const char* key, bool fallback = false) {
    if (!obj.is_object() || !obj.contains(key) || !obj[key].is_boolean()) return fallback;
    return obj[key].get<bool>();
}

std::string TrimIncompleteUtf8TailCopy(std::string text) {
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

std::string TrimUtf8Bytes(std::string value, size_t maxBytes) {
    if (value.size() <= maxBytes) return value;
    value.resize(maxBytes);
    return TrimIncompleteUtf8TailCopy(std::move(value));
}

std::string IsoLocalFromMs(long long ms) {
    if (ms <= 0) ms = NowMs();
    std::time_t t = static_cast<std::time_t>(ms / 1000);
    std::tm tm{};
    localtime_s(&tm, &t);
    char buffer[32];
    std::strftime(buffer, sizeof(buffer), "%Y-%m-%dT%H:%M:%S", &tm);
    return buffer;
}

std::string DayLocalFromMs(long long ms) {
    if (ms <= 0) ms = NowMs();
    std::time_t t = static_cast<std::time_t>(ms / 1000);
    std::tm tm{};
    localtime_s(&tm, &t);
    char buffer[16];
    std::strftime(buffer, sizeof(buffer), "%Y-%m-%d", &tm);
    return buffer;
}

std::string LowerAscii(std::string value) {
    for (char& ch : value) {
        if (ch >= 'A' && ch <= 'Z') ch = static_cast<char>(ch - 'A' + 'a');
    }
    return value;
}

bool StartsWithText(const std::string& value, const std::string& prefix) {
    return value.size() >= prefix.size() && value.compare(0, prefix.size(), prefix) == 0;
}

std::string SafeComponent(const std::string& raw, size_t maxLen = 80) {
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

std::string CamelKey(const std::string& raw) {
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

std::string HexBytes(const unsigned char* data, size_t size) {
    static const char* digits = "0123456789abcdef";
    std::string out;
    out.resize(size * 2);
    for (size_t i = 0; i < size; ++i) {
        out[i * 2] = digits[(data[i] >> 4) & 0xF];
        out[i * 2 + 1] = digits[data[i] & 0xF];
    }
    return out;
}

std::string Sha256Buffer(const void* data, size_t size) {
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

std::string Sha256String(const std::string& value) {
    return Sha256Buffer(value.data(), value.size());
}

std::string Sha256File(const fs::path& path, long long* sizeOut = nullptr) {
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

std::string ReadWholeFile(const fs::path& path, long long maxBytes = 8LL * 1024 * 1024) {
    std::error_code ec;
    const auto size = fs::file_size(path, ec);
    if (ec || size > static_cast<uintmax_t>(maxBytes)) return {};
    return ReadFileUtf8(path);
}

std::string PreviewLine(const std::string& text, size_t maxBytes = 240) {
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

void BindText(sqlite3_stmt* stmt, int index, const std::string& value) {
    sqlite3_bind_text(stmt, index, value.c_str(), static_cast<int>(value.size()), SQLITE_TRANSIENT);
}

void BindNullableText(sqlite3_stmt* stmt, int index, const std::string& value, bool hasValue) {
    if (hasValue) BindText(stmt, index, value);
    else sqlite3_bind_null(stmt, index);
}

void BindInt64(sqlite3_stmt* stmt, int index, long long value) {
    sqlite3_bind_int64(stmt, index, value);
}

void BindNullableInt(sqlite3_stmt* stmt, int index, long long value, bool hasValue) {
    if (hasValue) sqlite3_bind_int64(stmt, index, value);
    else sqlite3_bind_null(stmt, index);
}

json ColumnValue(sqlite3_stmt* stmt, int index) {
    switch (sqlite3_column_type(stmt, index)) {
        case SQLITE_INTEGER:
            return static_cast<long long>(sqlite3_column_int64(stmt, index));
        case SQLITE_FLOAT:
            return sqlite3_column_double(stmt, index);
        case SQLITE_TEXT: {
            const unsigned char* text = sqlite3_column_text(stmt, index);
            const int size = sqlite3_column_bytes(stmt, index);
            return std::string(reinterpret_cast<const char*>(text), static_cast<size_t>(size));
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

json RowJson(sqlite3_stmt* stmt) {
    json obj = json::object();
    const int count = sqlite3_column_count(stmt);
    for (int i = 0; i < count; ++i) {
        const char* name = sqlite3_column_name(stmt, i);
        if (!name) continue;
        obj[CamelKey(name)] = ColumnValue(stmt, i);
    }
    return obj;
}

std::string RowStr(sqlite3_stmt* stmt, int index) {
    const unsigned char* text = sqlite3_column_text(stmt, index);
    if (!text) return {};
    return std::string(reinterpret_cast<const char*>(text),
                       static_cast<size_t>(sqlite3_column_bytes(stmt, index)));
}

long long RowInt(sqlite3_stmt* stmt, int index) {
    return static_cast<long long>(sqlite3_column_int64(stmt, index));
}

unsigned long long QueryRegistryVramMb() {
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

ResourceProfile DetectHardwareProfile() {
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
    profile.reduceEffects = profile.lowVram || profile.tier == "low";
    if (profile.tier == "low") {
        profile.maxConcurrentAgents = 2;
        profile.outputTailBytes = 128 * 1024;
        profile.thoughtTailBytes = 32 * 1024;
        profile.stepsTail = 200;
        profile.maxTranscriptBytes = 64 * 1024 * 1024;
        profile.maxQueuedTasks = 32;
        profile.sqliteCacheKb = 8192;
        profile.minFreeRamMb = 1024;
        profile.taskMemoryLimitMb = 2048;
        profile.terminalScrollback = 4000;
    } else if (profile.tier == "balanced") {
        profile.maxConcurrentAgents = 3;
        profile.outputTailBytes = 256 * 1024;
        profile.thoughtTailBytes = 64 * 1024;
        profile.stepsTail = 400;
        profile.maxTranscriptBytes = 128 * 1024 * 1024;
        profile.maxQueuedTasks = 64;
        profile.sqliteCacheKb = 16384;
        profile.minFreeRamMb = 768;
        profile.taskMemoryLimitMb = 3072;
        profile.terminalScrollback = 8000;
    } else {
        profile.maxConcurrentAgents = 4;
        profile.outputTailBytes = 256 * 1024;
        profile.thoughtTailBytes = 64 * 1024;
        profile.stepsTail = 400;
        profile.maxTranscriptBytes = 256 * 1024 * 1024;
        profile.maxQueuedTasks = 64;
        profile.sqliteCacheKb = 16384;
        profile.minFreeRamMb = 512;
        profile.taskMemoryLimitMb = 4096;
        profile.terminalScrollback = 8000;
    }
    return profile;
}

std::mutex g_profileMutex;
ResourceProfile g_profile = DetectHardwareProfile();
std::string g_profileOverride;

void RefreshProfileInternal() {
    std::lock_guard<std::mutex> lock(g_profileMutex);
    ResourceProfile next = DetectHardwareProfile();
    if (g_profileOverride == "low" || g_profileOverride == "balanced" ||
        g_profileOverride == "high") {
        next.tier = g_profileOverride;
        next.reduceEffects = g_profileOverride == "low" || next.lowVram;
        if (g_profileOverride == "low") {
            next.maxConcurrentAgents = 2;
            next.outputTailBytes = 128 * 1024;
            next.thoughtTailBytes = 32 * 1024;
            next.stepsTail = 200;
            next.maxTranscriptBytes = 64 * 1024 * 1024;
            next.maxQueuedTasks = 32;
            next.sqliteCacheKb = 8192;
            next.minFreeRamMb = 1024;
            next.taskMemoryLimitMb = 2048;
            next.terminalScrollback = 4000;
        }
    }
    g_profile = next;
}

const char* kSchemaSql = R"SQL(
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

}  // namespace

const ResourceProfile& GetResourceProfile() {
    std::lock_guard<std::mutex> lock(g_profileMutex);
    return g_profile;
}

void RefreshResourceProfile() {
    RefreshProfileInternal();
}

json ResourceProfileJson() {
    std::lock_guard<std::mutex> lock(g_profileMutex);
    const ResourceProfile& p = g_profile;
    return json{
        {"tier", p.tier},
        {"totalRamMb", p.totalRamMb},
        {"availRamMb", p.availRamMb},
        {"commitAvailMb", p.commitAvailMb},
        {"vramMb", p.vramMb},
        {"logicalCpus", p.logicalCpus},
        {"lowVram", p.lowVram},
        {"reduceEffects", p.reduceEffects},
        {"maxConcurrentAgents", p.maxConcurrentAgents},
        {"outputTailBytes", p.outputTailBytes},
        {"thoughtTailBytes", p.thoughtTailBytes},
        {"stepsTail", p.stepsTail},
        {"maxTranscriptBytes", p.maxTranscriptBytes},
        {"maxQueuedTasks", p.maxQueuedTasks},
        {"sqliteCacheKb", p.sqliteCacheKb},
        {"minFreeRamMb", p.minFreeRamMb},
        {"taskMemoryLimitMb", p.taskMemoryLimitMb},
        {"terminalScrollback", p.terminalScrollback},
    };
}

// ===========================================================================
// Impl
// ===========================================================================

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
            {"profileOverride", policy.profileOverride},
        };
    }

    long long PayloadTtlForRole(const RetentionPolicy& policy, const std::string& role) const {
        return role == "subagent" ? policy.subagentPayloadMs : policy.mainPayloadMs;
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
        return WriteFileAtomic(path, state.dump(2));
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
                        "AND status IN ('completed','failed','cancelled','paused')",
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
                        "WHERE archived=0 AND expires_at IS NOT NULL AND expires_at + ? <= ?",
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

// ===========================================================================
// Singleton / lifecycle
// ===========================================================================

AgentIndex& AgentIndex::Instance() {
    static AgentIndex instance;
    return instance;
}

AgentIndex::AgentIndex() : impl_(std::make_unique<Impl>()) {}
AgentIndex::~AgentIndex() {
    Shutdown();
}

bool AgentIndex::Ready() const {
    std::lock_guard<std::recursive_mutex> lock(impl_->mtx);
    return impl_->ready;
}

void AgentIndex::Shutdown() {
    if (!impl_) return;
    {
        std::lock_guard<std::recursive_mutex> lock(impl_->mtx);
        if (!impl_->ready && !impl_->maintenanceThread.joinable()) return;
        impl_->stop = true;
    }
    impl_->waitCv.notify_all();
    if (impl_->maintenanceThread.joinable()) impl_->maintenanceThread.join();
    std::lock_guard<std::recursive_mutex> lock(impl_->mtx);
    if (impl_->db) {
        sqlite3_exec(impl_->db, "PRAGMA wal_checkpoint(TRUNCATE)", nullptr, nullptr, nullptr);
        sqlite3_close(impl_->db);
        impl_->db = nullptr;
    }
    impl_->ready = false;
}

bool AgentIndex::Init(const std::string& hostKind, const std::string& pipeName) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (d.ready) return true;
    if (g_dataDir.empty()) return false;
    d.dataDir = g_dataDir;
    d.hostKind = hostKind.empty() ? "core" : hostKind;
    d.pipeName = pipeName;
    d.hostId = "host_" + std::to_string(GetCurrentProcessId()) + "_" + RandomId();

    const fs::path dir = PathFromUtf8(d.dataDir);
    EnsureDirectory(dir);
    EnsureDirectory(dir / L"storage" / L"transcripts");
    EnsureDirectory(dir / L"storage" / L"evidence");
    EnsureDirectory(dir / L"storage" / L"context");
    EnsureDirectory(dir / L"cache" / L"grep");
    EnsureDirectory(dir / L"state");

    const fs::path dbPath = dir / L"gitmanager.db";
    if (sqlite3_open_v2(PathToUtf8(dbPath).c_str(), &d.db,
                        SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX,
                        nullptr) != SQLITE_OK) {
        if (d.db) {
            sqlite3_close(d.db);
            d.db = nullptr;
        }
        Log("agent_index: failed to open " + PathToUtf8(dbPath));
        return false;
    }
    sqlite3_busy_timeout(d.db, 5000);
    d.Exec("PRAGMA foreign_keys=ON");
    d.Exec("PRAGMA journal_mode=WAL");
    d.Exec("PRAGMA synchronous=NORMAL");
    d.Exec("PRAGMA temp_store=FILE");
    d.Exec("PRAGMA journal_size_limit=67108864");
    d.Exec("PRAGMA wal_autocheckpoint=512");
    // Determine profile/settings before cache size; set a conservative cache first.
    d.Exec("PRAGMA cache_size=-" + std::to_string(GetResourceProfile().sqliteCacheKb));
    if (!d.Exec(kSchemaSql)) {
        Log("agent_index: schema creation failed");
        sqlite3_close(d.db);
        d.db = nullptr;
        return false;
    }
    // Forward-compatible column add for databases created before pipe_token existed.
    bool hasPipeToken = false;
    {
        SqliteStmt st;
        if (d.Prepare("PRAGMA table_info(hosts)", st)) {
            while (sqlite3_step(st.stmt) == SQLITE_ROW) {
                if (RowStr(st.stmt, 1) == "pipe_token") {
                    hasPipeToken = true;
                    break;
                }
            }
        }
    }
    if (!hasPipeToken) d.Exec("ALTER TABLE hosts ADD COLUMN pipe_token TEXT NOT NULL DEFAULT ''");
    bool hasPromptPreview = false;
    {
        SqliteStmt st;
        if (d.Prepare("PRAGMA table_info(tasks)", st)) {
            while (sqlite3_step(st.stmt) == SQLITE_ROW) {
                if (RowStr(st.stmt, 1) == "prompt_preview") {
                    hasPromptPreview = true;
                    break;
                }
            }
        }
    }
    if (!hasPromptPreview) d.Exec("ALTER TABLE tasks ADD COLUMN prompt_preview TEXT NOT NULL DEFAULT ''");
    bool hasSnapshotRef = false;
    {
        SqliteStmt st;
        if (d.Prepare("PRAGMA table_info(checkpoints)", st)) {
            while (sqlite3_step(st.stmt) == SQLITE_ROW) {
                if (RowStr(st.stmt, 1) == "snapshot_ref") {
                    hasSnapshotRef = true;
                    break;
                }
            }
        }
    }
    if (!hasSnapshotRef) d.Exec("ALTER TABLE checkpoints ADD COLUMN snapshot_ref TEXT");
    d.Exec("PRAGMA user_version=1");
    {
        SqliteStmt ins;
        if (d.Prepare("INSERT OR IGNORE INTO schema_migrations(version,applied_at,note) VALUES(1,?,'initial')",
                      ins)) {
            BindInt64(ins.stmt, 1, NowMs());
            sqlite3_step(ins.stmt);
        }
    }
    d.EnsureRoots();
    d.RecomputeResourceProfileLocked();
    const int cacheKb = GetResourceProfile().sqliteCacheKb;
    d.Exec("PRAGMA cache_size=-" + std::to_string(cacheKb));
    d.Exec("PRAGMA optimize");
    d.ready = true;
    d.RegisterHostLocked();

    // Import legacy task JSON once when the database has no tasks yet.
    try {
        if (d.ScalarInt("SELECT COUNT(*) FROM tasks") == 0) {
            const fs::path legacy = dir / L"agent-tasks.json";
            std::error_code ec;
            if (fs::exists(legacy, ec)) {
                const std::string raw = ReadWholeFile(legacy, 32LL * 1024 * 1024);
                if (!raw.empty()) {
                    const json parsed = json::parse(raw, nullptr, false);
                    if (parsed.is_array()) {
                        for (const auto& task : parsed) {
                            if (!task.is_object()) continue;
                            const std::string status = JStr(task, "status");
                            const bool terminal = status == "completed" || status == "failed" ||
                                                  status == "cancelled" || status == "paused";
                            try {
                                SyncTaskSnapshot(task, terminal);
                            } catch (...) {
                            }
                        }
                        Log("agent_index: imported legacy agent-tasks.json");
                    }
                }
            }
        }
    } catch (...) {
    }
    try {
        d.SweepLocked(NowMs(), true, true);
    } catch (...) {
    }
    d.WriteGlobalStateLocked();
    d.stop = false;
    d.maintenanceThread = std::thread([&d]() { d.MaintenanceLoop(); });
    return true;
}

const std::string& AgentIndex::HostId() const { return impl_->hostId; }
const std::string& AgentIndex::HostKind() const { return impl_->hostKind; }

std::string AgentIndex::DbPath() const {
    return PathToUtf8(PathFromUtf8(impl_->dataDir) / L"gitmanager.db");
}

std::string AgentIndex::DataDir() const { return impl_->dataDir; }

std::string AgentIndex::TranscriptPath(const std::string& taskId, const std::string& kind) const {
    const std::string safe = SafeComponent(taskId, 60);
    const std::string safeKind = SafeComponent(kind, 20);
    return PathToUtf8(PathFromUtf8(impl_->dataDir) / L"storage" / L"transcripts" /
                      Utf8ToWide(safe + "." + safeKind + ".log"));
}

json AgentIndex::Status() {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    json out{
        {"ready", d.ready},
        {"dbPath", d.ready ? DbPath() : ""},
        {"dataDir", d.ready ? d.dataDir : g_dataDir},
        {"hostId", d.hostId},
        {"hostKind", d.hostKind},
        {"schemaVersion", 1},
        {"resourceProfile", ResourceProfileJson()},
    };
    if (!d.ready) return out;
    const fs::path dbFile = PathFromUtf8(d.dataDir) / L"gitmanager.db";
    out["dbSizeBytes"] = FileSizeSafe(dbFile);
    out["walSizeBytes"] = FileSizeSafe(fs::path(dbFile.wstring() + L"-wal"));
    out["shmSizeBytes"] = FileSizeSafe(fs::path(dbFile.wstring() + L"-shm"));
    out["retention"] = d.RetentionJson(d.LoadRetention());
    out["counts"] = json{
        {"threads", d.ScalarInt("SELECT COUNT(*) FROM threads")},
        {"tasks", d.ScalarInt("SELECT COUNT(*) FROM tasks")},
        {"nodes", d.ScalarInt("SELECT COUNT(*) FROM nodes")},
        {"artifacts", d.ScalarInt("SELECT COUNT(*) FROM artifacts")},
        {"contextSnapshots", d.ScalarInt("SELECT COUNT(*) FROM context_snapshots")},
        {"contentFiles", d.ScalarInt("SELECT COUNT(*) FROM content_index")},
        {"sourceAssets", d.ScalarInt("SELECT COUNT(*) FROM source_assets")},
        {"grepDocs", d.ScalarInt("SELECT COUNT(*) FROM grep_docs")},
        {"archivedThreads", d.ScalarInt("SELECT COUNT(*) FROM threads WHERE archived_at IS NOT NULL")},
        {"archivedTasks", d.ScalarInt("SELECT COUNT(*) FROM tasks WHERE archived_at IS NOT NULL")},
        {"archivedArtifacts", d.ScalarInt("SELECT COUNT(*) FROM artifacts WHERE archived_at IS NOT NULL")},
    };
    MEMORYSTATUSEX mem{};
    mem.dwLength = sizeof(mem);
    if (GlobalMemoryStatusEx(&mem)) {
        out["memory"] = json{
            {"totalRamMb", static_cast<unsigned long long>(mem.ullTotalPhys) / (1024ULL * 1024ULL)},
            {"availRamMb", static_cast<unsigned long long>(mem.ullAvailPhys) / (1024ULL * 1024ULL)},
            {"commitAvailMb", static_cast<unsigned long long>(mem.ullAvailPageFile) / (1024ULL * 1024ULL)},
            {"memoryLoadPercent", static_cast<unsigned long long>(mem.dwMemoryLoad)},
        };
    }
    PROCESS_MEMORY_COUNTERS pmc{};
    pmc.cb = sizeof(pmc);
    if (GetProcessMemoryInfo(GetCurrentProcess(), &pmc, sizeof(pmc))) {
        out["process"] = json{{"workingSetMb", static_cast<unsigned long long>(pmc.WorkingSetSize) / (1024ULL * 1024ULL)},
                              {"peakWorkingSetMb", static_cast<unsigned long long>(pmc.PeakWorkingSetSize) / (1024ULL * 1024ULL)}};
    }
    out["hosts"] = Hosts();
    return out;
}

json AgentIndex::Diagnostics(bool deep) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    json out{{"ok", true}, {"ready", d.ready}, {"generatedAt", NowMs()}};
    if (!d.ready) return out;
    const fs::path dataRoot = PathFromUtf8(d.dataDir);
    const fs::path dbFile = dataRoot / L"gitmanager.db";
    out["dbPath"] = PathToUtf8(dbFile);
    out["dataDir"] = d.dataDir;
    out["dbSizeBytes"] = FileSizeSafe(dbFile);
    out["walSizeBytes"] = FileSizeSafe(fs::path(dbFile.wstring() + L"-wal"));
    out["shmSizeBytes"] = FileSizeSafe(fs::path(dbFile.wstring() + L"-shm"));
    out["pageSize"] = d.ScalarInt("PRAGMA page_size");
    out["pageCount"] = d.ScalarInt("PRAGMA page_count");
    out["freelistCount"] = d.ScalarInt("PRAGMA freelist_count");
    out["userVersion"] = d.ScalarInt("PRAGMA user_version");
    {
        SqliteStmt jm;
        if (d.Prepare("PRAGMA journal_mode", jm) && sqlite3_step(jm.stmt) == SQLITE_ROW) {
            out["journalMode"] = RowStr(jm.stmt, 0);
        }
    }
    const long long now = NowMs();
    auto countNow = [&](const std::string& sql) -> long long {
        SqliteStmt st;
        if (!d.Prepare(sql, st)) return 0;
        BindInt64(st.stmt, 1, now);
        if (sqlite3_step(st.stmt) == SQLITE_ROW) return RowInt(st.stmt, 0);
        return 0;
    };
    out["counts"] = json{
        {"threads", d.ScalarInt("SELECT COUNT(*) FROM threads")},
        {"tasks", d.ScalarInt("SELECT COUNT(*) FROM tasks")},
        {"nodes", d.ScalarInt("SELECT COUNT(*) FROM nodes")},
        {"artifacts", d.ScalarInt("SELECT COUNT(*) FROM artifacts")},
        {"sourceAssets", d.ScalarInt("SELECT COUNT(*) FROM source_assets")},
        {"contentFiles", d.ScalarInt("SELECT COUNT(*) FROM content_index")},
        {"contentLinks", d.ScalarInt("SELECT COUNT(*) FROM content_links")},
        {"grepDocs", d.ScalarInt("SELECT COUNT(*) FROM grep_docs")},
        {"taskEvents", d.ScalarInt("SELECT COUNT(*) FROM task_events")},
        {"checkpoints", d.ScalarInt("SELECT COUNT(*) FROM checkpoints")},
        {"contextSnapshots", d.ScalarInt("SELECT COUNT(*) FROM context_snapshots")},
        {"usageRecords", d.ScalarInt("SELECT COUNT(*) FROM usage_records")},
        {"usageDaily", d.ScalarInt("SELECT COUNT(*) FROM usage_daily")},
        {"hosts", d.ScalarInt("SELECT COUNT(*) FROM hosts")},
        {"taskSlots", d.ScalarInt("SELECT COUNT(*) FROM task_slots")},
        {"archivedThreads", d.ScalarInt("SELECT COUNT(*) FROM threads WHERE archived_at IS NOT NULL")},
        {"archivedTasks", d.ScalarInt("SELECT COUNT(*) FROM tasks WHERE archived_at IS NOT NULL")},
        {"archivedArtifacts", d.ScalarInt("SELECT COUNT(*) FROM artifacts WHERE archived_at IS NOT NULL")},
        {"activeTasks", d.ScalarInt("SELECT COUNT(*) FROM tasks WHERE status IN ('queued','starting','running','waiting_permission')")},
    };
    out["storage"] = json{
        {"contentBytes", d.ScalarInt("SELECT COALESCE(SUM(size_bytes),0) FROM content_index")},
        {"grepBytes", d.ScalarInt("SELECT COALESCE(SUM(bytes),0) FROM grep_docs")},
        {"orphanContentRows", d.ScalarInt("SELECT COUNT(*) FROM content_index WHERE id NOT IN (SELECT DISTINCT content_id FROM content_links)")},
    };
    out["pendingExpiry"] = json{
        {"payloadClearedPending", countNow("SELECT COUNT(*) FROM tasks WHERE archived_at IS NULL AND payload_state='full' AND payload_expires_at IS NOT NULL AND payload_expires_at <= ?")},
        {"skeletonsExpiredPending", countNow("SELECT COUNT(*) FROM tasks WHERE archived_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?")},
        {"grepExpiredPending", countNow("SELECT COUNT(*) FROM grep_docs WHERE expires_at <= ?")},
        {"eventsExpiredPending", countNow("SELECT COUNT(*) FROM task_events WHERE expires_at IS NOT NULL AND expires_at <= ?")},
        {"sourceAssetsExpiredPending", countNow("SELECT COUNT(*) FROM source_assets WHERE archived_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?")},
    };
    {
        const std::string lastAt = d.GetSetting("last_sweep_at");
        const std::string lastJson = d.GetSetting("last_sweep_json");
        if (!lastAt.empty()) {
            try {
                out["lastSweepAt"] = std::stoll(lastAt);
            } catch (...) {
            }
        }
        if (!lastJson.empty()) {
            const json parsed = json::parse(lastJson, nullptr, false);
            if (!parsed.is_discarded()) out["lastSweep"] = parsed;
        }
    }
    {
        ULARGE_INTEGER freeAvail{};
        ULARGE_INTEGER total{};
        ULARGE_INTEGER totalFree{};
        if (GetDiskFreeSpaceExW(dataRoot.c_str(), &freeAvail, &total, &totalFree)) {
            out["disk"] = json{{"freeBytes", static_cast<unsigned long long>(freeAvail.QuadPart)},
                               {"totalBytes", static_cast<unsigned long long>(total.QuadPart)}};
        }
    }
    out["backups"] = ListBackups();
    const std::string checkSql = deep ? "PRAGMA integrity_check" : "PRAGMA quick_check";
    json checkRows = json::array();
    bool checkOk = false;
    SqliteStmt chk;
    if (d.Prepare(checkSql, chk)) {
        while (sqlite3_step(chk.stmt) == SQLITE_ROW && checkRows.size() < 20) {
            checkRows.push_back(RowStr(chk.stmt, 0));
        }
        checkOk = checkRows.size() == 1 && checkRows[0] == "ok";
    }
    out["integrity"] = json{{"deep", deep}, {"ok", checkOk}, {"messages", checkRows}};
    return out;
}

json AgentIndex::BackupDatabase(const std::string& pathIn, std::string* error) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    auto fail = [&](const std::string& message) {
        if (error) *error = message;
        return json{{"ok", false}, {"error", message}};
    };
    if (!d.ready) return fail("agent index not ready");
    const fs::path dataRoot = PathFromUtf8(d.dataDir);
    fs::path target;
    const std::string raw = Trim(pathIn);
    if (raw.empty()) {
        const fs::path backupsDir = dataRoot / L"backups";
        EnsureDirectory(backupsDir);
        target = backupsDir / Utf8ToWide("gitmanager-" + TimestampForFile() + "-" + RandomId().substr(0, 6) + ".db");
    } else {
        fs::path requested = PathFromUtf8(raw);
        target = requested.is_absolute() ? requested : (dataRoot / requested);
    }
    d.Exec("PRAGMA wal_checkpoint(PASSIVE)");
    std::string backupError;
    if (!SqliteBackupTo(d.db, target, backupError)) return fail(backupError);
    const json backup{{"name", PathToUtf8(target.filename())},
                      {"path", PathToUtf8(target)},
                      {"sizeBytes", FileSizeSafe(target)},
                      {"createdAt", FileMtimeMs(target)}};
    return json{{"ok", true}, {"path", PathToUtf8(target)}, {"backup", backup}};
}

json AgentIndex::ListBackups() {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    json backups = json::array();
    if (d.dataDir.empty()) return backups;
    const fs::path dir = PathFromUtf8(d.dataDir) / L"backups";
    std::error_code ec;
    if (!fs::exists(dir, ec) || !fs::is_directory(dir, ec)) return backups;
    for (fs::directory_iterator it(dir, fs::directory_options::skip_permission_denied, ec), end;
         !ec && it != end; it.increment(ec)) {
        if (!it->is_regular_file(ec)) continue;
        const fs::path& file = it->path();
        if (LowerAscii(PathToUtf8(file.extension())) != ".db") continue;
        backups.push_back(json{{"name", PathToUtf8(file.filename())},
                               {"path", PathToUtf8(file)},
                               {"sizeBytes", FileSizeSafe(file)},
                               {"modifiedAt", FileMtimeMs(file)}});
    }
    std::sort(backups.begin(), backups.end(), [](const json& left, const json& right) {
        return left.value("modifiedAt", 0LL) > right.value("modifiedAt", 0LL);
    });
    if (backups.size() > 60) backups.erase(backups.begin() + 60, backups.end());
    return backups;
}

json AgentIndex::RestoreDatabase(const std::string& pathOrName, bool confirm, std::string* error) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    auto fail = [&](const std::string& message) {
        if (error) *error = message;
        return json{{"ok", false}, {"error", message}};
    };
    if (!confirm) return fail("restore requires confirm=true");
    if (!d.ready) return fail("agent index not ready");
    const std::string raw = Trim(pathOrName);
    if (raw.empty()) return fail("backup path or name is required");
    fs::path sourcePath = PathFromUtf8(raw);
    std::error_code ec;
    if (!fs::exists(sourcePath, ec)) {
        const fs::path candidate = PathFromUtf8(d.dataDir) / L"backups" / PathFromUtf8(raw);
        if (fs::exists(candidate, ec)) sourcePath = candidate;
    }
    if (!fs::exists(sourcePath, ec) || !fs::is_regular_file(sourcePath, ec)) {
        return fail("backup file not found: " + raw);
    }
    if (PathToUtf8(sourcePath) == PathToUtf8(PathFromUtf8(d.dataDir) / L"gitmanager.db")) {
        return fail("cannot restore the live database file onto itself");
    }
    sqlite3* source = nullptr;
    if (sqlite3_open_v2(PathToUtf8(sourcePath).c_str(), &source, SQLITE_OPEN_READONLY, nullptr) != SQLITE_OK) {
        const std::string message = source ? sqlite3_errmsg(source) : "open failed";
        if (source) sqlite3_close(source);
        return fail("cannot open backup: " + message);
    }
    bool validBackup = false;
    {
        sqlite3_stmt* st = nullptr;
        if (sqlite3_prepare_v2(source,
                               "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='threads'",
                               -1, &st, nullptr) == SQLITE_OK && st) {
            if (sqlite3_step(st) == SQLITE_ROW) validBackup = sqlite3_column_int64(st, 0) > 0;
            sqlite3_finalize(st);
        }
    }
    if (!validBackup) {
        sqlite3_close(source);
        return fail("file is not a Git Manager index backup: " + raw);
    }
    const fs::path backupsDir = PathFromUtf8(d.dataDir) / L"backups";
    EnsureDirectory(backupsDir);
    const fs::path preRestore =
        backupsDir / Utf8ToWide("pre-restore-" + TimestampForFile() + "-" + RandomId().substr(0, 4) + ".db");
    std::string backupError;
    if (!SqliteBackupTo(d.db, preRestore, backupError)) {
        sqlite3_close(source);
        return fail("failed to snapshot current database before restore: " + backupError);
    }
    sqlite3_backup* backup = sqlite3_backup_init(d.db, "main", source, "main");
    if (!backup) {
        const std::string message = sqlite3_errmsg(d.db);
        sqlite3_close(source);
        return fail("restore init failed: " + message);
    }
    const int stepRc = sqlite3_backup_step(backup, -1);
    const int finishRc = sqlite3_backup_finish(backup);
    sqlite3_close(source);
    if (stepRc != SQLITE_DONE || finishRc != SQLITE_OK) {
        return fail("restore failed: " + std::string(sqlite3_errmsg(d.db)));
    }
    d.Exec("PRAGMA wal_checkpoint(TRUNCATE)");
    d.Exec(kSchemaSql);
    d.EnsureRoots();
    d.RecomputeResourceProfileLocked();
    d.WriteGlobalStateLocked();
    return json{{"ok", true},
                {"restoredFrom", PathToUtf8(sourcePath)},
                {"preRestoreBackup", PathToUtf8(preRestore)},
                {"restoredAt", NowMs()}};
}

json AgentIndex::CleanupOrphans(bool apply) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) throw std::runtime_error("agent index not ready");
    const fs::path dataRoot = PathFromUtf8(d.dataDir);
    std::set<std::string> referenced;
    auto addReferenced = [&](const std::string& rel) {
        std::string key = rel;
        std::replace(key.begin(), key.end(), '\\', '/');
        referenced.insert(LowerAscii(key));
    };
    {
        SqliteStmt st;
        if (d.Prepare("SELECT rel_path FROM content_index", st)) {
            while (sqlite3_step(st.stmt) == SQLITE_ROW) addReferenced(RowStr(st.stmt, 0));
        }
    }
    {
        SqliteStmt st;
        if (d.Prepare("SELECT rel_path FROM grep_docs", st)) {
            while (sqlite3_step(st.stmt) == SQLITE_ROW) addReferenced(RowStr(st.stmt, 0));
        }
    }
    const std::vector<std::string> allowedDirs{
        "storage/transcripts", "storage/evidence", "storage/context",
        "storage/checkpoints", "cache/grep",
    };
    auto isAllowedRel = [&](const std::string& rel) {
        const std::string lower = LowerAscii(rel);
        for (const auto& prefix : allowedDirs) {
            if (StartsWithText(lower, prefix + "/")) return true;
        }
        return false;
    };
    struct OrphanFile {
        std::string relPath;
        long long bytes = 0;
        fs::path fullPath;
    };
    std::vector<OrphanFile> orphanFiles;
    long long orphanFileBytes = 0;
    for (const auto& dirRel : allowedDirs) {
        const fs::path dir = dataRoot / PathFromUtf8(dirRel);
        std::error_code ec;
        if (!fs::exists(dir, ec) || !fs::is_directory(dir, ec)) continue;
        for (fs::recursive_directory_iterator it(dir, fs::directory_options::skip_permission_denied, ec), end;
             !ec && it != end; it.increment(ec)) {
            if (!it->is_regular_file(ec)) continue;
            const fs::path& file = it->path();
            const std::string rel = dirRel + "/" + PathToUtf8(fs::relative(file, dir, ec));
            if (ec) continue;
            std::string normalized = rel;
            std::replace(normalized.begin(), normalized.end(), '\\', '/');
            if (referenced.count(LowerAscii(normalized))) continue;
            orphanFiles.push_back(OrphanFile{normalized, FileSizeSafe(file), file});
            orphanFileBytes += FileSizeSafe(file);
        }
    }
    struct OrphanRow {
        std::string id;
        std::string relPath;
        long long bytes = 0;
    };
    std::vector<OrphanRow> orphanRows;
    long long orphanRowBytes = 0;
    {
        SqliteStmt st;
        if (d.Prepare("SELECT id, rel_path, size_bytes FROM content_index "
                      "WHERE id NOT IN (SELECT DISTINCT content_id FROM content_links) LIMIT 5000",
                      st)) {
            while (sqlite3_step(st.stmt) == SQLITE_ROW) {
                OrphanRow row{RowStr(st.stmt, 0), RowStr(st.stmt, 1), RowInt(st.stmt, 2)};
                orphanRowBytes += row.bytes;
                orphanRows.push_back(std::move(row));
            }
        }
    }
    json filesSample = json::array();
    for (size_t i = 0; i < orphanFiles.size() && i < 100; ++i) {
        filesSample.push_back(json{{"path", orphanFiles[i].relPath}, {"bytes", orphanFiles[i].bytes}});
    }
    json rowsSample = json::array();
    for (size_t i = 0; i < orphanRows.size() && i < 100; ++i) {
        rowsSample.push_back(json{{"id", orphanRows[i].id}, {"path", orphanRows[i].relPath}, {"bytes", orphanRows[i].bytes}});
    }
    int deletedFiles = 0;
    long long deletedBytes = 0;
    int deletedRows = 0;
    if (apply) {
        for (const auto& orphan : orphanFiles) {
            std::string normalized = LowerAscii(orphan.relPath);
            std::replace(normalized.begin(), normalized.end(), '\\', '/');
            if (!isAllowedRel(normalized)) continue;
            std::error_code ec;
            if (fs::exists(orphan.fullPath, ec) && fs::remove(orphan.fullPath, ec)) {
                ++deletedFiles;
                deletedBytes += orphan.bytes;
            }
        }
        for (const auto& row : orphanRows) {
            const int removed = d.DeleteContentRowLocked(row.id);
            if (removed) {
                ++deletedRows;
                deletedBytes += row.bytes;
            }
        }
        d.WriteGlobalStateLocked();
    }
    return json{
        {"ok", true},
        {"applied", apply},
        {"dryRun", !apply},
        {"orphanFileCount", orphanFiles.size()},
        {"orphanFileBytes", orphanFileBytes},
        {"orphanFiles", filesSample},
        {"orphanContentRowCount", orphanRows.size()},
        {"orphanContentBytes", orphanRowBytes},
        {"orphanContentRows", rowsSample},
        {"deletedFiles", deletedFiles},
        {"deletedContentRows", deletedRows},
        {"deletedBytes", deletedBytes},
    };
}

json AgentIndex::GetRetention() {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) return d.RetentionJson(RetentionPolicy{});
    return d.RetentionJson(d.LoadRetention());
}

json AgentIndex::SetRetention(const json& patch) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    RetentionPolicy current = d.LoadRetention();
    if (!patch.is_object()) throw std::runtime_error("retention patch must be an object");
    auto readPositive = [&](const char* key, long long minV, long long maxV, long long& out) {
        if (!patch.contains(key)) return;
        if (!patch[key].is_number()) throw std::runtime_error(std::string(key) + " must be numeric");
        const long long value = JInt(patch, key, out);
        if (value < minV || value > maxV) {
            throw std::runtime_error(std::string(key) + " out of range");
        }
        out = value;
    };
    readPositive("subagentPayloadMs", 100, 30LL * 24 * 3600 * 1000, current.subagentPayloadMs);
    readPositive("mainPayloadMs", 100, 365LL * 24 * 3600 * 1000, current.mainPayloadMs);
    readPositive("skeletonMs", 100, 3650LL * 24 * 3600 * 1000, current.skeletonMs);
    readPositive("graceMs", 0, 7LL * 24 * 3600 * 1000, current.graceMs);
    readPositive("grepMaxDocBytes", 1024, 64LL * 1024 * 1024, current.grepMaxDocBytes);
    readPositive("grepQuotaBytes", 4096, 1024LL * 1024 * 1024, current.grepQuotaBytes);
    long long maxConcurrent = current.maxConcurrentAgents;
    readPositive("maxConcurrentAgents", 0, 16, maxConcurrent);
    current.maxConcurrentAgents = static_cast<int>(maxConcurrent);
    long long admission = current.admissionMinFreeMb;
    readPositive("admissionMinFreeMb", 0, 65536, admission);
    current.admissionMinFreeMb = static_cast<int>(admission);
    long long taskLimit = current.taskMemoryLimitMb;
    readPositive("taskMemoryLimitMb", 0, 262144, taskLimit);
    current.taskMemoryLimitMb = static_cast<int>(taskLimit);
    if (patch.contains("profileOverride")) {
        const std::string value = JStr(patch, "profileOverride");
        if (!value.empty() && value != "low" && value != "balanced" && value != "high") {
            throw std::runtime_error("profileOverride must be empty, low, balanced or high");
        }
        current.profileOverride = value;
    }
    if (d.ready) {
        d.SetSetting("subagentPayloadMs", std::to_string(current.subagentPayloadMs));
        d.SetSetting("mainPayloadMs", std::to_string(current.mainPayloadMs));
        d.SetSetting("skeletonMs", std::to_string(current.skeletonMs));
        d.SetSetting("graceMs", std::to_string(current.graceMs));
        d.SetSetting("grepMaxDocBytes", std::to_string(current.grepMaxDocBytes));
        d.SetSetting("grepQuotaBytes", std::to_string(current.grepQuotaBytes));
        d.SetSetting("maxConcurrentAgents", std::to_string(current.maxConcurrentAgents));
        d.SetSetting("admissionMinFreeMb", std::to_string(current.admissionMinFreeMb));
        d.SetSetting("taskMemoryLimitMb", std::to_string(current.taskMemoryLimitMb));
        d.SetSetting("profileOverride", current.profileOverride);
        d.RecomputeResourceProfileLocked();
        const int cacheKb = GetResourceProfile().sqliteCacheKb;
        d.Exec("PRAGMA cache_size=-" + std::to_string(cacheKb));
        d.WriteGlobalStateLocked();
    } else {
        g_profileOverride = current.profileOverride;
        RefreshResourceProfile();
    }
    return d.RetentionJson(current);
}

json AgentIndex::Sweep(long long nowMs, bool includeGrep) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) throw std::runtime_error("agent index not ready");
    return d.SweepLocked(nowMs, includeGrep, true);
}

// ===========================================================================
// Agent tasks / contexts / nodes
// ===========================================================================

void AgentIndex::SyncTaskSnapshot(const json& task, bool terminal) {
    auto& d = *impl_;
    try {
        std::lock_guard<std::recursive_mutex> lock(d.mtx);
        if (!d.ready || !task.is_object()) return;
        const std::string taskId = JStr(task, "id");
        if (taskId.empty()) return;
        const RetentionPolicy policy = d.LoadRetention();
        const long long now = NowMs();
        const std::string parentId = JStr(task, "parentId");
        std::string threadId = JStr(task, "threadId");
        if (threadId.empty()) threadId = taskId;
        const std::string role = parentId.empty() ? "main" : "subagent";
        const std::string alias = JStr(task, "alias");
        const std::string extensionId = JStr(task, "extensionId");
        const std::string repoPath = JStr(task, "repoPath");
        const std::string prompt = JStr(task, "prompt");
        std::string model = JStr(task, "model");
        if (model.empty() && task.contains("configValues") && task["configValues"].is_object()) {
            model = JStr(task["configValues"], "model");
        }
        const std::string status = JStr(task, "status", "queued");
        const std::string stopReason = JStr(task, "stopReason");
        const std::string error = JStr(task, "error");
        const std::string outputText = JStr(task, "outputText");
        const std::string thoughtText = JStr(task, "thoughtText");
        const bool autoApprove = JBool(task, "autoApprove", false);
        const std::string autonomy = JStr(task, "autonomy", "collaborate");
        const long long durationMs = JInt(task, "durationMs", 0);

        const std::string threadTitle = PreviewLine(alias + " · " + (prompt.empty() ? taskId : prompt), 120);
        d.EnsureThreadLocked(threadId, repoPath, threadTitle, policy);

        std::string existingPayloadState;
        long long existingCreatedAt = 0;
        std::string existingRootTaskId;
        {
            SqliteStmt sel;
            if (d.Prepare("SELECT payload_state, created_at, root_task_id FROM tasks WHERE id=?", sel)) {
                BindText(sel.stmt, 1, taskId);
                if (sqlite3_step(sel.stmt) == SQLITE_ROW) {
                    existingPayloadState = RowStr(sel.stmt, 0);
                    existingCreatedAt = RowInt(sel.stmt, 1);
                    existingRootTaskId = RowStr(sel.stmt, 2);
                }
            }
        }
        const bool isNew = existingCreatedAt == 0;
        const long long createdAt = isNew ? now : existingCreatedAt;
        std::string rootTaskId = existingRootTaskId;
        if (rootTaskId.empty()) rootTaskId = parentId.empty() ? taskId : parentId;

        const long long payloadDeadline = now + d.PayloadTtlForRole(policy, role);
        const long long skeletonDeadline = now + policy.skeletonMs;
        const bool terminalNow = terminal || status == "completed" || status == "failed" ||
                                 status == "cancelled" || status == "paused";

        // Prompt content is captured once at task creation.
        std::string promptRef;
        if (isNew && !prompt.empty()) {
            const std::string rel = "storage/transcripts/" + SafeComponent(taskId, 60) + ".prompt.txt";
            if (WriteFileAtomic(d.DataPath(rel), prompt)) {
                promptRef = d.RegisterContentLocked(rel, "prompt", "text/plain");
                d.LinkContentLocked(promptRef, "task", taskId, "prompt", terminalNow, payloadDeadline, false);
            }
        }

        const std::string summary = TrimUtf8Bytes(
            PreviewLine(outputText.empty() ? (error.empty() ? prompt : error) : outputText, 1600), 1600);

        if (isNew) {
            SqliteStmt ins;
            if (d.Prepare("INSERT INTO tasks(id,thread_id,parent_task_id,root_task_id,role,alias,"
                          "extension_id,model,repo_path,status,stop_reason,error,prompt_ref,summary,"
                          "payload_state,autonomy,auto_approve,owner_host_id,created_at,started_at,"
                          "finished_at,duration_ms,payload_expires_at,expires_at,prompt_preview,archived_at) "
                          "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,'full',?,?,?,?,?,?,?,?,?,?,NULL)",
                          ins)) {
                BindText(ins.stmt, 1, taskId);
                BindText(ins.stmt, 2, threadId);
                BindText(ins.stmt, 3, parentId);
                BindText(ins.stmt, 4, rootTaskId);
                BindText(ins.stmt, 5, role);
                BindText(ins.stmt, 6, alias);
                BindText(ins.stmt, 7, extensionId);
                BindText(ins.stmt, 8, model);
                BindText(ins.stmt, 9, repoPath);
                BindText(ins.stmt, 10, status);
                BindText(ins.stmt, 11, stopReason);
                BindText(ins.stmt, 12, error);
                BindNullableText(ins.stmt, 13, promptRef, !promptRef.empty());
                BindText(ins.stmt, 14, summary);
                BindText(ins.stmt, 15, autonomy);
                sqlite3_bind_int(ins.stmt, 16, autoApprove ? 1 : 0);
                BindText(ins.stmt, 17, d.hostId);
                BindInt64(ins.stmt, 18, createdAt);
                BindInt64(ins.stmt, 19, now);
                BindNullableInt(ins.stmt, 20, now, terminalNow);
                BindInt64(ins.stmt, 21, durationMs);
                BindNullableInt(ins.stmt, 22, payloadDeadline, terminalNow);
                BindInt64(ins.stmt, 23, skeletonDeadline);
                BindText(ins.stmt, 24, PreviewLine(prompt, 500));
                sqlite3_step(ins.stmt);
            }
        } else {
            SqliteStmt upd;
            if (d.Prepare("UPDATE tasks SET status=?, stop_reason=?, error=?, model=?, repo_path=?, "
                          "summary=?, duration_ms=?, auto_approve=?, autonomy=?, "
                          "finished_at=CASE WHEN ? THEN ? ELSE finished_at END, "
                          "payload_expires_at=CASE WHEN ? THEN ? ELSE payload_expires_at END, "
                          "expires_at=CASE WHEN archived_at IS NULL AND ? THEN ? ELSE expires_at END, "
                          "owner_host_id=? WHERE id=?",
                          upd)) {
                BindText(upd.stmt, 1, status);
                BindText(upd.stmt, 2, stopReason);
                BindText(upd.stmt, 3, error);
                BindText(upd.stmt, 4, model);
                BindText(upd.stmt, 5, repoPath);
                BindText(upd.stmt, 6, summary);
                BindInt64(upd.stmt, 7, durationMs);
                sqlite3_bind_int(upd.stmt, 8, autoApprove ? 1 : 0);
                BindText(upd.stmt, 9, autonomy);
                sqlite3_bind_int(upd.stmt, 10, terminalNow ? 1 : 0);
                BindInt64(upd.stmt, 11, now);
                sqlite3_bind_int(upd.stmt, 12, terminalNow ? 1 : 0);
                BindInt64(upd.stmt, 13, payloadDeadline);
                sqlite3_bind_int(upd.stmt, 14, terminalNow ? 1 : 0);
                BindInt64(upd.stmt, 15, skeletonDeadline);
                BindText(upd.stmt, 16, d.hostId);
                BindText(upd.stmt, 17, taskId);
                sqlite3_step(upd.stmt);
            }
        }

        if (isNew) {
            d.UpsertNodeLocked("node_" + taskId + "_start", threadId, taskId, "", "task_start",
                               "completed", alias + " · task start", PreviewLine(prompt, 600), role,
                               alias, extensionId, model, promptRef, "", createdAt,
                               skeletonDeadline, true);
        }
        if (status == "waiting_permission" && task.contains("pendingPermission") &&
            task["pendingPermission"].is_object()) {
            const json& perm = task["pendingPermission"];
            const std::string title = JStr(perm, "title", "permission");
            d.UpsertNodeLocked("node_" + taskId + "_permission", threadId, taskId,
                               "node_" + taskId + "_start", "permission", "waiting",
                               PreviewLine(title, 160), PreviewLine(JStr(perm, "description", title), 600),
                               role, alias, extensionId, model, "", "", now, skeletonDeadline, true);
        }

        if (terminalNow) {
            d.EnsureThreadLocked(threadId, repoPath, threadTitle, policy);
            // Register output/thought files written by the streaming worker, or fall back
            // to bounded snapshot text.
            std::string outputRef, thoughtRef;
            const std::string outRel = "storage/transcripts/" + SafeComponent(taskId, 60) + ".output.log";
            const std::string thoughtRel = "storage/transcripts/" + SafeComponent(taskId, 60) + ".thought.log";
            const std::string promptRel = "storage/transcripts/" + SafeComponent(taskId, 60) + ".prompt.txt";
            std::error_code ec;
            if (fs::exists(d.DataPath(promptRel), ec) && fs::file_size(d.DataPath(promptRel), ec) > 0) {
                promptRef = d.RegisterContentLocked(promptRel, "prompt", "text/plain");
                d.LinkContentLocked(promptRef, "task", taskId, "prompt", true, payloadDeadline, false);
            }
            if (fs::exists(d.DataPath(outRel), ec) && fs::file_size(d.DataPath(outRel), ec) > 0) {
                outputRef = d.RegisterContentLocked(outRel, "output", "text/plain");
                d.LinkContentLocked(outputRef, "task", taskId, "output", true, payloadDeadline, false);
            } else if (!outputText.empty()) {
                if (WriteFileAtomic(d.DataPath(outRel), outputText)) {
                    outputRef = d.RegisterContentLocked(outRel, "output", "text/plain");
                    d.LinkContentLocked(outputRef, "task", taskId, "output", true, payloadDeadline, false);
                }
            }
            if (fs::exists(d.DataPath(thoughtRel), ec) && fs::file_size(d.DataPath(thoughtRel), ec) > 0) {
                thoughtRef = d.RegisterContentLocked(thoughtRel, "thought", "text/plain");
                d.LinkContentLocked(thoughtRef, "task", taskId, "thought", true, payloadDeadline, false);
            } else if (!thoughtText.empty()) {
                if (WriteFileAtomic(d.DataPath(thoughtRel), thoughtText)) {
                    thoughtRef = d.RegisterContentLocked(thoughtRel, "thought", "text/plain");
                    d.LinkContentLocked(thoughtRef, "task", taskId, "thought", true, payloadDeadline, false);
                }
            }
            if (promptRef.empty()) {
                SqliteStmt psel;
                if (d.Prepare("SELECT prompt_ref FROM tasks WHERE id=?", psel)) {
                    BindText(psel.stmt, 1, taskId);
                    if (sqlite3_step(psel.stmt) == SQLITE_ROW && sqlite3_column_type(psel.stmt, 0) != SQLITE_NULL) {
                        promptRef = RowStr(psel.stmt, 0);
                    }
                }
            }
            {
                SqliteStmt upd;
                if (d.Prepare("UPDATE tasks SET output_ref=?, thought_ref=?, prompt_ref=COALESCE(prompt_ref,?) "
                              "WHERE id=?",
                              upd)) {
                    BindNullableText(upd.stmt, 1, outputRef, !outputRef.empty());
                    BindNullableText(upd.stmt, 2, thoughtRef, !thoughtRef.empty());
                    BindNullableText(upd.stmt, 3, promptRef, !promptRef.empty());
                    BindText(upd.stmt, 4, taskId);
                    sqlite3_step(upd.stmt);
                }
            }
            const std::string endTitle = alias + " · " + status;
            const std::string endSummary = TrimUtf8Bytes(
                error.empty() ? PreviewLine(outputText, 800) : PreviewLine(error, 800), 800);
            d.UpsertNodeLocked("node_" + taskId + "_end", threadId, taskId, "node_" + taskId + "_start",
                               "task_end", status, endTitle, endSummary, role, alias, extensionId,
                               model, outputRef, outputRef, now, skeletonDeadline, true);

            // Usage raw + daily aggregate.
            json usage = task.contains("usage") && task["usage"].is_object() ? task["usage"] : json::object();
            const long long used = JInt(usage, "used", 0);
            const long long contextSize = JInt(usage, "size", 0);
            double costAmount = 0.0;
            std::string currency;
            if (usage.contains("cost") && usage["cost"].is_object()) {
                costAmount = usage["cost"].value("amount", 0.0);
                currency = JStr(usage["cost"], "currency");
            }
            const bool failed = status == "failed" || status == "cancelled";
            bool usageExists = false;
            {
                SqliteStmt chk;
                if (d.Prepare("SELECT COUNT(*) FROM usage_records WHERE id=?", chk)) {
                    BindText(chk.stmt, 1, taskId);
                    if (sqlite3_step(chk.stmt) == SQLITE_ROW) usageExists = RowInt(chk.stmt, 0) > 0;
                }
            }
            {
                SqliteStmt ins;
                if (d.Prepare("INSERT INTO usage_records(id,task_id,thread_id,alias,extension_id,model,"
                              "repo_path,status,duration_ms,input_tokens,output_tokens,total_tokens,"
                              "context_size,cost_amount,currency,created_at,expires_at) "
                              "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) "
                              "ON CONFLICT(id) DO UPDATE SET status=excluded.status,duration_ms=excluded.duration_ms,"
                              "total_tokens=excluded.total_tokens,context_size=excluded.context_size,"
                              "cost_amount=excluded.cost_amount",
                              ins)) {
                    BindText(ins.stmt, 1, taskId);
                    BindText(ins.stmt, 2, taskId);
                    BindText(ins.stmt, 3, threadId);
                    BindText(ins.stmt, 4, alias);
                    BindText(ins.stmt, 5, extensionId);
                    BindText(ins.stmt, 6, model);
                    BindText(ins.stmt, 7, repoPath);
                    BindText(ins.stmt, 8, status);
                    BindInt64(ins.stmt, 9, durationMs);
                    BindInt64(ins.stmt, 10, 0);
                    BindInt64(ins.stmt, 11, 0);
                    BindInt64(ins.stmt, 12, used);
                    BindInt64(ins.stmt, 13, contextSize);
                    sqlite3_bind_double(ins.stmt, 14, costAmount);
                    BindText(ins.stmt, 15, currency);
                    BindInt64(ins.stmt, 16, now);
                    BindInt64(ins.stmt, 17, skeletonDeadline);
                    sqlite3_step(ins.stmt);
                }
            }
            if (!usageExists) {
                std::time_t t = static_cast<std::time_t>(now / 1000);
                std::tm tm{};
                localtime_s(&tm, &t);
                char dayBuf[16] = {};
                std::strftime(dayBuf, sizeof(dayBuf), "%Y-%m-%d", &tm);
                SqliteStmt ins;
                if (d.Prepare("INSERT INTO usage_daily(day,alias,extension_id,model,repo_path,tasks,failed,"
                              "duration_ms,input_tokens,output_tokens,total_tokens,cost_amount,currency) "
                              "VALUES(?,?,?,?,?,1,?,?,0,0,?,?,?) ON CONFLICT(day,alias,extension_id,model,repo_path) "
                              "DO UPDATE SET tasks=usage_daily.tasks+1, failed=usage_daily.failed+excluded.failed,"
                              "duration_ms=usage_daily.duration_ms+excluded.duration_ms,"
                              "total_tokens=usage_daily.total_tokens+excluded.total_tokens,"
                              "cost_amount=usage_daily.cost_amount+excluded.cost_amount",
                              ins)) {
                    BindText(ins.stmt, 1, dayBuf);
                    BindText(ins.stmt, 2, alias);
                    BindText(ins.stmt, 3, extensionId);
                    BindText(ins.stmt, 4, model);
                    BindText(ins.stmt, 5, repoPath);
                    sqlite3_bind_int(ins.stmt, 6, failed ? 1 : 0);
                    BindInt64(ins.stmt, 7, durationMs);
                    BindInt64(ins.stmt, 8, used);
                    sqlite3_bind_double(ins.stmt, 9, costAmount);
                    BindText(ins.stmt, 10, currency);
                    sqlite3_step(ins.stmt);
                }
            }
            // Index output into global grep cache (bounded by policy in GrepIndexLocked).
            if (!outputText.empty()) {
                d.GrepIndexLocked("task", taskId, alias + " · " + repoPath,
                                  outputText, "text/plain");
            }
            d.WriteGlobalStateLocked();
        }
    } catch (const std::exception& error) {
        Log(std::string("agent_index SyncTaskSnapshot error: ") + error.what());
    }
}

json AgentIndex::SyncContext(const json& snapshots) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) throw std::runtime_error("agent index not ready");
    const RetentionPolicy policy = d.LoadRetention();
    json list = json::array();
    if (snapshots.is_array()) list = snapshots;
    else if (snapshots.is_object() && snapshots.contains("snapshots") && snapshots["snapshots"].is_array()) {
        list = snapshots["snapshots"];
    }
    const long long now = NowMs();
    const long long skeletonDeadline = now + policy.skeletonMs;
    int count = 0;
    for (const auto& snap : list) {
        if (!snap.is_object()) continue;
        std::string threadId = JStr(snap, "threadId");
        if (threadId.empty()) threadId = JStr(snap, "id");
        if (threadId.empty()) continue;
        d.EnsureThreadLocked(threadId, JStr(snap, "repoPath"), "", policy);
        const std::string id = "ctx_" + SafeComponent(threadId, 60);
        const std::string pinned = JStr(snap, "pinned");
        const std::string digest = JStr(snap, "digest");
        json covered = json::array();
        if (snap.contains("coveredIds") && snap["coveredIds"].is_array()) covered = snap["coveredIds"];
        else if (snap.contains("coveredTaskIds") && snap["coveredTaskIds"].is_array()) covered = snap["coveredTaskIds"];
        const long long turns = JInt(snap, "turns", static_cast<long long>(covered.size()));
        const long long tokens = JInt(snap, "tokenEstimate", 0);
        const long long createdAt = JInt(snap, "createdAt", now);
        std::string pinnedRef, digestRef;
        const std::string safeThread = SafeComponent(threadId, 60);
        if (!pinned.empty()) {
            const std::string rel = "storage/context/" + safeThread + ".pinned.txt";
            if (WriteFileAtomic(d.DataPath(rel), pinned)) {
                pinnedRef = d.RegisterContentLocked(rel, "context", "text/plain");
                d.LinkContentLocked(pinnedRef, "context_snapshot", id, "pinned", true, skeletonDeadline, false);
            }
        }
        if (!digest.empty()) {
            const std::string rel = "storage/context/" + safeThread + ".digest.txt";
            if (WriteFileAtomic(d.DataPath(rel), digest)) {
                digestRef = d.RegisterContentLocked(rel, "context", "text/plain");
                d.LinkContentLocked(digestRef, "context_snapshot", id, "digest", true, skeletonDeadline, false);
            }
        }
        {
            SqliteStmt st;
            if (d.Prepare("INSERT INTO context_snapshots(id,thread_id,node_id,pinned_ref,digest_ref,covered_ids,"
                          "turns,token_estimate,created_at,expires_at,archived_at) VALUES(?,?,'',?,?,?,?,?,?,?,NULL) "
                          "ON CONFLICT(id) DO UPDATE SET pinned_ref=excluded.pinned_ref, digest_ref=excluded.digest_ref, "
                          "covered_ids=excluded.covered_ids, turns=excluded.turns, token_estimate=excluded.token_estimate, "
                          "created_at=excluded.created_at, expires_at=CASE WHEN context_snapshots.archived_at IS NULL "
                          "THEN excluded.expires_at ELSE NULL END",
                          st)) {
                BindText(st.stmt, 1, id);
                BindText(st.stmt, 2, threadId);
                BindNullableText(st.stmt, 3, pinnedRef, !pinnedRef.empty());
                BindNullableText(st.stmt, 4, digestRef, !digestRef.empty());
                BindText(st.stmt, 5, covered.dump());
                BindInt64(st.stmt, 6, turns);
                BindInt64(st.stmt, 7, tokens);
                BindInt64(st.stmt, 8, createdAt > 0 ? createdAt : now);
                BindInt64(st.stmt, 9, skeletonDeadline);
                sqlite3_step(st.stmt);
            }
        }
        ++count;
    }
    d.WriteGlobalStateLocked();
    return json{{"ok", true}, {"count", count}};
}

json AgentIndex::GetContext(const std::string& threadId) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) throw std::runtime_error("agent index not ready");
    SqliteStmt st;
    if (!d.Prepare("SELECT * FROM context_snapshots WHERE thread_id=? ORDER BY created_at DESC LIMIT 1", st)) {
        return json{{"context", nullptr}};
    }
    BindText(st.stmt, 1, threadId);
    if (sqlite3_step(st.stmt) != SQLITE_ROW) return json{{"context", nullptr}};
    json row = RowJson(st.stmt);
    const std::string pinnedRef = row.value("pinnedRef", "");
    const std::string digestRef = row.value("digestRef", "");
    row["pinned"] = d.ReadContentFileByRefLocked(pinnedRef);
    row["digest"] = d.ReadContentFileByRefLocked(digestRef);
    if (row.contains("coveredIds") && row["coveredIds"].is_string()) {
        const json parsed = json::parse(row["coveredIds"].get<std::string>(), nullptr, false);
        if (!parsed.is_discarded()) row["coveredIds"] = parsed;
    }
    return json{{"context", row}};
}

json AgentIndex::RecordCompaction(const json& params) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) throw std::runtime_error("agent index not ready");
    const std::string threadId = JStr(params, "threadId");
    if (threadId.empty()) throw std::runtime_error("threadId is required");
    const RetentionPolicy policy = d.LoadRetention();
    const long long now = NowMs();
    const std::string id = "cmp_" + RandomId();
    std::string digestRef;
    const std::string digest = JStr(params, "digest");
    if (!digest.empty()) {
        const std::string rel = "storage/context/cmp_" + SafeComponent(id, 40) + ".txt";
        if (WriteFileAtomic(d.DataPath(rel), digest)) {
            digestRef = d.RegisterContentLocked(rel, "context", "text/plain");
            d.LinkContentLocked(digestRef, "context_snapshot", id, "digest", true, now + policy.skeletonMs, false);
        }
    }
    json folded = json::array();
    if (params.contains("foldedNodeIds") && params["foldedNodeIds"].is_array()) folded = params["foldedNodeIds"];
    SqliteStmt st;
    if (!d.Prepare("INSERT INTO compaction_records(id,thread_id,from_node_id,to_node_id,folded_node_ids,"
                   "digest_ref,tokens_before,tokens_after,created_at,expires_at,archived_at) "
                   "VALUES(?,?,?,?,?,?,?,?,?,?,NULL)",
                   st)) {
        throw std::runtime_error("failed to record compaction");
    }
    BindText(st.stmt, 1, id);
    BindText(st.stmt, 2, threadId);
    BindText(st.stmt, 3, JStr(params, "fromNodeId"));
    BindText(st.stmt, 4, JStr(params, "toNodeId"));
    BindText(st.stmt, 5, folded.dump());
    BindNullableText(st.stmt, 6, digestRef, !digestRef.empty());
    BindInt64(st.stmt, 7, JInt(params, "tokensBefore", 0));
    BindInt64(st.stmt, 8, JInt(params, "tokensAfter", 0));
    BindInt64(st.stmt, 9, now);
    BindInt64(st.stmt, 10, now + policy.skeletonMs);
    sqlite3_step(st.stmt);
    return json{{"ok", true}, {"id", id}, {"expiresAt", now + policy.skeletonMs}};
}

namespace {

constexpr long long kCheckpointMaxPatchBytes = 8LL * 1024 * 1024;
constexpr long long kCheckpointMaxFileBytes = 2LL * 1024 * 1024;
constexpr long long kCheckpointMaxUntrackedBytes = 8LL * 1024 * 1024;

bool IsSafeCheckpointPath(const std::string& raw) {
    if (raw.empty() || raw.size() > 1024) return false;
    if (raw.find('\0') != std::string::npos) return false;
    if (raw.front() == '/' || raw.front() == '\\') return false;
    if (raw.find(':') != std::string::npos) return false;
    std::string path = raw;
    std::replace(path.begin(), path.end(), '\\', '/');
    if (path.empty()) return false;
    size_t start = 0;
    while (start <= path.size()) {
        const size_t slash = path.find('/', start);
        const std::string segment =
            slash == std::string::npos ? path.substr(start) : path.substr(start, slash - start);
        if (segment.empty() || segment == "." || segment == "..") return false;
        if (slash == std::string::npos) break;
        start = slash + 1;
    }
    return true;
}

std::string NormalizeCheckpointPath(std::string path) {
    std::replace(path.begin(), path.end(), '\\', '/');
    return path;
}

std::string Base64Encode(const std::string& bytes) {
    static constexpr char kTable[] =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    out.reserve(((bytes.size() + 2) / 3) * 4);
    size_t i = 0;
    while (i + 3 <= bytes.size()) {
        const unsigned int v = (static_cast<unsigned char>(bytes[i]) << 16) |
                               (static_cast<unsigned char>(bytes[i + 1]) << 8) |
                               static_cast<unsigned char>(bytes[i + 2]);
        out.push_back(kTable[(v >> 18) & 63]);
        out.push_back(kTable[(v >> 12) & 63]);
        out.push_back(kTable[(v >> 6) & 63]);
        out.push_back(kTable[v & 63]);
        i += 3;
    }
    if (i < bytes.size()) {
        unsigned int v = static_cast<unsigned char>(bytes[i]) << 16;
        if (i + 1 < bytes.size()) v |= static_cast<unsigned char>(bytes[i + 1]) << 8;
        out.push_back(kTable[(v >> 18) & 63]);
        out.push_back(kTable[(v >> 12) & 63]);
        out.push_back(i + 1 < bytes.size() ? kTable[(v >> 6) & 63] : '=');
        out.push_back('=');
    }
    return out;
}

bool Base64Decode(const std::string& input, std::string& out) {
    out.clear();
    std::vector<int> table(256, -1);
    static constexpr char kChars[] =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    for (int i = 0; i < 64; ++i) table[static_cast<unsigned char>(kChars[i])] = i;
    unsigned int buffer = 0;
    int bits = 0;
    int padding = 0;
    for (unsigned char ch : input) {
        if (ch == '\r' || ch == '\n' || ch == ' ' || ch == '\t') continue;
        if (ch == '=') {
            ++padding;
            continue;
        }
        if (padding > 0) return false;
        const int value = table[ch];
        if (value < 0) return false;
        buffer = (buffer << 6) | static_cast<unsigned int>(value);
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out.push_back(static_cast<char>((buffer >> bits) & 0xFF));
        }
    }
    return bits < 6;
}

bool IsHexOid(const std::string& oid) {
    if (oid.size() < 4 || oid.size() > 64) return false;
    for (unsigned char ch : oid) {
        if (!((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') ||
              (ch >= 'A' && ch <= 'F'))) {
            return false;
        }
    }
    return true;
}

std::string CheckpointSnapshotRef(const json& row) {
    std::string ref = JStr(row, "snapshotRef");
    if (ref.empty()) ref = JStr(row, "dirtyPatchRef");
    return ref;
}

json CaptureWorktreeState(const std::string& repoPath, const std::string& phase, long long capturedAt,
                          long long maxFileBytesIn, long long maxTotalBytesIn,
                          long long maxPatchBytesIn, std::string& error) {
    error.clear();
    const fs::path root = PathFromUtf8(repoPath);
    std::error_code ec;
    if (repoPath.empty() || !fs::exists(root, ec) || !fs::is_directory(root, ec) ||
        !fs::exists(root / L".git", ec)) {
        error = "repository not found: " + repoPath;
        return nullptr;
    }
    const long long maxFileBytes = std::clamp<long long>(
        maxFileBytesIn > 0 ? maxFileBytesIn : kCheckpointMaxFileBytes, 1, 64LL * 1024 * 1024);
    const long long maxTotalBytes = std::clamp<long long>(
        maxTotalBytesIn > 0 ? maxTotalBytesIn : kCheckpointMaxUntrackedBytes, 1, 64LL * 1024 * 1024);
    const long long maxPatchBytes = std::clamp<long long>(
        maxPatchBytesIn > 0 ? maxPatchBytesIn : kCheckpointMaxPatchBytes, 1, 32LL * 1024 * 1024);
    const GitResult headRes = RunGitRead(repoPath, {"rev-parse", "HEAD"}, 30000);
    if (!headRes.ok) {
        error = "cannot resolve HEAD in repository: " + repoPath;
        return nullptr;
    }
    const std::string headOid = Trim(headRes.output);
    const GitResult branchRes = RunGitRead(repoPath, {"branch", "--show-current"}, 30000);
    std::string branch = Trim(branchRes.output);
    if (branch.empty()) branch = "HEAD";

    std::vector<std::string> warnings;
    std::set<std::string> warningSeen;
    auto addWarning = [&](const std::string& warning) {
        if (warningSeen.insert(warning).second) warnings.push_back(warning);
    };
    bool restoreAvailable = true;
    bool truncated = false;
    json files = json::array();
    const GitResult statusRes =
        RunGitRead(repoPath, {"status", "--porcelain=v1", "-z", "--untracked-files=all"}, 30000);
    if (statusRes.ok) {
        const std::string& out = statusRes.output;
        std::vector<std::string> entries;
        size_t pos = 0;
        while (pos < out.size()) {
            size_t nul = out.find('\0', pos);
            if (nul == std::string::npos) nul = out.size();
            entries.push_back(out.substr(pos, nul - pos));
            pos = nul + 1;
        }
        for (size_t i = 0; i < entries.size(); ++i) {
            const std::string& entry = entries[i];
            if (entry.size() < 4) continue;
            const std::string xy = entry.substr(0, 2);
            std::string rel = NormalizeCheckpointPath(entry.substr(3));
            if (xy[0] == 'R' || xy[0] == 'C' || xy[1] == 'R' || xy[1] == 'C') {
                if (i + 1 < entries.size()) ++i;
            }
            const bool conflict = xy == "DD" || xy == "AU" || xy == "UD" || xy == "UA" ||
                                  xy == "DU" || xy == "AA" || xy == "UU";
            if (conflict) {
                restoreAvailable = false;
                addWarning("unmerged path cannot be snapshotted: " + rel);
            }
            files.push_back(json{{"path", rel},
                                 {"xy", xy},
                                 {"conflict", conflict},
                                 {"staged", xy[0] != ' ' && xy[0] != '?'},
                                 {"untracked", xy == "??"}});
        }
    } else {
        error = "git status failed: " + statusRes.Text();
        return nullptr;
    }

    const GitResult stagedRes =
        RunGitRead(repoPath, {"diff", "--cached", "--binary", "--no-color", "--no-ext-diff"}, 60000);
    const GitResult dirtyRes =
        RunGitRead(repoPath, {"diff", "--binary", "--no-color", "--no-ext-diff"}, 60000);
    std::string stagedPatch = stagedRes.ok ? stagedRes.output : std::string();
    std::string dirtyPatch = dirtyRes.ok ? dirtyRes.output : std::string();
    if (!stagedRes.ok) {
        addWarning("staged diff failed: " + stagedRes.Text());
        restoreAvailable = false;
    }
    if (!dirtyRes.ok) {
        addWarning("unstaged diff failed: " + dirtyRes.Text());
        restoreAvailable = false;
    }
    if (stagedRes.truncated || static_cast<long long>(stagedPatch.size()) > maxPatchBytes) {
        truncated = true;
        restoreAvailable = false;
        addWarning("staged patch exceeds checkpoint limit");
        stagedPatch.clear();
    }
    if (dirtyRes.truncated || static_cast<long long>(dirtyPatch.size()) > maxPatchBytes) {
        truncated = true;
        restoreAvailable = false;
        addWarning("unstaged patch exceeds checkpoint limit");
        dirtyPatch.clear();
    }

    json untracked = json::object();
    long long untrackedTotal = 0;
    int untrackedCount = 0;
    const GitResult untrackedRes =
        RunGitRead(repoPath, {"ls-files", "--others", "--exclude-standard", "-z"}, 30000);
    if (untrackedRes.ok) {
        const std::string& out = untrackedRes.output;
        size_t pos = 0;
        while (pos < out.size()) {
            size_t nul = out.find('\0', pos);
            if (nul == std::string::npos) nul = out.size();
            std::string rel = NormalizeCheckpointPath(out.substr(pos, nul - pos));
            pos = nul + 1;
            if (rel.empty()) continue;
            if (!IsSafeCheckpointPath(rel)) {
                addWarning("unsafe untracked path skipped: " + rel);
                restoreAvailable = false;
                continue;
            }
            const fs::path full = root / PathFromUtf8(rel);
            std::error_code fec;
            if (!fs::exists(full, fec) || fs::is_symlink(full, fec) ||
                !fs::is_regular_file(full, fec)) {
                addWarning("untracked entry is not a regular file: " + rel);
                restoreAvailable = false;
                continue;
            }
            const auto size = static_cast<long long>(fs::file_size(full, fec));
            if (fec) {
                addWarning("cannot stat untracked file: " + rel);
                restoreAvailable = false;
                continue;
            }
            if (size > maxFileBytes) {
                truncated = true;
                restoreAvailable = false;
                addWarning("untracked file exceeds per-file snapshot limit: " + rel + " (" +
                           std::to_string(size) + " bytes)");
                continue;
            }
            if (untrackedTotal + size > maxTotalBytes) {
                truncated = true;
                restoreAvailable = false;
                addWarning("untracked snapshot exceeds total limit at: " + rel);
                break;
            }
            const std::string bytes = ReadFileUtf8(full);
            if (bytes.size() != static_cast<size_t>(size)) {
                addWarning("cannot read untracked file: " + rel);
                restoreAvailable = false;
                continue;
            }
            untracked[rel] = json{{"encoding", "base64"},
                                  {"content", Base64Encode(bytes)},
                                  {"size", size},
                                  {"sha256", Sha256String(bytes)}};
            untrackedTotal += size;
            ++untrackedCount;
        }
    } else {
        addWarning("cannot list untracked files: " + untrackedRes.Text());
        restoreAvailable = false;
    }
    json warningJson = json::array();
    for (const auto& warning : warnings) warningJson.push_back(warning);
    return json{
        {"schemaVersion", 2},
        {"kind", "worktree-capture"},
        {"phase", phase},
        {"repoPath", repoPath},
        {"capturedAt", capturedAt > 0 ? capturedAt : NowMs()},
        {"headOid", headOid},
        {"branch", branch},
        {"files", files},
        {"fileCount", files.size()},
        {"stagedPatch", stagedPatch},
        {"dirtyPatch", dirtyPatch},
        {"stagedPatchBytes", stagedPatch.size()},
        {"dirtyPatchBytes", dirtyPatch.size()},
        {"untrackedFiles", untracked},
        {"untrackedCount", untrackedCount},
        {"untrackedBytes", untrackedTotal},
        {"warnings", warningJson},
        {"truncated", truncated},
        {"restoreAvailable", restoreAvailable},
        {"maxFileBytes", maxFileBytes},
        {"maxTotalBytes", maxTotalBytes},
        {"maxPatchBytes", maxPatchBytes},
    };
}

}  // namespace

json AgentIndex::CaptureCheckpoint(const json& params) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) throw std::runtime_error("agent index not ready");
    const std::string repoPath = Trim(JStr(params, "repoPath"));
    if (repoPath.empty()) throw std::runtime_error("repoPath is required");
    const std::string phase = Trim(JStr(params, "phase", "baseline"));
    const long long capturedAt =
        JInt(params, "capturedAt", 0) > 0 ? JInt(params, "capturedAt", 0) : NowMs();
    std::string error;
    const json capture = CaptureWorktreeState(
        repoPath, phase, capturedAt, JInt(params, "maxFileBytes", kCheckpointMaxFileBytes),
        JInt(params, "maxTotalBytes", kCheckpointMaxUntrackedBytes),
        JInt(params, "maxPatchBytes", kCheckpointMaxPatchBytes), error);
    if (!capture.is_object()) throw std::runtime_error(error.empty() ? "checkpoint capture failed" : error);
    const std::string captureId = "cap_" + RandomId();
    const std::string rel = "storage/checkpoints/captures/" + SafeComponent(captureId, 80) + ".json";
    if (!WriteFileAtomic(d.DataPath(rel), capture.dump(2))) {
        throw std::runtime_error("failed to write checkpoint capture");
    }
    return json{
        {"ok", true},
        {"captureId", captureId},
        {"phase", phase},
        {"repoPath", repoPath},
        {"headOid", capture.value("headOid", "")},
        {"branch", capture.value("branch", "")},
        {"capturedAt", capture.value("capturedAt", capturedAt)},
        {"files", capture.value("files", json::array())},
        {"fileCount", capture.value("fileCount", 0)},
        {"stagedPatchBytes", capture.value("stagedPatchBytes", 0)},
        {"dirtyPatchBytes", capture.value("dirtyPatchBytes", 0)},
        {"untrackedCount", capture.value("untrackedCount", 0)},
        {"untrackedBytes", capture.value("untrackedBytes", 0)},
        {"warnings", capture.value("warnings", json::array())},
        {"truncated", capture.value("truncated", false)},
        {"restoreAvailable", capture.value("restoreAvailable", false)},
    };
}

std::string AgentIndex::FindCheckpointForNode(const std::string& nodeIdIn, json* nodeOut) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready || Trim(nodeIdIn).empty()) return {};
    const std::string nodeId = Trim(nodeIdIn);
    json node = json::object();
    {
        SqliteStmt st;
        if (!d.Prepare("SELECT * FROM nodes WHERE id=?", st)) return {};
        BindText(st.stmt, 1, nodeId);
        if (sqlite3_step(st.stmt) != SQLITE_ROW) return {};
        node = RowJson(st.stmt);
    }
    if (nodeOut) *nodeOut = node;
    auto checkpointExists = [&](const std::string& id) -> bool {
        if (id.empty()) return false;
        SqliteStmt st;
        if (!d.Prepare("SELECT 1 FROM checkpoints WHERE id=?", st)) return false;
        BindText(st.stmt, 1, id);
        return sqlite3_step(st.stmt) == SQLITE_ROW;
    };
    const std::string direct = JStr(node, "checkpointId");
    if (checkpointExists(direct)) return direct;
    const std::string taskId = JStr(node, "taskId");
    if (!taskId.empty()) {
        SqliteStmt st;
        if (d.Prepare("SELECT id FROM checkpoints WHERE task_id=? ORDER BY created_at DESC LIMIT 1",
                      st)) {
            BindText(st.stmt, 1, taskId);
            if (sqlite3_step(st.stmt) == SQLITE_ROW) {
                const std::string id = RowStr(st.stmt, 0);
                if (checkpointExists(id)) return id;
            }
        }
    }
    const std::string threadId = JStr(node, "threadId");
    const long long createdAt = node.value("createdAt", 0LL);
    if (!threadId.empty() && createdAt > 0) {
        SqliteStmt st;
        if (d.Prepare("SELECT id FROM checkpoints WHERE thread_id=? AND created_at<=? "
                      "ORDER BY created_at DESC LIMIT 1",
                      st)) {
            BindText(st.stmt, 1, threadId);
            BindInt64(st.stmt, 2, createdAt);
            if (sqlite3_step(st.stmt) == SQLITE_ROW) {
                const std::string id = RowStr(st.stmt, 0);
                if (checkpointExists(id)) return id;
            }
        }
    }
    if (!threadId.empty()) {
        SqliteStmt st;
        if (d.Prepare("SELECT id FROM checkpoints WHERE thread_id=? ORDER BY created_at DESC LIMIT 1",
                      st)) {
            BindText(st.stmt, 1, threadId);
            if (sqlite3_step(st.stmt) == SQLITE_ROW) {
                const std::string id = RowStr(st.stmt, 0);
                if (checkpointExists(id)) return id;
            }
        }
    }
    return {};
}

json AgentIndex::SyncCheckpoint(const json& params) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) throw std::runtime_error("agent index not ready");
    const std::string taskId = Trim(JStr(params, "taskId"));
    if (taskId.empty()) throw std::runtime_error("taskId is required");
    const RetentionPolicy policy = d.LoadRetention();
    const long long now = NowMs();
    std::string threadId = Trim(JStr(params, "threadId"));
    std::string role = "main";
    std::string repoPath = Trim(JStr(params, "repoPath"));
    {
        SqliteStmt sel;
        if (d.Prepare("SELECT thread_id, role, repo_path FROM tasks WHERE id=?", sel)) {
            BindText(sel.stmt, 1, taskId);
            if (sqlite3_step(sel.stmt) == SQLITE_ROW) {
                if (threadId.empty()) threadId = RowStr(sel.stmt, 0);
                role = RowStr(sel.stmt, 1);
                if (repoPath.empty()) repoPath = RowStr(sel.stmt, 2);
            }
        }
    }
    if (threadId.empty()) throw std::runtime_error("thread for task not found: " + taskId);
    d.EnsureThreadLocked(threadId, repoPath, "", policy);
    const std::string checkpointId = "chk_" + SafeComponent(taskId, 60);
    const long long skeletonDeadline = now + policy.skeletonMs;
    const long long payloadDeadline = now + d.PayloadTtlForRole(policy, role);

    json row = json::object();
    {
        SqliteStmt sel;
        if (d.Prepare("SELECT * FROM checkpoints WHERE id=?", sel)) {
            BindText(sel.stmt, 1, checkpointId);
            if (sqlite3_step(sel.stmt) == SQLITE_ROW) row = RowJson(sel.stmt);
        }
    }
    json snapshot = json::object();
    if (!row.empty()) {
        const std::string oldText = d.ReadContentFileByRefLocked(CheckpointSnapshotRef(row));
        if (!oldText.empty()) {
            const json parsed = json::parse(oldText, nullptr, false);
            if (!parsed.is_discarded() && parsed.is_object()) snapshot = parsed;
        }
    }
    if (repoPath.empty() && row.is_object()) repoPath = row.value("worktreePath", "");

    auto loadCaptureFile = [&](const std::string& id) -> json {
        if (id.empty()) return nullptr;
        const std::string safe = SafeComponent(id, 80);
        if (safe != id) throw std::runtime_error("invalid checkpoint capture id: " + id);
        const std::string rel = "storage/checkpoints/captures/" + safe + ".json";
        const fs::path full = d.DataPath(rel);
        std::error_code ec;
        if (!fs::exists(full, ec)) return nullptr;
        const std::string text = ReadFileUtf8(full);
        json capture = json::parse(text, nullptr, false);
        if (capture.is_discarded() || !capture.is_object()) {
            throw std::runtime_error("invalid checkpoint capture file: " + id);
        }
        fs::remove(full, ec);
        return capture;
    };

    const bool completing = JInt(params, "completedAt", 0) > 0;
    std::string baselineCaptureId = Trim(JStr(params, "baselineCaptureId"));
    if (baselineCaptureId.empty() && !completing) baselineCaptureId = Trim(JStr(params, "captureId"));
    if (!baselineCaptureId.empty()) {
        const json captured = loadCaptureFile(baselineCaptureId);
        if (captured.is_object()) snapshot["baseline"] = captured;
    }
    if (params.contains("baselineCapture") && params["baselineCapture"].is_object()) {
        snapshot["baseline"] = params["baselineCapture"];
    }
    const bool hasBaselineCapture =
        snapshot.contains("baseline") && snapshot["baseline"].is_object();
    const json baseline = hasBaselineCapture ? snapshot["baseline"] : json::object();

    std::string baseHeadOid = Trim(JStr(params, "baseHeadOid"));
    if (baseHeadOid.empty() && hasBaselineCapture) baseHeadOid = baseline.value("headOid", "");
    if (baseHeadOid.empty() && row.is_object()) baseHeadOid = row.value("gitHeadOid", "");
    std::string baseBranch = Trim(JStr(params, "baseBranch"));
    if (baseBranch.empty() && hasBaselineCapture) baseBranch = baseline.value("branch", "");
    if (baseBranch.empty() && row.is_object()) baseBranch = row.value("gitBranch", "");
    if (repoPath.empty() && hasBaselineCapture) repoPath = baseline.value("repoPath", "");

    snapshot["schemaVersion"] = 2;
    snapshot["repoPath"] = repoPath;
    snapshot["baseHeadOid"] = baseHeadOid;
    snapshot["baseBranch"] = baseBranch;
    if (params.contains("baseDirtyPaths") && params["baseDirtyPaths"].is_array()) {
        snapshot["baseDirtyPaths"] = params["baseDirtyPaths"];
    } else if (!snapshot.contains("baseDirtyPaths") || !snapshot["baseDirtyPaths"].is_array()) {
        snapshot["baseDirtyPaths"] = json::array();
    }
    if (params.contains("baseFileSnapshots") && params["baseFileSnapshots"].is_object()) {
        snapshot["baseFileSnapshots"] = params["baseFileSnapshots"];
    } else if (!snapshot.contains("baseFileSnapshots") || !snapshot["baseFileSnapshots"].is_object()) {
        snapshot["baseFileSnapshots"] = json::object();
    }
    if (params.contains("changedFiles") && params["changedFiles"].is_array()) {
        snapshot["changedFiles"] = params["changedFiles"];
    } else if (!snapshot.contains("changedFiles") || !snapshot["changedFiles"].is_array()) {
        snapshot["changedFiles"] = json::array();
    }
    const long long capturedAt =
        JInt(params, "capturedAt", 0) > 0
            ? JInt(params, "capturedAt", 0)
            : (hasBaselineCapture && baseline.contains("capturedAt")
                   ? baseline.value("capturedAt", 0LL)
                   : (row.is_object() && row.contains("createdAt") ? row.value("createdAt", 0LL) : now));
    const long long completedAt = JInt(params, "completedAt", 0);
    snapshot["capturedAt"] = capturedAt;
    snapshot["completedAt"] = completedAt > 0 ? completedAt : snapshot.value("completedAt", 0LL);

    const std::string afterCaptureId = Trim(JStr(params, "afterCaptureId"));
    if (!afterCaptureId.empty()) {
        const json captured = loadCaptureFile(afterCaptureId);
        if (captured.is_object()) snapshot["after"] = captured;
    }
    if (params.contains("afterCapture") && params["afterCapture"].is_object()) {
        snapshot["after"] = params["afterCapture"];
    }
    if (completedAt > 0 && (!snapshot.contains("after") || !snapshot["after"].is_object()) &&
        !repoPath.empty()) {
        std::string captureError;
        const json afterCap = CaptureWorktreeState(
            repoPath, "after", now, JInt(params, "maxFileBytes", kCheckpointMaxFileBytes),
            JInt(params, "maxTotalBytes", kCheckpointMaxUntrackedBytes),
            JInt(params, "maxPatchBytes", kCheckpointMaxPatchBytes), captureError);
        if (afterCap.is_object()) snapshot["after"] = afterCap;
    }
    const bool hasAfterCapture = snapshot.contains("after") && snapshot["after"].is_object();
    const json afterCapture = hasAfterCapture ? snapshot["after"] : json::object();
    std::string afterHeadOid = Trim(JStr(params, "afterHeadOid"));
    if (afterHeadOid.empty() && hasAfterCapture) afterHeadOid = afterCapture.value("headOid", "");
    snapshot["afterHeadOid"] = afterHeadOid;
    bool headMoved = JBool(params, "headMoved", false);
    if (!headMoved && !baseHeadOid.empty() && !afterHeadOid.empty() && afterHeadOid != baseHeadOid) {
        headMoved = true;
    }
    snapshot["headMoved"] = headMoved;

    json warnings = json::array();
    std::set<std::string> warningSeen;
    auto addCaptureWarnings = [&](const json& capture) {
        if (!capture.is_object() || !capture.contains("warnings") || !capture["warnings"].is_array()) {
            return;
        }
        for (const auto& warning : capture["warnings"]) {
            if (!warning.is_string()) continue;
            const std::string text = warning.get<std::string>();
            if (warningSeen.insert(text).second) warnings.push_back(text);
        }
    };
    if (snapshot.contains("warnings") && snapshot["warnings"].is_array()) {
        for (const auto& warning : snapshot["warnings"]) {
            if (!warning.is_string()) continue;
            const std::string text = warning.get<std::string>();
            if (warningSeen.insert(text).second) warnings.push_back(text);
        }
    }
    addCaptureWarnings(hasBaselineCapture ? baseline : json(nullptr));
    addCaptureWarnings(hasAfterCapture ? afterCapture : json(nullptr));
    bool restoreAvailable = true;
    if (hasBaselineCapture) {
        if (!baseline.value("restoreAvailable", false)) restoreAvailable = false;
        if (baseline.value("truncated", false)) restoreAvailable = false;
    }
    snapshot["warnings"] = warnings;
    snapshot["restoreAvailable"] = restoreAvailable;
    snapshot["truncated"] = hasBaselineCapture ? baseline.value("truncated", false) : false;
    snapshot["hasBaselineCapture"] = hasBaselineCapture;
    snapshot["hasAfterCapture"] = hasAfterCapture;

    const std::string snapshotRel = "storage/checkpoints/" + SafeComponent(taskId, 60) + ".json";
    if (!WriteFileAtomic(d.DataPath(snapshotRel), snapshot.dump(2))) {
        throw std::runtime_error("failed to write checkpoint snapshot");
    }
    const std::string snapshotRef = d.RegisterContentLocked(snapshotRel, "checkpoint", "application/json");
    if (snapshotRef.empty()) throw std::runtime_error("failed to register checkpoint snapshot");

    std::string dirtyPatchRef;
    if (hasBaselineCapture && !baseline.value("dirtyPatch", std::string{}).empty()) {
        const std::string rel = "storage/checkpoints/" + SafeComponent(taskId, 60) + ".dirty.patch";
        if (WriteFileAtomic(d.DataPath(rel), baseline.value("dirtyPatch", std::string{}))) {
            dirtyPatchRef = d.RegisterContentLocked(rel, "checkpoint", "text/x-diff");
        }
    }
    if (dirtyPatchRef.empty()) dirtyPatchRef = snapshotRef;  // legacy compatibility
    std::string stagedPatchRef;
    if (hasBaselineCapture && !baseline.value("stagedPatch", std::string{}).empty()) {
        const std::string rel = "storage/checkpoints/" + SafeComponent(taskId, 60) + ".staged.patch";
        if (WriteFileAtomic(d.DataPath(rel), baseline.value("stagedPatch", std::string{}))) {
            stagedPatchRef = d.RegisterContentLocked(rel, "checkpoint", "text/x-diff");
        }
    }
    d.LinkContentLocked(snapshotRef, "checkpoint", checkpointId, "snapshot", true, payloadDeadline, false);
    if (dirtyPatchRef != snapshotRef) {
        d.LinkContentLocked(dirtyPatchRef, "checkpoint", checkpointId, "dirty_patch", true,
                            payloadDeadline, false);
    }
    if (!stagedPatchRef.empty()) {
        d.LinkContentLocked(stagedPatchRef, "checkpoint", checkpointId, "staged_patch", true,
                            payloadDeadline, false);
    }

    std::string nodeId;
    {
        SqliteStmt sel;
        if (d.Prepare("SELECT id FROM nodes WHERE task_id=? ORDER BY "
                      "CASE WHEN kind='task_end' THEN 0 WHEN kind='task_start' THEN 1 ELSE 2 END, "
                      "seq LIMIT 1",
                      sel)) {
            BindText(sel.stmt, 1, taskId);
            if (sqlite3_step(sel.stmt) == SQLITE_ROW) nodeId = RowStr(sel.stmt, 0);
        }
    }
    long long archivedAt = 0;
    {
        SqliteStmt sel;
        if (d.Prepare("SELECT archived_at FROM checkpoints WHERE id=?", sel)) {
            BindText(sel.stmt, 1, checkpointId);
            if (sqlite3_step(sel.stmt) == SQLITE_ROW && sqlite3_column_type(sel.stmt, 0) != SQLITE_NULL) {
                archivedAt = RowInt(sel.stmt, 0);
            }
        }
    }
    std::string contextId;
    {
        SqliteStmt sel;
        if (d.Prepare("SELECT id FROM context_snapshots WHERE thread_id=? ORDER BY created_at DESC LIMIT 1",
                      sel)) {
            BindText(sel.stmt, 1, threadId);
            if (sqlite3_step(sel.stmt) == SQLITE_ROW) contextId = RowStr(sel.stmt, 0);
        }
    }
    SqliteStmt up;
    if (!d.Prepare("INSERT INTO checkpoints(id,node_id,thread_id,task_id,git_head_oid,git_branch,"
                   "worktree_path,snapshot_ref,dirty_patch_ref,staged_patch_ref,context_snapshot_id,"
                   "restore_available,created_at,expires_at,archived_at) "
                   "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) "
                   "ON CONFLICT(id) DO UPDATE SET node_id=excluded.node_id, "
                   "git_head_oid=excluded.git_head_oid, git_branch=excluded.git_branch, "
                   "worktree_path=excluded.worktree_path, snapshot_ref=excluded.snapshot_ref, "
                   "dirty_patch_ref=excluded.dirty_patch_ref, staged_patch_ref=excluded.staged_patch_ref, "
                   "context_snapshot_id=excluded.context_snapshot_id, "
                   "restore_available=excluded.restore_available, "
                   "expires_at=CASE WHEN checkpoints.archived_at IS NULL THEN excluded.expires_at ELSE NULL END",
                   up)) {
        throw std::runtime_error("failed to sync checkpoint");
    }
    BindText(up.stmt, 1, checkpointId);
    BindText(up.stmt, 2, nodeId);
    BindText(up.stmt, 3, threadId);
    BindText(up.stmt, 4, taskId);
    BindText(up.stmt, 5, baseHeadOid);
    BindText(up.stmt, 6, baseBranch);
    BindText(up.stmt, 7, repoPath);
    BindText(up.stmt, 8, snapshotRef);
    BindNullableText(up.stmt, 9, dirtyPatchRef, !dirtyPatchRef.empty());
    BindNullableText(up.stmt, 10, stagedPatchRef, !stagedPatchRef.empty());
    BindNullableText(up.stmt, 11, contextId, !contextId.empty());
    sqlite3_bind_int(up.stmt, 12, restoreAvailable ? 1 : 0);
    BindInt64(up.stmt, 13, capturedAt > 0 ? capturedAt : now);
    BindInt64(up.stmt, 14, skeletonDeadline);
    BindNullableInt(up.stmt, 15, archivedAt, archivedAt > 0);
    sqlite3_step(up.stmt);
    if (!nodeId.empty()) {
        SqliteStmt upd;
        if (d.Prepare("UPDATE nodes SET checkpoint_id=? WHERE id=?", upd)) {
            BindText(upd.stmt, 1, checkpointId);
            BindText(upd.stmt, 2, nodeId);
            sqlite3_step(upd.stmt);
        }
        const json& changed = snapshot["changedFiles"];
        const std::string summary = "checkpoint " + baseHeadOid +
                                    " · changed=" + std::to_string(changed.is_array() ? changed.size() : 0);
        d.UpsertNodeLocked("node_" + taskId + "_checkpoint", threadId, taskId, nodeId, "checkpoint",
                           "completed", "Git checkpoint", TrimUtf8Bytes(summary, 400), role,
                           JStr(params, "authorAlias"), JStr(params, "authorExtensionId"),
                           JStr(params, "authorModel"), snapshotRef, "", now, skeletonDeadline, true);
        SqliteStmt upd2;
        if (d.Prepare("UPDATE nodes SET checkpoint_id=? WHERE id IN (?,?)", upd2)) {
            BindText(upd2.stmt, 1, checkpointId);
            BindText(upd2.stmt, 2, nodeId);
            BindText(upd2.stmt, 3, "node_" + taskId + "_checkpoint");
            sqlite3_step(upd2.stmt);
        }
    }
    SqliteStmt sel;
    if (d.Prepare("SELECT * FROM checkpoints WHERE id=?", sel)) {
        BindText(sel.stmt, 1, checkpointId);
        if (sqlite3_step(sel.stmt) == SQLITE_ROW) {
            json resultRow = RowJson(sel.stmt);
            d.WriteGlobalStateLocked();
            return json{{"ok", true}, {"checkpoint", resultRow}};
        }
    }
    d.WriteGlobalStateLocked();
    return json{{"ok", true}, {"checkpointId", checkpointId}};
}

json AgentIndex::ValidateCheckpoint(const std::string& checkpointIdIn) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) throw std::runtime_error("agent index not ready");
    const std::string checkpointId = Trim(checkpointIdIn);
    if (checkpointId.empty()) throw std::runtime_error("checkpointId is required");
    json row;
    {
        SqliteStmt sel;
        if (!d.Prepare("SELECT * FROM checkpoints WHERE id=?", sel)) throw std::runtime_error("checkpoint query failed");
        BindText(sel.stmt, 1, checkpointId);
        if (sqlite3_step(sel.stmt) != SQLITE_ROW) throw std::runtime_error("checkpoint not found: " + checkpointId);
        row = RowJson(sel.stmt);
    }
    const std::string repoPath = row.value("worktreePath", "");
    const std::string baseHeadOid = row.value("gitHeadOid", "");
    const std::string snapshotRef = CheckpointSnapshotRef(row);
    const bool restoreAvailable = row.value("restoreAvailable", 0LL) != 0;
    const std::string snapshotText = d.ReadContentFileByRefLocked(snapshotRef);
    json snapshot = nullptr;
    if (!snapshotText.empty()) {
        const json parsed = json::parse(snapshotText, nullptr, false);
        if (!parsed.is_discarded() && parsed.is_object()) snapshot = parsed;
    }
    const bool snapshotPresent = snapshot.is_object();
    const bool hasBaselineCapture =
        snapshotPresent && snapshot.contains("baseline") && snapshot["baseline"].is_object();
    const json baseline = hasBaselineCapture ? snapshot["baseline"] : json::object();
    const bool hasAfterCapture =
        snapshotPresent && snapshot.contains("after") && snapshot["after"].is_object();
    const json afterCapture = hasAfterCapture ? snapshot["after"] : json::object();
    json checks = json::array();
    bool valid = true;
    auto addCheck = [&](const std::string& id, bool ok, const std::string& detail) {
        checks.push_back(json{{"id", id}, {"ok", ok}, {"detail", detail}});
        if (!ok) valid = false;
    };
    addCheck("restoreAvailable", restoreAvailable,
             restoreAvailable ? "checkpoint payload is available" : "checkpoint payload expired or unavailable");
    addCheck("snapshot", snapshotPresent,
             snapshotPresent ? "checkpoint snapshot file readable" : "checkpoint snapshot file missing or invalid");
    std::error_code ec;
    const bool repoExists = !repoPath.empty() && fs::exists(PathFromUtf8(repoPath) / L".git", ec);
    addCheck("repository", repoExists,
             repoExists ? "repository exists" : "repository or .git missing: " + repoPath);
    std::string currentHead;
    bool headAvailable = false;
    bool commitExists = false;
    if (repoExists && !baseHeadOid.empty()) {
        const GitResult headRes = RunGitRead(repoPath, {"rev-parse", "HEAD"}, 15000);
        if (headRes.ok) {
            currentHead = headRes.Text();
            headAvailable = true;
        }
        const GitResult catRes = RunGitRead(repoPath, {"cat-file", "-e", baseHeadOid + "^{commit}"}, 15000);
        commitExists = catRes.ok;
    }
    addCheck("baseCommit", commitExists,
             commitExists ? "baseline commit exists in repository" : "baseline commit not found: " + baseHeadOid);
    bool pathsSafe = true;
    size_t legacyFileCount = 0;
    size_t baselineFileCount = 0;
    size_t untrackedCount = 0;
    if (snapshotPresent) {
        if (snapshot.contains("baseFileSnapshots") && snapshot["baseFileSnapshots"].is_object()) {
            for (auto it = snapshot["baseFileSnapshots"].begin(); it != snapshot["baseFileSnapshots"].end(); ++it) {
                if (!it.value().is_string()) continue;
                ++legacyFileCount;
                if (!IsSafeCheckpointPath(NormalizeCheckpointPath(it.key()))) pathsSafe = false;
            }
        }
        if (hasBaselineCapture) {
            if (baseline.contains("files") && baseline["files"].is_array()) {
                baselineFileCount = baseline["files"].size();
                for (const auto& file : baseline["files"]) {
                    if (file.is_object() &&
                        !IsSafeCheckpointPath(NormalizeCheckpointPath(file.value("path", "")))) {
                        pathsSafe = false;
                    }
                }
            }
            if (baseline.contains("untrackedFiles") && baseline["untrackedFiles"].is_object()) {
                for (auto it = baseline["untrackedFiles"].begin(); it != baseline["untrackedFiles"].end(); ++it) {
                    ++untrackedCount;
                    if (!IsSafeCheckpointPath(NormalizeCheckpointPath(it.key()))) pathsSafe = false;
                }
            }
        }
    }
    addCheck("snapshotPaths", pathsSafe, pathsSafe ? "snapshot paths are relative" : "unsafe snapshot path detected");
    if (hasBaselineCapture) {
        const bool captureOk = baseline.value("schemaVersion", 0) >= 2 &&
                               baseline.value("restoreAvailable", false) &&
                               !baseline.value("truncated", false);
        addCheck("baselineCapture", captureOk,
                 captureOk ? "v2 baseline patch/untracked capture available"
                           : "v2 baseline capture unavailable, truncated or incomplete");
    } else {
        addCheck("baselineCapture", snapshotPresent,
                 snapshotPresent ? "legacy metadata snapshot (no v2 baseline capture)"
                                 : "missing baseline capture");
    }
    const bool headMatchesBase = headAvailable && commitExists &&
                                 (currentHead == baseHeadOid ||
                                  (!baseHeadOid.empty() && currentHead.size() >= baseHeadOid.size() &&
                                   currentHead.rfind(baseHeadOid, 0) == 0) ||
                                  (!currentHead.empty() && baseHeadOid.size() > currentHead.size() &&
                                   baseHeadOid.rfind(currentHead, 0) == 0));
    json changed = snapshotPresent && snapshot.contains("changedFiles") && snapshot["changedFiles"].is_array()
                       ? snapshot["changedFiles"]
                       : json::array();
    json dirtyPaths = snapshotPresent && snapshot.contains("baseDirtyPaths") &&
                              snapshot["baseDirtyPaths"].is_array()
                          ? snapshot["baseDirtyPaths"]
                          : json::array();
    json warnings = snapshotPresent && snapshot.contains("warnings") && snapshot["warnings"].is_array()
                        ? snapshot["warnings"]
                        : json::array();
    return json{
        {"ok", true},
        {"valid", valid},
        {"checkpointId", checkpointId},
        {"repoPath", repoPath},
        {"baseHeadOid", baseHeadOid},
        {"gitBranch", row.value("gitBranch", "")},
        {"currentHead", currentHead},
        {"headAvailable", headAvailable},
        {"headMatchesBase", headMatchesBase},
        {"restoreAvailable", restoreAvailable},
        {"snapshotPresent", snapshotPresent},
        {"snapshotRef", snapshotRef},
        {"snapshotVersion", snapshotPresent ? snapshot.value("schemaVersion", 1) : 0},
        {"hasBaselineCapture", hasBaselineCapture},
        {"stagedPatchRef", JStr(row, "stagedPatchRef")},
        {"stagedPatchBytes", hasBaselineCapture ? baseline.value("stagedPatchBytes", 0LL) : 0LL},
        {"dirtyPatchBytes", hasBaselineCapture ? baseline.value("dirtyPatchBytes", 0LL) : 0LL},
        {"untrackedCount", untrackedCount},
        {"snapshotFileCount", legacyFileCount + baselineFileCount},
        {"afterPresent", hasAfterCapture},
        {"afterRestoreAvailable", hasAfterCapture && afterCapture.value("restoreAvailable", false)},
        {"warnings", warnings},
        {"changedFiles", changed},
        {"baseDirtyPaths", dirtyPaths},
        {"checks", checks},
    };
}

json AgentIndex::RestoreCheckpoint(const std::string& checkpointIdIn, const json& params) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) throw std::runtime_error("agent index not ready");
    const std::string checkpointId = Trim(checkpointIdIn);
    if (checkpointId.empty()) throw std::runtime_error("checkpointId is required");
    const json validation = ValidateCheckpoint(checkpointId);
    if (!validation.value("valid", false)) {
        throw std::runtime_error("checkpoint is not restore-available: " + validation.dump());
    }
    json row;
    {
        SqliteStmt sel;
        if (!d.Prepare("SELECT * FROM checkpoints WHERE id=?", sel)) throw std::runtime_error("checkpoint query failed");
        BindText(sel.stmt, 1, checkpointId);
        if (sqlite3_step(sel.stmt) != SQLITE_ROW) throw std::runtime_error("checkpoint not found: " + checkpointId);
        row = RowJson(sel.stmt);
    }
    const std::string snapshotText = d.ReadContentFileByRefLocked(CheckpointSnapshotRef(row));
    const json snapshot = json::parse(snapshotText, nullptr, false);
    if (snapshot.is_discarded() || !snapshot.is_object()) {
        throw std::runtime_error("checkpoint snapshot is unreadable: " + checkpointId);
    }
    const std::string state = LowerAscii(Trim(JStr(params, "state", "baseline")));
    if (state != "baseline" && state != "after") {
        throw std::runtime_error("checkpoint state must be baseline or after");
    }
    const bool useAfter = state == "after";
    const bool hasCapture = useAfter ? (snapshot.contains("after") && snapshot["after"].is_object())
                                     : (snapshot.contains("baseline") && snapshot["baseline"].is_object());
    const json capture = hasCapture ? (useAfter ? snapshot["after"] : snapshot["baseline"])
                                    : json::object();
    if (useAfter && (!hasCapture || !capture.value("restoreAvailable", false))) {
        throw std::runtime_error("checkpoint after-state snapshot is unavailable: " + checkpointId);
    }
    const std::string repoPath = validation.value("repoPath", "");
    std::string baseHeadOid = validation.value("baseHeadOid", "");
    std::string baseRef = baseHeadOid;
    if (useAfter && hasCapture) {
        const std::string afterHead = capture.value("headOid", "");
        if (!afterHead.empty()) baseRef = afterHead;
    }
    if (!baseRef.empty() && !IsHexOid(baseRef)) {
        throw std::runtime_error("unsafe checkpoint base commit id: " + baseRef);
    }
    auto safeBranch = [](const std::string& raw) {
        std::string out;
        out.reserve(std::min<size_t>(raw.size(), 80));
        for (unsigned char ch : raw) {
            if (out.size() >= 80) break;
            if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') ||
                (ch >= '0' && ch <= '9') || ch == '.' || ch == '_' || ch == '-' || ch == '/') {
                out.push_back(static_cast<char>(ch));
            } else {
                out.push_back('-');
            }
        }
        while (!out.empty() && (out.front() == '-' || out.front() == '/')) out.erase(out.begin());
        return out;
    };
    std::string branch = Trim(JStr(params, "branch"));
    if (branch.empty()) {
        std::string seed = checkpointId;
        if (seed.rfind("chk_", 0) == 0) seed = seed.substr(4);
        seed = SafeComponent(seed, 32);
        std::time_t t = static_cast<std::time_t>(NowMs() / 1000);
        std::tm tm{};
        localtime_s(&tm, &t);
        char stamp[24] = {};
        std::strftime(stamp, sizeof(stamp), "%Y%m%d-%H%M%S", &tm);
        branch = "restore/" + seed + "-" + stamp + (useAfter ? "-after" : "");
    }
    branch = safeBranch(branch);
    if (branch.empty()) branch = "restore/checkpoint-" + RandomId().substr(0, 6);
    const std::string targetPath = Trim(JStr(params, "targetPath"));
    json wtParams{
        {"branch", branch},
        {"baseRef", baseRef},
        {"createBranch", true},
    };
    if (!targetPath.empty()) wtParams["targetPath"] = targetPath;
    const std::string accountId = Trim(JStr(params, "accountId"));
    if (!accountId.empty()) wtParams["accountId"] = accountId;
    json worktree = WorktreeAddJson(repoPath, wtParams, SnapshotConfig());
    const std::string worktreePath = worktree.value("path", "");
    if (worktreePath.empty()) throw std::runtime_error("worktree creation returned no path");

    json applied = json::array();
    json skipped = json::array();
    json untrackedApplied = json::array();
    json appliedPatches{{"staged", false}, {"dirty", false}};
    auto cleanupWorktree = [&]() {
        try {
            WorktreeRemoveJson(repoPath, worktreePath, true, true, branch);
        } catch (...) {
        }
    };
    auto fail = [&](const std::string& message) -> void {
        cleanupWorktree();
        throw std::runtime_error(message);
    };
    if (JBool(params, "applySnapshots", true)) {
        std::set<std::string> appliedSet;
        auto addApplied = [&](const std::string& relRaw) {
            const std::string rel = NormalizeCheckpointPath(relRaw);
            if (!rel.empty()) appliedSet.insert(rel);
        };
        if (hasCapture) {
            auto applyPatch = [&](const std::string& patch, bool staged, const std::string& what) {
                if (patch.empty()) return;
                const std::string tmpRel = "storage/checkpoints/tmp/" + RandomId() + ".patch";
                const fs::path tmpPath = d.DataPath(tmpRel);
                if (!WriteFileAtomic(tmpPath, patch)) {
                    throw std::runtime_error("failed to stage checkpoint patch");
                }
                std::vector<std::string> args{"apply", "--binary", "--whitespace=nowarn"};
                if (staged) args.push_back("--index");
                args.push_back(PathToUtf8(tmpPath));
                const GitResult res = RunGit(worktreePath, args, false, 60000);
                std::error_code rmec;
                fs::remove(tmpPath, rmec);
                if (!res.ok) {
                    throw std::runtime_error("failed to apply " + what + " checkpoint patch: " +
                                             Trim(res.Text()));
                }
            };
            try {
                const std::string stagedPatch = capture.value("stagedPatch", "");
                const std::string dirtyPatch = capture.value("dirtyPatch", "");
                if (!capture.value("restoreAvailable", false) || capture.value("truncated", false)) {
                    throw std::runtime_error("checkpoint capture is incomplete or unavailable");
                }
                applyPatch(stagedPatch, true, "staged");
                applyPatch(dirtyPatch, false, "unstaged");
                appliedPatches["staged"] = !stagedPatch.empty();
                appliedPatches["dirty"] = !dirtyPatch.empty();
                if (capture.contains("files") && capture["files"].is_array()) {
                    for (const auto& file : capture["files"]) {
                        if (file.is_object()) addApplied(file.value("path", ""));
                    }
                }
                if (capture.contains("untrackedFiles") && capture["untrackedFiles"].is_object()) {
                    for (auto it = capture["untrackedFiles"].begin();
                         it != capture["untrackedFiles"].end(); ++it) {
                        const std::string rel = NormalizeCheckpointPath(it.key());
                        if (!IsSafeCheckpointPath(rel) || !it.value().is_object()) {
                            skipped.push_back(it.key());
                            continue;
                        }
                        std::string bytes;
                        if (!Base64Decode(it.value().value("content", ""), bytes)) {
                            throw std::runtime_error("invalid untracked snapshot content for: " + rel);
                        }
                        const fs::path target = PathFromUtf8(worktreePath) / PathFromUtf8(rel);
                        if (!WriteFileAtomic(target, bytes)) {
                            throw std::runtime_error("failed to write untracked snapshot file: " + rel);
                        }
                        addApplied(rel);
                        untrackedApplied.push_back(rel);
                    }
                }
            } catch (const std::exception& error) {
                fail(error.what());
            }
        }
        if (!useAfter && snapshot.contains("baseFileSnapshots") &&
            snapshot["baseFileSnapshots"].is_object()) {
            for (auto it = snapshot["baseFileSnapshots"].begin();
                 it != snapshot["baseFileSnapshots"].end(); ++it) {
                if (!it.value().is_string()) continue;
                const std::string rel = NormalizeCheckpointPath(it.key());
                if (!IsSafeCheckpointPath(rel)) {
                    skipped.push_back(rel);
                    continue;
                }
                const fs::path target = PathFromUtf8(worktreePath) / PathFromUtf8(rel);
                if (WriteFileUtf8(target, it.value().get<std::string>())) addApplied(rel);
                else skipped.push_back(rel);
            }
        }
        for (const auto& rel : appliedSet) applied.push_back(rel);
    }
    d.WriteGlobalStateLocked();
    json warnings = snapshot.contains("warnings") && snapshot["warnings"].is_array()
                        ? snapshot["warnings"]
                        : json::array();
    return json{
        {"ok", true},
        {"checkpointId", checkpointId},
        {"repoPath", repoPath},
        {"baseHeadOid", baseHeadOid},
        {"baseRef", baseRef},
        {"state", state},
        {"snapshotVersion", snapshot.value("schemaVersion", 1)},
        {"branch", branch},
        {"worktreePath", worktreePath},
        {"appliedFiles", applied},
        {"skippedFiles", skipped},
        {"appliedPatches", appliedPatches},
        {"untrackedApplied", untrackedApplied},
        {"warnings", warnings},
        {"validation", validation},
        {"worktree", worktree},
    };
}

json AgentIndex::CompareCheckpoints(const json& params) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) throw std::runtime_error("agent index not ready");
    auto loadCheckpoint = [&](const std::string& id, json& rowOut, json& snapOut) -> bool {
        SqliteStmt sel;
        if (!d.Prepare("SELECT * FROM checkpoints WHERE id=?", sel)) return false;
        BindText(sel.stmt, 1, id);
        if (sqlite3_step(sel.stmt) != SQLITE_ROW) return false;
        rowOut = RowJson(sel.stmt);
        const std::string ref = CheckpointSnapshotRef(rowOut);
        const std::string text = d.ReadContentFileByRefLocked(ref);
        if (!text.empty()) {
            const json parsed = json::parse(text, nullptr, false);
            if (!parsed.is_discarded() && parsed.is_object()) snapOut = parsed;
        }
        return true;
    };
    std::string fromCid = Trim(JStr(params, "fromCheckpointId"));
    const std::string fromNode = Trim(JStr(params, "fromNodeId"));
    if (fromCid.empty() && !fromNode.empty()) fromCid = FindCheckpointForNode(fromNode);
    if (fromCid.empty()) throw std::runtime_error("fromCheckpointId or fromNodeId is required");
    json fromRow = json::object();
    json fromSnap = json::object();
    if (!loadCheckpoint(fromCid, fromRow, fromSnap)) {
        throw std::runtime_error("checkpoint not found: " + fromCid);
    }
    json toRow = json::object();
    json toSnap = json::object();
    std::string toCid = Trim(JStr(params, "toCheckpointId"));
    const std::string toNode = Trim(JStr(params, "toNodeId"));
    if (toCid.empty() && !toNode.empty()) toCid = FindCheckpointForNode(toNode);
    std::string mode = LowerAscii(Trim(JStr(params, "mode")));
    json toCapture = nullptr;
    bool hasToCheckpoint = false;
    if (!toCid.empty()) {
        if (!loadCheckpoint(toCid, toRow, toSnap)) {
            throw std::runtime_error("checkpoint not found: " + toCid);
        }
        hasToCheckpoint = true;
        if (toSnap.contains("baseline") && toSnap["baseline"].is_object()) {
            toCapture = toSnap["baseline"];
        }
        mode = "checkpoint";
    } else if (mode != "current" && fromSnap.contains("after") && fromSnap["after"].is_object()) {
        toCapture = fromSnap["after"];
        toRow = fromRow;
        toCid = fromCid;
        mode = "after";
    } else {
        const std::string repoPath = fromRow.value("worktreePath", "");
        if (repoPath.empty()) throw std::runtime_error("checkpoint has no repository for live compare");
        std::string captureError;
        toCapture = CaptureWorktreeState(
            repoPath, "current", NowMs(), JInt(params, "maxFileBytes", kCheckpointMaxFileBytes),
            JInt(params, "maxTotalBytes", kCheckpointMaxUntrackedBytes),
            JInt(params, "maxPatchBytes", kCheckpointMaxPatchBytes), captureError);
        if (!toCapture.is_object()) {
            throw std::runtime_error(captureError.empty() ? "current worktree capture failed" : captureError);
        }
        toRow = fromRow;
        toCid = fromCid;
        mode = "current";
    }
    const json fromCapture = fromSnap.contains("baseline") && fromSnap["baseline"].is_object()
                                 ? fromSnap["baseline"]
                                 : json(nullptr);
    struct FileState {
        std::map<std::string, std::string> status;
        std::map<std::string, std::string> hashes;
    };
    auto collect = [](const json& capture, const json& snap) -> FileState {
        FileState state;
        if (capture.is_object()) {
            if (capture.contains("files") && capture["files"].is_array()) {
                for (const auto& file : capture["files"]) {
                    if (!file.is_object()) continue;
                    const std::string path = NormalizeCheckpointPath(file.value("path", ""));
                    if (!path.empty()) state.status[path] = file.value("xy", "modified");
                }
            }
            if (capture.contains("untrackedFiles") && capture["untrackedFiles"].is_object()) {
                for (auto it = capture["untrackedFiles"].begin(); it != capture["untrackedFiles"].end(); ++it) {
                    const std::string path = NormalizeCheckpointPath(it.key());
                    if (path.empty()) continue;
                    state.hashes[path] = it.value().is_object() ? it.value().value("sha256", "") : "";
                    if (!state.status.count(path)) state.status[path] = "??";
                }
            }
        } else if (snap.is_object()) {
            if (snap.contains("baseFileSnapshots") && snap["baseFileSnapshots"].is_object()) {
                for (auto it = snap["baseFileSnapshots"].begin(); it != snap["baseFileSnapshots"].end(); ++it) {
                    const std::string path = NormalizeCheckpointPath(it.key());
                    if (!path.empty()) state.status[path] = "legacy";
                }
            }
            if (snap.contains("changedFiles") && snap["changedFiles"].is_array()) {
                for (const auto& file : snap["changedFiles"]) {
                    if (!file.is_object()) continue;
                    const std::string path = NormalizeCheckpointPath(file.value("path", ""));
                    if (!path.empty() && !state.status.count(path)) {
                        state.status[path] = file.value("status", "modified");
                    }
                }
            }
        }
        return state;
    };
    const FileState fromState = collect(fromCapture, fromSnap);
    const FileState toState = collect(toCapture, hasToCheckpoint ? toSnap : fromSnap);
    std::set<std::string> allPaths;
    for (const auto& [path, _] : fromState.status) allPaths.insert(path);
    for (const auto& [path, _] : toState.status) allPaths.insert(path);
    json diffs = json::array();
    int added = 0, removed = 0, modified = 0, unchanged = 0;
    for (const auto& path : allPaths) {
        const auto fromIt = fromState.status.find(path);
        const auto toIt = toState.status.find(path);
        const bool inFrom = fromIt != fromState.status.end();
        const bool inTo = toIt != toState.status.end();
        const std::string fromStatus = inFrom ? fromIt->second : "";
        const std::string toStatus = inTo ? toIt->second : "";
        const std::string fromSha = fromState.hashes.count(path) ? fromState.hashes.at(path) : "";
        const std::string toSha = toState.hashes.count(path) ? toState.hashes.at(path) : "";
        std::string change;
        if (!inFrom && inTo) {
            change = "added";
            ++added;
        } else if (inFrom && !inTo) {
            change = "removed";
            ++removed;
        } else if (fromStatus != toStatus || fromSha != toSha) {
            change = "modified";
            ++modified;
        } else {
            ++unchanged;
            continue;
        }
        diffs.push_back(json{{"path", path},
                             {"change", change},
                             {"fromStatus", fromStatus},
                             {"toStatus", toStatus},
                             {"fromUntracked", !fromSha.empty()},
                             {"toUntracked", !toSha.empty()},
                             {"fromSha256", fromSha},
                             {"toSha256", toSha}});
    }
    const std::string fromHead = fromCapture.is_object()
                                     ? fromCapture.value("headOid", JStr(fromSnap, "baseHeadOid"))
                                     : JStr(fromSnap, "baseHeadOid");
    const std::string toHead = toCapture.is_object() ? toCapture.value("headOid", "") : fromHead;
    const bool headChanged = !fromHead.empty() && !toHead.empty() && fromHead != toHead;
    const std::string fromStaged = fromCapture.is_object() ? fromCapture.value("stagedPatch", "") : "";
    const std::string toStaged = toCapture.is_object() ? toCapture.value("stagedPatch", "") : "";
    const std::string fromDirty = fromCapture.is_object() ? fromCapture.value("dirtyPatch", "") : "";
    const std::string toDirty = toCapture.is_object() ? toCapture.value("dirtyPatch", "") : "";
    const bool stagedPatchChanged = fromStaged != toStaged;
    const bool dirtyPatchChanged = fromDirty != toDirty;
    json fromInfo{
        {"checkpointId", fromCid},
        {"source", "checkpoint"},
        {"repoPath", fromRow.value("worktreePath", "")},
        {"headOid", fromHead},
        {"branch", fromCapture.is_object() ? fromCapture.value("branch", fromRow.value("gitBranch", ""))
                                           : fromRow.value("gitBranch", "")},
        {"hasBaselineCapture", fromCapture.is_object()},
    };
    json toInfo{
        {"checkpointId", toCid.empty() ? json(nullptr) : json(toCid)},
        {"source", mode},
        {"repoPath", toRow.value("worktreePath", "")},
        {"headOid", toHead},
        {"branch", toCapture.is_object() ? toCapture.value("branch", toRow.value("gitBranch", ""))
                                         : toRow.value("gitBranch", "")},
        {"hasCapture", toCapture.is_object()},
    };
    const int changedFiles = added + removed + modified;
    return json{
        {"ok", true},
        {"mode", mode},
        {"from", fromInfo},
        {"to", toInfo},
        {"headChanged", headChanged},
        {"stagedPatchChanged", stagedPatchChanged},
        {"dirtyPatchChanged", dirtyPatchChanged},
        {"patchChanged", stagedPatchChanged || dirtyPatchChanged},
        {"changedFileCount", changedFiles},
        {"addedCount", added},
        {"removedCount", removed},
        {"modifiedCount", modified},
        {"unchangedCount", unchanged},
        {"diffs", diffs},
        {"warnings", json::array()},
    };
}

json AgentIndex::RollbackCheckpoint(const json& params) {
    std::string checkpointId = Trim(JStr(params, "checkpointId"));
    const std::string nodeId = Trim(JStr(params, "nodeId"));
    if (checkpointId.empty() && !nodeId.empty()) checkpointId = FindCheckpointForNode(nodeId);
    if (checkpointId.empty()) {
        throw std::runtime_error("checkpointId or nodeId with an associated checkpoint is required");
    }
    json result = RestoreCheckpoint(checkpointId, params);
    if (result.is_object()) {
        result["rollback"] = true;
        if (!nodeId.empty()) result["sourceNodeId"] = nodeId;
    }
    return result;
}

json AgentIndex::ListCheckpoints(const json& params) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) throw std::runtime_error("agent index not ready");
    const std::string checkpointId = Trim(JStr(params, "checkpointId"));
    const std::string threadId = Trim(JStr(params, "threadId"));
    const std::string taskId = Trim(JStr(params, "taskId"));
    const std::string repoPath = Trim(JStr(params, "repoPath"));
    const bool includeArchived = JBool(params, "includeArchived", false);
    const int limit = static_cast<int>(std::clamp<long long>(JInt(params, "limit", 100), 1, 500));
    std::string sql = "SELECT * FROM checkpoints WHERE 1=1";
    std::vector<std::string> bindings;
    if (!checkpointId.empty()) {
        sql += " AND id=?";
        bindings.push_back(checkpointId);
    }
    if (!threadId.empty()) {
        sql += " AND thread_id=?";
        bindings.push_back(threadId);
    }
    if (!taskId.empty()) {
        sql += " AND task_id=?";
        bindings.push_back(taskId);
    }
    if (!repoPath.empty()) {
        sql += " AND worktree_path=?";
        bindings.push_back(repoPath);
    }
    if (!includeArchived) sql += " AND archived_at IS NULL";
    sql += " ORDER BY created_at DESC, id DESC LIMIT ?";
    SqliteStmt st;
    if (!d.Prepare(sql, st)) throw std::runtime_error("failed to list checkpoints");
    int idx = 1;
    for (const auto& binding : bindings) BindText(st.stmt, idx++, binding);
    sqlite3_bind_int(st.stmt, idx, limit);
    json rows = json::array();
    while (sqlite3_step(st.stmt) == SQLITE_ROW) rows.push_back(RowJson(st.stmt));
    return json{{"ok", true}, {"checkpoints", rows}, {"count", rows.size()}, {"limit", limit}};
}

std::string AgentIndex::GetTaskRepoPath(const std::string& taskIdIn) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    const std::string taskId = Trim(taskIdIn);
    if (!d.ready || taskId.empty()) return {};
    SqliteStmt st;
    if (!d.Prepare("SELECT repo_path FROM tasks WHERE id=?", st)) return {};
    BindText(st.stmt, 1, taskId);
    if (sqlite3_step(st.stmt) != SQLITE_ROW) return {};
    return RowStr(st.stmt, 0);
}

std::string AgentIndex::GetThreadRepoPath(const std::string& threadIdIn) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    const std::string threadId = Trim(threadIdIn);
    if (!d.ready || threadId.empty()) return {};
    SqliteStmt st;
    if (!d.Prepare("SELECT repo_path FROM threads WHERE id=?", st)) return {};
    BindText(st.stmt, 1, threadId);
    if (sqlite3_step(st.stmt) != SQLITE_ROW) return {};
    return RowStr(st.stmt, 0);
}

std::string AgentIndex::GetSourceRepoPath(const std::string& sourceType, const std::string& sourceId) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) return {};
    const std::string type = LowerAscii(Trim(sourceType));
    const std::string id = Trim(sourceId);
    if (id.empty()) return {};
    if (type == "task") return GetTaskRepoPath(id);
    if (type == "evidence" || type == "terminal_command") {
        const std::string artifactId = type == "evidence" ? ("evidence:" + id) : id;
        SqliteStmt st;
        if (d.Prepare("SELECT summary FROM artifacts WHERE id=?", st)) {
            BindText(st.stmt, 1, artifactId);
            if (sqlite3_step(st.stmt) == SQLITE_ROW) {
                const json summary = json::parse(RowStr(st.stmt, 0), nullptr, false);
                if (!summary.is_discarded() && summary.is_object()) {
                    const std::string repoPath = JStr(summary, "repoPath");
                    if (!repoPath.empty()) return repoPath;
                }
            }
        }
        SqliteStmt tag;
        if (d.Prepare("SELECT value FROM tags WHERE entity_type='artifact' AND entity_id=? "
                      "AND namespace='repo' ORDER BY rowid DESC LIMIT 1",
                      tag)) {
            BindText(tag.stmt, 1, artifactId);
            if (sqlite3_step(tag.stmt) == SQLITE_ROW) return RowStr(tag.stmt, 0);
        }
    }
    return {};
}

namespace {

std::string CsvEscape(const std::string& value) {
    bool needsQuote = false;
    for (char ch : value) {
        if (ch == ',' || ch == '"' || ch == '\n' || ch == '\r') {
            needsQuote = true;
            break;
        }
    }
    if (!needsQuote) return value;
    std::string out = "\"";
    for (char ch : value) {
        if (ch == '"') out += "\"\"";
        else out.push_back(ch);
    }
    out.push_back('"');
    return out;
}

}  // namespace

json AgentIndex::UsageReport(const json& params) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) throw std::runtime_error("agent index not ready");
    const long long now = NowMs();
    const int days = static_cast<int>(std::clamp<long long>(JInt(params, "days", 7), 1, 3650));
    long long fromMs = JInt(params, "fromMs", 0);
    if (fromMs <= 0) fromMs = now - static_cast<long long>(days) * 24LL * 3600 * 1000;
    if (fromMs > now) fromMs = now;
    const std::string filterRepo = LowerAscii(Trim(JStr(params, "repoPath")));
    const std::string filterAlias = LowerAscii(Trim(JStr(params, "alias")));
    const std::string filterModel = LowerAscii(Trim(JStr(params, "model")));
    auto passFilters = [&](const std::string& alias, const std::string& model, const std::string& repo) {
        if (!filterAlias.empty() && LowerAscii(alias) != filterAlias) return false;
        if (!filterModel.empty() && LowerAscii(model) != filterModel) return false;
        if (!filterRepo.empty() && LowerAscii(repo) != filterRepo) return false;
        return true;
    };
    const std::string fromDay = DayLocalFromMs(fromMs);
    const std::string toDay = DayLocalFromMs(now);

    struct AgentAgg {
        std::string alias;
        std::string extensionId;
        long long tasks = 0, completed = 0, failed = 0, durationMs = 0, totalTokens = 0, maxContext = 0;
        double cost = 0;
        std::string currency;
    };
    struct ModelAgg {
        std::string alias;
        std::string model;
        long long tasks = 0, completed = 0, failed = 0, durationMs = 0, totalTokens = 0, maxContext = 0;
        double cost = 0;
        std::string currency;
    };
    struct DayAgg {
        std::string day;
        long long tasks = 0, completed = 0, failed = 0, durationMs = 0, totalTokens = 0, maxContext = 0;
        double cost = 0;
        std::string currency;
    };
    struct RepoAgg {
        std::string repoPath;
        long long tasks = 0, completed = 0, failed = 0, durationMs = 0, totalTokens = 0, maxContext = 0;
        double cost = 0;
        std::string currency;
    };
    std::map<std::string, AgentAgg> agents;
    std::map<std::string, ModelAgg> models;
    std::map<std::string, DayAgg> daily;
    std::map<std::string, RepoAgg> repos;
    std::map<std::string, AgentAgg> rawAgents;
    std::map<std::string, ModelAgg> rawModels;
    std::map<std::string, DayAgg> rawDays;
    std::map<std::string, RepoAgg> rawRepos;
    std::set<std::string> facetRepos, facetAliases, facetModels;
    json recent = json::array();
    json storedDaily = json::array();

    bool haveDailyRows = false;
    {
        SqliteStmt ds;
        if (d.Prepare("SELECT day,alias,extension_id,model,repo_path,tasks,failed,duration_ms,"
                      "total_tokens,cost_amount,currency FROM usage_daily "
                      "WHERE day>=? AND day<=? ORDER BY day DESC LIMIT 10000",
                      ds)) {
            BindText(ds.stmt, 1, fromDay);
            BindText(ds.stmt, 2, toDay);
            while (sqlite3_step(ds.stmt) == SQLITE_ROW) {
                const std::string day = RowStr(ds.stmt, 0);
                const std::string alias = RowStr(ds.stmt, 1);
                const std::string extId = RowStr(ds.stmt, 2);
                const std::string model = RowStr(ds.stmt, 3);
                const std::string repoPath = RowStr(ds.stmt, 4);
                facetAliases.insert(alias);
                facetModels.insert(model);
                facetRepos.insert(repoPath);
                if (!passFilters(alias, model, repoPath)) continue;
                haveDailyRows = true;
                storedDaily.push_back(RowJson(ds.stmt));
                const long long tasks = RowInt(ds.stmt, 5);
                const long long failed = RowInt(ds.stmt, 6);
                const long long duration = RowInt(ds.stmt, 7);
                const long long tokens = RowInt(ds.stmt, 8);
                const double cost = sqlite3_column_double(ds.stmt, 9);
                const std::string cur = RowStr(ds.stmt, 10);
                DayAgg& da = daily[day];
                da.day = day;
                da.tasks += tasks;
                da.failed += failed;
                da.durationMs += duration;
                da.totalTokens += tokens;
                da.cost += cost;
                if (!cur.empty()) da.currency = cur;
                AgentAgg& aa = agents[alias + "\n" + extId];
                aa.alias = alias;
                aa.extensionId = extId;
                aa.tasks += tasks;
                aa.failed += failed;
                aa.durationMs += duration;
                aa.totalTokens += tokens;
                aa.cost += cost;
                if (!cur.empty()) aa.currency = cur;
                ModelAgg& ma = models[alias + "\n" + model];
                ma.alias = alias;
                ma.model = model;
                ma.tasks += tasks;
                ma.failed += failed;
                ma.durationMs += duration;
                ma.totalTokens += tokens;
                ma.cost += cost;
                if (!cur.empty()) ma.currency = cur;
                RepoAgg& ra = repos[repoPath];
                ra.repoPath = repoPath;
                ra.tasks += tasks;
                ra.failed += failed;
                ra.durationMs += duration;
                ra.totalTokens += tokens;
                ra.cost += cost;
                if (!cur.empty()) ra.currency = cur;
            }
        }
    }

    {
        SqliteStmt st;
        if (d.Prepare("SELECT u.id,u.task_id,u.alias,u.extension_id,u.model,u.repo_path,u.status,"
                      "u.duration_ms,u.total_tokens,u.context_size,u.cost_amount,u.currency,"
                      "u.created_at,t.payload_state,t.archived_at,t.thread_id,t.output_ref,t.summary "
                      "FROM usage_records u LEFT JOIN tasks t ON t.id=u.task_id "
                      "WHERE u.created_at>=? ORDER BY u.created_at DESC LIMIT 10000",
                      st)) {
            BindInt64(st.stmt, 1, fromMs);
            while (sqlite3_step(st.stmt) == SQLITE_ROW) {
                const std::string id = RowStr(st.stmt, 0);
                const std::string taskId = RowStr(st.stmt, 1);
                const std::string alias = RowStr(st.stmt, 2);
                const std::string extId = RowStr(st.stmt, 3);
                const std::string model = RowStr(st.stmt, 4);
                const std::string repoPath = RowStr(st.stmt, 5);
                facetAliases.insert(alias);
                facetModels.insert(model);
                facetRepos.insert(repoPath);
                if (!passFilters(alias, model, repoPath)) continue;
                const std::string status = RowStr(st.stmt, 6);
                const long long duration = RowInt(st.stmt, 7);
                const long long tokens = RowInt(st.stmt, 8);
                const long long context = RowInt(st.stmt, 9);
                const double cost = sqlite3_column_double(st.stmt, 10);
                const std::string cur = RowStr(st.stmt, 11);
                const long long createdAt = RowInt(st.stmt, 12);
                const std::string rawPayloadState = RowStr(st.stmt, 13);
                const std::string payloadState = rawPayloadState.empty() ? "full" : rawPayloadState;
                const bool archived = sqlite3_column_type(st.stmt, 14) != SQLITE_NULL;
                const long long archivedAt = archived ? RowInt(st.stmt, 14) : 0;
                const std::string threadId = RowStr(st.stmt, 15);
                const bool hasOutput = !RowStr(st.stmt, 16).empty();
                const bool failed = status == "failed" || status == "cancelled";
                const bool completed = status == "completed";
                if (recent.size() < 80) {
                    recent.push_back(json{
                        {"id", id}, {"taskId", taskId}, {"alias", alias}, {"extensionId", extId},
                        {"model", model}, {"repoPath", repoPath}, {"status", status},
                        {"durationMs", duration}, {"totalTokens", tokens},
                        {"contextUsed", tokens}, {"contextSize", context},
                        {"costAmount", cost}, {"currency", cur}, {"createdAt", createdAt},
                        {"payloadState", payloadState},
                        {"archivedAt", archivedAt > 0 ? json(archivedAt) : json(nullptr)},
                        {"threadId", threadId},
                        {"summary", RowStr(st.stmt, 17)},
                        {"transcriptAvailable", payloadState == "full" && hasOutput},
                    });
                }
                AgentAgg& aa = rawAgents[alias + "\n" + extId];
                aa.alias = alias;
                aa.extensionId = extId;
                aa.tasks += 1;
                if (completed) aa.completed += 1;
                if (failed) aa.failed += 1;
                aa.durationMs += duration;
                aa.totalTokens += tokens;
                aa.maxContext = std::max(aa.maxContext, context);
                aa.cost += cost;
                if (!cur.empty()) aa.currency = cur;
                ModelAgg& ma = rawModels[alias + "\n" + model];
                ma.alias = alias;
                ma.model = model;
                ma.tasks += 1;
                if (completed) ma.completed += 1;
                if (failed) ma.failed += 1;
                ma.durationMs += duration;
                ma.totalTokens += tokens;
                ma.maxContext = std::max(ma.maxContext, context);
                ma.cost += cost;
                if (!cur.empty()) ma.currency = cur;
                const std::string day = DayLocalFromMs(createdAt);
                DayAgg& da = rawDays[day];
                da.day = day;
                da.tasks += 1;
                if (completed) da.completed += 1;
                if (failed) da.failed += 1;
                da.durationMs += duration;
                da.totalTokens += tokens;
                da.maxContext = std::max(da.maxContext, context);
                da.cost += cost;
                if (!cur.empty()) da.currency = cur;
                RepoAgg& ra = rawRepos[repoPath];
                ra.repoPath = repoPath;
                ra.tasks += 1;
                if (completed) ra.completed += 1;
                if (failed) ra.failed += 1;
                ra.durationMs += duration;
                ra.totalTokens += tokens;
                ra.maxContext = std::max(ra.maxContext, context);
                ra.cost += cost;
                if (!cur.empty()) ra.currency = cur;
            }
        }
    }

    if (haveDailyRows) {
        for (auto& [key, aa] : agents) {
            aa.completed = std::max(0LL, aa.tasks - aa.failed);
            auto it = rawAgents.find(key);
            if (it != rawAgents.end()) aa.maxContext = it->second.maxContext;
        }
        for (auto& [key, ma] : models) {
            ma.completed = std::max(0LL, ma.tasks - ma.failed);
            auto it = rawModels.find(key);
            if (it != rawModels.end()) ma.maxContext = it->second.maxContext;
        }
        for (auto& [day, da] : daily) {
            da.completed = std::max(0LL, da.tasks - da.failed);
            auto it = rawDays.find(day);
            if (it != rawDays.end()) da.maxContext = it->second.maxContext;
        }
        for (auto& [key, ra] : repos) {
            ra.completed = std::max(0LL, ra.tasks - ra.failed);
            auto it = rawRepos.find(key);
            if (it != rawRepos.end()) ra.maxContext = it->second.maxContext;
        }
    } else {
        agents = std::move(rawAgents);
        models = std::move(rawModels);
        daily = std::move(rawDays);
        repos = std::move(rawRepos);
    }

    long long totalTasks = 0, totalCompleted = 0, totalFailed = 0, totalDuration = 0;
    long long totalTokens = 0, maxContext = 0;
    double totalCost = 0;
    std::string currency;
    auto rate = [](long long completed, long long tasks) {
        return tasks > 0 ? static_cast<double>(completed) / static_cast<double>(tasks) : 0.0;
    };
    auto avgMs = [](long long duration, long long tasks) -> long long {
        return tasks > 0 ? duration / tasks : 0;
    };
    auto agentRows = json::array();
    std::vector<AgentAgg> agentVec;
    for (auto& [key, value] : agents) {
        agentVec.push_back(value);
        totalTasks += value.tasks;
        totalCompleted += value.completed;
        totalFailed += value.failed;
        totalDuration += value.durationMs;
        totalTokens += value.totalTokens;
        maxContext = std::max(maxContext, value.maxContext);
        totalCost += value.cost;
        if (!value.currency.empty()) currency = value.currency;
    }
    std::sort(agentVec.begin(), agentVec.end(), [](const AgentAgg& a, const AgentAgg& b) {
        return a.tasks > b.tasks;
    });
    for (const auto& a : agentVec) {
        agentRows.push_back(json{{"alias", a.alias}, {"extensionId", a.extensionId},
                                 {"tasks", a.tasks}, {"completed", a.completed},
                                 {"failed", a.failed}, {"durationMs", a.durationMs},
                                 {"avgDurationMs", avgMs(a.durationMs, a.tasks)},
                                 {"successRate", rate(a.completed, a.tasks)},
                                 {"totalTokens", a.totalTokens}, {"contextUsed", a.totalTokens},
                                 {"maxContext", a.maxContext}, {"costAmount", a.cost},
                                 {"currency", a.currency}});
    }
    auto modelRows = json::array();
    std::vector<ModelAgg> modelVec;
    for (auto& [key, value] : models) modelVec.push_back(value);
    std::sort(modelVec.begin(), modelVec.end(), [](const ModelAgg& a, const ModelAgg& b) {
        return a.tasks > b.tasks;
    });
    for (const auto& m : modelVec) {
        modelRows.push_back(json{{"alias", m.alias}, {"model", m.model}, {"tasks", m.tasks},
                                 {"completed", m.completed}, {"failed", m.failed},
                                 {"durationMs", m.durationMs},
                                 {"avgDurationMs", avgMs(m.durationMs, m.tasks)},
                                 {"successRate", rate(m.completed, m.tasks)},
                                 {"totalTokens", m.totalTokens}, {"contextUsed", m.totalTokens},
                                 {"maxContext", m.maxContext}, {"costAmount", m.cost},
                                 {"currency", m.currency}});
    }
    auto repoRows = json::array();
    std::vector<RepoAgg> repoVec;
    for (auto& [key, value] : repos) repoVec.push_back(value);
    std::sort(repoVec.begin(), repoVec.end(), [](const RepoAgg& a, const RepoAgg& b) {
        return a.tasks > b.tasks;
    });
    for (const auto& r : repoVec) {
        repoRows.push_back(json{{"repoPath", r.repoPath}, {"tasks", r.tasks},
                                {"completed", r.completed}, {"failed", r.failed},
                                {"durationMs", r.durationMs},
                                {"avgDurationMs", avgMs(r.durationMs, r.tasks)},
                                {"successRate", rate(r.completed, r.tasks)},
                                {"totalTokens", r.totalTokens}, {"contextUsed", r.totalTokens},
                                {"maxContext", r.maxContext}, {"costAmount", r.cost},
                                {"currency", r.currency}});
    }
    auto dailyRows = json::array();
    for (const auto& [day, value] : daily) {
        dailyRows.push_back(json{{"day", day}, {"tasks", value.tasks},
                                 {"completed", value.completed}, {"failed", value.failed},
                                 {"durationMs", value.durationMs}, {"totalTokens", value.totalTokens},
                                 {"contextUsed", value.totalTokens}, {"maxContext", value.maxContext},
                                 {"costAmount", value.cost}, {"currency", value.currency}});
    }
    std::reverse(dailyRows.begin(), dailyRows.end());

    // Previous equal-length window aggregate from the durable daily table.
    const long long windowMs = std::max<long long>(1, now - fromMs);
    const long long prevFromMs = std::max<long long>(0, fromMs - windowMs);
    const std::string prevFromDay = DayLocalFromMs(prevFromMs);
    const std::string prevToDay = DayLocalFromMs(std::max<long long>(0, fromMs - 1000));
    long long prevTasks = 0, prevFailed = 0, prevDuration = 0, prevTokens = 0;
    double prevCost = 0;
    std::string prevCurrency;
    {
        SqliteStmt ps;
        if (d.Prepare("SELECT alias,model,repo_path,tasks,failed,duration_ms,total_tokens,"
                      "cost_amount,currency FROM usage_daily WHERE day>=? AND day<=?",
                      ps)) {
            BindText(ps.stmt, 1, prevFromDay);
            BindText(ps.stmt, 2, prevToDay);
            while (sqlite3_step(ps.stmt) == SQLITE_ROW) {
                if (!passFilters(RowStr(ps.stmt, 0), RowStr(ps.stmt, 1), RowStr(ps.stmt, 2))) continue;
                prevTasks += RowInt(ps.stmt, 3);
                prevFailed += RowInt(ps.stmt, 4);
                prevDuration += RowInt(ps.stmt, 5);
                prevTokens += RowInt(ps.stmt, 6);
                prevCost += sqlite3_column_double(ps.stmt, 7);
                const std::string cur = RowStr(ps.stmt, 8);
                if (!cur.empty()) prevCurrency = cur;
            }
        }
    }
    json previousTotals{{"tasks", prevTasks},
                        {"completed", std::max(0LL, prevTasks - prevFailed)},
                        {"failed", prevFailed},
                        {"durationMs", prevDuration},
                        {"totalTokens", prevTokens},
                        {"costAmount", prevCost},
                        {"currency", prevCurrency},
                        {"fromDay", prevFromDay},
                        {"toDay", prevToDay}};
    auto facetJson = [](const std::set<std::string>& values) {
        json arr = json::array();
        for (const auto& value : values) {
            if (!value.empty()) arr.push_back(value);
        }
        return arr;
    };
    const long long activeTasks = d.ScalarInt(
        "SELECT COUNT(*) FROM tasks WHERE status IN ('queued','starting','running','waiting_permission')");
    const long long indexedTasks = d.ScalarInt("SELECT COUNT(*) FROM tasks");
    return json{
        {"ok", true},
        {"windowDays", days},
        {"fromMs", fromMs},
        {"fromDay", fromDay},
        {"toDay", toDay},
        {"generatedAt", now},
        {"activeTasks", activeTasks},
        {"indexedTasks", indexedTasks},
        {"filters", json{{"repoPath", filterRepo.empty() ? "" : JStr(params, "repoPath")},
                         {"alias", filterAlias.empty() ? "" : JStr(params, "alias")},
                         {"model", filterModel.empty() ? "" : JStr(params, "model")}}},
        {"facets", json{{"repos", facetJson(facetRepos)},
                        {"aliases", facetJson(facetAliases)},
                        {"models", facetJson(facetModels)}}},
        {"totals", json{{"tasks", totalTasks}, {"completed", totalCompleted},
                        {"failed", totalFailed}, {"durationMs", totalDuration},
                        {"avgDurationMs", avgMs(totalDuration, totalTasks)},
                        {"successRate", rate(totalCompleted, totalTasks)},
                        {"totalTokens", totalTokens}, {"contextUsed", totalTokens},
                        {"maxContext", maxContext}, {"costAmount", totalCost},
                        {"currency", currency}}},
        {"previousTotals", previousTotals},
        {"byAgent", agentRows},
        {"byModel", modelRows},
        {"byRepo", repoRows},
        {"daily", dailyRows},
        {"storedDaily", storedDaily},
        {"recent", recent},
    };
}

json AgentIndex::ExportUsageCsv(const json& params) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) throw std::runtime_error("agent index not ready");
    std::string mode = LowerAscii(Trim(JStr(params, "mode", "daily")));
    if (mode != "daily" && mode != "tasks") throw std::runtime_error("mode must be daily or tasks");
    const long long now = NowMs();
    const int days = static_cast<int>(std::clamp<long long>(JInt(params, "days", 30), 1, 3650));
    long long fromMs = JInt(params, "fromMs", 0);
    if (fromMs <= 0) fromMs = now - static_cast<long long>(days) * 24LL * 3600 * 1000;
    if (fromMs > now) fromMs = now;
    const std::string filterRepo = LowerAscii(Trim(JStr(params, "repoPath")));
    const std::string filterAlias = LowerAscii(Trim(JStr(params, "alias")));
    const std::string filterModel = LowerAscii(Trim(JStr(params, "model")));
    auto pass = [&](const std::string& alias, const std::string& model, const std::string& repo) {
        if (!filterAlias.empty() && LowerAscii(alias) != filterAlias) return false;
        if (!filterModel.empty() && LowerAscii(model) != filterModel) return false;
        if (!filterRepo.empty() && LowerAscii(repo) != filterRepo) return false;
        return true;
    };
    std::string csv = "\xEF\xBB\xBF";
    long long rows = 0;
    if (mode == "daily") {
        csv += "day,alias,extensionId,model,repoPath,tasks,failed,durationMs,totalTokens,costAmount,currency\r\n";
        SqliteStmt st;
        if (d.Prepare("SELECT day,alias,extension_id,model,repo_path,tasks,failed,duration_ms,"
                      "total_tokens,cost_amount,currency FROM usage_daily WHERE day>=? AND day<=? "
                      "ORDER BY day DESC, alias, model, repo_path",
                      st)) {
            BindText(st.stmt, 1, DayLocalFromMs(fromMs));
            BindText(st.stmt, 2, DayLocalFromMs(now));
            while (sqlite3_step(st.stmt) == SQLITE_ROW) {
                const std::string alias = RowStr(st.stmt, 1);
                const std::string model = RowStr(st.stmt, 3);
                const std::string repo = RowStr(st.stmt, 4);
                if (!pass(alias, model, repo)) continue;
                std::ostringstream row;
                row << CsvEscape(RowStr(st.stmt, 0)) << ',' << CsvEscape(alias) << ','
                    << CsvEscape(RowStr(st.stmt, 2)) << ',' << CsvEscape(model) << ','
                    << CsvEscape(repo) << ',' << RowInt(st.stmt, 5) << ',' << RowInt(st.stmt, 6) << ','
                    << RowInt(st.stmt, 7) << ',' << RowInt(st.stmt, 8) << ','
                    << sqlite3_column_double(st.stmt, 9) << ',' << CsvEscape(RowStr(st.stmt, 10))
                    << "\r\n";
                csv += row.str();
                ++rows;
            }
        }
    } else {
        csv += "createdAt,taskId,alias,extensionId,model,repoPath,status,durationMs,contextUsed,"
               "contextSize,costAmount,currency,payloadState,archivedAt\r\n";
        SqliteStmt st;
        if (d.Prepare("SELECT u.id,u.task_id,u.alias,u.extension_id,u.model,u.repo_path,u.status,"
                      "u.duration_ms,u.total_tokens,u.context_size,u.cost_amount,u.currency,"
                      "u.created_at,t.payload_state,t.archived_at FROM usage_records u "
                      "LEFT JOIN tasks t ON t.id=u.task_id WHERE u.created_at>=? "
                      "ORDER BY u.created_at DESC",
                      st)) {
            BindInt64(st.stmt, 1, fromMs);
            while (sqlite3_step(st.stmt) == SQLITE_ROW) {
                const std::string alias = RowStr(st.stmt, 2);
                const std::string model = RowStr(st.stmt, 4);
                const std::string repo = RowStr(st.stmt, 5);
                if (!pass(alias, model, repo)) continue;
                const long long archivedAt =
                    sqlite3_column_type(st.stmt, 14) != SQLITE_NULL ? RowInt(st.stmt, 14) : 0;
                std::ostringstream row;
                row << IsoLocalFromMs(RowInt(st.stmt, 12)) << ',' << CsvEscape(RowStr(st.stmt, 1)) << ','
                    << CsvEscape(alias) << ',' << CsvEscape(RowStr(st.stmt, 3)) << ','
                    << CsvEscape(model) << ',' << CsvEscape(repo) << ','
                    << CsvEscape(RowStr(st.stmt, 6)) << ',' << RowInt(st.stmt, 7) << ','
                    << RowInt(st.stmt, 8) << ',' << RowInt(st.stmt, 9) << ','
                    << sqlite3_column_double(st.stmt, 10) << ',' << CsvEscape(RowStr(st.stmt, 11)) << ','
                    << CsvEscape(RowStr(st.stmt, 13)) << ',' << archivedAt << "\r\n";
                csv += row.str();
                ++rows;
            }
        }
    }
    const fs::path dataRoot = PathFromUtf8(d.dataDir);
    fs::path target;
    const std::string rawPath = Trim(JStr(params, "path"));
    if (rawPath.empty()) {
        const fs::path exportsDir = dataRoot / L"exports";
        EnsureDirectory(exportsDir);
        target = exportsDir /
                 Utf8ToWide("usage-" + mode + "-" + TimestampForFile() + "-" + RandomId().substr(0, 4) + ".csv");
    } else {
        fs::path requested = PathFromUtf8(rawPath);
        target = requested.is_absolute() ? requested : (dataRoot / requested);
    }
    if (!WriteFileAtomic(target, csv)) throw std::runtime_error("failed to write usage CSV");
    return json{{"ok", true},
                {"mode", mode},
                {"path", PathToUtf8(target)},
                {"rows", rows},
                {"bytes", csv.size()},
                {"fromMs", fromMs},
                {"toMs", now}};
}

void AgentIndex::RecordTaskEvent(const std::string& event, const json& taskJson) {
    auto& d = *impl_;
    try {
        std::lock_guard<std::recursive_mutex> lock(d.mtx);
        if (!d.ready || !taskJson.is_object()) return;
        json task = taskJson;
        const std::string taskId = JStr(task, "id");
        if (taskId.empty()) return;
        for (const char* key : {"outputText", "thoughtText"}) {
            if (task.contains(key) && task[key].is_string()) {
                const std::string value = task[key].get<std::string>();
                if (value.size() > 64 * 1024) {
                    task[key] = TrimUtf8Bytes(value.substr(value.size() - 64 * 1024), 64 * 1024);
                    task["eventTruncated"] = true;
                }
            }
        }
        if (task.contains("steps") && task["steps"].is_array() && task["steps"].size() > 80) {
            json steps = json::array();
            for (size_t i = task["steps"].size() - 80; i < task["steps"].size(); ++i) {
                steps.push_back(task["steps"][i]);
            }
            task["steps"] = std::move(steps);
        }
        const long long now = NowMs();
        const long long expiresAt = now + 30LL * 60 * 1000;
        SqliteStmt ins;
        if (!d.Prepare("INSERT INTO task_events(task_id,owner_host_id,event,payload,payload_ref,created_at,expires_at) "
                       "VALUES(?,?,?,?,NULL,?,?)",
                       ins))
            return;
        BindText(ins.stmt, 1, taskId);
        BindText(ins.stmt, 2, d.hostId);
        BindText(ins.stmt, 3, event);
        BindText(ins.stmt, 4, task.dump(-1, ' ', false, json::error_handler_t::replace));
        BindInt64(ins.stmt, 5, now);
        BindInt64(ins.stmt, 6, expiresAt);
        sqlite3_step(ins.stmt);
    } catch (...) {
    }
}

long long AgentIndex::LatestTaskEventSeq() {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) return 0;
    return d.ScalarInt("SELECT COALESCE(MAX(seq),0) FROM task_events");
}

json AgentIndex::FetchTaskEventsAfter(long long afterSeq, int limitIn, bool includeSelf) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) throw std::runtime_error("agent index not ready");
    const int limit = std::clamp(limitIn <= 0 ? 50 : limitIn, 1, 200);
    std::string sql = "SELECT seq, task_id, owner_host_id, event, payload, created_at FROM task_events WHERE seq>?";
    if (!includeSelf) sql += " AND owner_host_id<>?";
    sql += " ORDER BY seq ASC LIMIT ?";
    SqliteStmt st;
    if (!d.Prepare(sql, st)) throw std::runtime_error("failed to query task events");
    BindInt64(st.stmt, 1, afterSeq);
    int idx = 2;
    if (!includeSelf) BindText(st.stmt, idx++, d.hostId);
    sqlite3_bind_int(st.stmt, idx, limit);
    json events = json::array();
    long long latest = afterSeq;
    while (sqlite3_step(st.stmt) == SQLITE_ROW) {
        const long long seq = RowInt(st.stmt, 0);
        latest = std::max(latest, seq);
        const std::string payloadText = RowStr(st.stmt, 4);
        json task = json::parse(payloadText, nullptr, false);
        events.push_back(json{
            {"seq", seq},
            {"taskId", RowStr(st.stmt, 1)},
            {"ownerHostId", RowStr(st.stmt, 2)},
            {"event", RowStr(st.stmt, 3)},
            {"task", task.is_discarded() ? json(nullptr) : task},
            {"createdAt", RowInt(st.stmt, 5)},
        });
    }
    return json{{"ok", true}, {"events", events}, {"latestSeq", latest}};
}

json AgentIndex::ListThreads(const json& params) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) throw std::runtime_error("agent index not ready");
    const std::string repoPath = Trim(JStr(params, "repoPath"));
    const bool includeArchived = JBool(params, "includeArchived", false);
    const int limit = static_cast<int>(std::clamp<long long>(JInt(params, "limit", 50), 1, 500));
    std::string sql =
        "SELECT t.id, t.repo_path, t.title, t.status, t.summary, t.created_at, t.updated_at, "
        "t.last_activity_at, t.expires_at, t.archived_at, "
        "(SELECT COUNT(*) FROM tasks WHERE tasks.thread_id=t.id) AS task_count, "
        "(SELECT COUNT(*) FROM nodes WHERE nodes.thread_id=t.id) AS node_count, "
        "(SELECT COUNT(*) FROM artifacts WHERE artifacts.thread_id=t.id) AS artifact_count, "
        "(SELECT id FROM checkpoints WHERE checkpoints.thread_id=t.id ORDER BY created_at DESC LIMIT 1) AS latest_checkpoint_id, "
        "(SELECT id FROM context_snapshots WHERE context_snapshots.thread_id=t.id ORDER BY created_at DESC LIMIT 1) AS latest_context_snapshot_id "
        "FROM threads t WHERE 1=1";
    if (!repoPath.empty()) sql += " AND t.repo_path=?";
    if (!includeArchived) sql += " AND t.archived_at IS NULL";
    sql += " ORDER BY t.last_activity_at DESC LIMIT ?";
    SqliteStmt st;
    if (!d.Prepare(sql, st)) throw std::runtime_error("failed to list threads");
    int index = 1;
    if (!repoPath.empty()) BindText(st.stmt, index++, repoPath);
    sqlite3_bind_int(st.stmt, index, limit);
    json threads = json::array();
    while (sqlite3_step(st.stmt) == SQLITE_ROW) threads.push_back(RowJson(st.stmt));
    return json{{"threads", threads}, {"count", threads.size()}};
}

json AgentIndex::GetThread(const std::string& id) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) throw std::runtime_error("agent index not ready");
    SqliteStmt st;
    if (!d.Prepare("SELECT * FROM threads WHERE id=?", st)) throw std::runtime_error("failed to get thread");
    BindText(st.stmt, 1, id);
    if (sqlite3_step(st.stmt) != SQLITE_ROW) throw std::runtime_error("thread not found: " + id);
    json thread = RowJson(st.stmt);
    auto listForThread = [&](const std::string& sql, int limit = 300) {
        json rows = json::array();
        SqliteStmt q;
        if (!d.Prepare(sql, q)) return rows;
        BindText(q.stmt, 1, id);
        sqlite3_bind_int(q.stmt, 2, limit);
        while (sqlite3_step(q.stmt) == SQLITE_ROW) rows.push_back(RowJson(q.stmt));
        return rows;
    };
    json tasks = listForThread("SELECT * FROM tasks WHERE thread_id=? ORDER BY created_at ASC LIMIT ?");
    json nodes = listForThread("SELECT * FROM nodes WHERE thread_id=? ORDER BY seq ASC LIMIT ?", 500);
    json artifacts = listForThread("SELECT * FROM artifacts WHERE thread_id=? ORDER BY created_at DESC LIMIT ?");
    json checkpoints = listForThread("SELECT * FROM checkpoints WHERE thread_id=? ORDER BY created_at DESC LIMIT ?");
    json contexts = listForThread("SELECT * FROM context_snapshots WHERE thread_id=? ORDER BY created_at DESC LIMIT ?");
    json compactions = listForThread("SELECT * FROM compaction_records WHERE thread_id=? ORDER BY created_at DESC LIMIT ?");
    for (auto& ctx : contexts) {
        if (ctx.contains("digestRef")) {
            ctx["digest"] = d.ReadContentFileByRefLocked(ctx["digestRef"].is_string() ? ctx["digestRef"].get<std::string>() : "");
        }
        if (ctx.contains("coveredIds") && ctx["coveredIds"].is_string()) {
            const json parsed = json::parse(ctx["coveredIds"].get<std::string>(), nullptr, false);
            if (!parsed.is_discarded()) ctx["coveredIds"] = parsed;
        }
    }
    return json{
        {"thread", thread},
        {"tasks", tasks},
        {"nodes", nodes},
        {"artifacts", artifacts},
        {"checkpoints", checkpoints},
        {"contextSnapshots", contexts},
        {"compactions", compactions},
    };
}

json AgentIndex::Timeline(const std::string& threadId, int limitIn) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) throw std::runtime_error("agent index not ready");
    const int limit = std::clamp(limitIn, 1, 1000);
    SqliteStmt st;
    if (!d.Prepare("SELECT * FROM nodes WHERE thread_id=? ORDER BY seq ASC LIMIT ?", st)) {
        throw std::runtime_error("failed to query timeline");
    }
    BindText(st.stmt, 1, threadId);
    sqlite3_bind_int(st.stmt, 2, limit);
    json nodes = json::array();
    while (sqlite3_step(st.stmt) == SQLITE_ROW) nodes.push_back(RowJson(st.stmt));
    json relations = json::array();
    {
        SqliteStmt rel;
        if (d.Prepare("SELECT r.* FROM node_relations r JOIN nodes n ON n.id=r.src_node_id "
                      "WHERE n.thread_id=? LIMIT 500",
                      rel)) {
            BindText(rel.stmt, 1, threadId);
            while (sqlite3_step(rel.stmt) == SQLITE_ROW) relations.push_back(RowJson(rel.stmt));
        }
    }
    return json{{"threadId", threadId}, {"nodes", nodes}, {"relations", relations}, {"count", nodes.size()}};
}

json AgentIndex::ListTasks(const json& params) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) throw std::runtime_error("agent index not ready");
    const std::string threadId = Trim(JStr(params, "threadId"));
    const std::string repoPath = Trim(JStr(params, "repoPath"));
    const std::string status = Trim(JStr(params, "status"));
    const bool includeArchived = JBool(params, "includeArchived", true);
    const int limit = static_cast<int>(std::clamp<long long>(JInt(params, "limit", 100), 1, 500));
    std::string sql = "SELECT * FROM tasks WHERE 1=1";
    if (!threadId.empty()) sql += " AND thread_id=?";
    if (!repoPath.empty()) sql += " AND repo_path=?";
    if (!status.empty()) sql += " AND status=?";
    if (!includeArchived) sql += " AND archived_at IS NULL";
    sql += " ORDER BY created_at DESC LIMIT ?";
    SqliteStmt st;
    if (!d.Prepare(sql, st)) throw std::runtime_error("failed to list tasks");
    int idx = 1;
    if (!threadId.empty()) BindText(st.stmt, idx++, threadId);
    if (!repoPath.empty()) BindText(st.stmt, idx++, repoPath);
    if (!status.empty()) BindText(st.stmt, idx++, status);
    sqlite3_bind_int(st.stmt, idx, limit);
    json tasks = json::array();
    while (sqlite3_step(st.stmt) == SQLITE_ROW) tasks.push_back(RowJson(st.stmt));
    return json{{"tasks", tasks}, {"count", tasks.size()}};
}

json AgentIndex::TasksForUi(const json& params) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) throw std::runtime_error("agent index not ready");
    return d.TasksForUiLocked(params);
}

json AgentIndex::GetTaskForUi(const std::string& taskId) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) return nullptr;
    return d.GetTaskForUiLocked(taskId);
}

json AgentIndex::ListArtifacts(const json& params) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) throw std::runtime_error("agent index not ready");
    const std::string kind = Trim(JStr(params, "kind"));
    const std::string threadId = Trim(JStr(params, "threadId"));
    const std::string taskId = Trim(JStr(params, "taskId"));
    const bool includeArchived = JBool(params, "includeArchived", true);
    const int limit = static_cast<int>(std::clamp<long long>(JInt(params, "limit", 200), 1, 1000));
    std::string sql = "SELECT * FROM artifacts WHERE 1=1";
    if (!kind.empty()) sql += " AND kind=?";
    if (!threadId.empty()) sql += " AND thread_id=?";
    if (!taskId.empty()) sql += " AND task_id=?";
    if (!includeArchived) sql += " AND archived_at IS NULL";
    sql += " ORDER BY created_at DESC LIMIT ?";
    SqliteStmt st;
    if (!d.Prepare(sql, st)) throw std::runtime_error("failed to list artifacts");
    int idx = 1;
    if (!kind.empty()) BindText(st.stmt, idx++, kind);
    if (!threadId.empty()) BindText(st.stmt, idx++, threadId);
    if (!taskId.empty()) BindText(st.stmt, idx++, taskId);
    sqlite3_bind_int(st.stmt, idx, limit);
    json artifacts = json::array();
    while (sqlite3_step(st.stmt) == SQLITE_ROW) {
        json row = RowJson(st.stmt);
        const std::string artifactId = row.value("id", "");
        json tags = json::array();
        SqliteStmt tq;
        if (d.Prepare("SELECT namespace, value FROM tags WHERE entity_type='artifact' AND entity_id=?", tq)) {
            BindText(tq.stmt, 1, artifactId);
            while (sqlite3_step(tq.stmt) == SQLITE_ROW) {
                tags.push_back(json{{"namespace", RowStr(tq.stmt, 0)}, {"value", RowStr(tq.stmt, 1)}});
            }
        }
        row["tags"] = tags;
        artifacts.push_back(std::move(row));
    }
    return json{{"artifacts", artifacts}, {"count", artifacts.size()}};
}

json AgentIndex::ListNodes(const json& params) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) throw std::runtime_error("agent index not ready");
    const std::string threadId = Trim(JStr(params, "threadId"));
    const std::string taskId = Trim(JStr(params, "taskId"));
    const std::string kind = Trim(JStr(params, "kind"));
    const int limit = static_cast<int>(std::clamp<long long>(JInt(params, "limit", 200), 1, 1000));
    std::string sql = "SELECT * FROM nodes WHERE 1=1";
    if (!threadId.empty()) sql += " AND thread_id=?";
    if (!taskId.empty()) sql += " AND task_id=?";
    if (!kind.empty()) sql += " AND kind=?";
    sql += " ORDER BY seq ASC LIMIT ?";
    SqliteStmt st;
    if (!d.Prepare(sql, st)) throw std::runtime_error("failed to list nodes");
    int idx = 1;
    if (!threadId.empty()) BindText(st.stmt, idx++, threadId);
    if (!taskId.empty()) BindText(st.stmt, idx++, taskId);
    if (!kind.empty()) BindText(st.stmt, idx++, kind);
    sqlite3_bind_int(st.stmt, idx, limit);
    json nodes = json::array();
    while (sqlite3_step(st.stmt) == SQLITE_ROW) nodes.push_back(RowJson(st.stmt));
    return json{{"nodes", nodes}, {"count", nodes.size()}};
}

json AgentIndex::ReadTranscript(const std::string& taskId, const std::string& kind,
                                long long offset, long long limitIn) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) throw std::runtime_error("agent index not ready");
    const std::string k = kind.empty() ? "output" : LowerAscii(kind);
    if (k != "output" && k != "prompt" && k != "thought") {
        throw std::runtime_error("kind must be output, prompt or thought");
    }
    const char* col = k == "output" ? "output_ref" : (k == "prompt" ? "prompt_ref" : "thought_ref");
    std::string contentId, relPath;
    {
        SqliteStmt st;
        if (!d.Prepare(std::string("SELECT t.") + col + ", c.rel_path FROM tasks t "
                       "LEFT JOIN content_index c ON c.id=t." + col + " WHERE t.id=?",
                       st)) {
            throw std::runtime_error("failed to read transcript");
        }
        BindText(st.stmt, 1, taskId);
        if (sqlite3_step(st.stmt) != SQLITE_ROW) throw std::runtime_error("task not found: " + taskId);
        if (sqlite3_column_type(st.stmt, 0) != SQLITE_NULL) contentId = RowStr(st.stmt, 0);
        if (sqlite3_column_type(st.stmt, 1) != SQLITE_NULL) relPath = RowStr(st.stmt, 1);
    }
    const long long limit = std::clamp<long long>(limitIn, 1, 1024 * 1024);
    const long long start = std::max<long long>(0, offset);
    if (contentId.empty() || relPath.empty()) {
        return json{{"taskId", taskId}, {"kind", k}, {"available", false}, {"offset", start},
                    {"limit", limit}, {"size", 0}, {"content", ""}};
    }
    std::error_code ec;
    const fs::path path = d.DataPath(relPath);
    const auto size = fs::exists(path, ec) ? static_cast<long long>(fs::file_size(path, ec)) : 0;
    std::string content;
    if (start < size) {
        std::ifstream in(path, std::ios::binary);
        if (in) {
            in.seekg(static_cast<std::streamoff>(start));
            content.resize(static_cast<size_t>(std::min<long long>(limit, size - start)));
            in.read(content.data(), static_cast<std::streamsize>(content.size()));
            content.resize(static_cast<size_t>(in.gcount()));
        }
    }
    return json{{"taskId", taskId}, {"kind", k}, {"available", true}, {"offset", start},
                {"limit", limit}, {"size", size}, {"contentRef", contentId}, {"relPath", relPath},
                {"content", content}, {"truncated", start + static_cast<long long>(content.size()) < size}};
}

json AgentIndex::RestoreNode(const std::string& nodeId, const json& params) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) throw std::runtime_error("agent index not ready");
    const RetentionPolicy policy = d.LoadRetention();
    json sourceNode;
    {
        SqliteStmt st;
        if (!d.Prepare("SELECT * FROM nodes WHERE id=?", st)) throw std::runtime_error("failed to read node");
        BindText(st.stmt, 1, nodeId);
        if (sqlite3_step(st.stmt) != SQLITE_ROW) throw std::runtime_error("node not found: " + nodeId);
        sourceNode = RowJson(st.stmt);
    }
    const std::string resolvedCheckpointId = FindCheckpointForNode(nodeId);
    const std::string sourceThreadId = sourceNode.value("threadId", "");
    std::string repoPath;
    {
        SqliteStmt st;
        if (d.Prepare("SELECT repo_path FROM threads WHERE id=?", st)) {
            BindText(st.stmt, 1, sourceThreadId);
            if (sqlite3_step(st.stmt) == SQLITE_ROW) repoPath = RowStr(st.stmt, 0);
        }
    }
    const long long now = NowMs();
    const long long skeletonDeadline = now + policy.skeletonMs;
    const std::string newThreadId = "thread_restore_" + RandomId();
    const std::string title = "Restore · " + sourceNode.value("title", "");
    d.EnsureThreadLocked(newThreadId, repoPath, TrimUtf8Bytes(title, 120), policy);
    const std::string newNodeId = "node_restore_" + RandomId();
    d.UpsertNodeLocked(newNodeId, newThreadId, sourceNode.value("taskId", ""), "", "restore",
                       "completed", title, sourceNode.value("summary", ""), "restore",
                       sourceNode.value("alias", ""), sourceNode.value("extensionId", ""),
                       sourceNode.value("model", ""), "", "", now, skeletonDeadline, true);
    {
        SqliteStmt rel;
        if (d.Prepare("INSERT OR IGNORE INTO node_relations(src_node_id,dst_node_id,relation,created_at) "
                      "VALUES(?,?,'restored_from',?)",
                      rel)) {
            BindText(rel.stmt, 1, newNodeId);
            BindText(rel.stmt, 2, nodeId);
            BindInt64(rel.stmt, 3, now);
            sqlite3_step(rel.stmt);
        }
    }
    // Clone the latest available context snapshot for the source thread.
    json context = GetContext(sourceThreadId);
    std::string contextId;
    if (context.contains("context") && context["context"].is_object()) {
        const json& ctx = context["context"];
        contextId = "ctx_" + SafeComponent(newThreadId, 60);
        const std::string pinned = ctx.value("pinned", "");
        const std::string digest = ctx.value("digest", "");
        std::string pinnedRef, digestRef;
        const std::string safeThread = SafeComponent(newThreadId, 60);
        if (!pinned.empty()) {
            const std::string rel = "storage/context/" + safeThread + ".pinned.txt";
            if (WriteFileAtomic(d.DataPath(rel), pinned)) {
                pinnedRef = d.RegisterContentLocked(rel, "context", "text/plain");
                d.LinkContentLocked(pinnedRef, "context_snapshot", contextId, "pinned", true, skeletonDeadline, false);
            }
        }
        if (!digest.empty()) {
            const std::string rel = "storage/context/" + safeThread + ".digest.txt";
            if (WriteFileAtomic(d.DataPath(rel), digest)) {
                digestRef = d.RegisterContentLocked(rel, "context", "text/plain");
                d.LinkContentLocked(digestRef, "context_snapshot", contextId, "digest", true, skeletonDeadline, false);
            }
        }
        SqliteStmt ins;
        if (d.Prepare("INSERT INTO context_snapshots(id,thread_id,node_id,pinned_ref,digest_ref,covered_ids,"
                      "turns,token_estimate,created_at,expires_at,archived_at) VALUES(?,?,?,?,?,?,?,?,?,?,NULL)",
                      ins)) {
            BindText(ins.stmt, 1, contextId);
            BindText(ins.stmt, 2, newThreadId);
            BindText(ins.stmt, 3, newNodeId);
            BindNullableText(ins.stmt, 4, pinnedRef, !pinnedRef.empty());
            BindNullableText(ins.stmt, 5, digestRef, !digestRef.empty());
            BindText(ins.stmt, 6, ctx.value("coveredIds", "[]"));
            BindInt64(ins.stmt, 7, JInt(ctx, "turns", 0));
            BindInt64(ins.stmt, 8, JInt(ctx, "tokenEstimate", 0));
            BindInt64(ins.stmt, 9, now);
            BindInt64(ins.stmt, 10, skeletonDeadline);
            sqlite3_step(ins.stmt);
        }
    }
    // Node-specific checkpoint first (direct checkpoint_id, task checkpoint, or
    // latest checkpoint created before the node); fall back to the thread's latest.
    std::string checkpointId = resolvedCheckpointId;
    json checkpoint = nullptr;
    if (!checkpointId.empty()) {
        SqliteStmt cp;
        if (d.Prepare("SELECT * FROM checkpoints WHERE id=?", cp)) {
            BindText(cp.stmt, 1, checkpointId);
            if (sqlite3_step(cp.stmt) == SQLITE_ROW) checkpoint = RowJson(cp.stmt);
            else checkpointId.clear();
        }
    }
    if (checkpoint.is_null() && !sourceThreadId.empty()) {
        SqliteStmt cp;
        if (d.Prepare("SELECT * FROM checkpoints WHERE thread_id=? ORDER BY created_at DESC LIMIT 1", cp)) {
            BindText(cp.stmt, 1, sourceThreadId);
            if (sqlite3_step(cp.stmt) == SQLITE_ROW) {
                checkpoint = RowJson(cp.stmt);
                checkpointId = checkpoint.value("id", "");
            }
        }
    }
    if (!checkpointId.empty()) {
        SqliteStmt upd;
        if (d.Prepare("UPDATE nodes SET checkpoint_id=? WHERE id=?", upd)) {
            BindText(upd.stmt, 1, checkpointId);
            BindText(upd.stmt, 2, newNodeId);
            sqlite3_step(upd.stmt);
        }
    }
    std::string prompt = "[restore from node " + nodeId + "]\n";
    if (sourceNode.contains("title") && sourceNode["title"].is_string()) prompt += "Node: " + sourceNode["title"].get<std::string>() + "\n";
    if (sourceNode.contains("summary") && sourceNode["summary"].is_string()) prompt += "Summary: " + sourceNode["summary"].get<std::string>() + "\n";
    if (context.contains("context") && context["context"].is_object() && context["context"].contains("digest")) {
        const std::string digest = context["context"]["digest"].is_string() ? context["context"]["digest"].get<std::string>() : "";
        if (!digest.empty()) prompt += "Context digest:\n" + TrimUtf8Bytes(digest, 4000) + "\n";
    }
    json worktreeRestore = nullptr;
    if (JBool(params, "restoreWorktree", false)) {
        if (checkpointId.empty()) {
            throw std::runtime_error("no checkpoint is associated with node: " + nodeId);
        }
        json restoreParams = params;
        restoreParams["checkpointId"] = checkpointId;
        worktreeRestore = RestoreCheckpoint(checkpointId, restoreParams);
    }
    d.WriteGlobalStateLocked();
    json result{{"ok", true},
                {"sourceNodeId", nodeId},
                {"sourceThreadId", sourceThreadId},
                {"threadId", newThreadId},
                {"nodeId", newNodeId},
                {"checkpointId", checkpointId.empty() ? json(nullptr) : json(checkpointId)},
                {"contextSnapshotId", contextId.empty() ? json(nullptr) : json(contextId)},
                {"checkpoint", checkpoint},
                {"prompt", prompt}};
    if (!worktreeRestore.is_null()) result["worktreeRestore"] = worktreeRestore;
    return result;
}

// ===========================================================================
// Terminal / evidence indexing
// ===========================================================================

void AgentIndex::IndexTerminalBlocks(const std::string& repoPathIn, const std::string& tabIdIn,
                                     const json& blocks) {
    auto& d = *impl_;
    try {
        std::lock_guard<std::recursive_mutex> lock(d.mtx);
        if (!d.ready) return;
        const RetentionPolicy policy = d.LoadRetention();
        const long long now = NowMs();
        const long long skeletonDeadline = now + policy.skeletonMs;
        const std::string repoPath = TrimUtf8Bytes(repoPathIn, 1024);
        const std::string tabId = TrimUtf8Bytes(tabIdIn, 120);
        if (repoPath.empty() || tabId.empty() || !blocks.is_array()) return;
        for (const auto& block : blocks) {
            if (!block.is_object()) continue;
            const std::string blockId = TrimUtf8Bytes(JStr(block, "id"), 120);
            if (blockId.empty()) continue;
            const std::string command = TrimUtf8Bytes(JStr(block, "command"), 1000);
            const std::string status = JStr(block, "status", "done");
            const long long exitCode = JInt(block, "exitCode", 0);
            const long long startedAt = JInt(block, "startedAt", now);
            const long long finished = JInt(block, "finishedAt", startedAt);
            const long long durationMs = JInt(block, "durationMs", 0);
            const std::string artifactId = "terminal_command:" + tabId + ":" + blockId;
            const std::string summary = json{
                {"repoPath", repoPath}, {"tabId", tabId}, {"blockId", blockId},
                {"command", command}, {"exitCode", exitCode}, {"status", status},
                {"durationMs", durationMs}, {"promptLine", JInt(block, "promptLine", 0)},
                {"commandLine", JInt(block, "commandLine", 0)},
                {"outputStartLine", JInt(block, "outputStartLine", 0)},
                {"endLine", JInt(block, "endLine", 0)},
                {"startedAt", startedAt}, {"finishedAt", finished},
            }.dump();
            long long archivedAt = 0;
            {
                SqliteStmt sel;
                if (d.Prepare("SELECT archived_at FROM artifacts WHERE id=?", sel)) {
                    BindText(sel.stmt, 1, artifactId);
                    if (sqlite3_step(sel.stmt) == SQLITE_ROW && sqlite3_column_type(sel.stmt, 0) != SQLITE_NULL) {
                        archivedAt = RowInt(sel.stmt, 0);
                    }
                }
            }
            SqliteStmt up;
            if (d.Prepare("INSERT INTO artifacts(id,kind,thread_id,task_id,node_id,title,summary,status,"
                          "verdict,author_type,author_alias,author_extension_id,author_model,source_task_id,"
                          "payload_state,created_at,updated_at,expires_at,archived_at) "
                          "VALUES(?,'terminal_command','','','',?,?,?,'','terminal','terminal','','','','skeleton',?,?,?,?) "
                          "ON CONFLICT(id) DO UPDATE SET title=excluded.title, summary=excluded.summary, "
                          "status=excluded.status, updated_at=excluded.updated_at, "
                          "expires_at=CASE WHEN artifacts.archived_at IS NULL THEN excluded.expires_at ELSE NULL END",
                          up)) {
                BindText(up.stmt, 1, artifactId);
                BindText(up.stmt, 2, TrimUtf8Bytes(command, 300));
                BindText(up.stmt, 3, summary);
                BindText(up.stmt, 4, status);
                BindInt64(up.stmt, 5, startedAt > 0 ? startedAt : now);
                BindInt64(up.stmt, 6, finished > 0 ? finished : now);
                BindInt64(up.stmt, 7, skeletonDeadline);
                BindNullableInt(up.stmt, 8, archivedAt, archivedAt > 0);
                sqlite3_step(up.stmt);
            }
            // Keep tags fresh.
            {
                SqliteStmt del;
                if (d.Prepare("DELETE FROM tags WHERE entity_type='artifact' AND entity_id=?", del)) {
                    BindText(del.stmt, 1, artifactId);
                    sqlite3_step(del.stmt);
                }
                auto addTag = [&](const std::string& ns, const std::string& value) {
                    SqliteStmt tag;
                    if (d.Prepare("INSERT OR IGNORE INTO tags(entity_type,entity_id,namespace,value) "
                                  "VALUES('artifact',?,?,?)",
                                  tag)) {
                        BindText(tag.stmt, 1, artifactId);
                        BindText(tag.stmt, 2, ns);
                        BindText(tag.stmt, 3, TrimUtf8Bytes(value, 200));
                        sqlite3_step(tag.stmt);
                    }
                };
                addTag("kind", "terminal_command");
                addTag("repo", repoPath);
                addTag("status", status);
            }
            // Grep index command + metadata text.
            const std::string body = command + "\n" + summary;
            d.GrepIndexLocked("terminal_command", artifactId, command, body, "text/plain");
        }
        d.WriteGlobalStateLocked();
    } catch (const std::exception& error) {
        Log(std::string("agent_index IndexTerminalBlocks error: ") + error.what());
    }
}

void AgentIndex::IndexEvidencePacks(const json& packs) {
    auto& d = *impl_;
    try {
        std::lock_guard<std::recursive_mutex> lock(d.mtx);
        if (!d.ready) return;
        const RetentionPolicy policy = d.LoadRetention();
        const long long now = NowMs();
        const long long skeletonDeadline = now + policy.skeletonMs;
        const long long payloadDeadline = now + policy.mainPayloadMs;
        if (!packs.is_array()) return;
        for (const auto& pack : packs) {
            if (!pack.is_object()) continue;
            const std::string packId = TrimUtf8Bytes(JStr(pack, "id"), 120);
            if (packId.empty()) continue;
            const std::string markdown = JStr(pack, "markdown");
            const std::string command = TrimUtf8Bytes(JStr(pack, "command"), 1000);
            const std::string repoPath = TrimUtf8Bytes(JStr(pack, "repoPath"), 1024);
            const std::string status = JStr(pack, "status", "manual");
            const std::string artifactId = "evidence:" + packId;
            long long archivedAt = 0;
            {
                SqliteStmt sel;
                if (d.Prepare("SELECT archived_at FROM artifacts WHERE id=?", sel)) {
                    BindText(sel.stmt, 1, artifactId);
                    if (sqlite3_step(sel.stmt) == SQLITE_ROW && sqlite3_column_type(sel.stmt, 0) != SQLITE_NULL) {
                        archivedAt = RowInt(sel.stmt, 0);
                    }
                }
            }
            const bool archived = archivedAt > 0;
            std::string contentRef;
            if (!markdown.empty()) {
                const std::string rel = "storage/evidence/" + SafeComponent(packId, 60) + ".md";
                if (WriteFileAtomic(d.DataPath(rel), markdown)) {
                    contentRef = d.RegisterContentLocked(rel, "evidence", "text/markdown");
                    d.LinkContentLocked(contentRef, "artifact", artifactId, "payload",
                                        !archived, archived ? 0 : payloadDeadline, archived);
                }
            }
            const std::string summary = json{
                {"packId", packId}, {"repoPath", repoPath}, {"command", command},
                {"exitCode", JInt(pack, "exitCode", 0)},
                {"durationMs", JInt(pack, "durationMs", 0)},
                {"status", status}, {"branch", JStr(pack, "branch")},
                {"cwd", JStr(pack, "cwd")}, {"shell", JStr(pack, "shell")},
                {"capturedAt", JInt(pack, "capturedAt", 0)},
                {"source", JStr(pack, "source", "manual")},
                {"blockId", JStr(pack, "blockId")}, {"tabId", JStr(pack, "tabId")},
            }.dump();
            SqliteStmt up;
            if (d.Prepare("INSERT INTO artifacts(id,kind,thread_id,task_id,node_id,title,summary,status,"
                          "verdict,author_type,author_alias,author_extension_id,author_model,source_task_id,"
                          "payload_state,created_at,updated_at,expires_at,archived_at) "
                          "VALUES(?,'evidence_pack','','','',?,?,?,'','terminal','terminal','','','',?,?,?,?,?) "
                          "ON CONFLICT(id) DO UPDATE SET title=excluded.title, summary=excluded.summary, "
                          "status=excluded.status, updated_at=excluded.updated_at, "
                          "expires_at=CASE WHEN artifacts.archived_at IS NULL THEN excluded.expires_at ELSE NULL END",
                          up)) {
                BindText(up.stmt, 1, artifactId);
                BindText(up.stmt, 2, TrimUtf8Bytes(command.empty() ? JStr(pack, "name", packId) : command, 300));
                BindText(up.stmt, 3, summary);
                BindText(up.stmt, 4, status);
                BindText(up.stmt, 5, markdown.empty() ? "skeleton" : "full");
                BindInt64(up.stmt, 6, JInt(pack, "capturedAt", now));
                BindInt64(up.stmt, 7, now);
                BindInt64(up.stmt, 8, skeletonDeadline);
                BindNullableInt(up.stmt, 9, archivedAt, archived);
                sqlite3_step(up.stmt);
            }
            {
                SqliteStmt del;
                if (d.Prepare("DELETE FROM tags WHERE entity_type='artifact' AND entity_id=?", del)) {
                    BindText(del.stmt, 1, artifactId);
                    sqlite3_step(del.stmt);
                }
                auto addTag = [&](const std::string& ns, const std::string& value) {
                    SqliteStmt tag;
                    if (d.Prepare("INSERT OR IGNORE INTO tags(entity_type,entity_id,namespace,value) "
                                  "VALUES('artifact',?,?,?)",
                                  tag)) {
                        BindText(tag.stmt, 1, artifactId);
                        BindText(tag.stmt, 2, ns);
                        BindText(tag.stmt, 3, TrimUtf8Bytes(value, 200));
                        sqlite3_step(tag.stmt);
                    }
                };
                addTag("kind", "evidence_pack");
                if (!repoPath.empty()) addTag("repo", repoPath);
                addTag("status", status);
            }
            if (!markdown.empty()) {
                d.GrepIndexLocked("evidence", packId,
                                  TrimUtf8Bytes(command.empty() ? JStr(pack, "name", packId) : command, 200),
                                  markdown, "text/markdown");
            }
        }
        d.WriteGlobalStateLocked();
    } catch (const std::exception& error) {
        Log(std::string("agent_index IndexEvidencePacks error: ") + error.what());
    }
}

json AgentIndex::SyncFrontendArtifacts(const json& params) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) throw std::runtime_error("agent index not ready");
    json list = json::array();
    if (params.is_array()) list = params;
    else if (params.is_object() && params.contains("artifacts") && params["artifacts"].is_array()) {
        list = params["artifacts"];
    }
    const RetentionPolicy policy = d.LoadRetention();
    const long long now = NowMs();
    const long long skeletonDeadline = now + policy.skeletonMs;
    int count = 0;
    for (const auto& item : list) {
        if (!item.is_object()) continue;
        const std::string id = TrimUtf8Bytes(JStr(item, "id"), 200);
        if (id.empty()) continue;
        const std::string kind = TrimUtf8Bytes(JStr(item, "kind", "artifact"), 64);
        const std::string title = TrimUtf8Bytes(JStr(item, "title"), 300);
        const std::string summary = TrimUtf8Bytes(JStr(item, "summary"), 4000);
        const std::string status = TrimUtf8Bytes(JStr(item, "status"), 32);
        const std::string verdict = TrimUtf8Bytes(JStr(item, "verdict"), 200);
        const std::string authorType = TrimUtf8Bytes(JStr(item, "authorType", "agent"), 32);
        const std::string authorAlias = TrimUtf8Bytes(JStr(item, "authorAlias"), 200);
        const std::string authorExt = TrimUtf8Bytes(JStr(item, "authorExtensionId"), 200);
        const std::string authorModel = TrimUtf8Bytes(JStr(item, "authorModel"), 200);
        const std::string repoPath = TrimUtf8Bytes(JStr(item, "repoPath"), 1024);
        long long createdAt = JInt(item, "createdAt", now);
        if (createdAt <= 0) createdAt = now;
        long long archivedAt = 0;
        {
            SqliteStmt sel;
            if (d.Prepare("SELECT archived_at, created_at FROM artifacts WHERE id=?", sel)) {
                BindText(sel.stmt, 1, id);
                if (sqlite3_step(sel.stmt) == SQLITE_ROW) {
                    if (sqlite3_column_type(sel.stmt, 0) != SQLITE_NULL) archivedAt = RowInt(sel.stmt, 0);
                    const long long existingCreated = RowInt(sel.stmt, 1);
                    if (existingCreated > 0) createdAt = existingCreated;
                }
            }
        }
        SqliteStmt up;
        if (!d.Prepare("INSERT INTO artifacts(id,kind,thread_id,task_id,node_id,title,summary,status,"
                       "verdict,author_type,author_alias,author_extension_id,author_model,source_task_id,"
                       "payload_state,created_at,updated_at,expires_at,archived_at) "
                       "VALUES(?,?,'','','',?,?,?,?,?,?,?,?,'','skeleton',?,?,?,?) "
                       "ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, title=excluded.title, "
                       "summary=excluded.summary, status=excluded.status, verdict=excluded.verdict, "
                       "author_type=excluded.author_type, author_alias=excluded.author_alias, "
                       "author_extension_id=excluded.author_extension_id, author_model=excluded.author_model, "
                       "updated_at=excluded.updated_at, "
                       "expires_at=CASE WHEN artifacts.archived_at IS NULL THEN excluded.expires_at ELSE NULL END",
                       up)) {
            continue;
        }
        BindText(up.stmt, 1, id);
        BindText(up.stmt, 2, kind);
        BindText(up.stmt, 3, title);
        BindText(up.stmt, 4, summary);
        BindText(up.stmt, 5, status);
        BindText(up.stmt, 6, verdict);
        BindText(up.stmt, 7, authorType);
        BindText(up.stmt, 8, authorAlias);
        BindText(up.stmt, 9, authorExt);
        BindText(up.stmt, 10, authorModel);
        BindInt64(up.stmt, 11, createdAt);
        BindInt64(up.stmt, 12, now);
        BindInt64(up.stmt, 13, skeletonDeadline);
        BindNullableInt(up.stmt, 14, archivedAt, archivedAt > 0);
        sqlite3_step(up.stmt);

        {
            SqliteStmt del;
            if (d.Prepare("DELETE FROM tags WHERE entity_type='artifact' AND entity_id=?", del)) {
                BindText(del.stmt, 1, id);
                sqlite3_step(del.stmt);
            }
        }
        std::vector<std::pair<std::string, std::string>> tags;
        tags.emplace_back("kind", kind);
        if (!repoPath.empty()) tags.emplace_back("repo", repoPath);
        if (!status.empty()) tags.emplace_back("status", status);
        if (!verdict.empty()) tags.emplace_back("verdict", verdict);
        if (!authorAlias.empty()) tags.emplace_back("alias", authorAlias);
        if (!authorModel.empty()) tags.emplace_back("model", authorModel);
        if (item.contains("tags") && item["tags"].is_array()) {
            for (const auto& tag : item["tags"]) {
                if (!tag.is_object()) continue;
                const std::string ns = TrimUtf8Bytes(JStr(tag, "namespace"), 64);
                const std::string value = TrimUtf8Bytes(JStr(tag, "value"), 200);
                if (ns.empty() || value.empty()) continue;
                tags.emplace_back(ns, value);
                if (tags.size() >= 80) break;
            }
        }
        for (const auto& [ns, value] : tags) {
            SqliteStmt tag;
            if (d.Prepare("INSERT OR IGNORE INTO tags(entity_type,entity_id,namespace,value) "
                          "VALUES('artifact',?,?,?)",
                          tag)) {
                BindText(tag.stmt, 1, id);
                BindText(tag.stmt, 2, ns);
                BindText(tag.stmt, 3, value);
                sqlite3_step(tag.stmt);
            }
        }
        ++count;
    }
    d.WriteGlobalStateLocked();
    return json{{"ok", true}, {"count", count}};
}

json AgentIndex::IndexSourceAsset(const std::string& pathIn, const std::string& ownerTypeIn,
                                  const std::string& ownerIdIn, const std::string& kindHintIn,
                                  const std::string& authorAliasIn,
                                  const std::string& authorModelIn) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) throw std::runtime_error("agent index not ready");
    const std::string path = Trim(pathIn);
    if (path.empty()) throw std::runtime_error("path is required");
    std::error_code ec;
    fs::path full = fs::absolute(PathFromUtf8(path), ec);
    if (ec || !fs::exists(full, ec) || !fs::is_regular_file(full, ec)) {
        throw std::runtime_error("source asset file not found: " + path);
    }
    const long long size = static_cast<long long>(fs::file_size(full, ec));
    if (ec) throw std::runtime_error("cannot stat source asset: " + path);
    const std::string ext = ToLower(PathToUtf8(full.extension()));
    auto inExts = [&](std::initializer_list<const char*> exts) {
        for (const char* e : exts) {
            if (ext == e) return true;
        }
        return false;
    };
    std::string kind = "file";
    if (inExts({".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".avif", ".ico", ".tif", ".tiff", ".heic"}))
        kind = "image";
    else if (inExts({".mp4", ".m4v", ".webm", ".mov", ".mkv", ".avi", ".ogv", ".ogg"}))
        kind = "video";
    else if (inExts({".mp3", ".wav", ".m4a", ".aac", ".oga", ".flac", ".opus"}))
        kind = "audio";
    else if (inExts({".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".txt", ".md", ".csv", ".tsv", ".json", ".xml", ".html", ".htm", ".yaml", ".yml"}))
        kind = "document";
    const std::string hint = LowerAscii(Trim(kindHintIn));
    if (!hint.empty() && hint.size() <= 32) kind = hint;
    std::string mime = "application/octet-stream";
    if (kind == "image") mime = "image/" + (ext == ".jpg" ? std::string("jpeg") : ext.empty() ? std::string("png") : ext.substr(1));
    else if (kind == "video") mime = "video/" + (ext.empty() ? std::string("mp4") : ext.substr(1));
    else if (kind == "audio") mime = "audio/" + (ext.empty() ? std::string("mpeg") : ext.substr(1));
    else if (kind == "document") mime = ext == ".md" ? "text/markdown" : (ext == ".txt" || ext == ".csv" || ext == ".json" || ext == ".xml" || ext == ".html" ? "text/plain" : "application/octet-stream");

    // Remember where the source lives: either relative to the data dir or via
    // an external storage root keyed by the file's parent directory.
    std::string rootId = "data";
    std::string relPath;
    const fs::path dataRoot = fs::absolute(PathFromUtf8(d.dataDir));
    const fs::path relative = fs::relative(full, dataRoot, ec);
    const std::string relativeText = ec ? std::string() : PathToUtf8(relative);
    if (!ec && !relativeText.empty() && !StartsWithText(relativeText, "..") && !relative.is_absolute()) {
        relPath = relativeText;
    } else {
        rootId.clear();
        const std::string parentText = PathToUtf8(full.parent_path());
        {
            SqliteStmt sel;
            if (d.Prepare("SELECT id, root_path FROM storage_roots WHERE kind='external'", sel)) {
                while (sqlite3_step(sel.stmt) == SQLITE_ROW) {
                    if (LowerAscii(RowStr(sel.stmt, 1)) == LowerAscii(parentText)) {
                        rootId = RowStr(sel.stmt, 0);
                        break;
                    }
                }
            }
        }
        if (rootId.empty()) {
            rootId = "root_" + RandomId();
            SqliteStmt ins;
            if (d.Prepare("INSERT INTO storage_roots(id,kind,label,root_path,created_at) "
                          "VALUES(?,'external',?,?,?)",
                          ins)) {
                BindText(ins.stmt, 1, rootId);
                BindText(ins.stmt, 2, PathToUtf8(full.parent_path().filename()));
                BindText(ins.stmt, 3, parentText);
                BindInt64(ins.stmt, 4, NowMs());
                sqlite3_step(ins.stmt);
            }
        }
        relPath = PathToUtf8(full.filename());
    }
    const std::string sha = size <= 128LL * 1024 * 1024 ? Sha256File(full) : std::string();
    const long long now = NowMs();
    const RetentionPolicy policy = d.LoadRetention();
    const long long expiresAt = now + policy.skeletonMs;
    const std::string ownerType = TrimUtf8Bytes(ownerTypeIn.empty() ? "attachment" : ownerTypeIn, 64);
    const std::string ownerId = TrimUtf8Bytes(ownerIdIn, 1024);
    const std::string authorAlias = TrimUtf8Bytes(authorAliasIn, 200);
    const std::string authorModel = TrimUtf8Bytes(authorModelIn, 200);
    const std::string tagsSummary = json{{"ext", ext}, {"kind", kind}}.dump();
    std::string existingId;
    bool existingArchived = false;
    {
        SqliteStmt sel;
        if (d.Prepare("SELECT id, archived_at FROM source_assets WHERE root_id=? AND rel_path=? "
                      "AND owner_type=? AND owner_id=?",
                      sel)) {
            BindText(sel.stmt, 1, rootId);
            BindText(sel.stmt, 2, relPath);
            BindText(sel.stmt, 3, ownerType);
            BindText(sel.stmt, 4, ownerId);
            if (sqlite3_step(sel.stmt) == SQLITE_ROW) {
                existingId = RowStr(sel.stmt, 0);
                existingArchived = sqlite3_column_type(sel.stmt, 1) != SQLITE_NULL;
            }
        }
    }
    if (!existingId.empty()) {
        SqliteStmt upd;
        if (d.Prepare("UPDATE source_assets SET sha256=?, kind=?, mime=?, size_bytes=?, "
                      "author_alias=?, author_model=?, tags_summary=?, expires_at=? WHERE id=?",
                      upd)) {
            BindText(upd.stmt, 1, sha);
            BindText(upd.stmt, 2, kind);
            BindText(upd.stmt, 3, mime);
            BindInt64(upd.stmt, 4, size);
            BindText(upd.stmt, 5, authorAlias);
            BindText(upd.stmt, 6, authorModel);
            BindText(upd.stmt, 7, tagsSummary);
            BindNullableInt(upd.stmt, 8, expiresAt, !existingArchived);
            BindText(upd.stmt, 9, existingId);
            sqlite3_step(upd.stmt);
        }
    } else {
        existingId = "asset_" + RandomId();
        SqliteStmt ins;
        if (!d.Prepare("INSERT INTO source_assets(id,sha256,root_id,rel_path,kind,mime,size_bytes,"
                       "owner_type,owner_id,author_alias,author_model,tags_summary,created_at,"
                       "expires_at,archived_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)",
                       ins))
            throw std::runtime_error("failed to index source asset");
        BindText(ins.stmt, 1, existingId);
        BindText(ins.stmt, 2, sha);
        BindText(ins.stmt, 3, rootId);
        BindText(ins.stmt, 4, relPath);
        BindText(ins.stmt, 5, kind);
        BindText(ins.stmt, 6, mime);
        BindInt64(ins.stmt, 7, size);
        BindText(ins.stmt, 8, ownerType);
        BindText(ins.stmt, 9, ownerId);
        BindText(ins.stmt, 10, authorAlias);
        BindText(ins.stmt, 11, authorModel);
        BindText(ins.stmt, 12, tagsSummary);
        BindInt64(ins.stmt, 13, now);
        BindInt64(ins.stmt, 14, expiresAt);
        sqlite3_step(ins.stmt);
    }
    SqliteStmt sel;
    if (!d.Prepare("SELECT * FROM source_assets WHERE id=?", sel)) {
        throw std::runtime_error("failed to read indexed source asset");
    }
    BindText(sel.stmt, 1, existingId);
    if (sqlite3_step(sel.stmt) != SQLITE_ROW) throw std::runtime_error("failed to read indexed source asset");
    json row = RowJson(sel.stmt);
    d.WriteGlobalStateLocked();
    return json{{"ok", true}, {"asset", row}};
}

json AgentIndex::ListSourceAssets(const json& params) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) throw std::runtime_error("agent index not ready");
    const std::string kind = Trim(JStr(params, "kind"));
    const std::string ownerType = Trim(JStr(params, "ownerType"));
    const std::string ownerId = Trim(JStr(params, "ownerId"));
    const bool includeArchived = JBool(params, "includeArchived", false);
    const int limit = static_cast<int>(std::clamp<long long>(JInt(params, "limit", 100), 1, 500));
    std::string sql = "SELECT * FROM source_assets WHERE 1=1";
    if (!kind.empty()) sql += " AND kind=?";
    if (!ownerType.empty()) sql += " AND owner_type=?";
    if (!ownerId.empty()) sql += " AND owner_id=?";
    if (!includeArchived) sql += " AND archived_at IS NULL";
    sql += " ORDER BY created_at DESC LIMIT ?";
    SqliteStmt st;
    if (!d.Prepare(sql, st)) throw std::runtime_error("failed to list source assets");
    int idx = 1;
    if (!kind.empty()) BindText(st.stmt, idx++, kind);
    if (!ownerType.empty()) BindText(st.stmt, idx++, ownerType);
    if (!ownerId.empty()) BindText(st.stmt, idx++, ownerId);
    sqlite3_bind_int(st.stmt, idx, limit);
    json assets = json::array();
    while (sqlite3_step(st.stmt) == SQLITE_ROW) assets.push_back(RowJson(st.stmt));
    return json{{"assets", assets}, {"count", assets.size()}};
}

// ===========================================================================
// Archive / delete
// ===========================================================================

bool AgentIndex::ArchiveEntity(const std::string& typeIn, const std::string& id, bool archived,
                               std::string* error) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) {
        if (error) *error = "agent index not ready";
        return false;
    }
    const std::string type = LowerAscii(Trim(typeIn));
    if (id.empty()) {
        if (error) *error = "id is required";
        return false;
    }
    const RetentionPolicy policy = d.LoadRetention();
    const long long now = NowMs();
    const long long skeletonDeadline = now + policy.skeletonMs;
    const long long payloadDeadline = now + policy.mainPayloadMs;

    auto exists = [&](const std::string& table) {
        return d.ScalarInt("SELECT COUNT(*) FROM " + table + " WHERE id=?") > 0 && false;
    };
    (void)exists;
    auto rowExists = [&](const std::string& table) {
        SqliteStmt st;
        if (!d.Prepare("SELECT COUNT(*) FROM " + table + " WHERE id=?", st)) return false;
        BindText(st.stmt, 1, id);
        return sqlite3_step(st.stmt) == SQLITE_ROW && RowInt(st.stmt, 0) > 0;
    };

    std::string table;
    if (type == "thread" || type == "session") table = "threads";
    else if (type == "task") table = "tasks";
    else if (type == "node") table = "nodes";
    else if (type == "artifact") table = "artifacts";
    else if (type == "context" || type == "context_snapshot") table = "context_snapshots";
    else if (type == "checkpoint") table = "checkpoints";
    else if (type == "compaction" || type == "compaction_record") table = "compaction_records";
    else if (type == "asset" || type == "source_asset") table = "source_assets";
    else {
        if (error) *error = "unsupported entity type: " + type;
        return false;
    }
    if (!rowExists(table)) {
        if (error) *error = type + " not found: " + id;
        return false;
    }
    if (!d.Exec("BEGIN IMMEDIATE")) {
        if (error) *error = "failed to begin transaction";
        return false;
    }
    auto fail = [&](const std::string& message) {
        d.Exec("ROLLBACK");
        if (error) *error = message;
        return false;
    };

    if (table == "threads") {
        SqliteStmt st;
        if (archived) {
            if (!d.Prepare("UPDATE threads SET archived_at=?, expires_at=NULL WHERE id=?", st)) return fail("update failed");
            BindInt64(st.stmt, 1, now); BindText(st.stmt, 2, id);
            sqlite3_step(st.stmt);
            const std::vector<std::pair<std::string, std::string>> updates{
                {"tasks", "UPDATE tasks SET archived_at=COALESCE(archived_at,?), expires_at=NULL, payload_expires_at=NULL WHERE thread_id=?"},
                {"nodes", "UPDATE nodes SET archived_at=COALESCE(archived_at,?), expires_at=NULL WHERE thread_id=?"},
                {"artifacts", "UPDATE artifacts SET archived_at=COALESCE(archived_at,?), expires_at=NULL WHERE thread_id=?"},
                {"context_snapshots", "UPDATE context_snapshots SET archived_at=COALESCE(archived_at,?), expires_at=NULL WHERE thread_id=?"},
                {"checkpoints", "UPDATE checkpoints SET archived_at=COALESCE(archived_at,?), expires_at=NULL WHERE thread_id=?"},
                {"compaction_records", "UPDATE compaction_records SET archived_at=COALESCE(archived_at,?), expires_at=NULL WHERE thread_id=?"},
                {"usage_records", "UPDATE usage_records SET expires_at=NULL WHERE thread_id=?"},
            };
            for (const auto& [tbl, sql] : updates) {
                SqliteStmt q;
                if (!d.Prepare(sql, q)) return fail("update failed for " + tbl);
                if (sql.find('?') != std::string::npos) {
                    BindInt64(q.stmt, 1, now);
                    if (tbl == "usage_records") BindText(q.stmt, 1, id);
                    else BindText(q.stmt, 2, id);
                } else {
                    BindText(q.stmt, 1, id);
                }
                sqlite3_step(q.stmt);
            }
            // Archive all content links owned by descendants of this thread.
            const char* ownerSqls[] = {
                "UPDATE content_links SET archived=1, expires_at=NULL WHERE owner_type='task' AND owner_id IN (SELECT id FROM tasks WHERE thread_id=?)",
                "UPDATE content_links SET archived=1, expires_at=NULL WHERE owner_type='node' AND owner_id IN (SELECT id FROM nodes WHERE thread_id=?)",
                "UPDATE content_links SET archived=1, expires_at=NULL WHERE owner_type='artifact' AND owner_id IN (SELECT id FROM artifacts WHERE thread_id=?)",
                "UPDATE content_links SET archived=1, expires_at=NULL WHERE owner_type='context_snapshot' AND owner_id IN (SELECT id FROM context_snapshots WHERE thread_id=?)",
                "UPDATE content_links SET archived=1, expires_at=NULL WHERE owner_type='checkpoint' AND owner_id IN (SELECT id FROM checkpoints WHERE thread_id=?)",
            };
            for (const char* sql : ownerSqls) {
                SqliteStmt q;
                if (!d.Prepare(sql, q)) return fail("archive links failed");
                BindText(q.stmt, 1, id);
                sqlite3_step(q.stmt);
            }
        } else {
            if (!d.Prepare("UPDATE threads SET archived_at=NULL, expires_at=? WHERE id=?", st)) return fail("update failed");
            BindInt64(st.stmt, 1, skeletonDeadline); BindText(st.stmt, 2, id);
            sqlite3_step(st.stmt);
            const std::vector<std::pair<std::string, std::string>> updates{
                {"tasks", "UPDATE tasks SET archived_at=NULL, expires_at=?, payload_expires_at=CASE WHEN payload_state='full' THEN ? ELSE NULL END WHERE thread_id=?"},
                {"nodes", "UPDATE nodes SET archived_at=NULL, expires_at=? WHERE thread_id=?"},
                {"artifacts", "UPDATE artifacts SET archived_at=NULL, expires_at=? WHERE thread_id=?"},
                {"context_snapshots", "UPDATE context_snapshots SET archived_at=NULL, expires_at=? WHERE thread_id=?"},
                {"checkpoints", "UPDATE checkpoints SET archived_at=NULL, expires_at=? WHERE thread_id=?"},
                {"compaction_records", "UPDATE compaction_records SET archived_at=NULL, expires_at=? WHERE thread_id=?"},
            };
            for (const auto& [tbl, sql] : updates) {
                SqliteStmt q;
                if (!d.Prepare(sql, q)) return fail("update failed for " + tbl);
                if (tbl == "tasks") {
                    BindInt64(q.stmt, 1, skeletonDeadline);
                    BindInt64(q.stmt, 2, payloadDeadline);
                    BindText(q.stmt, 3, id);
                } else {
                    BindInt64(q.stmt, 1, skeletonDeadline);
                    BindText(q.stmt, 2, id);
                }
                sqlite3_step(q.stmt);
            }
            {
                SqliteStmt q;
                if (d.Prepare("UPDATE usage_records SET expires_at=? WHERE thread_id=?", q)) {
                    BindInt64(q.stmt, 1, skeletonDeadline);
                    BindText(q.stmt, 2, id);
                    sqlite3_step(q.stmt);
                }
                const char* ownerSqls[] = {
                    "UPDATE content_links SET archived=0, expires_at=? WHERE owner_type='task' AND owner_id IN (SELECT id FROM tasks WHERE thread_id=?)",
                    "UPDATE content_links SET archived=0, expires_at=? WHERE owner_type='node' AND owner_id IN (SELECT id FROM nodes WHERE thread_id=?)",
                    "UPDATE content_links SET archived=0, expires_at=? WHERE owner_type='artifact' AND owner_id IN (SELECT id FROM artifacts WHERE thread_id=?)",
                    "UPDATE content_links SET archived=0, expires_at=? WHERE owner_type='context_snapshot' AND owner_id IN (SELECT id FROM context_snapshots WHERE thread_id=?)",
                    "UPDATE content_links SET archived=0, expires_at=? WHERE owner_type='checkpoint' AND owner_id IN (SELECT id FROM checkpoints WHERE thread_id=?)",
                };
                for (const char* sql : ownerSqls) {
                    SqliteStmt lq;
                    if (!d.Prepare(sql, lq)) return fail("unarchive links failed");
                    BindInt64(lq.stmt, 1, payloadDeadline);
                    BindText(lq.stmt, 2, id);
                    sqlite3_step(lq.stmt);
                }
            }
        }
    } else if (table == "tasks") {
        SqliteStmt st;
        if (archived) {
            if (!d.Prepare("UPDATE tasks SET archived_at=?, expires_at=NULL, payload_expires_at=NULL WHERE id=?", st))
                return fail("update failed");
            BindInt64(st.stmt, 1, now); BindText(st.stmt, 2, id);
            sqlite3_step(st.stmt);
            auto runTwo = [&](const char* sql) {
                SqliteStmt q;
                if (!d.Prepare(sql, q)) return false;
                BindInt64(q.stmt, 1, now);
                BindText(q.stmt, 2, id);
                return sqlite3_step(q.stmt) == SQLITE_DONE;
            };
            if (!runTwo("UPDATE nodes SET archived_at=COALESCE(archived_at,?), expires_at=NULL WHERE task_id=?"))
                return fail("archive task nodes failed");
            if (!runTwo("UPDATE checkpoints SET archived_at=COALESCE(archived_at,?), expires_at=NULL WHERE task_id=?"))
                return fail("archive task checkpoints failed");
            {
                auto runLink = [&](const char* sql) {
                    SqliteStmt q;
                    if (!d.Prepare(sql, q)) return false;
                    BindText(q.stmt, 1, id);
                    return sqlite3_step(q.stmt) == SQLITE_DONE;
                };
                if (!runLink("UPDATE content_links SET archived=1, expires_at=NULL WHERE owner_type='task' AND owner_id=?"))
                    return fail("archive task links failed");
                if (!runLink("UPDATE content_links SET archived=1, expires_at=NULL WHERE owner_type='node' "
                             "AND owner_id IN (SELECT id FROM nodes WHERE task_id=?)"))
                    return fail("archive node links failed");
                if (!runLink("UPDATE content_links SET archived=1, expires_at=NULL WHERE owner_type='checkpoint' "
                             "AND owner_id IN (SELECT id FROM checkpoints WHERE task_id=?)"))
                    return fail("archive checkpoint links failed");
            }
            {
                SqliteStmt q;
                if (d.Prepare("UPDATE usage_records SET expires_at=NULL WHERE task_id=?", q)) {
                    BindText(q.stmt, 1, id);
                    sqlite3_step(q.stmt);
                }
            }
        } else {
            if (!d.Prepare("UPDATE tasks SET archived_at=NULL, expires_at=?, payload_expires_at=CASE WHEN payload_state='full' THEN ? ELSE NULL END WHERE id=?", st))
                return fail("update failed");
            BindInt64(st.stmt, 1, skeletonDeadline);
            BindInt64(st.stmt, 2, payloadDeadline);
            BindText(st.stmt, 3, id);
            sqlite3_step(st.stmt);
            const char* sqls[] = {
                "UPDATE nodes SET archived_at=NULL, expires_at=? WHERE task_id=?",
                "UPDATE checkpoints SET archived_at=NULL, expires_at=? WHERE task_id=?",
            };
            for (const char* sql : sqls) {
                SqliteStmt q;
                if (!d.Prepare(sql, q)) return fail("unarchive task failed");
                BindInt64(q.stmt, 1, skeletonDeadline);
                BindText(q.stmt, 2, id);
                sqlite3_step(q.stmt);
            }
            {
                SqliteStmt q;
                if (d.Prepare("UPDATE usage_records SET expires_at=? WHERE task_id=?", q)) {
                    BindInt64(q.stmt, 1, skeletonDeadline);
                    BindText(q.stmt, 2, id);
                    sqlite3_step(q.stmt);
                }
            }
            const char* linkSqls[] = {
                "UPDATE content_links SET archived=0, expires_at=? WHERE owner_type='task' AND owner_id=?",
                "UPDATE content_links SET archived=0, expires_at=? WHERE owner_type='node' AND owner_id IN (SELECT id FROM nodes WHERE task_id=?)",
                "UPDATE content_links SET archived=0, expires_at=? WHERE owner_type='checkpoint' AND owner_id IN (SELECT id FROM checkpoints WHERE task_id=?)",
            };
            for (const char* sql : linkSqls) {
                SqliteStmt q;
                if (!d.Prepare(sql, q)) return fail("unarchive links failed");
                BindInt64(q.stmt, 1, payloadDeadline);
                BindText(q.stmt, 2, id);
                sqlite3_step(q.stmt);
            }
        }
    } else {
        // Generic single-row entities: nodes, artifacts, context_snapshots,
        // checkpoints, compaction_records.
        const std::string expirySql = archived ? "NULL" : "?";
        {
            SqliteStmt st;
            const std::string sql = "UPDATE " + table + " SET archived_at=?, expires_at=" + expirySql + " WHERE id=?";
            if (!d.Prepare(sql, st)) return fail("update failed");
            BindNullableInt(st.stmt, 1, now, archived);
            if (!archived) BindInt64(st.stmt, 2, table == "context_snapshots" || table == "compaction_records" ? skeletonDeadline : payloadDeadline);
            BindText(st.stmt, archived ? 2 : 3, id);
            sqlite3_step(st.stmt);
        }
        const std::string ownerType = table == "nodes" ? "node" :
                                      table == "artifacts" ? "artifact" :
                                      table == "context_snapshots" ? "context_snapshot" :
                                      table == "checkpoints" ? "checkpoint" : "";
        if (!ownerType.empty()) {
            SqliteStmt lq;
            if (archived) {
                if (!d.Prepare("UPDATE content_links SET archived=1, expires_at=NULL WHERE owner_type=? AND owner_id=?", lq))
                    return fail("archive links failed");
                BindText(lq.stmt, 1, ownerType);
                BindText(lq.stmt, 2, id);
            } else {
                if (!d.Prepare("UPDATE content_links SET archived=0, expires_at=? WHERE owner_type=? AND owner_id=?", lq))
                    return fail("unarchive links failed");
                BindInt64(lq.stmt, 1, ownerType == "context_snapshot" ? skeletonDeadline : payloadDeadline);
                BindText(lq.stmt, 2, ownerType);
                BindText(lq.stmt, 3, id);
            }
            sqlite3_step(lq.stmt);
        }
    }
    if (!d.Exec("COMMIT")) return fail("commit failed");
    d.WriteGlobalStateLocked();
    return true;
}

bool AgentIndex::DeleteThread(const std::string& id, bool force, std::string* error) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) {
        if (error) *error = "agent index not ready";
        return false;
    }
    // Check archived descendants when not forced.
    auto countThreadRows = [&](const std::string& table) -> long long {
        SqliteStmt st;
        if (!d.Prepare("SELECT COUNT(*) FROM " + table + " WHERE thread_id=?", st)) return 0;
        BindText(st.stmt, 1, id);
        if (sqlite3_step(st.stmt) == SQLITE_ROW) return RowInt(st.stmt, 0);
        return 0;
    };
    long long archivedDescendants = 0;
    for (const char* table : {"tasks", "nodes", "artifacts", "context_snapshots", "checkpoints", "compaction_records"}) {
        SqliteStmt st;
        if (d.Prepare(std::string("SELECT COUNT(*) FROM ") + table +
                      " WHERE thread_id=? AND archived_at IS NOT NULL",
                      st)) {
            BindText(st.stmt, 1, id);
            if (sqlite3_step(st.stmt) == SQLITE_ROW) archivedDescendants += RowInt(st.stmt, 0);
        }
    }
    int threadArchived = 0;
    {
        SqliteStmt st;
        if (d.Prepare("SELECT archived_at FROM threads WHERE id=?", st)) {
            BindText(st.stmt, 1, id);
            if (sqlite3_step(st.stmt) != SQLITE_ROW) {
                if (error) *error = "thread not found: " + id;
                return false;
            }
            threadArchived = sqlite3_column_type(st.stmt, 0) != SQLITE_NULL ? 1 : 0;
        }
    }
    if (!force && (threadArchived || archivedDescendants > 0)) {
        if (error) *error = "thread or its descendants are archived; pass force=true to delete permanently";
        return false;
    }
    if (!d.Exec("BEGIN IMMEDIATE")) {
        if (error) *error = "failed to begin transaction";
        return false;
    }
    std::set<std::string> contentIds;
    {
        SqliteStmt sel;
        if (d.Prepare("SELECT DISTINCT content_id FROM content_links WHERE "
                      "(owner_type='task' AND owner_id IN (SELECT id FROM tasks WHERE thread_id=?)) OR "
                      "(owner_type='node' AND owner_id IN (SELECT id FROM nodes WHERE thread_id=?)) OR "
                      "(owner_type='artifact' AND owner_id IN (SELECT id FROM artifacts WHERE thread_id=?)) OR "
                      "(owner_type='context_snapshot' AND owner_id IN (SELECT id FROM context_snapshots WHERE thread_id=?)) OR "
                      "(owner_type='checkpoint' AND owner_id IN (SELECT id FROM checkpoints WHERE thread_id=?))",
                      sel)) {
            BindText(sel.stmt, 1, id);
            BindText(sel.stmt, 2, id);
            BindText(sel.stmt, 3, id);
            BindText(sel.stmt, 4, id);
            BindText(sel.stmt, 5, id);
            while (sqlite3_step(sel.stmt) == SQLITE_ROW) contentIds.insert(RowStr(sel.stmt, 0));
        }
    }
    const char* deleteLinks[] = {
        "DELETE FROM content_links WHERE owner_type='task' AND owner_id IN (SELECT id FROM tasks WHERE thread_id=?)",
        "DELETE FROM content_links WHERE owner_type='node' AND owner_id IN (SELECT id FROM nodes WHERE thread_id=?)",
        "DELETE FROM content_links WHERE owner_type='artifact' AND owner_id IN (SELECT id FROM artifacts WHERE thread_id=?)",
        "DELETE FROM content_links WHERE owner_type='context_snapshot' AND owner_id IN (SELECT id FROM context_snapshots WHERE thread_id=?)",
        "DELETE FROM content_links WHERE owner_type='checkpoint' AND owner_id IN (SELECT id FROM checkpoints WHERE thread_id=?)",
    };
    for (const char* sql : deleteLinks) {
        SqliteStmt q;
        if (d.Prepare(sql, q)) {
            BindText(q.stmt, 1, id);
            sqlite3_step(q.stmt);
        }
    }
    const char* deletes[] = {
        "DELETE FROM node_relations WHERE src_node_id IN (SELECT id FROM nodes WHERE thread_id=?) "
        "OR dst_node_id IN (SELECT id FROM nodes WHERE thread_id=?)",
        "DELETE FROM nodes WHERE thread_id=?",
        "DELETE FROM artifacts WHERE thread_id=?",
        "DELETE FROM context_snapshots WHERE thread_id=?",
        "DELETE FROM compaction_records WHERE thread_id=?",
        "DELETE FROM checkpoints WHERE thread_id=?",
        "DELETE FROM usage_records WHERE thread_id=?",
        "DELETE FROM tasks WHERE thread_id=?",
        "DELETE FROM threads WHERE id=?",
    };
    for (const char* sql : deletes) {
        SqliteStmt q;
        if (!d.Prepare(sql, q)) {
            d.Exec("ROLLBACK");
            if (error) *error = "failed to delete thread rows";
            return false;
        }
        BindText(q.stmt, 1, id);
        if (std::string(sql).find("node_relations") != std::string::npos) BindText(q.stmt, 2, id);
        sqlite3_step(q.stmt);
    }
    // Tags owned by thread artifacts/tasks.
    {
        SqliteStmt q;
        if (d.Prepare("DELETE FROM tags WHERE entity_type IN ('thread','task','artifact','node') AND entity_id NOT IN "
                      "(SELECT id FROM tasks UNION SELECT id FROM artifacts UNION SELECT id FROM nodes UNION SELECT id FROM threads)",
                      q)) {
            sqlite3_step(q.stmt);
        }
    }
    if (!d.Exec("COMMIT")) {
        d.Exec("ROLLBACK");
        if (error) *error = "commit failed";
        return false;
    }
    for (const auto& contentId : contentIds) d.DeleteContentRowLocked(contentId);
    (void)countThreadRows;
    d.WriteGlobalStateLocked();
    return true;
}

bool AgentIndex::DeleteEntity(const std::string& typeIn, const std::string& id, bool force,
                              std::string* error) {
    auto& d = *impl_;
    const std::string type = LowerAscii(Trim(typeIn));
    if (type == "thread" || type == "session") return DeleteThread(id, force, error);
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) {
        if (error) *error = "agent index not ready";
        return false;
    }
    std::string table;
    if (type == "task") table = "tasks";
    else if (type == "node") table = "nodes";
    else if (type == "artifact") table = "artifacts";
    else if (type == "context" || type == "context_snapshot") table = "context_snapshots";
    else if (type == "checkpoint") table = "checkpoints";
    else if (type == "compaction" || type == "compaction_record") table = "compaction_records";
    else if (type == "asset" || type == "source_asset") table = "source_assets";
    else {
        if (error) *error = "unsupported entity type: " + type;
        return false;
    }
    bool archived = false;
    {
        SqliteStmt st;
        if (!d.Prepare("SELECT archived_at FROM " + table + " WHERE id=?", st)) {
            if (error) *error = "query failed";
            return false;
        }
        BindText(st.stmt, 1, id);
        if (sqlite3_step(st.stmt) != SQLITE_ROW) {
            if (error) *error = type + " not found: " + id;
            return false;
        }
        archived = sqlite3_column_type(st.stmt, 0) != SQLITE_NULL;
    }
    if (archived && !force) {
        if (error) *error = "record is archived; pass force=true to delete permanently";
        return false;
    }
    if (!d.Exec("BEGIN IMMEDIATE")) {
        if (error) *error = "failed to begin transaction";
        return false;
    }
    std::set<std::string> contentIds;
    auto collectContent = [&](const std::string& ownerType, const std::string& ownerId) {
        SqliteStmt sel;
        if (d.Prepare("SELECT content_id FROM content_links WHERE owner_type=? AND owner_id=?", sel)) {
            BindText(sel.stmt, 1, ownerType);
            BindText(sel.stmt, 2, ownerId);
            while (sqlite3_step(sel.stmt) == SQLITE_ROW) contentIds.insert(RowStr(sel.stmt, 0));
        }
        SqliteStmt del;
        if (d.Prepare("DELETE FROM content_links WHERE owner_type=? AND owner_id=?", del)) {
            BindText(del.stmt, 1, ownerType);
            BindText(del.stmt, 2, ownerId);
            sqlite3_step(del.stmt);
        }
    };
    auto deleteArtifact = [&](const std::string& artifactId) {
        collectContent("artifact", artifactId);
        SqliteStmt q;
        if (d.Prepare("DELETE FROM tags WHERE entity_type='artifact' AND entity_id=?", q)) {
            BindText(q.stmt, 1, artifactId);
            sqlite3_step(q.stmt);
        }
        if (d.Prepare("DELETE FROM artifacts WHERE id=?", q)) {
            BindText(q.stmt, 1, artifactId);
            sqlite3_step(q.stmt);
        }
    };
    if (table == "artifacts") {
        deleteArtifact(id);
    } else if (table == "tasks") {
        collectContent("task", id);
        std::vector<std::string> nodeIds;
        {
            SqliteStmt sel;
            if (d.Prepare("SELECT id FROM nodes WHERE task_id=?", sel)) {
                BindText(sel.stmt, 1, id);
                while (sqlite3_step(sel.stmt) == SQLITE_ROW) nodeIds.push_back(RowStr(sel.stmt, 0));
            }
        }
        for (const auto& nodeId : nodeIds) {
            collectContent("node", nodeId);
            SqliteStmt q;
            if (d.Prepare("DELETE FROM node_relations WHERE src_node_id=? OR dst_node_id=?", q)) {
                BindText(q.stmt, 1, nodeId);
                BindText(q.stmt, 2, nodeId);
                sqlite3_step(q.stmt);
            }
            if (d.Prepare("DELETE FROM nodes WHERE id=?", q)) {
                BindText(q.stmt, 1, nodeId);
                sqlite3_step(q.stmt);
            }
        }
        // Delete artifacts and checkpoints that belong to the task.
        std::vector<std::string> artifactIds;
        {
            SqliteStmt sel;
            if (d.Prepare("SELECT id FROM artifacts WHERE task_id=?", sel)) {
                BindText(sel.stmt, 1, id);
                while (sqlite3_step(sel.stmt) == SQLITE_ROW) artifactIds.push_back(RowStr(sel.stmt, 0));
            }
        }
        for (const auto& artifactId : artifactIds) deleteArtifact(artifactId);
        {
            SqliteStmt sel;
            if (d.Prepare("SELECT id FROM checkpoints WHERE task_id=?", sel)) {
                BindText(sel.stmt, 1, id);
                std::vector<std::string> cpIds;
                while (sqlite3_step(sel.stmt) == SQLITE_ROW) cpIds.push_back(RowStr(sel.stmt, 0));
                for (const auto& cpId : cpIds) collectContent("checkpoint", cpId);
            }
        }
        const char* sqls[] = {
            "DELETE FROM checkpoints WHERE task_id=?",
            "DELETE FROM usage_records WHERE task_id=? OR id=?",
            "DELETE FROM tags WHERE entity_type='task' AND entity_id=?",
            "DELETE FROM tasks WHERE id=?",
        };
        for (const char* sql : sqls) {
            SqliteStmt q;
            if (d.Prepare(sql, q)) {
                BindText(q.stmt, 1, id);
                if (std::string(sql).find("usage_records") != std::string::npos) BindText(q.stmt, 2, id);
                sqlite3_step(q.stmt);
            }
        }
    } else if (table == "nodes") {
        collectContent("node", id);
        SqliteStmt q;
        if (d.Prepare("DELETE FROM node_relations WHERE src_node_id=? OR dst_node_id=?", q)) {
            BindText(q.stmt, 1, id);
            BindText(q.stmt, 2, id);
            sqlite3_step(q.stmt);
        }
        if (d.Prepare("DELETE FROM nodes WHERE id=?", q)) {
            BindText(q.stmt, 1, id);
            sqlite3_step(q.stmt);
        }
    } else if (table == "checkpoints") {
        collectContent("checkpoint", id);
        SqliteStmt q;
        if (d.Prepare("DELETE FROM checkpoints WHERE id=?", q)) {
            BindText(q.stmt, 1, id);
            sqlite3_step(q.stmt);
        }
    } else {
        collectContent(table == "context_snapshots" ? "context_snapshot" : table, id);
        SqliteStmt q;
        if (d.Prepare("DELETE FROM " + table + " WHERE id=?", q)) {
            BindText(q.stmt, 1, id);
            sqlite3_step(q.stmt);
        }
    }
    if (!d.Exec("COMMIT")) {
        d.Exec("ROLLBACK");
        if (error) *error = "commit failed";
        return false;
    }
    for (const auto& contentId : contentIds) d.DeleteContentRowLocked(contentId);
    d.WriteGlobalStateLocked();
    return true;
}

// ===========================================================================
// Grep / global state / resource admission
// ===========================================================================

json AgentIndex::GrepIndex(const std::string& sourceType, const std::string& sourceId,
                           const std::string& title, const std::string& text,
                           const std::string& mime) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) throw std::runtime_error("agent index not ready");
    const std::string stype = sourceType.empty() ? "manual" : sourceType;
    json result = d.GrepIndexLocked(stype, sourceId, title, text, mime);
    if (!result.value("ok", false)) throw std::runtime_error(result.value("error", "grep index failed"));
    return result;
}

json AgentIndex::GrepSearch(const std::string& queryIn, const std::string& modeIn, int limitIn,
                            const std::string& sourceType) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) throw std::runtime_error("agent index not ready");
    const std::string query = queryIn;
    if (query.empty()) throw std::runtime_error("query is required");
    std::string mode = LowerAscii(Trim(modeIn));
    if (mode.empty()) mode = "literal";
    if (mode != "literal" && mode != "regex" && mode != "fts") {
        throw std::runtime_error("mode must be literal, regex or fts");
    }
    const int limit = std::clamp(limitIn <= 0 ? 20 : limitIn, 1, 100);
    const long long now = NowMs();
    // Opportunistically drop expired grep documents.
    {
        std::vector<std::pair<long long, std::string>> expired;
        SqliteStmt sel;
        if (d.Prepare("SELECT rid, rel_path FROM grep_docs WHERE expires_at <= ?", sel)) {
            BindInt64(sel.stmt, 1, now);
            while (sqlite3_step(sel.stmt) == SQLITE_ROW) expired.emplace_back(RowInt(sel.stmt, 0), RowStr(sel.stmt, 1));
        }
        for (const auto& [rid, rel] : expired) d.DeleteGrepRowLocked(rid, rel);
    }
    struct Doc {
        long long rid;
        std::string id;
        std::string sourceType;
        std::string sourceId;
        std::string title;
        std::string relPath;
        std::string mime;
        long long expiresAt;
    };
    std::vector<Doc> docs;
    if (mode == "fts") {
        // Sanitize query tokens and quote each for FTS5.
        std::string ftsQuery;
        std::istringstream stream(query);
        std::string token;
        while (stream >> token) {
            std::string cleaned;
            for (char ch : token) {
                if (ch == '"') cleaned += "\"\"";
                else cleaned.push_back(ch);
            }
            if (cleaned.empty()) continue;
            if (!ftsQuery.empty()) ftsQuery += " AND ";
            ftsQuery += "\"" + cleaned + "\"";
        }
        if (ftsQuery.empty()) throw std::runtime_error("query is empty after tokenization");
        std::string sql = "SELECT d.rid, d.id, d.source_type, d.source_id, d.title, d.rel_path, d.mime, d.expires_at "
                          "FROM grep_fts f JOIN grep_docs d ON d.rid=f.rowid WHERE grep_fts MATCH ? AND d.expires_at > ?";
        if (!sourceType.empty()) sql += " AND d.source_type=?";
        sql += " LIMIT ?";
        SqliteStmt st;
        if (!d.Prepare(sql, st)) throw std::runtime_error("FTS query failed");
        BindText(st.stmt, 1, ftsQuery);
        BindInt64(st.stmt, 2, now);
        int idx = 3;
        if (!sourceType.empty()) BindText(st.stmt, idx++, sourceType);
        sqlite3_bind_int(st.stmt, idx, std::max(limit * 4, 50));
        std::string searchNeedle = query;
        {
            std::istringstream ts(query);
            if (ts >> searchNeedle) {}
        }
        while (sqlite3_step(st.stmt) == SQLITE_ROW) {
            Doc doc{RowInt(st.stmt, 0), RowStr(st.stmt, 1), RowStr(st.stmt, 2), RowStr(st.stmt, 3),
                    RowStr(st.stmt, 4), RowStr(st.stmt, 5), RowStr(st.stmt, 6), RowInt(st.stmt, 7)};
            docs.push_back(std::move(doc));
        }
    } else {
        std::string sql = "SELECT rid, id, source_type, source_id, title, rel_path, mime, expires_at "
                          "FROM grep_docs WHERE expires_at > ?";
        if (!sourceType.empty()) sql += " AND source_type=?";
        sql += " ORDER BY created_at DESC, rid DESC";
        SqliteStmt st;
        if (!d.Prepare(sql, st)) throw std::runtime_error("failed to query grep docs");
        BindInt64(st.stmt, 1, now);
        int idx = 2;
        if (!sourceType.empty()) BindText(st.stmt, idx++, sourceType);
        while (sqlite3_step(st.stmt) == SQLITE_ROW) {
            Doc doc{RowInt(st.stmt, 0), RowStr(st.stmt, 1), RowStr(st.stmt, 2), RowStr(st.stmt, 3),
                    RowStr(st.stmt, 4), RowStr(st.stmt, 5), RowStr(st.stmt, 6), RowInt(st.stmt, 7)};
            docs.push_back(std::move(doc));
        }
    }
    std::regex regex;
    if (mode == "regex") {
        try {
            regex = std::regex(query, std::regex_constants::icase);
        } catch (const std::regex_error&) {
            throw std::runtime_error("invalid regex");
        }
    }
    std::string literalLower = LowerAscii(query);
    json hits = json::array();
    bool truncated = false;
    for (const auto& doc : docs) {
        if (static_cast<int>(hits.size()) >= limit) {
            truncated = true;
            break;
        }
        const fs::path full = d.DataPath(doc.relPath);
        std::ifstream in(full, std::ios::binary);
        if (!in) continue;
        std::string line;
        long long lineNo = 0;
        int docHits = 0;
        if (mode == "fts") {
            // Return the document hit with a short excerpt from its first matching line.
            std::string needle;
            {
                std::istringstream ts(query);
                if (ts >> needle) {}
            }
            const std::string needleLower = LowerAscii(needle);
            while (std::getline(in, line)) {
                ++lineNo;
                if (!needle.empty() && LowerAscii(line).find(needleLower) == std::string::npos) continue;
                if (lineNo > 4000) break;
                hits.push_back(json{
                    {"docId", doc.id}, {"sourceType", doc.sourceType}, {"sourceId", doc.sourceId},
                    {"title", doc.title}, {"relPath", doc.relPath}, {"line", lineNo},
                    {"snippet", TrimUtf8Bytes(line, 320)}, {"expiresAt", doc.expiresAt},
                });
                break;
            }
            if (lineNo > 4000 && static_cast<int>(hits.size()) < limit) {
                // fall through: still report the doc by matching first line? Keep simple.
            }
            if (static_cast<int>(hits.size()) >= limit) {
                truncated = true;
                break;
            }
            continue;
        }
        while (std::getline(in, line)) {
            ++lineNo;
            bool matched = false;
            if (mode == "literal") {
                matched = LowerAscii(line).find(literalLower) != std::string::npos;
            } else {
                matched = std::regex_search(line, regex);
            }
            if (!matched) continue;
            hits.push_back(json{
                {"docId", doc.id}, {"sourceType", doc.sourceType}, {"sourceId", doc.sourceId},
                {"title", doc.title}, {"relPath", doc.relPath}, {"line", lineNo},
                {"snippet", TrimUtf8Bytes(line, 320)}, {"expiresAt", doc.expiresAt},
            });
            ++docHits;
            if (static_cast<int>(hits.size()) >= limit) {
                truncated = true;
                break;
            }
            if (docHits >= 10) break;
        }
        if (static_cast<int>(hits.size()) >= limit) break;
    }
    return json{
        {"ok", true},
        {"query", query},
        {"mode", mode},
        {"count", hits.size()},
        {"hits", hits},
        {"truncated", truncated},
    };
}

json AgentIndex::GrepStats() {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    const RetentionPolicy policy = d.LoadRetention();
    const long long now = NowMs();
    json out{
        {"ttlMs", kGrepTtlMs},
        {"maxDocBytes", policy.grepMaxDocBytes},
        {"quotaBytes", policy.grepQuotaBytes},
        {"cacheDir", PathToUtf8(PathFromUtf8(d.dataDir) / L"cache" / L"grep")},
        {"now", now},
    };
    if (!d.ready) return out;
    out["count"] = d.ScalarInt("SELECT COUNT(*) FROM grep_docs");
    out["bytes"] = d.ScalarInt("SELECT COALESCE(SUM(bytes),0) FROM grep_docs");
    out["expired"] = d.ScalarInt("SELECT COUNT(*) FROM grep_docs WHERE expires_at <= ?", now, true);
    return out;
}

json AgentIndex::GlobalState() {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) throw std::runtime_error("agent index not ready");
    d.WriteGlobalStateLocked();
    json state = d.BuildGlobalStateLocked();
    return json{{"path", state.value("path", "")}, {"state", state}};
}

bool AgentIndex::WriteGlobalState() {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    return d.WriteGlobalStateLocked();
}

json AgentIndex::Hosts() {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    json hosts = json::array();
    if (!d.ready) return hosts;
    SqliteStmt st;
    if (d.Prepare("SELECT * FROM hosts ORDER BY started_at", st)) {
        while (sqlite3_step(st.stmt) == SQLITE_ROW) {
            json row = RowJson(st.stmt);
            row.erase("pipeToken");
            row["active"] = row.value("leaseExpiresAt", 0LL) >= NowMs();
            row["self"] = row.value("hostId", "") == d.hostId;
            hosts.push_back(row);
        }
    }
    return hosts;
}

void AgentIndex::UpdateHostDiscovery(const std::string& pipeNameIn, const std::string& token) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    d.pipeName = pipeNameIn;
    d.pipeToken = token;
    if (!d.ready) return;
    d.RegisterHostLocked();
}

bool AgentIndex::FindProxyHost(std::string& pipeNameOut, std::string& tokenOut,
                               std::string& kindOut) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) return false;
    SqliteStmt st;
    if (!d.Prepare("SELECT pipe_name, pipe_token, kind FROM hosts WHERE kind IN ('desktop','native-desktop') "
                   "AND pipe_name<>'' AND lease_expires_at >= ? AND host_id<>? "
                   "ORDER BY heartbeat_at DESC LIMIT 1",
                   st))
        return false;
    BindInt64(st.stmt, 1, NowMs());
    BindText(st.stmt, 2, d.hostId);
    if (sqlite3_step(st.stmt) != SQLITE_ROW) return false;
    pipeNameOut = RowStr(st.stmt, 0);
    tokenOut = RowStr(st.stmt, 1);
    kindOut = RowStr(st.stmt, 2);
    return !pipeNameOut.empty();
}

bool AgentIndex::GetHostEndpoint(const std::string& hostId, std::string& pipeNameOut,
                                 std::string& tokenOut, std::string& kindOut) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready || hostId.empty()) return false;
    SqliteStmt st;
    if (!d.Prepare("SELECT pipe_name, pipe_token, kind FROM hosts WHERE host_id=? AND lease_expires_at >= ?",
                   st))
        return false;
    BindText(st.stmt, 1, hostId);
    BindInt64(st.stmt, 2, NowMs());
    if (sqlite3_step(st.stmt) != SQLITE_ROW) return false;
    pipeNameOut = RowStr(st.stmt, 0);
    tokenOut = RowStr(st.stmt, 1);
    kindOut = RowStr(st.stmt, 2);
    return !pipeNameOut.empty();
}

bool AgentIndex::GetTaskOwnerHost(const std::string& taskId, std::string& ownerHostId) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready || taskId.empty()) return false;
    SqliteStmt st;
    if (!d.Prepare("SELECT owner_host_id FROM tasks WHERE id=?", st)) return false;
    BindText(st.stmt, 1, taskId);
    if (sqlite3_step(st.stmt) != SQLITE_ROW) return false;
    ownerHostId = RowStr(st.stmt, 0);
    return !ownerHostId.empty();
}

bool AgentIndex::HostMeta(const std::string& hostId, std::string& kind, bool& online) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready || hostId.empty()) return false;
    SqliteStmt st;
    if (!d.Prepare("SELECT kind, pipe_name, lease_expires_at FROM hosts WHERE host_id=?", st))
        return false;
    BindText(st.stmt, 1, hostId);
    if (sqlite3_step(st.stmt) != SQLITE_ROW) return false;
    kind = RowStr(st.stmt, 0);
    online = !RowStr(st.stmt, 1).empty() && RowInt(st.stmt, 2) >= NowMs();
    return true;
}

std::vector<std::string> AgentIndex::ActiveTaskOwnerHosts(int limitIn) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    std::vector<std::string> hosts;
    if (!d.ready) return hosts;
    const int limit = std::clamp(limitIn, 1, 64);
    SqliteStmt st;
    if (!d.Prepare("SELECT DISTINCT owner_host_id FROM tasks WHERE owner_host_id<>'' "
                   "AND owner_host_id<>? AND status IN ('queued','starting','running',"
                   "'waiting_permission','paused') ORDER BY owner_host_id LIMIT ?",
                   st))
        return hosts;
    BindText(st.stmt, 1, d.hostId);
    sqlite3_bind_int(st.stmt, 2, limit);
    while (sqlite3_step(st.stmt) == SQLITE_ROW) {
        const std::string hostId = RowStr(st.stmt, 0);
        if (!hostId.empty()) hosts.push_back(hostId);
    }
    return hosts;
}

bool AgentIndex::AdmissionAllows() {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    MEMORYSTATUSEX status{};
    status.dwLength = sizeof(status);
    if (!GlobalMemoryStatusEx(&status)) return true;
    const unsigned long long availMb = static_cast<unsigned long long>(status.ullAvailPhys) / (1024ULL * 1024ULL);
    const unsigned long long commitMb = static_cast<unsigned long long>(status.ullAvailPageFile) / (1024ULL * 1024ULL);
    int minFree = GetResourceProfile().minFreeRamMb;
    if (d.ready) {
        const RetentionPolicy policy = d.LoadRetention();
        if (policy.admissionMinFreeMb > 0) minFree = policy.admissionMinFreeMb;
    }
    const unsigned long long minCommit = std::max<unsigned long long>(256, static_cast<unsigned long long>(minFree) / 2);
    return availMb >= static_cast<unsigned long long>(minFree) && commitMb >= minCommit;
}

TaskSlotLease AgentIndex::AcquireTaskSlot(const std::string& taskId, int maxSlotsIn) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    TaskSlotLease lease;
    if (!d.ready) return lease;
    const int maxSlots = std::clamp(maxSlotsIn <= 0 ? 1 : maxSlotsIn, 1, 16);
    const long long now = NowMs();
    {
        SqliteStmt cleanup;
        if (d.Prepare("DELETE FROM task_slots WHERE lease_expires_at < ?", cleanup)) {
            BindInt64(cleanup.stmt, 1, now);
            sqlite3_step(cleanup.stmt);
        }
    }
    // Already owns a slot?
    {
        SqliteStmt sel;
        if (d.Prepare("SELECT slot FROM task_slots WHERE task_id=? AND host_id=?", sel)) {
            BindText(sel.stmt, 1, taskId);
            BindText(sel.stmt, 2, d.hostId);
            if (sqlite3_step(sel.stmt) == SQLITE_ROW) {
                lease.acquired = true;
                lease.slot = static_cast<int>(RowInt(sel.stmt, 0));
                return lease;
            }
        }
    }
    if (!d.Exec("BEGIN IMMEDIATE")) return lease;
    bool found = false;
    for (int slot = 0; slot < maxSlots; ++slot) {
        SqliteStmt chk;
        bool used = false;
        if (d.Prepare("SELECT COUNT(*) FROM task_slots WHERE slot=?", chk)) {
            sqlite3_bind_int(chk.stmt, 1, slot);
            if (sqlite3_step(chk.stmt) == SQLITE_ROW) used = RowInt(chk.stmt, 0) > 0;
        }
        if (used) continue;
        SqliteStmt ins;
        if (d.Prepare("INSERT INTO task_slots(slot,task_id,host_id,lease_expires_at) VALUES(?,?,?,?)", ins)) {
            sqlite3_bind_int(ins.stmt, 1, slot);
            BindText(ins.stmt, 2, taskId);
            BindText(ins.stmt, 3, d.hostId);
            BindInt64(ins.stmt, 4, now + kSlotLeaseMs);
            if (sqlite3_step(ins.stmt) == SQLITE_DONE) {
                lease.acquired = true;
                lease.slot = slot;
                found = true;
            }
        }
        break;
    }
    if (found) d.Exec("COMMIT");
    else d.Exec("ROLLBACK");
    return lease;
}

void AgentIndex::ReleaseTaskSlot(const std::string& taskId) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) return;
    SqliteStmt st;
    if (d.Prepare("DELETE FROM task_slots WHERE task_id=? AND host_id=?", st)) {
        BindText(st.stmt, 1, taskId);
        BindText(st.stmt, 2, d.hostId);
        sqlite3_step(st.stmt);
    }
}

}  // namespace gs
