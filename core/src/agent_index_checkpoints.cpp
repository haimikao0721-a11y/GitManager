#include "agent_index_internal.hpp"

namespace gs {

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
    if (!WriteFileAtomic(d.DataPath(rel),
                         capture.dump(2, ' ', false, json::error_handler_t::replace))) {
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
    if (!WriteFileAtomic(d.DataPath(snapshotRel),
                         snapshot.dump(2, ' ', false, json::error_handler_t::replace))) {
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
        throw std::runtime_error("checkpoint is not restore-available: " +
                                 validation.dump(-1, ' ', false, json::error_handler_t::replace));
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

}  // namespace gs
