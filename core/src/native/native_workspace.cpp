#include "native_app.hpp"

#include <algorithm>
#include <sstream>

namespace gs::native {

namespace {

std::vector<std::string> SplitStringLines(const std::string& text) {
    std::vector<std::string> out;
    std::istringstream iss(text);
    std::string line;
    while (std::getline(iss, line)) {
        if (!line.empty() && line.back() == '\r') line.pop_back();
        out.push_back(line);
    }
    return out;
}

}  // namespace

void NativeApp::PaintWorkspacePage(const ColorPalette& pal, const D2D1_RECT_F& bounds) {
    if (selectedRepoIndex_ < 0 || selectedRepoIndex_ >= static_cast<int>(repos_.size())) {
        D2D1_RECT_F card = D2D1::RectF(bounds.left + 24, bounds.top + 24, bounds.right - 24, bounds.bottom - 24);
        FillRoundRect(card, 10.0f, pal.panel);
        StrokeRoundRect(card, 10.0f, pal.border);
        DrawTextClipped(T(L"未选中仓库，请从左侧栏或上方「+ 切换仓库」选择，或添加本地仓库",
                          L"Select a repository from the sidebar, or add a local repo folder"),
                        D2D1::RectF(card.left + 20, card.top + 80, card.right - 20, card.top + 120),
                        fmtUiBold_, pal.muted);
        DrawButton(D2D1::RectF((card.left + card.right) * 0.5f - 84, card.top + 135,
                               (card.left + card.right) * 0.5f + 84, card.top + 170),
                   T(L"+ 选择本地仓库", L"+ Add Repo Folder"), "add_repo_folder", "", -1, true);
        return;
    }

    if (diffFullscreen_) {
        inspectorRect_ = D2D1::RectF(bounds.left + 8, bounds.top + 8, bounds.right - 8, bounds.bottom - 8);
        inspectorTab_ = InspectorTab::Diff;
        PaintSideInspector(pal, inspectorRect_);
        return;
    }

    const auto& repo = repos_[static_cast<size_t>(selectedRepoIndex_)];
    const float pad = 10.0f;
    const float topBarH = 44.0f;

    // 1. Top Identity & Git Action Strip inside Workspace
    D2D1_RECT_F hdr = D2D1::RectF(bounds.left + pad, bounds.top + 8, bounds.right - pad, bounds.top + 8 + topBarH);
    FillRoundRect(hdr, 8.0f, pal.panel);
    StrokeRoundRect(hdr, 8.0f, pal.border);

    std::string rawAcct = repo.value("accountName", std::string{});
    std::wstring acctName = Utf8ToWide(rawAcct.empty() ? (IsEn() ? "Unbound" : "未绑定账号") : rawAcct);
    std::string proto = repo.value("protocol", std::string{});
    if (proto.empty()) proto = "https";
    std::string rawBr = status_.value("branch", repo.value("branch", std::string{}));
    if (rawBr.empty()) rawBr = "HEAD";
    bool mismatch = repo.value("identityMismatch", false);
    int ahead = status_.value("ahead", repo.value("ahead", 0));
    int behind = status_.value("behind", repo.value("behind", 0));

    float hx = hdr.left + 10.0f;
    float hy = hdr.top + 8.0f;
    DrawTextClipped(Utf8ToWide(repo.value("name", "")), D2D1::RectF(hx, hy, hx + 130, hy + 28),
                    fmtUiBold_, pal.textStrong);
    hx += 134.0f;

    accountBtnRect_ = D2D1::RectF(hx, hy, hx + 150.0f, hy + 28);
    DrawButton(accountBtnRect_, acctName + L" ▾", "toggle_account_popup", "", -1, false,
               accountPopupOpen_, mismatch);
    hx += 156.0f;

    if (mismatch) {
        DrawButton(D2D1::RectF(hx, hy, hx + 74, hy + 28), T(L"对齐身份", L"Fix ID"),
                   "fix_identity_mismatch", "", -1, false, false, true);
        hx += 80.0f;
    }

    DrawButton(D2D1::RectF(hx, hy, hx + 54, hy + 28), Utf8ToWide(ToUpperAscii(proto)), "toggle_protocol");
    hx += 60.0f;

    float brW = std::min(190.0f, std::max(95.0f, hdr.right - 430.0f - hx));
    branchBtnRect_ = D2D1::RectF(hx, hy, hx + brW, hy + 28);
    DrawButton(branchBtnRect_, L"⑂ " + Utf8ToWide(rawBr) + L" ▾", "toggle_branch_popup", "", -1,
               false, branchPopupOpen_);
    hx += brW + 6.0f;

    if (ahead > 0 || behind > 0) {
        std::wstring ab = L"↑" + std::to_wstring(ahead) + L" ↓" + std::to_wstring(behind);
        DrawBadge(D2D1::RectF(hx, hy + 2, hx + 64, hy + 26), ab, pal.panelSoft, pal.border, pal.muted);
    }

    float rx = hdr.right - 10.0f;
    auto pushR = [&](float bw, const std::wstring& lbl, const std::string& act, bool pri = false, bool active = false) {
        rx -= bw;
        DrawButton(D2D1::RectF(rx, hy, rx + bw, hy + 28), lbl, act, "", -1, pri, active);
        rx -= 5.0f;
    };
    pushR(78.0f, inspectorOpen_ ? T(L"◨ 收起右栏", L"◨ Hide") : T(L"◨ 检查器", L"◨ Inspect"),
          "toggle_inspector", false, inspectorOpen_);
    pushR(62.0f, L"VSCode", "open_vscode");
    pushR(54.0f, T(L"终端", L"Term"), "open_repo_terminal");
    pushR(52.0f, T(L"刷新", L"Sync"), "refresh");
    pushR(54.0f, T(L"推送", L"Push"), "push", true);
    pushR(54.0f, T(L"拉取", L"Pull"), "pull");
    pushR(54.0f, T(L"抓取", L"Fetch"), "fetch");

    // 2. Main Columns below Ribbon
    float bodyTop = hdr.bottom + 8.0f;
    float bodyBottom = bounds.bottom - 8.0f;
    float bodyW = RectW(bounds) - pad * 2.0f;

    float leftW = 224.0f;
    float inspW = inspectorOpen_ ? std::clamp(bodyW * inspectorRatio_, 340.0f, bodyW - leftW - 300.0f) : 0.0f;
    float midX = bounds.left + pad + leftW + 8.0f;
    float midRight = inspectorOpen_ ? (bounds.right - pad - inspW - 8.0f) : (bounds.right - pad);

    // A. Left Rail (Branches / Worktrees / Stashes / Account)
    leftRailRect_ = D2D1::RectF(bounds.left + pad, bodyTop, bounds.left + pad + leftW, bodyBottom);
    FillRoundRect(leftRailRect_, 8.0f, pal.panel);
    StrokeRoundRect(leftRailRect_, 8.0f, pal.border);

    float tabW = (RectW(leftRailRect_) - 16.0f) / 4.0f;
    float ty = leftRailRect_.top + 8.0f;
    struct RailTabDef {
        LeftRailTab tab;
        std::wstring lbl;
        std::string act;
    };
    std::vector<RailTabDef> railTabs = {
        {LeftRailTab::Branches, T(L"分支", L"Br"), "rail_branches"},
        {LeftRailTab::Worktrees, L"WT", "rail_worktrees"},
        {LeftRailTab::Stashes, T(L"暂存", L"Stash"), "rail_stashes"},
        {LeftRailTab::Account, T(L"账号", L"ID"), "rail_account"},
    };
    for (int ti = 0; ti < 4; ++ti) {
        float tx0 = leftRailRect_.left + 8.0f + static_cast<float>(ti) * tabW;
        DrawButton(D2D1::RectF(tx0, ty, tx0 + tabW - 3, ty + 26), railTabs[static_cast<size_t>(ti)].lbl,
                   railTabs[static_cast<size_t>(ti)].act, "", -1, false,
                   leftRailTab_ == railTabs[static_cast<size_t>(ti)].tab);
    }

    D2D1_RECT_F railBody = D2D1::RectF(leftRailRect_.left + 6, ty + 32, leftRailRect_.right - 6, leftRailRect_.bottom - 8);
    if (leftRailTab_ == LeftRailTab::Branches) {
        DrawButton(D2D1::RectF(railBody.left + 2, railBody.top, railBody.right - 2, railBody.top + 26),
                   T(L"+ 新建分支", L"+ New Branch"), "open_create_branch", "", -1, true);
        D2D1_RECT_F listR = D2D1::RectF(railBody.left, railBody.top + 32, railBody.right, railBody.bottom);
        float rowH = 34.0f;
        leftRailMaxScrollY_ = std::max(0.0f, static_cast<float>(branches_.size()) * rowH - RectH(listR));
        leftRailScrollY_ = std::clamp(leftRailScrollY_, 0.0f, leftRailMaxScrollY_);
        activeTarget_->PushAxisAlignedClip(listR, D2D1_ANTIALIAS_MODE_PER_PRIMITIVE);
        for (size_t i = 0; i < branches_.size(); ++i) {
            float ry = listR.top + static_cast<float>(i) * rowH - leftRailScrollY_;
            if (ry + rowH < listR.top || ry > listR.bottom) continue;
            const auto& b = branches_[i];
            std::string bName = b.value("shortName", "");
            std::string bType = b.value("type", "local");
            bool isCur = b.value("isCurrent", false);
            D2D1_RECT_F rr = D2D1::RectF(listR.left + 2, ry + 1, listR.right - 4, ry + rowH - 2);
            FillRoundRect(rr, 5.0f, isCur ? pal.accentSoft : pal.panelSoft);
            std::wstring label = (isCur ? L"✓ " : (bType == "remote" ? L"☁ " : L"⑂ ")) + Utf8ToWide(bName);
            DrawTextClipped(label, D2D1::RectF(rr.left + 6, rr.top, rr.right - 46, rr.bottom),
                            isCur ? fmtSmallCenter_ : fmtSmall_, isCur ? pal.accent : pal.textStrong);
            if (!isCur && bType == "local") {
                DrawButton(D2D1::RectF(rr.right - 44, rr.top + 4, rr.right - 4, rr.bottom - 4),
                           T(L"切换", L"Go"), "checkout_branch", bName);
            }
        }
        activeTarget_->PopAxisAlignedClip();
    } else if (leftRailTab_ == LeftRailTab::Worktrees) {
        float bw2 = (RectW(railBody) - 8) * 0.65f;
        DrawButton(D2D1::RectF(railBody.left + 2, railBody.top, railBody.left + 2 + bw2, railBody.top + 26),
                   T(L"+ 建 Worktree", L"+ Worktree"), "open_create_wt", "", -1, true);
        DrawButton(D2D1::RectF(railBody.left + 6 + bw2, railBody.top, railBody.right - 2, railBody.top + 26),
                   T(L"清理", L"Prune"), "prune_wt");
        D2D1_RECT_F listR = D2D1::RectF(railBody.left, railBody.top + 32, railBody.right, railBody.bottom);
        float rowH = 54.0f;
        leftRailMaxScrollY_ = std::max(0.0f, static_cast<float>(worktrees_.size()) * rowH - RectH(listR));
        leftRailScrollY_ = std::clamp(leftRailScrollY_, 0.0f, leftRailMaxScrollY_);
        activeTarget_->PushAxisAlignedClip(listR, D2D1_ANTIALIAS_MODE_PER_PRIMITIVE);
        for (size_t i = 0; i < worktrees_.size(); ++i) {
            float ry = listR.top + static_cast<float>(i) * rowH - leftRailScrollY_;
            if (ry + rowH < listR.top || ry > listR.bottom) continue;
            const auto& wt = worktrees_[i];
            bool isCur = wt.value("isCurrent", false);
            bool isMain = wt.value("isMain", false);
            std::string wtPath = wt.value("path", "");
            D2D1_RECT_F rr = D2D1::RectF(listR.left + 2, ry + 1, listR.right - 4, ry + rowH - 2);
            FillRoundRect(rr, 6.0f, isCur ? pal.accentSoft : pal.panelSoft);
            std::wstring br = Utf8ToWide(wt.value("branch", wt.value("head", "HEAD")));
            if (isMain) br += T(L" [主仓]", L" [Main]");
            auto bIt = config_.repoAccountBindings.find(NormalizeRepoKey(wtPath));
            if (bIt != config_.repoAccountBindings.end()) {
                if (const Account* wtAcc = config_.FindAccount(bIt->second)) {
                    br += L" · " + Utf8ToWide(wtAcc->name);
                }
            }
            DrawTextClipped(br, D2D1::RectF(rr.left + 6, rr.top + 3, rr.right - 50, rr.top + 22),
                            fmtSmall_, pal.textStrong);
            DrawTextClipped(Utf8ToWide(wtPath), D2D1::RectF(rr.left + 6, rr.top + 23, rr.right - 50, rr.top + 44),
                            fmtSmall_, pal.faint);
            if (!isCur) {
                DrawButton(D2D1::RectF(rr.right - 46, rr.top + 4, rr.right - 4, rr.top + 23),
                           T(L"切入", L"Open"), "open_wt", wtPath);
            }
            if (!isMain) {
                DrawButton(D2D1::RectF(rr.right - 46, rr.top + 26, rr.right - 4, rr.top + 45),
                           T(L"移除", L"Del"), "remove_wt", wtPath, -1, false, false, true);
            }
        }
        activeTarget_->PopAxisAlignedClip();
    } else if (leftRailTab_ == LeftRailTab::Stashes) {
        DrawInputBox(D2D1::RectF(railBody.left + 2, railBody.top, railBody.right - 2, railBody.top + 26),
                     stashMsgInput_, T(L"暂存备注（可选）", L"Stash message"), "stash_msg",
                     activeFocus_ == "stash_msg");
        DrawButton(D2D1::RectF(railBody.left + 2, railBody.top + 30, railBody.right - 2, railBody.top + 54),
                   T(L"+ 暂存当前更改", L"+ Stash Changes"), "stash_push", "", -1, true);
        D2D1_RECT_F listR = D2D1::RectF(railBody.left, railBody.top + 60, railBody.right, railBody.bottom);
        float rowH = 52.0f;
        leftRailMaxScrollY_ = std::max(0.0f, static_cast<float>(stashes_.size()) * rowH - RectH(listR));
        leftRailScrollY_ = std::clamp(leftRailScrollY_, 0.0f, leftRailMaxScrollY_);
        activeTarget_->PushAxisAlignedClip(listR, D2D1_ANTIALIAS_MODE_PER_PRIMITIVE);
        for (size_t i = 0; i < stashes_.size(); ++i) {
            float ry = listR.top + static_cast<float>(i) * rowH - leftRailScrollY_;
            if (ry + rowH < listR.top || ry > listR.bottom) continue;
            const auto& st = stashes_[i];
            int idx = st.value("index", static_cast<int>(i));
            D2D1_RECT_F rr = D2D1::RectF(listR.left + 2, ry + 1, listR.right - 4, ry + rowH - 2);
            FillRoundRect(rr, 6.0f, pal.panelSoft);
            DrawTextClipped(Utf8ToWide(st.value("message", st.value("ref", "stash"))),
                            D2D1::RectF(rr.left + 6, rr.top + 3, rr.right - 6, rr.top + 22),
                            fmtSmall_, pal.textStrong);
            DrawButton(D2D1::RectF(rr.left + 6, rr.top + 24, rr.left + 58, rr.top + 44),
                       T(L"应用", L"Apply"), "stash_apply", "", idx);
            DrawButton(D2D1::RectF(rr.left + 62, rr.top + 24, rr.left + 114, rr.top + 44),
                       T(L"弹出", L"Pop"), "stash_pop", "", idx);
            DrawButton(D2D1::RectF(rr.left + 118, rr.top + 24, rr.left + 170, rr.top + 44),
                       T(L"删除", L"Drop"), "stash_drop", "", idx, false, false, true);
        }
        activeTarget_->PopAxisAlignedClip();
    } else {
        // Repo Account Inspector Card
        float ay = railBody.top + 4.0f;
        DrawTextClipped(T(L"当前仓库绑定身份", L"Bound Identity"),
                        D2D1::RectF(railBody.left + 4, ay, railBody.right - 4, ay + 20),
                        fmtSmall_, pal.muted);
        ay += 24.0f;
        std::string curAccId = repo.value("accountId", "");
        const Account* curAcc = config_.FindAccount(curAccId);
        D2D1_RECT_F card = D2D1::RectF(railBody.left + 2, ay, railBody.right - 2, ay + 96);
        FillRoundRect(card, 6.0f, pal.panelSoft);
        DrawTextClipped(curAcc ? Utf8ToWide(curAcc->name) : T(L"未绑定（使用全局）", L"Unbound"),
                        D2D1::RectF(card.left + 8, card.top + 6, card.right - 8, card.top + 26),
                        fmtUiBold_, pal.textStrong);
        DrawTextClipped(Utf8ToWide("git name: " + repo.value("userName", "")),
                        D2D1::RectF(card.left + 8, card.top + 28, card.right - 8, card.top + 46),
                        fmtSmall_, pal.muted);
        DrawTextClipped(Utf8ToWide("git email: " + repo.value("userEmail", "")),
                        D2D1::RectF(card.left + 8, card.top + 48, card.right - 8, card.top + 66),
                        fmtSmall_, pal.muted);
        DrawButton(D2D1::RectF(card.left + 8, card.bottom - 26, card.right - 8, card.bottom - 4),
                   T(L"在账号管理页编辑", L"Manage Accounts"), "nav_accounts");
        ay += 106.0f;
        DrawTextClipped(T(L"快速切换绑定账号：", L"Quick Switch:"),
                        D2D1::RectF(railBody.left + 4, ay, railBody.right - 4, ay + 20),
                        fmtSmall_, pal.muted);
        ay += 24.0f;
        for (const auto& acc : config_.accounts) {
            if (ay + 30 > railBody.bottom) break;
            bool act = acc.id == curAccId;
            DrawButton(D2D1::RectF(railBody.left + 2, ay, railBody.right - 2, ay + 26),
                       Utf8ToWide(acc.name + " (" + ToUpperAscii(acc.authType) + ")"),
                       "switch_account", acc.id, -1, false, act);
            ay += 30.0f;
        }
    }

    // B. Center Area (Collapsible Changes + Resizable Divider + History Graph)
    float totalMidH = bodyBottom - bodyTop;
    float curChangesH = changesCollapsed_ ? 40.0f : std::clamp(changesHeight_, 150.0f, totalMidH - 160.0f);
    D2D1_RECT_F chgR = D2D1::RectF(midX, bodyTop, midRight, bodyTop + curChangesH);
    changesDividerRect_ = changesCollapsed_
        ? D2D1_RECT_F{}
        : D2D1::RectF(midX, chgR.bottom, midRight, chgR.bottom + 8.0f);
    historyPaneRect_ = D2D1::RectF(midX, chgR.bottom + (changesCollapsed_ ? 8.0f : 8.0f), midRight, bodyBottom);

    // Paint Changes Card
    FillRoundRect(chgR, 8.0f, pal.panel);
    StrokeRoundRect(chgR, 8.0f, pal.border);

    DrawButton(D2D1::RectF(chgR.left + 8, chgR.top + 7, chgR.left + 32, chgR.top + 31),
               changesCollapsed_ ? L"▸" : L"▾", "toggle_changes_collapse");
    DrawTextClipped(T(L"工作区变更 (", L"Changes (") + std::to_wstring(files_.size()) + L")",
                    D2D1::RectF(chgR.left + 38, chgR.top + 7, chgR.left + 190, chgR.top + 31),
                    fmtUiBold_, pal.textStrong);

    std::vector<int> unstagedIndices;
    std::vector<int> stagedIndices;
    for (int i = 0; i < static_cast<int>(files_.size()); ++i) {
        const auto& f = files_[static_cast<size_t>(i)];
        if (f.value("unstaged", false) || f.value("untracked", false) || f.value("conflicted", false)) {
            unstagedIndices.push_back(i);
        }
        if (f.value("staged", false)) {
            stagedIndices.push_back(i);
        }
    }

    if (!changesCollapsed_) {
        bool hasConflicts = status_.value("hasConflicts", false);
        std::string opName = status_.value("operation", "");
        if (hasConflicts || !opName.empty()) {
            DrawButton(D2D1::RectF(chgR.right - 266, chgR.top + 7, chgR.right - 154, chgR.top + 31),
                       T(L"⚠ 冲突比对窗", L"⚠ Conflicts"), "open_first_conflict", "", -1, false, false, true);
        }
        DrawButton(D2D1::RectF(chgR.right - 148, chgR.top + 7, chgR.right - 80, chgR.top + 31),
                   T(L"全暂存", L"Stage All"), "stage_all");
        DrawButton(D2D1::RectF(chgR.right - 74, chgR.top + 7, chgR.right - 8, chgR.top + 31),
                   T(L"全取消", L"Unstage"), "unstage_all");

        float commitStripH = 44.0f;
        float commitTop = chgR.bottom - commitStripH - 6.0f;
        DrawInputBox(D2D1::RectF(chgR.left + 8, commitTop + 4, chgR.right - 178, commitTop + 38),
                     commitText_, T(L"输入提交说明 (Ctrl+Enter 提交)…", L"Commit message (Ctrl+Enter)…"),
                     "commit", activeFocus_ == "commit");
        DrawTextClipped(T(L"并推", L"+Push"), D2D1::RectF(chgR.right - 172, commitTop + 4, chgR.right - 134, commitTop + 38),
                        fmtSmall_, pal.muted);
        DrawSwitch(D2D1::RectF(chgR.right - 132, commitTop + 12, chgR.right - 94, commitTop + 30),
                   commitAndPush_, "toggle_commit_push");
        DrawButton(D2D1::RectF(chgR.right - 86, commitTop + 4, chgR.right - 8, commitTop + 38),
                   T(L"提交", L"Commit"), "commit", "", -1, true);

        // Two split sub-lists: Unstaged (left) & Staged (right)
        float subTop = chgR.top + 36.0f;
        float subBottom = commitTop - 4.0f;
        float halfW = (RectW(chgR) - 16.0f) * 0.5f;
        unstagedListRect_ = D2D1::RectF(chgR.left + 8, subTop, chgR.left + 8 + halfW - 4, subBottom);
        stagedListRect_ = D2D1::RectF(chgR.left + 8 + halfW + 4, subTop, chgR.right - 8, subBottom);

        auto paintFileList = [&](const D2D1_RECT_F& box, const std::wstring& title,
                                 const std::vector<int>& idxs, bool isStaged, float& scrollY, float& maxScrollY) {
            FillRoundRect(box, 6.0f, pal.panelSoft);
            DrawTextClipped(title + L" (" + std::to_wstring(idxs.size()) + L")",
                            D2D1::RectF(box.left + 8, box.top + 2, box.right - 8, box.top + 22),
                            fmtSmall_, pal.muted);
            D2D1_RECT_F listArea = D2D1::RectF(box.left + 2, box.top + 22, box.right - 2, box.bottom - 2);
            float rowH = 26.0f;
            maxScrollY = std::max(0.0f, static_cast<float>(idxs.size()) * rowH - RectH(listArea));
            scrollY = std::clamp(scrollY, 0.0f, maxScrollY);
            activeTarget_->PushAxisAlignedClip(listArea, D2D1_ANTIALIAS_MODE_PER_PRIMITIVE);
            if (idxs.empty()) {
                DrawTextClipped(T(L"空", L"Empty"), listArea, fmtSmallCenter_, pal.faint);
            } else {
                for (size_t k = 0; k < idxs.size(); ++k) {
                    int fi = idxs[k];
                    float ry = listArea.top + static_cast<float>(k) * rowH - scrollY;
                    if (ry + rowH < listArea.top || ry > listArea.bottom) continue;
                    const auto& f = files_[static_cast<size_t>(fi)];
                    std::string fPath = f.value("path", "");
                    bool sel = (fi == selectedFileIndex_ && diffModeStaged_ == isStaged);
                    D2D1_RECT_F rr = D2D1::RectF(listArea.left + 2, ry + 1, listArea.right - 4, ry + rowH - 1);
                    if (sel) FillRoundRect(rr, 4.0f, pal.accentSoft);
                    else if (PointInRect(rr, mouseX_, mouseY_)) FillRoundRect(rr, 4.0f, pal.panelHover);
                    bool conf = f.value("conflicted", false);
                    D2D1_COLOR_F xyCol = conf ? pal.danger : (isStaged ? pal.success : pal.warning);
                    DrawTextClipped(Utf8ToWide(f.value("xy", "M")),
                                    D2D1::RectF(rr.left + 4, rr.top, rr.left + 26, rr.bottom),
                                    fmtMono_, xyCol, false);
                    DrawTextClipped(Utf8ToWide(f.value("displayPath", fPath)),
                                    D2D1::RectF(rr.left + 26, rr.top, rr.right - 48, rr.bottom),
                                    fmtSmall_, pal.textStrong);
                    if (conf) {
                        DrawButton(D2D1::RectF(rr.right - 46, rr.top + 2, rr.right - 2, rr.bottom - 2),
                                   T(L"解冲突", L"Fix"), "open_conflict", fPath, -1, false, false, true);
                    } else {
                        DrawButton(D2D1::RectF(rr.right - 44, rr.top + 2, rr.right - 2, rr.bottom - 2),
                                   isStaged ? T(L"撤", L"-") : T(L"暂", L"+"),
                                   isStaged ? "unstage_file" : "stage_file", fPath);
                    }
                    hits_.push_back({D2D1::RectF(rr.left, rr.top, rr.right - 46, rr.bottom),
                                     isStaged ? "select_file_staged" : "select_file_unstaged", "", fi});
                }
            }
            activeTarget_->PopAxisAlignedClip();
        };

        paintFileList(unstagedListRect_, T(L"未暂存", L"Unstaged"), unstagedIndices, false, unstagedScrollY_, unstagedMaxScrollY_);
        paintFileList(stagedListRect_, T(L"已暂存", L"Staged"), stagedIndices, true, stagedScrollY_, stagedMaxScrollY_);

        // Resizable divider grip
        activeTarget_->FillRectangle(
            D2D1::RectF((changesDividerRect_.left + changesDividerRect_.right) * 0.5f - 24,
                        changesDividerRect_.top + 2,
                        (changesDividerRect_.left + changesDividerRect_.right) * 0.5f + 24,
                        changesDividerRect_.bottom - 2),
            Brush(pal.borderStrong));
    }

    // Paint History Graph Card
    FillRoundRect(historyPaneRect_, 8.0f, pal.panel);
    StrokeRoundRect(historyPaneRect_, 8.0f, pal.border);
    std::vector<const json*> visHistory = VisibleHistoryRows();
    DrawTextClipped(T(L"提交图谱 (", L"History (") + std::to_wstring(visHistory.size()) + L")",
                    D2D1::RectF(historyPaneRect_.left + 12, historyPaneRect_.top + 6,
                                historyPaneRect_.right - 140, historyPaneRect_.top + 30),
                    fmtUiBold_, pal.textStrong);
    DrawButton(D2D1::RectF(historyPaneRect_.right - 134, historyPaneRect_.top + 6,
                           historyPaneRect_.right - 74, historyPaneRect_.top + 28),
               T(L"全部", L"All"), "history_filter_all", "", -1, false, historyFilter_ == "all");
    DrawButton(D2D1::RectF(historyPaneRect_.right - 70, historyPaneRect_.top + 6,
                           historyPaneRect_.right - 8, historyPaneRect_.top + 28),
               T(L"当前分支", L"Branch"), "history_filter_cur", "", -1, false, historyFilter_ == "current");

    D2D1_RECT_F histListR = D2D1::RectF(historyPaneRect_.left + 6, historyPaneRect_.top + 32,
                                        historyPaneRect_.right - 6, historyPaneRect_.bottom - 8);
    float hRowH = 29.0f;
    historyMaxScrollY_ = std::max(0.0f, static_cast<float>(visHistory.size()) * hRowH - RectH(histListR));
    historyScrollY_ = std::clamp(historyScrollY_, 0.0f, historyMaxScrollY_);

    activeTarget_->PushAxisAlignedClip(histListR, D2D1_ANTIALIAS_MODE_PER_PRIMITIVE);
    const float laneStep = 13.0f;
    for (size_t i = 0; i < visHistory.size(); ++i) {
        float ry = histListR.top + static_cast<float>(i) * hRowH - historyScrollY_;
        if (ry + hRowH < histListR.top || ry > histListR.bottom) continue;
        const json& row = *visHistory[i];
        std::string hash = row.value("hash", "");
        bool sel = (!selectedCommitHash_.empty() && hash == selectedCommitHash_);
        D2D1_RECT_F rr = D2D1::RectF(histListR.left + 2, ry + 1, histListR.right - 6, ry + hRowH - 1);
        if (sel) FillRoundRect(rr, 5.0f, pal.accentSoft);
        else if (PointInRect(rr, mouseX_, mouseY_)) FillRoundRect(rr, 5.0f, pal.panelHover);

        int lane = row.value("lane", 0);
        int colIdx = row.value("color", 0);
        float gx = histListR.left + 14.0f + static_cast<float>(std::min(lane, 6)) * laneStep;
        float gy = ry + hRowH * 0.5f;
        if (row.contains("through") && row["through"].is_array()) {
            for (const auto& t : row["through"]) {
                float tx = histListR.left + 14.0f + static_cast<float>(std::min(t.value("lane", 0), 6)) * laneStep;
                activeTarget_->DrawLine(D2D1::Point2F(tx, ry), D2D1::Point2F(tx, ry + hRowH),
                                        Brush(LaneColor(t.value("color", 0), pal.isDark)), 1.6f);
            }
        }
        D2D1_COLOR_F nodeCol = LaneColor(colIdx, pal.isDark);
        if (row.value("nodeFromTop", false)) {
            activeTarget_->DrawLine(D2D1::Point2F(gx, ry), D2D1::Point2F(gx, gy), Brush(nodeCol), 1.8f);
        }
        if (row.value("nodeToBottom", false)) {
            activeTarget_->DrawLine(D2D1::Point2F(gx, gy), D2D1::Point2F(gx, ry + hRowH), Brush(nodeCol), 1.8f);
        }
        activeTarget_->FillEllipse(D2D1::Ellipse(D2D1::Point2F(gx, gy), 3.6f, 3.6f), Brush(nodeCol));

        int maxL = std::min(5, row.value("maxLane", 1));
        float textX = histListR.left + 28.0f + static_cast<float>(maxL) * laneStep;
        std::string deco = Trim(row.value("decorations", ""));
        if (!deco.empty()) {
            float dw = std::min(92.0f, static_cast<float>(deco.size()) * 6.5f + 12.0f);
            DrawBadge(D2D1::RectF(textX, ry + 5, textX + dw, ry + hRowH - 5),
                      Utf8ToWide(deco), pal.accentSoft, pal.accentBorder, pal.accent);
            textX += dw + 6.0f;
        }
        DrawTextClipped(Utf8ToWide(row.value("subject", "")),
                        D2D1::RectF(textX, ry + 2, histListR.right - 134, ry + hRowH - 2),
                        sel ? fmtUiBold_ : fmtUi_, pal.textStrong);
        DrawTextClipped(Utf8ToWide(hash.substr(0, 7) + " · " + row.value("date", "")),
                        D2D1::RectF(histListR.right - 130, ry + 2, histListR.right - 8, ry + hRowH - 2),
                        fmtSmall_, pal.faint);
        hits_.push_back({rr, "select_commit", hash, -1});
    }
    activeTarget_->PopAxisAlignedClip();
    DrawScrollbarV(histListR, historyScrollY_, historyMaxScrollY_, static_cast<float>(visHistory.size()) * hRowH);

    // C. Expandable Right SideInspectorPanel
    if (inspectorOpen_) {
        inspectorRect_ = D2D1::RectF(midRight + 8.0f, bodyTop, bounds.right - pad, bodyBottom);
        PaintSideInspector(pal, inspectorRect_);
    } else {
        inspectorRect_ = {};
        diffPaneRect_ = {};
        treePaneRect_ = {};
    }
}

void NativeApp::PaintSideInspector(const ColorPalette& pal, const D2D1_RECT_F& bounds) {
    FillRoundRect(bounds, 8.0f, pal.panel);
    StrokeRoundRect(bounds, 8.0f, pal.border);

    float tabH = 38.0f;
    float x = bounds.left + 8.0f;
    DrawButton(D2D1::RectF(x, bounds.top + 6, x + 78, bounds.top + 32),
               T(L"更改 Diff", L"Diff"), "inspector_tab_diff", "", -1, false, inspectorTab_ == InspectorTab::Diff);
    x += 82.0f;
    DrawButton(D2D1::RectF(x, bounds.top + 6, x + 78, bounds.top + 32),
               T(L"提交详情", L"Commit"), "inspector_tab_commit", "", -1, false, inspectorTab_ == InspectorTab::Commit);
    x += 82.0f;
    DrawButton(D2D1::RectF(x, bounds.top + 6, x + 70, bounds.top + 32),
               T(L"文件树", L"Tree"), "inspector_tab_tree", "", -1, false, inspectorTab_ == InspectorTab::Tree);

    if (!diffFullscreen_) {
        DrawButton(D2D1::RectF(bounds.right - 34, bounds.top + 6, bounds.right - 8, bounds.top + 32),
                   L"×", "toggle_inspector");
    }
    activeTarget_->DrawLine(D2D1::Point2F(bounds.left, bounds.top + tabH),
                            D2D1::Point2F(bounds.right, bounds.top + tabH), Brush(pal.border), 1.0f);

    D2D1_RECT_F bodyR = D2D1::RectF(bounds.left, bounds.top + tabH, bounds.right, bounds.bottom);
    if (inspectorTab_ == InspectorTab::Diff) {
        diffPaneRect_ = bodyR;
        treePaneRect_ = {};
        PaintDiffContent(pal, bodyR, diffModel_, true);
    } else if (inspectorTab_ == InspectorTab::Commit) {
        treePaneRect_ = {};
        if (selectedCommitHash_.empty() || !commitDetails_.is_object() || commitDetails_.empty()) {
            diffPaneRect_ = {};
            DrawTextClipped(T(L"在左侧提交图谱中点击任意提交即可查看详情与文件变更",
                              L"Click any commit in the History graph to inspect details"),
                            bodyR, fmtSmallCenter_, pal.faint);
            return;
        }
        float metaH = 112.0f;
        D2D1_RECT_F metaR = D2D1::RectF(bodyR.left + 8, bodyR.top + 8, bodyR.right - 8, bodyR.top + metaH);
        FillRoundRect(metaR, 6.0f, pal.panelSoft);
        DrawTextClipped(Utf8ToWide(commitDetails_.value("subject", "")),
                        D2D1::RectF(metaR.left + 10, metaR.top + 6, metaR.right - 170, metaR.top + 28),
                        fmtUiBold_, pal.textStrong);
        DrawTextClipped(Utf8ToWide(commitDetails_.value("author", "") + " · " +
                                   commitDetails_.value("date", "") + " · " +
                                   selectedCommitHash_.substr(0, 7)),
                        D2D1::RectF(metaR.left + 10, metaR.top + 28, metaR.right - 10, metaR.top + 48),
                        fmtSmall_, pal.muted);
        DrawButton(D2D1::RectF(metaR.right - 166, metaR.top + 6, metaR.right - 90, metaR.top + 28),
                   T(L"建分支", L"Branch"), "open_create_branch_commit", selectedCommitHash_);
        DrawButton(D2D1::RectF(metaR.right - 84, metaR.top + 6, metaR.right - 8, metaR.top + 28),
                   L"Cherry-pick", "cherry_pick_commit", selectedCommitHash_);

        // Changed files strip inside commit
        float fx = metaR.left + 8.0f;
        float fy = metaR.top + 54.0f;
        if (commitDetails_.contains("files") && commitDetails_["files"].is_array()) {
            for (const auto& cf : commitDetails_["files"]) {
                std::string fp = cf.value("path", "");
                std::string fn = PathToUtf8(PathFromUtf8(fp).filename());
                float bw = std::clamp(static_cast<float>(fn.size()) * 7.2f + 22.0f, 70.0f, 150.0f);
                if (fx + bw > metaR.right - 8) break;
                DrawButton(D2D1::RectF(fx, fy, fx + bw, fy + 24),
                           Utf8ToWide(cf.value("status", "M") + " " + fn),
                           "select_commit_file", fp, -1, false, fp == commitSelectedFile_);
                fx += bw + 4.0f;
            }
        }
        diffPaneRect_ = D2D1::RectF(bodyR.left, bodyR.top + metaH + 4, bodyR.right, bodyR.bottom);
        PaintDiffContent(pal, diffPaneRect_, commitFileDiff_, false);
    } else {
        // Tree tab
        diffPaneRect_ = {};
        float splitX = bodyR.left + std::min(220.0f, RectW(bodyR) * 0.40f);
        treePaneRect_ = D2D1::RectF(bodyR.left + 6, bodyR.top + 6, splitX, bodyR.bottom - 6);
        D2D1_RECT_F previewR = D2D1::RectF(splitX + 6, bodyR.top + 6, bodyR.right - 6, bodyR.bottom - 6);

        FillRoundRect(treePaneRect_, 6.0f, pal.panelSoft);
        float rowH = 24.0f;
        treeMaxScrollY_ = std::max(0.0f, static_cast<float>(treeAllEntries_.size()) * rowH - RectH(treePaneRect_));
        treeScrollY_ = std::clamp(treeScrollY_, 0.0f, treeMaxScrollY_);
        activeTarget_->PushAxisAlignedClip(treePaneRect_, D2D1_ANTIALIAS_MODE_PER_PRIMITIVE);
        for (size_t i = 0; i < treeAllEntries_.size(); ++i) {
            float ry = treePaneRect_.top + static_cast<float>(i) * rowH - treeScrollY_;
            if (ry + rowH < treePaneRect_.top || ry > treePaneRect_.bottom) continue;
            const auto& e = treeAllEntries_[i];
            bool sel = (e.path == selectedTreeFile_);
            D2D1_RECT_F rr = D2D1::RectF(treePaneRect_.left + 2, ry, treePaneRect_.right - 2, ry + rowH);
            if (sel) FillRoundRect(rr, 4.0f, pal.accentSoft);
            else if (PointInRect(rr, mouseX_, mouseY_)) FillRoundRect(rr, 4.0f, pal.panelHover);
            float indent = static_cast<float>(std::min(e.depth, 4)) * 10.0f;
            std::wstring lbl = (e.isDir ? L"📁 " : L"📄 ") + Utf8ToWide(e.name);
            DrawTextClipped(lbl, D2D1::RectF(rr.left + 6 + indent, rr.top, rr.right - 6, rr.bottom),
                            fmtSmall_, sel ? pal.accent : pal.textStrong);
            if (!e.isDir) {
                hits_.push_back({rr, "select_tree_file", e.path, -1});
            }
        }
        activeTarget_->PopAxisAlignedClip();

        FillRoundRect(previewR, 6.0f, pal.inputBg);
        StrokeRoundRect(previewR, 6.0f, pal.border);
        if (selectedTreeFile_.empty()) {
            DrawTextClipped(T(L"点击左侧文件预览 HEAD 内容", L"Select a file to preview"),
                            previewR, fmtSmallCenter_, pal.faint);
        } else {
            activeTarget_->PushAxisAlignedClip(ShrinkRect(previewR, 8, 8), D2D1_ANTIALIAS_MODE_PER_PRIMITIVE);
            auto lines = SplitStringLines(treeFileContent_);
            float y = previewR.top + 8.0f;
            for (size_t ln = 0; ln < lines.size() && y < previewR.bottom; ++ln) {
                DrawTextClipped(std::to_wstring(ln + 1),
                                D2D1::RectF(previewR.left + 6, y, previewR.left + 38, y + 18),
                                fmtMonoRight_, pal.faint, false);
                DrawTextClipped(Utf8ToWide(lines[ln]),
                                D2D1::RectF(previewR.left + 44, y, previewR.right - 8, y + 18),
                                fmtMono_, pal.text);
                y += 18.0f;
            }
            activeTarget_->PopAxisAlignedClip();
        }
    }
}

void NativeApp::PaintDiffContent(const ColorPalette& pal, const D2D1_RECT_F& bounds,
                                 const DiffModel& model, bool allowHunkActions) {
    float hdrH = 38.0f;
    std::wstring fileTitle = model.file.empty() ? T(L"未选中文件", L"No file selected") : Utf8ToWide(model.file);
    DrawTextClipped(fileTitle, D2D1::RectF(bounds.left + 10, bounds.top + 4, bounds.left + 210, bounds.top + 34),
                    fmtUiBold_, pal.textStrong);

    float rx = bounds.right - 8.0f;
    auto pushBtn = [&](float bw, const std::wstring& lbl, const std::string& act, bool active = false) {
        rx -= bw;
        DrawButton(D2D1::RectF(rx, bounds.top + 6, rx + bw, bounds.top + 32), lbl, act, "", -1, false, active);
        rx -= 4.0f;
    };
    pushBtn(72.0f, diffFullscreen_ ? T(L"退出全屏", L"Exit") : T(L"全屏观看", L"Full"),
            "diff_toggle_fullscreen", diffFullscreen_);
    if (diffSplit_) {
        pushBtn(70.0f, T(L"同步横滚", L"Sync X"), "diff_toggle_sync", diffSyncScroll_);
    }
    pushBtn(46.0f, T(L"上下", L"Uni"), "diff_layout_unified", !diffSplit_);
    pushBtn(46.0f, T(L"并排", L"Split"), "diff_layout_split", diffSplit_);
    if (allowHunkActions) {
        pushBtn(52.0f, T(L"已暂存", L"Stg"), "diff_mode_staged", diffModeStaged_);
        pushBtn(52.0f, T(L"未暂存", L"Unstg"), "diff_mode_unstaged", !diffModeStaged_);
    }

    activeTarget_->DrawLine(D2D1::Point2F(bounds.left, bounds.top + hdrH),
                            D2D1::Point2F(bounds.right, bounds.top + hdrH), Brush(pal.border), 1.0f);

    float scrollBarStripH = diffSplit_ ? 14.0f : 0.0f;
    D2D1_RECT_F bodyR = D2D1::RectF(bounds.left + 1, bounds.top + hdrH + 1,
                                    bounds.right - 1, bounds.bottom - scrollBarStripH - 1);

    if (model.file.empty() || model.sections.empty()) {
        DrawTextClipped(model.binary ? T(L"二进制文件不支持文本 Diff 预览", L"Binary file")
                                     : T(L"请选择文件查看 Diff", L"Select a modified file to inspect diff"),
                        bodyR, fmtSmallCenter_, pal.faint);
        return;
    }

    float totalH = diffSplit_ ? model.totalSplitH : model.totalUnifiedH;
    diffMaxScrollY_ = std::max(0.0f, totalH - RectH(bodyR));
    diffScrollY_ = std::clamp(diffScrollY_, 0.0f, diffMaxScrollY_);

    float colW = RectW(bodyR) * 0.5f;
    float codeAreaW = std::max(40.0f, colW - kDiffGutterW);
    float charW = 7.0f;
    diffMaxScrollXLeft_ = std::max(0.0f, model.maxCharsLeft * charW + 24.0f - codeAreaW);
    diffMaxScrollXRight_ = std::max(0.0f, model.maxCharsRight * charW + 24.0f - codeAreaW);
    diffScrollXLeft_ = std::clamp(diffScrollXLeft_, 0.0f, diffMaxScrollXLeft_);
    diffScrollXRight_ = std::clamp(diffScrollXRight_, 0.0f, diffMaxScrollXRight_);

    activeTarget_->PushAxisAlignedClip(bodyR, D2D1_ANTIALIAS_MODE_PER_PRIMITIVE);
    float y = bodyR.top - diffScrollY_;

    for (size_t sIdx = 0; sIdx < model.sections.size(); ++sIdx) {
        const auto& sec = model.sections[sIdx];
        for (const auto& hdr : sec.headers) {
            if (y + 20.0f >= bodyR.top && y <= bodyR.bottom) {
                activeTarget_->FillRectangle(D2D1::RectF(bodyR.left, y, bodyR.right, y + 20.0f),
                                             Brush(pal.panelSoft));
                DrawTextClipped(Utf8ToWide(hdr), D2D1::RectF(bodyR.left + 10, y, bodyR.right - 10, y + 20.0f),
                                fmtMono_, pal.faint);
            }
            y += 20.0f;
        }

        for (size_t hIdx = 0; hIdx < sec.hunks.size(); ++hIdx) {
            const auto& h = sec.hunks[hIdx];
            if (y + 28.0f >= bodyR.top && y <= bodyR.bottom) {
                D2D1_RECT_F hBar = D2D1::RectF(bodyR.left, y, bodyR.right, y + 28.0f);
                activeTarget_->FillRectangle(hBar, Brush(pal.diffHunkBg));
                DrawTextClipped(Utf8ToWide(h.header),
                                D2D1::RectF(hBar.left + 10, hBar.top, hBar.right - (allowHunkActions ? 252.0f : 12.0f), hBar.bottom),
                                fmtMono_, pal.accent);
                if (allowHunkActions) {
                    int encodedIdx = static_cast<int>((sIdx << 16) | hIdx);
                    DrawButton(D2D1::RectF(hBar.right - 246, hBar.top + 3, hBar.right - 148, hBar.bottom - 3),
                               T(L"提至Worktree", L"Split WT"), "split_hunk_to_wt", "", encodedIdx);
                    DrawButton(D2D1::RectF(hBar.right - 142, hBar.top + 3, hBar.right - 74, hBar.bottom - 3),
                               diffModeStaged_ ? T(L"取消暂存", L"Unstage") : T(L"暂存此段", L"Stage"),
                               diffModeStaged_ ? "unstage_hunk" : "stage_hunk", "", encodedIdx);
                    if (!diffModeStaged_) {
                        DrawButton(D2D1::RectF(hBar.right - 68, hBar.top + 3, hBar.right - 6, hBar.bottom - 3),
                                   T(L"撤销此块", L"Discard"), "discard_hunk", "", encodedIdx, false, false, true);
                    }
                }
            }
            y += 28.0f;

            if (diffSplit_) {
                float midX = bodyR.left + colW;
                D2D1_RECT_F leftCodeClip = D2D1::RectF(bodyR.left + kDiffGutterW, bodyR.top, midX, bodyR.bottom);
                D2D1_RECT_F rightCodeClip = D2D1::RectF(midX + kDiffGutterW, bodyR.top, bodyR.right, bodyR.bottom);

                for (const auto& r : h.split) {
                    if (y + kDiffRowH >= bodyR.top && y <= bodyR.bottom) {
                        if (r.left.kind == '-') {
                            activeTarget_->FillRectangle(D2D1::RectF(bodyR.left, y, midX, y + kDiffRowH), Brush(pal.diffDelBg));
                        }
                        DrawTextClipped(Utf8ToWide(r.left.num),
                                        D2D1::RectF(bodyR.left + 2, y, bodyR.left + kDiffGutterW - 4, y + kDiffRowH),
                                        fmtMonoRight_, r.left.kind == '-' ? pal.danger : pal.faint, false);
                        if (r.right.kind == '+') {
                            activeTarget_->FillRectangle(D2D1::RectF(midX, y, bodyR.right, y + kDiffRowH), Brush(pal.diffAddBg));
                        }
                        DrawTextClipped(Utf8ToWide(r.right.num),
                                        D2D1::RectF(midX + 2, y, midX + kDiffGutterW - 4, y + kDiffRowH),
                                        fmtMonoRight_, r.right.kind == '+' ? pal.success : pal.faint, false);

                        activeTarget_->PushAxisAlignedClip(leftCodeClip, D2D1_ANTIALIAS_MODE_PER_PRIMITIVE);
                        DrawTextClipped(Utf8ToWide(r.isMeta ? r.metaText : r.left.text),
                                        D2D1::RectF(leftCodeClip.left + 8 - diffScrollXLeft_, y,
                                                    leftCodeClip.left + 8 - diffScrollXLeft_ + 4000.0f, y + kDiffRowH),
                                        fmtMono_, r.left.kind == '-' ? pal.danger : pal.text, false);
                        activeTarget_->PopAxisAlignedClip();

                        activeTarget_->PushAxisAlignedClip(rightCodeClip, D2D1_ANTIALIAS_MODE_PER_PRIMITIVE);
                        DrawTextClipped(Utf8ToWide(r.isMeta ? " " : r.right.text),
                                        D2D1::RectF(rightCodeClip.left + 8 - diffScrollXRight_, y,
                                                    rightCodeClip.left + 8 - diffScrollXRight_ + 4000.0f, y + kDiffRowH),
                                        fmtMono_, r.right.kind == '+' ? pal.success : pal.text, false);
                        activeTarget_->PopAxisAlignedClip();

                        activeTarget_->DrawLine(D2D1::Point2F(midX, y), D2D1::Point2F(midX, y + kDiffRowH),
                                                Brush(pal.border), 1.0f);
                    }
                    y += kDiffRowH;
                }
            } else {
                for (const auto& u : h.unified) {
                    if (y + kDiffRowH >= bodyR.top && y <= bodyR.bottom) {
                        D2D1_RECT_F rowR = D2D1::RectF(bodyR.left, y, bodyR.right, y + kDiffRowH);
                        if (u.kind == '+') activeTarget_->FillRectangle(rowR, Brush(pal.diffAddBg));
                        else if (u.kind == '-') activeTarget_->FillRectangle(rowR, Brush(pal.diffDelBg));

                        DrawTextClipped(Utf8ToWide(u.oldNum), D2D1::RectF(rowR.left + 2, y, rowR.left + 36, y + kDiffRowH),
                                        fmtMonoRight_, pal.faint, false);
                        DrawTextClipped(Utf8ToWide(u.newNum), D2D1::RectF(rowR.left + 38, y, rowR.left + 72, y + kDiffRowH),
                                        fmtMonoRight_, pal.faint, false);
                        D2D1_COLOR_F col = (u.kind == '+') ? pal.success : (u.kind == '-' ? pal.danger : pal.text);
                        DrawTextClipped(Utf8ToWide(u.text), D2D1::RectF(rowR.left + 82, y, rowR.right - 8, y + kDiffRowH),
                                        fmtMono_, col, true);
                    }
                    y += kDiffRowH;
                }
            }
        }
    }
    activeTarget_->PopAxisAlignedClip();

    if (diffSplit_) {
        float midX = bodyR.left + colW;
        diffLeftTrackRect_ = D2D1::RectF(bodyR.left + kDiffGutterW, bodyR.bottom + 2, midX - 4, bounds.bottom - 2);
        diffRightTrackRect_ = D2D1::RectF(midX + kDiffGutterW, bodyR.bottom + 2, bodyR.right - 4, bounds.bottom - 2);
        auto paintTrack = [&](const D2D1_RECT_F& tr, float cur, float maxS, D2D1_RECT_F& outThumb) {
            FillRoundRect(tr, 4.0f, pal.panelSoft);
            if (maxS <= 1.0f) {
                outThumb = {};
                return;
            }
            float ratioVisible = codeAreaW / (codeAreaW + maxS);
            float thumbW = std::max(28.0f, RectW(tr) * ratioVisible);
            float thumbX = tr.left + (RectW(tr) - thumbW) * (cur / maxS);
            outThumb = D2D1::RectF(thumbX, tr.top + 1, thumbX + thumbW, tr.bottom - 1);
            FillRoundRect(outThumb, 4.0f, diffSyncScroll_ ? pal.accent : pal.borderStrong);
        };
        paintTrack(diffLeftTrackRect_, diffScrollXLeft_, diffMaxScrollXLeft_, diffLeftThumbRect_);
        paintTrack(diffRightTrackRect_, diffScrollXRight_, diffMaxScrollXRight_, diffRightThumbRect_);
    } else {
        diffLeftTrackRect_ = {};
        diffRightTrackRect_ = {};
        diffLeftThumbRect_ = {};
        diffRightThumbRect_ = {};
    }
}

void NativeApp::PaintConflictDialog(const ColorPalette& pal) {
    D2D1_RECT_F screen = D2D1::RectF(0, 0, widthDip_, heightDip_);
    activeTarget_->FillRectangle(screen, Brush(Hex(0x000000, pal.isDark ? 0.62f : 0.42f)));
    hits_.push_back({screen, "close_modal", "", -1});

    D2D1_RECT_F box = D2D1::RectF(40, 36, widthDip_ - 40, heightDip_ - 36);
    FillRoundRect(box, 10.0f, pal.panelSolid);
    StrokeRoundRect(box, 10.0f, pal.borderStrong, 1.3f);
    hits_.push_back({box, "noop", "", -1});

    int unresolved = 0;
    for (const auto& seg : conflictSegments_) {
        if (seg.isConflict && seg.choice == ConflictChoice::Unresolved) ++unresolved;
    }

    DrawTextClipped(T(L"⚠ 冲突对比与解决：", L"⚠ Conflict Compare: ") + Utf8ToWide(conflictFile_),
                    D2D1::RectF(box.left + 16, box.top + 10, box.right - 360, box.top + 38),
                    fmtTitle_, pal.textStrong);
    if (!conflictUndoStack_.empty()) {
        DrawButton(D2D1::RectF(box.right - 340, box.top + 10, box.right - 226, box.top + 36),
                   T(L"↶ 撤回上次解决", L"↶ Undo Save"), "undo_conflict");
    }
    DrawButton(D2D1::RectF(box.right - 220, box.top + 10, box.right - 52, box.top + 36),
               unresolved == 0 ? T(L"保存并标为已解决", L"Save & Mark Resolved")
                               : (T(L"尚余 ", L"Remaining ") + std::to_wstring(unresolved) + T(L" 处未决", L"")),
               "save_conflict", "", -1, true, false, false, unresolved > 0);
    DrawButton(D2D1::RectF(box.right - 44, box.top + 10, box.right - 16, box.top + 36),
               L"×", "close_modal");
    activeTarget_->DrawLine(D2D1::Point2F(box.left, box.top + 46), D2D1::Point2F(box.right, box.top + 46),
                            Brush(pal.border), 1.0f);

    D2D1_RECT_F bodyR = D2D1::RectF(box.left + 10, box.top + 52, box.right - 10, box.bottom - 10);
    float totalH = 0.0f;
    for (const auto& seg : conflictSegments_) {
        if (!seg.isConflict) totalH += static_cast<float>(std::min<size_t>(seg.contextLines.size(), 8)) * 18.0f + 8.0f;
        else totalH += 36.0f + static_cast<float>(std::max(seg.ours.size(), seg.theirs.size())) * 18.0f + 12.0f;
    }
    conflictMaxScrollY_ = std::max(0.0f, totalH - RectH(bodyR));
    conflictScrollY_ = std::clamp(conflictScrollY_, 0.0f, conflictMaxScrollY_);

    activeTarget_->PushAxisAlignedClip(bodyR, D2D1_ANTIALIAS_MODE_PER_PRIMITIVE);
    float y = bodyR.top - conflictScrollY_;
    float halfW = (RectW(bodyR) - 10.0f) * 0.5f;
    for (size_t si = 0; si < conflictSegments_.size(); ++si) {
        const auto& seg = conflictSegments_[si];
        if (!seg.isConflict) {
            size_t shown = std::min<size_t>(seg.contextLines.size(), 8);
            float h = static_cast<float>(shown) * 18.0f + 8.0f;
            if (y + h >= bodyR.top && y <= bodyR.bottom) {
                for (size_t li = 0; li < shown; ++li) {
                    DrawTextClipped(Utf8ToWide(seg.contextLines[li]),
                                    D2D1::RectF(bodyR.left + 12, y + 4 + static_cast<float>(li) * 18,
                                                bodyR.right - 12, y + 22 + static_cast<float>(li) * 18),
                                    fmtMono_, pal.faint);
                }
            }
            y += h;
        } else {
            size_t rows = std::max(seg.ours.size(), seg.theirs.size());
            float h = 36.0f + static_cast<float>(rows) * 18.0f + 12.0f;
            if (y + h >= bodyR.top && y <= bodyR.bottom) {
                D2D1_RECT_F card = D2D1::RectF(bodyR.left, y, bodyR.right, y + h - 6);
                FillRoundRect(card, 6.0f, pal.panel);
                StrokeRoundRect(card, 6.0f, seg.choice == ConflictChoice::Unresolved ? pal.danger : pal.success);

                DrawTextClipped(T(L"冲突 #", L"Conflict #") + std::to_wstring(seg.conflictIndex),
                                D2D1::RectF(card.left + 10, card.top + 4, card.left + 150, card.top + 28),
                                fmtUiBold_, pal.textStrong);
                float bx = card.left + 160;
                DrawButton(D2D1::RectF(bx, card.top + 4, bx + 84, card.top + 28), T(L"采用当前", L"Ours"),
                           "pick_conflict", "ours", static_cast<int>(si), false, seg.choice == ConflictChoice::Ours);
                bx += 90;
                DrawButton(D2D1::RectF(bx, card.top + 4, bx + 84, card.top + 28), T(L"采用传入", L"Theirs"),
                           "pick_conflict", "theirs", static_cast<int>(si), false, seg.choice == ConflictChoice::Theirs);
                bx += 90;
                DrawButton(D2D1::RectF(bx, card.top + 4, bx + 84, card.top + 28), T(L"保留两者", L"Both"),
                           "pick_conflict", "both", static_cast<int>(si), false, seg.choice == ConflictChoice::Both);

                float codeTop = card.top + 34;
                D2D1_RECT_F leftC = D2D1::RectF(card.left + 6, codeTop, card.left + 6 + halfW - 6, card.bottom - 4);
                D2D1_RECT_F rightC = D2D1::RectF(card.left + 10 + halfW, codeTop, card.right - 6, card.bottom - 4);
                FillRoundRect(leftC, 4.0f, pal.diffDelBg);
                FillRoundRect(rightC, 4.0f, pal.diffAddBg);
                for (size_t li = 0; li < seg.ours.size(); ++li) {
                    DrawTextClipped(Utf8ToWide(seg.ours[li]),
                                    D2D1::RectF(leftC.left + 8, codeTop + 2 + static_cast<float>(li) * 18,
                                                leftC.right - 8, codeTop + 20 + static_cast<float>(li) * 18),
                                    fmtMono_, pal.textStrong);
                }
                for (size_t li = 0; li < seg.theirs.size(); ++li) {
                    DrawTextClipped(Utf8ToWide(seg.theirs[li]),
                                    D2D1::RectF(rightC.left + 8, codeTop + 2 + static_cast<float>(li) * 18,
                                                rightC.right - 8, codeTop + 20 + static_cast<float>(li) * 18),
                                    fmtMono_, pal.textStrong);
                }
            }
            y += h;
        }
    }
    activeTarget_->PopAxisAlignedClip();
}

void NativeApp::PaintCommandPalette(const ColorPalette& pal) {
    D2D1_RECT_F screen = D2D1::RectF(0, 0, widthDip_, heightDip_);
    activeTarget_->FillRectangle(screen, Brush(Hex(0x000000, pal.isDark ? 0.56f : 0.36f)));
    hits_.push_back({screen, "close_modal", "", -1});

    float pw = 540.0f;
    float ph = 390.0f;
    D2D1_RECT_F box = D2D1::RectF((widthDip_ - pw) * 0.5f, 96.0f, (widthDip_ + pw) * 0.5f, 96.0f + ph);
    FillRoundRect(box, 10.0f, pal.panelSolid);
    StrokeRoundRect(box, 10.0f, pal.borderStrong, 1.2f);
    hits_.push_back({box, "noop", "", -1});

    DrawInputBox(D2D1::RectF(box.left + 12, box.top + 12, box.right - 12, box.top + 46),
                 paletteQuery_, T(L"搜索页面、命令或本地仓库… (Esc 关闭)", L"Search commands or repos…"),
                 "palette", activeFocus_ == "palette");

    struct CmdItem {
        std::wstring label;
        std::string action;
        std::string arg;
    };
    std::vector<CmdItem> allCmds = {
        {T(L"跳转到：工作区 & 提交图谱", L"Go to: Workspace"), "nav_workspace", ""},
        {T(L"跳转到：仓库总览管理", L"Go to: Repositories"), "nav_repos", ""},
        {T(L"跳转到：账号管理", L"Go to: Accounts"), "nav_accounts", ""},
        {T(L"跳转到：内置终端 (ConPTY)", L"Go to: Terminal"), "nav_terminal", ""},
        {T(L"跳转到：主题与壁纸外观", L"Go to: Appearance"), "nav_theme", ""},
        {T(L"跳转到：系统设置 / 凭据 / SSH", L"Go to: Settings"), "nav_settings", ""},
        {T(L"命令：切换侧边栏展开/收起 (Ctrl+B)", L"Toggle Sidebar (Ctrl+B)"), "toggle_sidebar", ""},
        {T(L"命令：展开/收起右侧检查器 (Ctrl+Shift+B)", L"Toggle Inspector (Ctrl+Shift+B)"), "toggle_inspector", ""},
        {T(L"命令：切换主题 (深色/浅色/护眼纸感)", L"Cycle Theme"), "cycle_theme", ""},
        {T(L"命令：全屏窗口 (F11)", L"Toggle Fullscreen (F11)"), "toggle_native_fullscreen", ""},
        {T(L"命令：扫描本地仓库", L"Scan Repositories"), "rescan", ""},
    };
    for (const auto& r : repos_) {
        allCmds.push_back({T(L"打开仓库：", L"Repo: ") + Utf8ToWide(r.value("name", "") + " · " + r.value("branch", "")),
                           "select_repo_path", r.value("path", "")});
    }

    std::string q = ToLower(Trim(WideToUtf8(paletteQuery_)));
    std::vector<CmdItem> matched;
    for (const auto& c : allCmds) {
        if (q.empty() || ToLower(WideToUtf8(c.label)).find(q) != std::string::npos) {
            matched.push_back(c);
        }
    }

    float y = box.top + 56.0f;
    for (size_t i = 0; i < matched.size() && y + 32 <= box.bottom - 10; ++i) {
        D2D1_RECT_F rr = D2D1::RectF(box.left + 10, y, box.right - 10, y + 30);
        bool sel = (static_cast<int>(i) == paletteActiveIdx_);
        if (sel) FillRoundRect(rr, 6.0f, pal.accentSoft);
        else if (PointInRect(rr, mouseX_, mouseY_)) FillRoundRect(rr, 6.0f, pal.panelHover);
        DrawTextClipped(matched[i].label, ShrinkRect(rr, 10, 0), sel ? fmtUiBold_ : fmtUi_,
                        sel ? pal.accent : pal.textStrong);
        hits_.push_back({rr, "palette_exec", matched[i].action + "\t" + matched[i].arg, -1});
        y += 32.0f;
    }
}

}  // namespace gs::native
