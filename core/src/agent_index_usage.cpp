#include "agent_index_internal.hpp"

namespace gs {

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

}  // namespace gs
