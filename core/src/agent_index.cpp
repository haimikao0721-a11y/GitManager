#include "agent_index_internal.hpp"
#include "client_state.hpp"

namespace gs {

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

namespace {

template <typename IndexImpl>
json ReadClientStateLocked(IndexImpl& d) {
    json state = json::object();
    SqliteStmt st;
    if (d.Prepare("SELECT key, value FROM index_settings WHERE key LIKE 'client_state:%'", st)) {
        const std::string prefix = kClientStateDbPrefix;
        while (sqlite3_step(st.stmt) == SQLITE_ROW) {
            const std::string dbKey = RowStr(st.stmt, 0);
            if (dbKey.rfind(prefix, 0) != 0) continue;
            const std::string key = dbKey.substr(prefix.size());
            if (!IsValidClientStateKey(key)) continue;
            state[key] = RowStr(st.stmt, 1);
        }
    }
    return state;
}

}  // namespace

json AgentIndex::GetClientState() {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    json state = json::object();
    bool initialized = false;
    if (!d.ready) return json{{"state", state}, {"initialized", initialized}};
    initialized = d.GetSetting(kClientStateInitializedSetting) == "1";
    state = ReadClientStateLocked(d);
    return json{{"state", state}, {"initialized", initialized}};
}

bool AgentIndex::ShouldRestorePersistedTask(const std::string& taskId) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) return true;
    if (taskId.empty()) return false;
    SqliteStmt st;
    if (!d.Prepare("SELECT payload_state FROM tasks WHERE id=?", st)) return true;
    BindText(st.stmt, 1, taskId);
    if (sqlite3_step(st.stmt) != SQLITE_ROW) return false;
    return RowStr(st.stmt, 0) == "full";
}

json AgentIndex::SetClientState(const json& patch) {
    auto& d = *impl_;
    std::lock_guard<std::recursive_mutex> lock(d.mtx);
    if (!d.ready) throw std::runtime_error("agent index not ready");
    if (!patch.is_object()) throw std::runtime_error("client state patch must be an object");

    json next = ReadClientStateLocked(d);
    for (auto it = patch.begin(); it != patch.end(); ++it) {
        if (!IsValidClientStateKey(it.key())) {
            throw std::runtime_error("invalid client state key: " + it.key());
        }
        if (it.value().is_null()) {
            next.erase(it.key());
            continue;
        }
        if (!it.value().is_string()) {
            throw std::runtime_error("client state value must be a string or null: " + it.key());
        }
        next[it.key()] = SanitizeUtf8String(it.value().get<std::string>());
    }

    std::string validationError;
    if (!ValidateClientState(next, validationError)) {
        throw std::runtime_error(validationError);
    }

    if (!d.Exec("BEGIN IMMEDIATE")) {
        throw std::runtime_error("failed to start client state transaction");
    }
    auto rollback = [&]() { d.Exec("ROLLBACK"); };
    for (auto it = patch.begin(); it != patch.end(); ++it) {
        const std::string dbKey = std::string(kClientStateDbPrefix) + it.key();
        if (it.value().is_null()) {
            SqliteStmt del;
            if (!d.Prepare("DELETE FROM index_settings WHERE key=?", del)) {
                rollback();
                throw std::runtime_error("failed to prepare client state delete");
            }
            BindText(del.stmt, 1, dbKey);
            if (sqlite3_step(del.stmt) != SQLITE_DONE) {
                rollback();
                throw std::runtime_error("failed to delete client state");
            }
        } else {
            SqliteStmt ins;
            if (!d.Prepare("INSERT INTO index_settings(key,value) VALUES(?,?) "
                            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                            ins)) {
                rollback();
                throw std::runtime_error("failed to prepare client state write");
            }
            BindText(ins.stmt, 1, dbKey);
            BindText(ins.stmt, 2, next[it.key()].get<std::string>());
            if (sqlite3_step(ins.stmt) != SQLITE_DONE) {
                rollback();
                throw std::runtime_error("failed to write client state");
            }
        }
    }
    {
        SqliteStmt meta;
        if (!d.Prepare("INSERT INTO index_settings(key,value) VALUES(?,?) "
                        "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                        meta)) {
            rollback();
            throw std::runtime_error("failed to prepare client state marker");
        }
        BindText(meta.stmt, 1, kClientStateInitializedSetting);
        BindText(meta.stmt, 2, "1");
        if (sqlite3_step(meta.stmt) != SQLITE_DONE) {
            rollback();
            throw std::runtime_error("failed to write client state marker");
        }
    }
    if (!d.Exec("COMMIT")) {
        rollback();
        throw std::runtime_error("failed to commit client state");
    }
    return json{{"state", next}, {"initialized", true}};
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
    long long transcriptLimit = current.maxTranscriptBytes;
    readPositive("maxTranscriptBytes", 0, 1024LL * 1024LL * 1024LL, transcriptLimit);
    current.maxTranscriptBytes = static_cast<int>(transcriptLimit);
    long long openCodeOutput = current.openCodeOutputTokenMax;
    readPositive("openCodeOutputTokenMax", 0, 2000000, openCodeOutput);
    current.openCodeOutputTokenMax = static_cast<int>(openCodeOutput);
    long long subagentContext = current.subagentContextTokens;
    readPositive("subagentContextTokens", 0, 2000000, subagentContext);
    current.subagentContextTokens = static_cast<int>(subagentContext);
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
        d.SetSetting("maxTranscriptBytes", std::to_string(current.maxTranscriptBytes));
        d.SetSetting("openCodeOutputTokenMax", std::to_string(current.openCodeOutputTokenMax));
        d.SetSetting("subagentContextTokens", std::to_string(current.subagentContextTokens));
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
        std::string role = NormalizeTaskRole(JStr(task, "role"));
        if (role.empty()) role = parentId.empty() ? "main" : "subagent";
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
            d.RefreshThreadPayloadExpiryLocked(threadId, now, policy);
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
