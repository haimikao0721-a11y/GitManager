#include "agent_index_internal.hpp"

namespace gs {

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

}  // namespace gs
