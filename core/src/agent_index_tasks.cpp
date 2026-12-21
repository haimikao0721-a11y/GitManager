#include "agent_index_internal.hpp"

namespace gs {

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

}  // namespace gs
