#include "native_app.hpp"

#include <algorithm>
#include <map>

namespace gs::native {

namespace {

std::pair<std::string, std::wstring> DriveKeyForPath(const std::string& p, bool en) {
    if (p.size() >= 2 && p[1] == ':' && std::isalpha(static_cast<unsigned char>(p[0]))) {
        char ch = static_cast<char>(std::toupper(static_cast<unsigned char>(p[0])));
        std::string key(1, ch);
        std::wstring lbl = en ? (std::wstring(1, static_cast<wchar_t>(ch)) + L": Drive")
                              : (std::wstring(1, static_cast<wchar_t>(ch)) + L" 盘");
        return {key, lbl};
    }
    return {"_OTHER", en ? L"Other" : L"其他目录"};
}

std::wstring MakeInitials(const std::string& raw) {
    std::string s = Trim(raw);
    if (s.empty()) return L"G";
    std::wstring w = Utf8ToWide(s);
    if (w.size() <= 2) return w;
    return w.substr(0, 2);
}

}  // namespace

void NativeApp::PaintTitleBar(const ColorPalette& pal, float w) {
    const float h = 40.0f;
    D2D1_RECT_F bar = D2D1::RectF(0, 0, w, h);
    activeTarget_->FillRectangle(bar, Brush(pal.bgElevated));
    activeTarget_->DrawLine(D2D1::Point2F(0, h), D2D1::Point2F(w, h), Brush(pal.border), 1.0f);

    DrawButton(D2D1::RectF(10, 6, 38, 34), sidebarCollapsed_ ? L"☰" : L"◧",
               "toggle_sidebar", "", -1, false, !sidebarCollapsed_);
    DrawTextClipped(T(L"Git管理器", L"Git Manager"), D2D1::RectF(46, 6, 126, 34),
                    fmtUiBold_, pal.textStrong, false);

    D2D1_RECT_F badge = D2D1::RectF(130, 11, 218, 29);
    DrawBadge(badge, L"NATIVE C++", pal.accentSoft, pal.accentBorder, pal.accent);

    float rx = w - 12.0f;
    auto pushBtn = [&](float bw, const std::wstring& lbl, const std::string& act,
                       bool active = false, bool danger = false) {
        rx -= bw;
        DrawButton(D2D1::RectF(rx, 6, rx + bw, 34), lbl, act, "", -1, false, active, danger);
        rx -= 6.0f;
    };
    pushBtn(34.0f, L"⏻", "quit_app", false, true);
    pushBtn(34.0f, nativeFullscreen_ ? L"🗗" : L"⛶", "toggle_native_fullscreen", nativeFullscreen_);
    pushBtn(64.0f, busy_ ? L"扫描中" : L"↻ 扫描", "rescan");
    pushBtn(136.0f, T(L"⌕ 快速跳转 Ctrl+K", L"⌕ Jump Ctrl+K"), "open_palette");
}

void NativeApp::PaintSidebar(const ColorPalette& pal, const D2D1_RECT_F& bounds) {
    activeTarget_->FillRectangle(bounds, Brush(pal.bgElevated));
    activeTarget_->DrawLine(D2D1::Point2F(bounds.right, bounds.top),
                            D2D1::Point2F(bounds.right, bounds.bottom), Brush(pal.border), 1.0f);

    const Account* defAcc = config_.DefaultAccount();

    if (sidebarCollapsed_) {
        struct NavItem {
            PageId page;
            std::wstring icon;
            std::string action;
        };
        std::vector<NavItem> items = {
            {PageId::Workspace, L"⑂", "nav_workspace"},
            {PageId::Repos, L"⊞", "nav_repos"},
            {PageId::Terminal, L">_", "nav_terminal"},
            {PageId::Theme, L"◐", "nav_theme"},
        };
        float y = bounds.top + 10.0f;
        for (const auto& item : items) {
            bool act = activePage_ == item.page;
            D2D1_RECT_F r = D2D1::RectF(bounds.left + 8, y, bounds.right - 8, y + 36);
            DrawButton(r, item.icon, item.action, "", -1, false, act);
            if (act) {
                activeTarget_->FillRectangle(D2D1::RectF(bounds.left, y + 6, bounds.left + 3, y + 30),
                                             Brush(pal.accent));
            }
            y += 42.0f;
        }

        // Bottom collapsed footer
        float fy = bounds.bottom - 122.0f;
        activeTarget_->DrawLine(D2D1::Point2F(bounds.left + 6, fy),
                                D2D1::Point2F(bounds.right - 6, fy), Brush(pal.border), 1.0f);
        fy += 8.0f;
        footerMenuBtnRect_ = D2D1::RectF(bounds.left + 8, fy, bounds.right - 8, fy + 36);
        std::wstring ini = defAcc ? MakeInitials(defAcc->githubUser.empty() ? defAcc->name : defAcc->githubUser) : L"G";
        DrawButton(footerMenuBtnRect_, ini, "toggle_footer_menu", "", -1, false,
                   footerMenuOpen_ || activePage_ == PageId::Accounts || activePage_ == PageId::Settings);
        fy += 42.0f;
        ThemeKind tk = CurrentThemeKind();
        std::wstring tIcon = (tk == ThemeKind::Dark) ? L"☾" : (tk == ThemeKind::Light ? L"☀" : L"❦");
        DrawButton(D2D1::RectF(bounds.left + 8, fy, bounds.right - 8, fy + 30), tIcon, "cycle_theme");
        fy += 35.0f;
        DrawButton(D2D1::RectF(bounds.left + 8, fy, bounds.right - 8, fy + 26),
                   IsEn() ? L"EN" : L"中", "toggle_language");
        return;
    }

    // Expanded Sidebar (246px)
    float x0 = bounds.left + 10.0f;
    float x1 = bounds.right - 10.0f;
    float y = bounds.top + 10.0f;

    DrawTextClipped(T(L"本地仓库 ", L"Repos ") + std::to_wstring(repos_.size()),
                    D2D1::RectF(x0, y, x1 - 114, y + 26), fmtUiBold_, pal.textStrong);
    DrawButton(D2D1::RectF(x1 - 110, y, x1 - 84, y + 26), L"⌕", "toggle_sidebar_search", "", -1,
               false, sidebarSearchOpen_ || !sidebarQuery_.empty());
    DrawButton(D2D1::RectF(x1 - 81, y, x1 - 55, y + 26), L"⊞", "nav_repos", "", -1,
               false, activePage_ == PageId::Repos);
    DrawButton(D2D1::RectF(x1 - 52, y, x1 - 26, y + 26), L">_", "nav_terminal", "", -1,
               false, activePage_ == PageId::Terminal);
    DrawButton(D2D1::RectF(x1 - 23, y, x1, y + 26), L"+", "add_repo_folder");
    y += 32.0f;

    if (sidebarSearchOpen_ || !sidebarQuery_.empty()) {
        DrawInputBox(D2D1::RectF(x0, y, x1 - 26, y + 28), sidebarQuery_,
                     T(L"过滤仓库名称/分支…", L"Filter repos…"),
                     "sidebar_search", activeFocus_ == "sidebar_search");
        DrawButton(D2D1::RectF(x1 - 24, y, x1, y + 28), L"×", "clear_sidebar_search");
        y += 34.0f;
    }

    // Group repos by drive
    struct DriveGroup {
        std::string key;
        std::wstring label;
        std::vector<const json*> items;
    };
    std::map<std::string, DriveGroup> groupMap;
    std::string q = ToLower(Trim(WideToUtf8(sidebarQuery_)));
    for (const auto& r : repos_) {
        std::string p = r.value("path", "");
        if (!q.empty()) {
            std::string hay = ToLower(r.value("name", "") + " " + r.value("branch", "") + " " + p);
            if (hay.find(q) == std::string::npos) continue;
        }
        auto [dKey, dLbl] = DriveKeyForPath(p, IsEn());
        auto& grp = groupMap[dKey];
        grp.key = dKey;
        grp.label = dLbl;
        grp.items.push_back(&r);
    }

    // Drive filter pills
    if (groupMap.size() > 1) {
        float px = x0;
        DrawButton(D2D1::RectF(px, y, px + 42, y + 22), T(L"全部", L"All"), "set_drive_filter", "all",
                   -1, false, sidebarDriveFilter_ == "all");
        px += 46.0f;
        for (const auto& [k, grp] : groupMap) {
            if (px + 44 > x1) break;
            DrawButton(D2D1::RectF(px, y, px + 44, y + 22), Utf8ToWide(k == "_OTHER" ? "…" : (k + ":")),
                       "set_drive_filter", k, -1, false, sidebarDriveFilter_ == k);
            px += 48.0f;
        }
        y += 28.0f;
    }

    float footerH = 104.0f;
    D2D1_RECT_F listR = D2D1::RectF(bounds.left + 6, y, bounds.right - 6, bounds.bottom - footerH - 4);

    // Measure list height
    float contentH = 0.0f;
    for (const auto& [k, grp] : groupMap) {
        if (sidebarDriveFilter_ != "all" && sidebarDriveFilter_ != k) continue;
        contentH += 26.0f;
        if (!collapsedDrives_[k]) {
            contentH += static_cast<float>(grp.items.size()) * 44.0f;
        }
        contentH += 4.0f;
    }
    if (repos_.empty()) contentH = 90.0f;

    sidebarMaxScrollY_ = std::max(0.0f, contentH - RectH(listR));
    sidebarScrollY_ = std::clamp(sidebarScrollY_, 0.0f, sidebarMaxScrollY_);

    activeTarget_->PushAxisAlignedClip(listR, D2D1_ANTIALIAS_MODE_PER_PRIMITIVE);
    float ry = listR.top - sidebarScrollY_;
    if (repos_.empty()) {
        DrawTextClipped(T(L"暂无本地仓库", L"No local repos"),
                        D2D1::RectF(listR.left + 8, ry + 12, listR.right - 8, ry + 34),
                        fmtSmallCenter_, pal.faint);
        DrawButton(D2D1::RectF(listR.left + 20, ry + 42, listR.right - 20, ry + 72),
                   T(L"+ 添加仓库目录", L"+ Add Repo Folder"), "add_repo_folder", "", -1, true);
    } else {
        std::string curPath = (selectedRepoIndex_ >= 0 && selectedRepoIndex_ < static_cast<int>(repos_.size()))
                                  ? repos_[static_cast<size_t>(selectedRepoIndex_)].value("path", "")
                                  : "";
        for (const auto& [k, grp] : groupMap) {
            if (sidebarDriveFilter_ != "all" && sidebarDriveFilter_ != k) continue;
            bool col = collapsedDrives_[k];
            if (ry + 26.0f >= listR.top && ry <= listR.bottom) {
                D2D1_RECT_F hdrR = D2D1::RectF(listR.left + 2, ry, listR.right - 4, ry + 24);
                DrawTextClipped((col ? L"▸ " : L"▾ ") + grp.label + L" (" + std::to_wstring(grp.items.size()) + L")",
                                ShrinkRect(hdrR, 4, 0), fmtSmall_, pal.muted);
                hits_.push_back({hdrR, "toggle_drive", k, -1});
            }
            ry += 26.0f;
            if (!col) {
                for (const json* rp : grp.items) {
                    if (ry + 44.0f >= listR.top && ry <= listR.bottom) {
                        std::string p = rp->value("path", "");
                        bool sel = (!curPath.empty() && NormalizeRepoKey(p) == NormalizeRepoKey(curPath));
                        D2D1_RECT_F rowR = D2D1::RectF(listR.left + 4, ry + 1, listR.right - 6, ry + 42);
                        bool hov = PointInRect(rowR, mouseX_, mouseY_);
                        if (sel) FillRoundRect(rowR, 6.0f, pal.accentSoft);
                        else if (hov) FillRoundRect(rowR, 6.0f, pal.panelHover);
                        if (sel) {
                            activeTarget_->FillRectangle(
                                D2D1::RectF(rowR.left, rowR.top + 6, rowR.left + 3, rowR.bottom - 6),
                                Brush(pal.accent));
                        }
                        std::wstring name = Utf8ToWide(rp->value("name", ""));
                        std::string br = rp->value("branch", "");
                        std::string ac = rp->value("accountName", "");
                        std::wstring sub = Utf8ToWide((br.empty() ? "HEAD" : br) +
                                                      (ac.empty() ? "" : (" · " + ac)));
                        DrawTextClipped(name, D2D1::RectF(rowR.left + 10, rowR.top + 3, rowR.right - 18, rowR.top + 21),
                                        sel ? fmtUiBold_ : fmtUi_, pal.textStrong);
                        DrawTextClipped(sub, D2D1::RectF(rowR.left + 10, rowR.top + 21, rowR.right - 8, rowR.top + 38),
                                        fmtSmall_, pal.faint);
                        if (rp->value("dirty", false)) {
                            activeTarget_->FillEllipse(
                                D2D1::Ellipse(D2D1::Point2F(rowR.right - 10, rowR.top + 12), 3.0f, 3.0f),
                                Brush(pal.warning));
                        }
                        hits_.push_back({rowR, "select_repo_path", p, -1});
                    }
                    ry += 44.0f;
                }
            }
            ry += 4.0f;
        }
    }
    activeTarget_->PopAxisAlignedClip();
    DrawScrollbarV(listR, sidebarScrollY_, sidebarMaxScrollY_, contentH);

    // Expanded Footer: Account/Settings trigger + Quick Nav pills + Theme/Lang
    float fy = bounds.bottom - footerH;
    activeTarget_->DrawLine(D2D1::Point2F(bounds.left, fy),
                            D2D1::Point2F(bounds.right, fy), Brush(pal.border), 1.0f);
    fy += 8.0f;
    footerMenuBtnRect_ = D2D1::RectF(x0, fy, x1, fy + 40);
    bool menuActive = footerMenuOpen_ || activePage_ == PageId::Accounts || activePage_ == PageId::Settings;
    FillRoundRect(footerMenuBtnRect_, 7.0f, menuActive ? pal.accentSoft : pal.panel);
    StrokeRoundRect(footerMenuBtnRect_, 7.0f, menuActive ? pal.accentBorder : pal.border, 1.0f);
    hits_.push_back({footerMenuBtnRect_, "toggle_footer_menu", "", -1});

    D2D1_RECT_F av = D2D1::RectF(footerMenuBtnRect_.left + 8, fy + 7, footerMenuBtnRect_.left + 34, fy + 33);
    FillRoundRect(av, 5.0f, pal.accentSoft);
    StrokeRoundRect(av, 5.0f, pal.accentBorder);
    std::wstring ini = defAcc ? MakeInitials(defAcc->githubUser.empty() ? defAcc->name : defAcc->githubUser) : L"G";
    DrawTextClipped(ini, av, fmtSmallCenter_, pal.accent, false);
    std::wstring accTitle = defAcc ? Utf8ToWide(defAcc->name) : T(L"未配置账号", L"No Account");
    DrawTextClipped(accTitle, D2D1::RectF(av.right + 8, fy + 4, footerMenuBtnRect_.right - 22, fy + 21),
                    fmtUiBold_, pal.textStrong);
    DrawTextClipped(T(L"账号与设置 ⌃", L"Accounts & Settings ⌃"),
                    D2D1::RectF(av.right + 8, fy + 20, footerMenuBtnRect_.right - 22, fy + 36),
                    fmtSmall_, pal.faint);

    fy += 46.0f;
    ThemeKind tk = CurrentThemeKind();
    std::wstring tLabel = (tk == ThemeKind::Dark) ? T(L"☾ 深色", L"☾ Dark")
                         : (tk == ThemeKind::Light ? T(L"☀ 浅色", L"☀ Light") : T(L"❦ 纸感", L"❦ Sepia"));
    float bw3 = (x1 - x0 - 8.0f) / 3.0f;
    DrawButton(D2D1::RectF(x0, fy, x0 + bw3, fy + 28), tLabel, "cycle_theme");
    DrawButton(D2D1::RectF(x0 + bw3 + 4, fy, x0 + bw3 * 2 + 4, fy + 28),
               T(L"◐ 外观", L"◐ Theme"), "nav_theme", "", -1, false, activePage_ == PageId::Theme);
    DrawButton(D2D1::RectF(x0 + bw3 * 2 + 8, fy, x1, fy + 28),
               IsEn() ? L"EN" : L"中文", "toggle_language");
}

void NativeApp::PaintSidebarFooterMenu(const ColorPalette& pal) {
    float w = 232.0f;
    float accRows = static_cast<float>(std::min<size_t>(config_.accounts.size(), 5));
    float h = 158.0f + accRows * 30.0f;
    float left = sidebarCollapsed_ ? (sidebarRect_.right + 8.0f) : footerMenuBtnRect_.left;
    float top = std::max(46.0f, footerMenuBtnRect_.top - h - 6.0f);
    D2D1_RECT_F pop = D2D1::RectF(left, top, left + w, top + h);
    FillRoundRect(pop, 8.0f, pal.panelSolid);
    StrokeRoundRect(pop, 8.0f, pal.borderStrong, 1.2f);
    hits_.push_back({pop, "noop", "", -1});

    float y = pop.top + 8.0f;
    DrawTextClipped(T(L"快速切换默认账号", L"Default Account"),
                    D2D1::RectF(pop.left + 10, y, pop.right - 10, y + 18), fmtSmall_, pal.faint);
    y += 20.0f;
    for (size_t i = 0; i < config_.accounts.size() && i < 5; ++i) {
        const auto& acc = config_.accounts[i];
        D2D1_RECT_F rr = D2D1::RectF(pop.left + 8, y, pop.right - 8, y + 27);
        if (acc.isDefault) FillRoundRect(rr, 5.0f, pal.accentSoft);
        else if (PointInRect(rr, mouseX_, mouseY_)) FillRoundRect(rr, 5.0f, pal.panelHover);
        DrawTextClipped((acc.isDefault ? L"✓ " : L"   ") + Utf8ToWide(acc.name),
                        ShrinkRect(rr, 6, 0), acc.isDefault ? fmtUiBold_ : fmtSmall_, pal.textStrong);
        hits_.push_back({rr, "set_default_account", acc.id, -1});
        y += 30.0f;
    }
    activeTarget_->DrawLine(D2D1::Point2F(pop.left + 8, y + 2), D2D1::Point2F(pop.right - 8, y + 2),
                            Brush(pal.border), 1.0f);
    y += 8.0f;
    auto navRow = [&](const std::wstring& lbl, const std::string& act, bool active) {
        D2D1_RECT_F rr = D2D1::RectF(pop.left + 8, y, pop.right - 8, y + 27);
        if (active) FillRoundRect(rr, 5.0f, pal.accentSoft);
        else if (PointInRect(rr, mouseX_, mouseY_)) FillRoundRect(rr, 5.0f, pal.panelHover);
        DrawTextClipped(lbl, ShrinkRect(rr, 8, 0), fmtSmall_, active ? pal.accent : pal.textStrong);
        hits_.push_back({rr, act, "", -1});
        y += 29.0f;
    };
    navRow(T(L"👤 账号管理页", L"👤 Accounts"), "nav_accounts", activePage_ == PageId::Accounts);
    navRow(T(L"🎨 主题与壁纸外观", L"🎨 Theme & Wallpaper"), "nav_theme", activePage_ == PageId::Theme);
    navRow(T(L"⚙ 系统设置 / 凭据 / SSH", L"⚙ Settings & SSH"), "nav_settings", activePage_ == PageId::Settings);
    navRow(T(L"🔧 环境检测向导", L"🔧 Environment Doctor"), "open_env_doctor", modalKind_ == ModalKind::EnvDoctor);
}

void NativeApp::PaintRepoBar(const ColorPalette& pal, const D2D1_RECT_F& bounds) {
    activeTarget_->FillRectangle(bounds, Brush(pal.bgElevated));
    activeTarget_->DrawLine(D2D1::Point2F(bounds.left, bounds.bottom),
                            D2D1::Point2F(bounds.right, bounds.bottom), Brush(pal.border), 1.0f);

    DrawTextClipped(T(L"工作区标签", L"REPOS"), D2D1::RectF(bounds.left + 12, bounds.top + 6, bounds.left + 86, bounds.bottom - 6),
                    fmtSmall_, pal.muted, false);
    float x = bounds.left + 88.0f;
    float maxRight = bounds.right - 102.0f;

    D2D1_RECT_F stripR = D2D1::RectF(x, bounds.top + 3, maxRight, bounds.bottom - 3);
    activeTarget_->PushAxisAlignedClip(stripR, D2D1_ANTIALIAS_MODE_PER_PRIMITIVE);
    float tx = stripR.left - repoBarScrollX_;
    std::string curPath = (selectedRepoIndex_ >= 0 && selectedRepoIndex_ < static_cast<int>(repos_.size()))
                              ? repos_[static_cast<size_t>(selectedRepoIndex_)].value("path", "")
                              : "";
    for (const auto& openPath : openRepoPaths_) {
        const json* rp = nullptr;
        for (const auto& r : repos_) {
            if (NormalizeRepoKey(r.value("path", "")) == NormalizeRepoKey(openPath)) {
                rp = &r;
                break;
            }
        }
        if (!rp) continue;
        std::string name = rp->value("name", "");
        std::string br = rp->value("branch", "");
        std::wstring lbl = Utf8ToWide(name + (br.empty() ? "" : (" · " + br)));
        float tw = std::clamp(static_cast<float>(lbl.size()) * 7.8f + 44.0f, 110.0f, 220.0f);
        if (tx + tw >= stripR.left && tx <= stripR.right) {
            D2D1_RECT_F tabR = D2D1::RectF(tx, stripR.top + 1, tx + tw, stripR.bottom - 1);
            bool sel = (!curPath.empty() && NormalizeRepoKey(curPath) == NormalizeRepoKey(openPath));
            FillRoundRect(tabR, 6.0f, sel ? pal.panel : pal.panelSoft);
            StrokeRoundRect(tabR, 6.0f, sel ? pal.accentBorder : pal.border);
            DrawTextClipped(lbl, D2D1::RectF(tabR.left + 8, tabR.top, tabR.right - 22, tabR.bottom),
                            sel ? fmtSmallCenter_ : fmtSmall_, sel ? pal.textStrong : pal.muted);
            hits_.push_back({D2D1::RectF(tabR.left, tabR.top, tabR.right - 20, tabR.bottom),
                             "select_repo_path", openPath, -1});
            D2D1_RECT_F closeR = D2D1::RectF(tabR.right - 19, tabR.top + 4, tabR.right - 3, tabR.bottom - 4);
            DrawTextClipped(L"×", closeR, fmtSmallCenter_, pal.faint, false);
            hits_.push_back({closeR, "close_repo_tab", openPath, -1});
        }
        tx += tw + 6.0f;
    }
    activeTarget_->PopAxisAlignedClip();

    repoPickerBtnRect_ = D2D1::RectF(bounds.right - 96, bounds.top + 5, bounds.right - 10, bounds.bottom - 5);
    DrawButton(repoPickerBtnRect_, T(L"+ 切换仓库", L"+ Switch"), "toggle_repo_picker", "", -1, false,
               repoPickerOpen_);
}

void NativeApp::PaintRepoPickerPopup(const ColorPalette& pal) {
    float w = 310.0f;
    float h = 320.0f;
    float left = std::min(repoPickerBtnRect_.left, widthDip_ - w - 10.0f);
    D2D1_RECT_F pop = D2D1::RectF(left, repoPickerBtnRect_.bottom + 6, left + w, repoPickerBtnRect_.bottom + 6 + h);
    FillRoundRect(pop, 8.0f, pal.panelSolid);
    StrokeRoundRect(pop, 8.0f, pal.borderStrong, 1.2f);
    hits_.push_back({pop, "noop", "", -1});

    DrawInputBox(D2D1::RectF(pop.left + 10, pop.top + 10, pop.right - 10, pop.top + 38),
                 repoPickerQuery_, T(L"搜索仓库路径或分支…", L"Search repos…"),
                 "repo_picker_search", activeFocus_ == "repo_picker_search");
    std::string q = ToLower(Trim(WideToUtf8(repoPickerQuery_)));
    float y = pop.top + 46.0f;
    for (const auto& r : repos_) {
        if (y + 34.0f > pop.bottom - 8) break;
        std::string name = r.value("name", "");
        std::string p = r.value("path", "");
        std::string br = r.value("branch", "");
        if (!q.empty() && ToLower(name + " " + p + " " + br).find(q) == std::string::npos) continue;
        D2D1_RECT_F rr = D2D1::RectF(pop.left + 8, y, pop.right - 8, y + 32);
        if (PointInRect(rr, mouseX_, mouseY_)) FillRoundRect(rr, 5.0f, pal.panelHover);
        DrawTextClipped(Utf8ToWide(name + " · " + br), D2D1::RectF(rr.left + 8, rr.top + 2, rr.right - 8, rr.top + 17),
                        fmtSmall_, pal.textStrong);
        DrawTextClipped(Utf8ToWide(p), D2D1::RectF(rr.left + 8, rr.top + 16, rr.right - 8, rr.top + 30),
                        fmtSmall_, pal.faint);
        hits_.push_back({rr, "select_repo_path", p, -1});
        y += 34.0f;
    }
}

}  // namespace gs::native
