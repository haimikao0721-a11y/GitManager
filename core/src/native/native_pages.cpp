#include "native_app.hpp"

#include <algorithm>

namespace gs::native {

namespace {

const uint32_t kAccentSwatches[] = {
    0xD97757, 0x2563EB, 0x16A34A, 0x9333EA, 0x0D9488, 0xDC2626, 0xF59E0B
};

const char* kAccentHexStrings[] = {
    "#D97757", "#2563EB", "#16A34A", "#9333EA", "#0D9488", "#DC2626", "#F59E0B"
};

}  // namespace

void NativeApp::PaintReposPage(const ColorPalette& pal, const D2D1_RECT_F& bounds) {
    const float pad = 20.0f;
    float x0 = bounds.left + pad;
    float x1 = bounds.right - pad;
    float y = bounds.top + 16.0f;

    DrawTextClipped(T(L"仓库总览", L"Repositories"), D2D1::RectF(x0, y, x0 + 180, y + 32), fmtTitle_, pal.textStrong);
    DrawTextClipped(std::to_wstring(repos_.size()) + T(L" 个本地仓库", L" repositories"),
                    D2D1::RectF(x0 + 120, y + 4, x0 + 280, y + 30), fmtSmall_, pal.muted);

    DrawButton(D2D1::RectF(x1 - 246, y, x1 - 156, y + 32), T(L"↻ 扫描仓库", L"↻ Scan"), "rescan");
    DrawButton(D2D1::RectF(x1 - 148, y, x1 - 68, y + 32), T(L"+ 添加目录", L"+ Folder"), "add_repo_folder");
    DrawButton(D2D1::RectF(x1 - 62, y, x1, y + 32), T(L"设置", L"Dirs"), "nav_settings");
    y += 44.0f;

    DrawInputBox(D2D1::RectF(x0, y, x0 + 300, y + 32), reposSearchInput_,
                 T(L"搜索仓库名、路径、分支…", L"Search name, path, branch…"),
                 "repos_search", activeFocus_ == "repos_search");

    float fx = x0 + 312.0f;
    DrawButton(D2D1::RectF(fx, y, fx + 72, y + 32), T(L"全部账号", L"All"), "repos_filter_acct", "all",
               -1, false, reposAccountFilter_ == "all");
    fx += 78.0f;
    for (const auto& acc : config_.accounts) {
        if (fx + 98 > x1) break;
        DrawButton(D2D1::RectF(fx, y, fx + 92, y + 32), Utf8ToWide(acc.name), "repos_filter_acct",
                   acc.id, -1, false, reposAccountFilter_ == acc.id);
        fx += 98.0f;
    }
    y += 44.0f;

    std::string q = ToLower(Trim(WideToUtf8(reposSearchInput_)));
    std::vector<const json*> items;
    for (const auto& r : repos_) {
        if (reposAccountFilter_ != "all" && r.value("accountId", "") != reposAccountFilter_) continue;
        if (!q.empty()) {
            std::string hay = ToLower(r.value("name", "") + " " + r.value("path", "") + " " + r.value("branch", ""));
            if (hay.find(q) == std::string::npos) continue;
        }
        items.push_back(&r);
    }

    D2D1_RECT_F listR = D2D1::RectF(x0, y, x1, bounds.bottom - 14);
    float rowH = 74.0f;
    pageMaxScrollY_ = std::max(0.0f, static_cast<float>(items.size()) * rowH - RectH(listR));
    pageScrollY_ = std::clamp(pageScrollY_, 0.0f, pageMaxScrollY_);

    activeTarget_->PushAxisAlignedClip(listR, D2D1_ANTIALIAS_MODE_PER_PRIMITIVE);
    for (size_t i = 0; i < items.size(); ++i) {
        float ry = listR.top + static_cast<float>(i) * rowH - pageScrollY_;
        if (ry + rowH < listR.top || ry > listR.bottom) continue;
        const json& r = *items[i];
        std::string rPath = r.value("path", "");
        D2D1_RECT_F card = D2D1::RectF(listR.left, ry + 2, listR.right - 10, ry + rowH - 6);
        FillRoundRect(card, 8.0f, pal.panel);
        StrokeRoundRect(card, 8.0f, pal.border);

        DrawTextClipped(Utf8ToWide(r.value("name", "")),
                        D2D1::RectF(card.left + 14, card.top + 8, card.left + 260, card.top + 30),
                        fmtUiBold_, pal.textStrong);
        std::string acct = r.value("accountName", "");
        DrawBadge(D2D1::RectF(card.left + 268, card.top + 9, card.left + 384, card.top + 29),
                  Utf8ToWide(acct.empty() ? (IsEn() ? "Unbound" : "未绑定") : acct),
                  pal.accentSoft, pal.accentBorder, pal.accent);
        DrawBadge(D2D1::RectF(card.left + 392, card.top + 9, card.left + 520, card.top + 29),
                  L"⑂ " + Utf8ToWide(r.value("branch", "HEAD")),
                  pal.panelSoft, pal.border, pal.text);
        DrawTextClipped(Utf8ToWide(rPath), D2D1::RectF(card.left + 14, card.top + 34, card.right - 220, card.bottom - 8),
                        fmtSmall_, pal.faint);

        DrawButton(D2D1::RectF(card.right - 190, card.top + 16, card.right - 98, card.top + 48),
                   T(L"打开工作区", L"Workspace"), "select_repo_path", rPath, -1, true);
        DrawButton(D2D1::RectF(card.right - 90, card.top + 16, card.right - 14, card.top + 48),
                   T(L"终端打开", L"Terminal"), "open_terminal_for", rPath);
    }
    activeTarget_->PopAxisAlignedClip();
    DrawScrollbarV(listR, pageScrollY_, pageMaxScrollY_, static_cast<float>(items.size()) * rowH);
}

void NativeApp::PaintAccountsPage(const ColorPalette& pal, const D2D1_RECT_F& bounds) {
    const float pad = 20.0f;
    float x0 = bounds.left + pad;
    float x1 = bounds.right - pad;
    float y = bounds.top + 16.0f;

    DrawTextClipped(T(L"账号管理", L"Accounts"), D2D1::RectF(x0, y, x0 + 180, y + 32), fmtTitle_, pal.textStrong);
    DrawTextClipped(std::to_wstring(config_.accounts.size()) + T(L" 个身份配置", L" configured"),
                    D2D1::RectF(x0 + 115, y + 4, x0 + 280, y + 30), fmtSmall_, pal.muted);
    DrawButton(D2D1::RectF(x1 - 310, y, x1 - 204, y + 32), T(L"🔧 环境检测", L"🔧 Env Check"), "open_env_doctor");
    DrawButton(D2D1::RectF(x1 - 196, y, x1 - 104, y + 32), T(L"凭据与 SSH", L"Creds/SSH"), "nav_settings");
    DrawButton(D2D1::RectF(x1 - 96, y, x1, y + 32), T(L"+ 新建账号", L"+ New"), "acc_new", "", -1, true);
    y += 44.0f;

    float leftW = std::min(430.0f, (x1 - x0) * 0.44f);
    D2D1_RECT_F listCard = D2D1::RectF(x0, y, x0 + leftW, bounds.bottom - 14);
    D2D1_RECT_F formCard = D2D1::RectF(x0 + leftW + 14, y, x1, bounds.bottom - 14);

    // Left: Account list
    FillRoundRect(listCard, 8.0f, pal.panel);
    StrokeRoundRect(listCard, 8.0f, pal.border);
    float ay = listCard.top + 10.0f;
    for (const auto& acc : config_.accounts) {
        if (ay + 76 > listCard.bottom - 8) break;
        bool editing = (!editingAccId_.empty() && editingAccId_ == acc.id);
        D2D1_RECT_F row = D2D1::RectF(listCard.left + 8, ay, listCard.right - 8, ay + 72);
        FillRoundRect(row, 7.0f, editing ? pal.accentSoft : pal.panelSoft);
        StrokeRoundRect(row, 7.0f, editing ? pal.accentBorder : pal.border);

        DrawTextClipped(Utf8ToWide(acc.name), D2D1::RectF(row.left + 10, row.top + 6, row.left + 170, row.top + 26),
                        fmtUiBold_, pal.textStrong);
        float bx = row.left + 174.0f;
        if (acc.isDefault) {
            DrawBadge(D2D1::RectF(bx, row.top + 7, bx + 42, row.top + 25), T(L"默认", L"Def"),
                      pal.accentSoft, pal.accentBorder, pal.accent);
            bx += 48.0f;
        }
        DrawBadge(D2D1::RectF(bx, row.top + 7, bx + 48, row.top + 25), Utf8ToWide(ToUpperAscii(acc.authType)),
                  acc.authType == "ssh" ? pal.successSoft : pal.panel, pal.border,
                  acc.authType == "ssh" ? pal.success : pal.muted);

        DrawTextClipped(Utf8ToWide(acc.EffectiveGitName() + " <" + acc.email + ">"),
                        D2D1::RectF(row.left + 10, row.top + 30, row.right - 132, row.top + 48),
                        fmtSmall_, pal.muted);
        if (!acc.branchPrefix.empty()) {
            DrawTextClipped(T(L"分支前缀: ", L"Prefix: ") + Utf8ToWide(acc.branchPrefix),
                            D2D1::RectF(row.left + 10, row.top + 48, row.right - 132, row.top + 66),
                            fmtSmall_, pal.faint);
        }

        DrawButton(D2D1::RectF(row.right - 126, row.top + 8, row.right - 68, row.top + 34),
                   T(L"编辑", L"Edit"), "acc_edit", acc.id);
        DrawButton(D2D1::RectF(row.right - 64, row.top + 8, row.right - 8, row.top + 34),
                   T(L"删除", L"Del"), "acc_delete", acc.id, -1, false, false, true);
        if (!acc.isDefault) {
            DrawButton(D2D1::RectF(row.right - 126, row.top + 38, row.right - 8, row.top + 64),
                       T(L"设为默认", L"Set Default"), "set_default_account", acc.id);
        }
        ay += 78.0f;
    }

    // Right: Account Detail Editor
    FillRoundRect(formCard, 8.0f, pal.panel);
    StrokeRoundRect(formCard, 8.0f, pal.border);
    DrawTextClipped(editingAccId_.empty() ? T(L"创建新账号配置", L"Create Account")
                                          : T(L"编辑账号配置", L"Edit Account"),
                    D2D1::RectF(formCard.left + 16, formCard.top + 12, formCard.right - 16, formCard.top + 38),
                    fmtTitle_, pal.textStrong);

    float fx0 = formCard.left + 16.0f;
    float fx1 = formCard.right - 16.0f;
    float half = (fx1 - fx0 - 12.0f) * 0.5f;
    float fy = formCard.top + 48.0f;

    auto field = [&](float left, float right, float top, const std::wstring& lbl,
                     const std::wstring& val, const std::wstring& ph, const std::string& focusKey) {
        DrawTextClipped(lbl, D2D1::RectF(left, top, right, top + 18), fmtSmall_, pal.muted);
        DrawInputBox(D2D1::RectF(left, top + 20, right, top + 50), val, ph, focusKey, activeFocus_ == focusKey);
    };

    field(fx0, fx0 + half, fy, T(L"显示名称 *", L"Display Name *"), accNameInput_, T(L"工作 / 个人账号", L"Work / Personal"), "acc_name");
    field(fx0 + half + 12, fx1, fy, T(L"GitHub 用户名", L"GitHub User"), accGithubInput_, L"octocat", "acc_gh");
    fy += 58.0f;
    field(fx0, fx0 + half, fy, L"Git user.name", accGitNameInput_, L"Your Name", "acc_gitname");
    field(fx0 + half + 12, fx1, fy, L"Git user.email", accEmailInput_, L"you@example.com", "acc_email");
    fy += 58.0f;
    field(fx0, fx0 + half, fy, T(L"HTTPS 用户名", L"HTTPS User"), accHttpsUserInput_, L"octocat", "acc_https");
    field(fx0 + half + 12, fx1, fy, L"SSH Host", accSshHostInput_, L"github.com", "acc_sshhost");
    fy += 58.0f;
    field(fx0, fx0 + half, fy, T(L"默认 Worktree 分支前缀", L"Worktree Branch Prefix"), accPrefixInput_, L"wt/", "acc_prefix");
    field(fx0 + half + 12, fx1, fy, T(L"Worktree 根目录（可选）", L"Worktree Root (optional)"), accWtRootInput_, L"D:\\worktrees", "acc_wtroot");
    fy += 58.0f;
    field(fx0, fx1 - 92, fy, T(L"SSH 私钥路径（可选）", L"SSH Key Path"), accSshKeyInput_, L"~/.ssh/id_ed25519", "acc_sshkey");
    DrawButton(D2D1::RectF(fx1 - 84, fy + 20, fx1, fy + 50), T(L"浏览…", L"Pick"), "acc_pick_ssh_key");
    fy += 62.0f;

    DrawButton(D2D1::RectF(fx0, fy, fx0 + 130, fy + 32),
               T(L"认证方式: ", L"Auth: ") + Utf8ToWide(ToUpperAscii(accProtoInput_)),
               "acc_toggle_proto", "", -1, false, true);
    DrawButton(D2D1::RectF(fx0 + 140, fy, fx0 + 286, fy + 32),
               accQuickMode_ == "fast" ? T(L"切分模式: 极速(fast)", L"Mode: Fast")
                                       : T(L"切分模式: 安全(safe)", L"Mode: Safe"),
               "acc_toggle_quick", "", -1, false, accQuickMode_ == "fast");
    DrawButton(D2D1::RectF(fx0 + 296, fy, fx0 + 406, fy + 32),
               accIsDefault_ ? T(L"✓ 默认账号", L"✓ Default") : T(L"设为默认", L"Default"),
               "acc_toggle_default", "", -1, false, accIsDefault_);

    DrawButton(D2D1::RectF(fx1 - 120, formCard.bottom - 48, fx1, formCard.bottom - 14),
               T(L"保存账号配置", L"Save Account"), "acc_save", "", -1, true);
}

void NativeApp::PaintThemePage(const ColorPalette& pal, const D2D1_RECT_F& bounds) {
    const float pad = 20.0f;
    float x0 = bounds.left + pad;
    float x1 = bounds.right - pad;
    float y = bounds.top + 16.0f;

    DrawTextClipped(T(L"主题与壁纸外观", L"Appearance & Wallpaper"),
                    D2D1::RectF(x0, y, x0 + 300, y + 32), fmtTitle_, pal.textStrong);
    DrawButton(D2D1::RectF(x1 - 110, y, x1, y + 32), T(L"重置默认", L"Reset"), "theme_reset");
    y += 44.0f;

    float leftW = std::min(560.0f, (x1 - x0) * 0.56f);
    D2D1_RECT_F leftCard = D2D1::RectF(x0, y, x0 + leftW, bounds.bottom - 14);
    D2D1_RECT_F rightCard = D2D1::RectF(x0 + leftW + 14, y, x1, bounds.bottom - 14);

    FillRoundRect(leftCard, 8.0f, pal.panel);
    StrokeRoundRect(leftCard, 8.0f, pal.border);

    float lx0 = leftCard.left + 16.0f;
    float lx1 = leftCard.right - 16.0f;
    float ly = leftCard.top + 14.0f;

    DrawTextClipped(T(L"基础色调主题", L"Base Theme"), D2D1::RectF(lx0, ly, lx1, ly + 22), fmtUiBold_, pal.textStrong);
    ly += 26.0f;
    ThemeKind tk = CurrentThemeKind();
    float bw3 = (lx1 - lx0 - 16.0f) / 3.0f;
    DrawButton(D2D1::RectF(lx0, ly, lx0 + bw3, ly + 34), T(L"☾ 深色 Dark", L"☾ Dark"),
               "set_theme", "dark", -1, false, tk == ThemeKind::Dark);
    DrawButton(D2D1::RectF(lx0 + bw3 + 8, ly, lx0 + bw3 * 2 + 8, ly + 34), T(L"☀ 浅色 Light", L"☀ Light"),
               "set_theme", "light", -1, false, tk == ThemeKind::Light);
    DrawButton(D2D1::RectF(lx0 + bw3 * 2 + 16, ly, lx1, ly + 34), T(L"❦ 护眼纸感 Sepia", L"❦ Sepia"),
               "set_theme", "sepia", -1, false, tk == ThemeKind::Sepia);
    ly += 48.0f;

    DrawTextClipped(T(L"强调色 Accent", L"Accent Color"), D2D1::RectF(lx0, ly, lx1, ly + 22), fmtUiBold_, pal.textStrong);
    ly += 26.0f;
    float sx = lx0;
    for (int i = 0; i < 7; ++i) {
        D2D1_RECT_F sw = D2D1::RectF(sx, ly, sx + 30, ly + 30);
        FillRoundRect(sw, 6.0f, Hex(kAccentSwatches[i]));
        bool active = IEquals(config_.settings.appearance.accentColor, kAccentHexStrings[i]);
        StrokeRoundRect(sw, 6.0f, active ? pal.textStrong : pal.border, active ? 2.2f : 1.0f);
        hits_.push_back({sw, "set_accent", kAccentHexStrings[i], -1});
        sx += 36.0f;
    }
    DrawButton(D2D1::RectF(sx + 4, ly, sx + 74, ly + 30), T(L"跟随主题", L"Default"), "set_accent", "");
    ly += 44.0f;

    DrawTextClipped(T(L"背景壁纸与透明磨砂质感（Direct2D GPU 硬件合成）", L"Background Wallpaper & Opacity"),
                    D2D1::RectF(lx0, ly, lx1, ly + 22), fmtUiBold_, pal.textStrong);
    ly += 28.0f;
    DrawButton(D2D1::RectF(lx0, ly, lx0 + 150, ly + 32), T(L"选择本地壁纸图片…", L"Pick Wallpaper…"),
               "theme_pick_wallpaper", "", -1, true);
    DrawButton(D2D1::RectF(lx0 + 158, ly, lx0 + 244, ly + 32), T(L"清除壁纸", L"Clear"), "theme_clear_wallpaper");
    DrawTextClipped(Utf8ToWide(config_.settings.appearance.backgroundImage.empty()
                                   ? (IsEn() ? "No wallpaper selected" : "当前未启用图片壁纸")
                                   : config_.settings.appearance.backgroundImage),
                    D2D1::RectF(lx0 + 254, ly, lx1, ly + 32), fmtSmall_, pal.muted);
    ly += 44.0f;

    auto drawStepper = [&](const std::wstring& lbl, int val, const std::string& actMinus, const std::string& actPlus) {
        DrawTextClipped(lbl + L": " + std::to_wstring(val) + L"%",
                        D2D1::RectF(lx0, ly, lx0 + 220, ly + 28), fmtUi_, pal.textStrong);
        DrawButton(D2D1::RectF(lx1 - 92, ly, lx1 - 48, ly + 28), L"- 5%", actMinus);
        DrawButton(D2D1::RectF(lx1 - 44, ly, lx1, ly + 28), L"+ 5%", actPlus);
        ly += 36.0f;
    };
    drawStepper(T(L"壁纸透明度", L"Wallpaper Opacity"), config_.settings.appearance.backgroundOpacity,
                "theme_bg_opacity_dec", "theme_bg_opacity_inc");
    drawStepper(T(L"遮罩深浅", L"Overlay Dim"), config_.settings.appearance.backgroundOverlayOpacity,
                "theme_ov_opacity_dec", "theme_ov_opacity_inc");
    drawStepper(T(L"面板不透明度", L"Panel Opacity"), config_.settings.appearance.panelOpacity,
                "theme_panel_opacity_dec", "theme_panel_opacity_inc");

    // Right: Saved Combos
    FillRoundRect(rightCard, 8.0f, pal.panel);
    StrokeRoundRect(rightCard, 8.0f, pal.border);
    float rx0 = rightCard.left + 16.0f;
    float rx1 = rightCard.right - 16.0f;
    float ry = rightCard.top + 14.0f;
    DrawTextClipped(T(L"已保存主题外观组合", L"Saved Theme Combos"),
                    D2D1::RectF(rx0, ry, rx1, ry + 24), fmtTitle_, pal.textStrong);
    ry += 32.0f;
    DrawInputBox(D2D1::RectF(rx0, ry, rx1 - 96, ry + 32), themeComboNameInput_,
                 T(L"输入组合名称…", L"Combo name…"), "combo_name", activeFocus_ == "combo_name");
    DrawButton(D2D1::RectF(rx1 - 88, ry, rx1, ry + 32), T(L"保存组合", L"Save"), "theme_save_combo", "", -1, true);
    ry += 44.0f;

    for (size_t i = 0; i < config_.settings.themeCombos.size(); ++i) {
        if (ry + 46 > rightCard.bottom - 12) break;
        const auto& c = config_.settings.themeCombos[i];
        D2D1_RECT_F cr = D2D1::RectF(rx0, ry, rx1, ry + 40);
        FillRoundRect(cr, 6.0f, pal.panelSoft);
        DrawTextClipped(Utf8ToWide(c.name + " · " + c.theme),
                        D2D1::RectF(cr.left + 10, cr.top + 4, cr.right - 130, cr.bottom - 4),
                        fmtUiBold_, pal.textStrong);
        DrawButton(D2D1::RectF(cr.right - 122, cr.top + 6, cr.right - 66, cr.bottom - 6),
                   T(L"应用", L"Apply"), "theme_apply_combo", c.id);
        DrawButton(D2D1::RectF(cr.right - 60, cr.top + 6, cr.right - 6, cr.bottom - 6),
                   T(L"删除", L"Del"), "theme_del_combo", c.id, -1, false, false, true);
        ry += 46.0f;
    }
}

void NativeApp::PaintSettingsPage(const ColorPalette& pal, const D2D1_RECT_F& bounds) {
    const float pad = 20.0f;
    float x0 = bounds.left + pad;
    float x1 = bounds.right - pad;
    float y = bounds.top + 16.0f;

    DrawTextClipped(T(L"系统设置 / 扫描目录 / 代理与 SSH", L"Settings, Scan Roots & Credentials"),
                    D2D1::RectF(x0, y, x1 - 120, y + 32), fmtTitle_, pal.textStrong);
    DrawButton(D2D1::RectF(x1 - 110, y, x1, y + 32), T(L"刷新信息", L"Reload"), "settings_reload");
    y += 44.0f;

    float halfW = (x1 - x0 - 14.0f) * 0.5f;
    D2D1_RECT_F leftCard = D2D1::RectF(x0, y, x0 + halfW, bounds.bottom - 14);
    D2D1_RECT_F rightCard = D2D1::RectF(x0 + halfW + 14, y, x1, bounds.bottom - 14);

    // Left: Language, Editor, Terminal, Scan Roots
    FillRoundRect(leftCard, 8.0f, pal.panel);
    StrokeRoundRect(leftCard, 8.0f, pal.border);
    float lx0 = leftCard.left + 16.0f;
    float lx1 = leftCard.right - 16.0f;
    float ly = leftCard.top + 14.0f;

    DrawTextClipped(T(L"界面语言 & 外部工具", L"Language & External Tools"),
                    D2D1::RectF(lx0, ly, lx1, ly + 22), fmtUiBold_, pal.textStrong);
    ly += 28.0f;
    DrawButton(D2D1::RectF(lx0, ly, lx0 + 110, ly + 30), L"简体中文", "set_lang_zh", "", -1, false, !IsEn());
    DrawButton(D2D1::RectF(lx0 + 118, ly, lx0 + 228, ly + 30), L"English", "set_lang_en", "", -1, false, IsEn());
    ly += 40.0f;

    DrawTextClipped(T(L"默认外部编辑器命令（如 code / cursor）", L"Default Editor"),
                    D2D1::RectF(lx0, ly, lx1, ly + 18), fmtSmall_, pal.muted);
    DrawInputBox(D2D1::RectF(lx0, ly + 20, lx1 - 76, ly + 50), editorInput_, L"code",
                 "editor_cmd", activeFocus_ == "editor_cmd");
    DrawButton(D2D1::RectF(lx1 - 70, ly + 20, lx1, ly + 50), T(L"保存", L"Save"), "settings_save_tools", "", -1, true);
    ly += 62.0f;

    DrawTextClipped(T(L"仓库扫描根目录 (", L"Scan Roots (") + std::to_wstring(config_.scanRoots.size()) + L")",
                    D2D1::RectF(lx0, ly, lx1 - 110, ly + 24), fmtUiBold_, pal.textStrong);
    DrawButton(D2D1::RectF(lx1 - 104, ly, lx1, ly + 26), T(L"+ 添加目录", L"+ Add Dir"), "add_scan_root", "", -1, true);
    ly += 32.0f;
    for (size_t i = 0; i < config_.scanRoots.size(); ++i) {
        if (ly + 34 > leftCard.bottom - 12) break;
        D2D1_RECT_F rr = D2D1::RectF(lx0, ly, lx1, ly + 30);
        FillRoundRect(rr, 5.0f, pal.panelSoft);
        DrawTextClipped(Utf8ToWide(config_.scanRoots[i]), D2D1::RectF(rr.left + 8, rr.top, rr.right - 56, rr.bottom),
                        fmtSmall_, pal.textStrong);
        DrawButton(D2D1::RectF(rr.right - 50, rr.top + 3, rr.right - 4, rr.bottom - 3),
                   T(L"移除", L"Del"), "remove_scan_root", "", static_cast<int>(i), false, false, true);
        ly += 34.0f;
    }

    // Right: Proxy + Credentials + SSH
    FillRoundRect(rightCard, 8.0f, pal.panel);
    StrokeRoundRect(rightCard, 8.0f, pal.border);
    float rx0 = rightCard.left + 16.0f;
    float rx1 = rightCard.right - 16.0f;
    float ry = rightCard.top + 14.0f;

    DrawTextClipped(T(L"Git 全局网络代理", L"Git Global Proxy"),
                    D2D1::RectF(rx0, ry, rx1, ry + 22), fmtUiBold_, pal.textStrong);
    ry += 26.0f;
    DrawInputBox(D2D1::RectF(rx0, ry, rx1 - 144, ry + 30), gitProxyInput_,
                 L"http://127.0.0.1:7890", "proxy_git", activeFocus_ == "proxy_git");
    DrawButton(D2D1::RectF(rx1 - 138, ry, rx1 - 72, ry + 30), T(L"应用", L"Set"), "settings_set_git_proxy", "", -1, true);
    DrawButton(D2D1::RectF(rx1 - 66, ry, rx1, ry + 30), T(L"清除", L"Clear"), "settings_clear_git_proxy");
    ry += 44.0f;

    DrawTextClipped(T(L"Windows 凭据管理", L"Windows Credential Manager"),
                    D2D1::RectF(rx0, ry, rx1 - 120, ry + 24), fmtUiBold_, pal.textStrong);
    DrawButton(D2D1::RectF(rx1 - 114, ry, rx1, ry + 26), T(L"清理 GitHub 凭据", L"Clear GH"),
               "settings_clear_gh_creds", "", -1, false, false, true);
    ry += 30.0f;
    if (credentials_.is_array()) {
        for (size_t i = 0; i < credentials_.size() && i < 4; ++i) {
            const auto& c = credentials_[i];
            D2D1_RECT_F cr = D2D1::RectF(rx0, ry, rx1, ry + 26);
            FillRoundRect(cr, 5.0f, pal.panelSoft);
            DrawTextClipped(Utf8ToWide(c.value("target", "") + " · " + c.value("userName", "")),
                            ShrinkRect(cr, 8, 0), fmtSmall_, pal.text);
            ry += 30.0f;
        }
    }
    ry += 10.0f;
    DrawTextClipped(T(L"SSH 密钥检测", L"SSH Keys"), D2D1::RectF(rx0, ry, rx1 - 120, ry + 24), fmtUiBold_, pal.textStrong);
    DrawButton(D2D1::RectF(rx1 - 114, ry, rx1, ry + 26), T(L"测试 github.com", L"Test SSH"), "settings_test_ssh");
    ry += 32.0f;
    if (sshInfo_.contains("keys") && sshInfo_["keys"].is_array()) {
        for (const auto& k : sshInfo_["keys"]) {
            if (ry + 28 > rightCard.bottom - 12) break;
            D2D1_RECT_F kr = D2D1::RectF(rx0, ry, rx1, ry + 26);
            FillRoundRect(kr, 5.0f, pal.panelSoft);
            DrawTextClipped(Utf8ToWide(k.value("name", k.value("path", ""))), ShrinkRect(kr, 8, 0), fmtSmall_, pal.text);
            ry += 30.0f;
        }
    }
}

bool NativeApp::HandlePageAction(const std::string& action, const std::string& arg, int index) {
    if (action == "acc_new") {
        LoadNewAccountDraft();
        InvalidateRect(hwnd_, nullptr, FALSE);
        return true;
    }
    if (action == "acc_edit") {
        if (const Account* a = config_.FindAccount(arg)) {
            LoadAccountToDraft(*a);
            InvalidateRect(hwnd_, nullptr, FALSE);
        }
        return true;
    }
    if (action == "acc_toggle_proto") {
        accProtoInput_ = (accProtoInput_ == "ssh") ? "https" : "ssh";
        InvalidateRect(hwnd_, nullptr, FALSE);
        return true;
    }
    if (action == "acc_toggle_quick") {
        accQuickMode_ = (accQuickMode_ == "fast") ? "safe" : "fast";
        InvalidateRect(hwnd_, nullptr, FALSE);
        return true;
    }
    if (action == "acc_toggle_default") {
        accIsDefault_ = !accIsDefault_;
        InvalidateRect(hwnd_, nullptr, FALSE);
        return true;
    }
    if (action == "acc_pick_ssh_key") {
        std::string p = PickImageFileNative(hwnd_, L"选择 SSH 私钥文件");
        if (!p.empty()) {
            accSshKeyInput_ = Utf8ToWide(p);
            InvalidateRect(hwnd_, nullptr, FALSE);
        }
        return true;
    }
    if (action == "acc_save") {
        std::string name = Trim(WideToUtf8(accNameInput_));
        if (name.empty()) {
            ShowToast(T(L"请填写账号名称", L"Account name required"), true);
            return true;
        }
        Account acc;
        acc.id = editingAccId_.empty() ? RandomId() : editingAccId_;
        acc.name = name;
        acc.githubUser = Trim(WideToUtf8(accGithubInput_));
        acc.gitName = Trim(WideToUtf8(accGitNameInput_));
        acc.email = Trim(WideToUtf8(accEmailInput_));
        acc.httpsUser = Trim(WideToUtf8(accHttpsUserInput_));
        acc.sshHost = Trim(WideToUtf8(accSshHostInput_));
        acc.sshKey = Trim(WideToUtf8(accSshKeyInput_));
        acc.branchPrefix = Trim(WideToUtf8(accPrefixInput_));
        acc.worktreeRoot = Trim(WideToUtf8(accWtRootInput_));
        acc.authType = accProtoInput_;
        acc.quickMode = accQuickMode_;
        acc.isDefault = accIsDefault_;

        bool replaced = false;
        for (auto& existing : config_.accounts) {
            if (existing.id == acc.id) {
                existing = acc;
                replaced = true;
                break;
            }
        }
        if (!replaced) config_.accounts.push_back(acc);
        if (acc.isDefault) {
            for (auto& existing : config_.accounts) existing.isDefault = (existing.id == acc.id);
        }
        config_.Normalize();
        config_.Save(configPath_);
        editingAccId_ = acc.id;
        ShowToast(T(L"账号配置已保存", L"Account saved"));
        InvalidateRect(hwnd_, nullptr, FALSE);
        return true;
    }
    if (action == "acc_delete") {
        if (config_.accounts.size() <= 1) {
            ShowToast(T(L"至少保留一个账号", L"Keep at least one account"), true);
            return true;
        }
        config_.accounts.erase(
            std::remove_if(config_.accounts.begin(), config_.accounts.end(),
                           [&](const Account& a) { return a.id == arg; }),
            config_.accounts.end());
        config_.Normalize();
        config_.Save(configPath_);
        if (editingAccId_ == arg) LoadNewAccountDraft();
        ShowToast(T(L"已删除账号", L"Account deleted"));
        InvalidateRect(hwnd_, nullptr, FALSE);
        return true;
    }
    if (action == "repos_filter_acct") {
        reposAccountFilter_ = arg;
        InvalidateRect(hwnd_, nullptr, FALSE);
        return true;
    }
    if (action == "set_theme") {
        config_.settings.theme = arg;
        config_.Normalize();
        config_.Save(configPath_);
        UpdateDwmTheme();
        InvalidateRect(hwnd_, nullptr, FALSE);
        return true;
    }
    if (action == "set_accent") {
        config_.settings.appearance.accentColor = arg;
        config_.settings.appearance.Normalize();
        config_.Save(configPath_);
        InvalidateRect(hwnd_, nullptr, FALSE);
        return true;
    }
    if (action == "theme_pick_wallpaper") {
        std::string img = PickImageFileNative(hwnd_, L"选择背景壁纸图片 (PNG / JPG / WebP / BMP)");
        if (!img.empty()) {
            // Save under appearance folder or store path directly if inside appearance dir;
            // Copy into dataDir/appearance for portability!
            fs::path appDir = PathFromUtf8(Config::DataDir()) / L"appearance";
            EnsureDirectory(appDir);
            std::string fileName = "wallpaper-" + std::to_string(GetTickCount64()) +
                                   PathToUtf8(PathFromUtf8(img).extension());
            std::error_code ec;
            fs::copy_file(PathFromUtf8(img), appDir / PathFromUtf8(fileName),
                          fs::copy_options::overwrite_existing, ec);
            if (!ec) {
                config_.settings.appearance.backgroundImage = fileName;
                config_.Save(configPath_);
                SafeRelease(wallpaperBmp_);
                wallpaperLoadedPath_.clear();
                EnsureWallpaperLoaded();
                ShowToast(T(L"已应用本地壁纸", L"Wallpaper applied"));
                InvalidateRect(hwnd_, nullptr, FALSE);
            }
        }
        return true;
    }
    if (action == "theme_clear_wallpaper") {
        config_.settings.appearance.backgroundImage.clear();
        config_.Save(configPath_);
        if (wallpaperBmp_) {
            wallpaperBmp_->Release();
            wallpaperBmp_ = nullptr;
        }
        wallpaperLoadedPath_.clear();
        InvalidateRect(hwnd_, nullptr, FALSE);
        return true;
    }
    if (action == "theme_bg_opacity_dec" || action == "theme_bg_opacity_inc") {
        int delta = (action == "theme_bg_opacity_inc") ? 5 : -5;
        config_.settings.appearance.backgroundOpacity = std::clamp(config_.settings.appearance.backgroundOpacity + delta, 0, 100);
        config_.Save(configPath_);
        InvalidateRect(hwnd_, nullptr, FALSE);
        return true;
    }
    if (action == "theme_ov_opacity_dec" || action == "theme_ov_opacity_inc") {
        int delta = (action == "theme_ov_opacity_inc") ? 5 : -5;
        config_.settings.appearance.backgroundOverlayOpacity = std::clamp(config_.settings.appearance.backgroundOverlayOpacity + delta, 0, 90);
        config_.Save(configPath_);
        InvalidateRect(hwnd_, nullptr, FALSE);
        return true;
    }
    if (action == "theme_panel_opacity_dec" || action == "theme_panel_opacity_inc") {
        int delta = (action == "theme_panel_opacity_inc") ? 5 : -5;
        config_.settings.appearance.panelOpacity = std::clamp(config_.settings.appearance.panelOpacity + delta, 35, 100);
        config_.Save(configPath_);
        InvalidateRect(hwnd_, nullptr, FALSE);
        return true;
    }
    if (action == "theme_reset") {
        config_.settings.theme = "dark";
        config_.settings.appearance = AppearanceSettings{};
        config_.Save(configPath_);
        if (wallpaperBmp_) {
            wallpaperBmp_->Release();
            wallpaperBmp_ = nullptr;
        }
        wallpaperLoadedPath_.clear();
        UpdateDwmTheme();
        InvalidateRect(hwnd_, nullptr, FALSE);
        return true;
    }
    if (action == "theme_save_combo") {
        ThemeCombo c;
        c.id = RandomId();
        c.name = Trim(WideToUtf8(themeComboNameInput_));
        if (c.name.empty()) c.name = config_.settings.theme + " 组合";
        c.theme = config_.settings.theme;
        c.appearance = config_.settings.appearance;
        config_.settings.themeCombos.push_back(c);
        config_.Normalize();
        config_.Save(configPath_);
        themeComboNameInput_.clear();
        ShowToast(T(L"已保存主题组合", L"Combo saved"));
        InvalidateRect(hwnd_, nullptr, FALSE);
        return true;
    }
    if (action == "theme_apply_combo") {
        for (const auto& c : config_.settings.themeCombos) {
            if (c.id == arg) {
                config_.settings.theme = c.theme;
                config_.settings.appearance = c.appearance;
                config_.Save(configPath_);
                wallpaperLoadedPath_.clear();
                EnsureWallpaperLoaded();
                UpdateDwmTheme();
                InvalidateRect(hwnd_, nullptr, FALSE);
                break;
            }
        }
        return true;
    }
    if (action == "theme_del_combo") {
        config_.settings.themeCombos.erase(
            std::remove_if(config_.settings.themeCombos.begin(), config_.settings.themeCombos.end(),
                           [&](const ThemeCombo& c) { return c.id == arg; }),
            config_.settings.themeCombos.end());
        config_.Save(configPath_);
        InvalidateRect(hwnd_, nullptr, FALSE);
        return true;
    }
    if (action == "set_lang_zh" || action == "set_lang_en") {
        config_.settings.language = (action == "set_lang_en") ? "en" : "zh-CN";
        config_.Normalize();
        config_.Save(configPath_);
        InvalidateRect(hwnd_, nullptr, FALSE);
        return true;
    }
    if (action == "settings_save_tools") {
        config_.settings.editor = Trim(WideToUtf8(editorInput_));
        if (config_.settings.editor.empty()) config_.settings.editor = "code";
        config_.Save(configPath_);
        ShowToast(T(L"编辑器设置已保存", L"Editor saved"));
        return true;
    }
    if (action == "remove_scan_root") {
        if (index >= 0 && index < static_cast<int>(config_.scanRoots.size())) {
            config_.scanRoots.erase(config_.scanRoots.begin() + index);
            config_.Save(configPath_);
            InvalidateRect(hwnd_, nullptr, FALSE);
        }
        return true;
    }
    if (action == "settings_reload") {
        LoadSettingsSecurityInfo();
        return true;
    }
    if (action == "settings_set_git_proxy" || action == "settings_clear_git_proxy") {
        std::string url = (action == "settings_set_git_proxy") ? Trim(WideToUtf8(gitProxyInput_)) : "";
        DispatchTask([this, url]() -> std::function<void()> {
            if (url.empty()) GitProxyClear();
            else GitProxySet(url);
            return [this, url]() {
                if (url.empty()) gitProxyInput_.clear();
                ShowToast(url.empty() ? T(L"已清除 Git 代理", L"Proxy cleared")
                                      : T(L"已设置 Git 代理", L"Proxy updated"));
            };
        });
        return true;
    }
    if (action == "settings_clear_gh_creds") {
        DispatchTask([this]() -> std::function<void()> {
            CredentialsClearGitHub();
            json creds = CredentialsList();
            return [this, creds]() {
                credentials_ = creds;
                ShowToast(T(L"已清理 GitHub 凭据", L"GitHub credentials cleared"));
            };
        });
        return true;
    }
    if (action == "settings_test_ssh") {
        DispatchTask([this]() -> std::function<void()> {
            json res = SshTest("github.com");
            std::wstring msg = Utf8ToWide(res.value("message", res.value("output", "SSH tested")));
            return [this, msg]() { ShowToast(msg); };
        });
        return true;
    }
    return false;
}

}  // namespace gs::native
