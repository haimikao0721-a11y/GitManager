#include "native_app.hpp"

#include <shellapi.h>
#include <shobjidl.h>
#include <windowsx.h>
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <sstream>

namespace gs::native {

namespace {

constexpr float kTitleBarH = 40.0f;
constexpr float kRepoBarH = 36.0f;
constexpr float kStatusBarH = 26.0f;

std::pair<int, int> ParseHunkStart(const std::string& header) {
    int oldStart = 1;
    int newStart = 1;
    size_t minus = header.find('-');
    size_t plus = header.find('+');
    if (minus != std::string::npos) oldStart = std::max(0, std::atoi(header.c_str() + minus + 1));
    if (plus != std::string::npos) newStart = std::max(0, std::atoi(header.c_str() + plus + 1));
    return {oldStart, newStart};
}

DiffSplitCell MakeSplitCell(bool present, char kind, std::string num, std::string text) {
    DiffSplitCell c;
    c.present = present;
    c.kind = kind;
    c.num = std::move(num);
    c.text = std::move(text);
    return c;
}

std::string HoverSignatureFor(const std::vector<HitTarget>& hits, float x, float y) {
    for (auto it = hits.rbegin(); it != hits.rend(); ++it) {
        if (x >= it->rect.left && x <= it->rect.right && y >= it->rect.top && y <= it->rect.bottom) {
            return it->action + "|" + it->arg + "|" + std::to_string(it->index);
        }
    }
    return {};
}

std::vector<ConflictSegment> ParseConflictsFromText(const std::string& text) {
    std::vector<ConflictSegment> segs;
    std::vector<std::string> lines;
    {
        std::istringstream iss(text);
        std::string ln;
        while (std::getline(iss, ln)) {
            if (!ln.empty() && ln.back() == '\r') ln.pop_back();
            lines.push_back(ln);
        }
    }
    std::vector<std::string> ctx;
    int idx = 0;
    auto flushCtx = [&]() {
        if (!ctx.empty()) {
            ConflictSegment s;
            s.isConflict = false;
            s.contextLines = std::move(ctx);
            segs.push_back(std::move(s));
            ctx.clear();
        }
    };
    size_t i = 0;
    while (i < lines.size()) {
        if (StartsWith(lines[i], "<<<<<<<")) {
            size_t start = i;
            std::string oursLbl = Trim(lines[i].substr(7));
            std::vector<std::string> ours, base, theirs;
            int st = 0;  // 0=ours, 1=base, 2=theirs
            size_t end = std::string::npos;
            for (size_t j = i + 1; j < lines.size(); ++j) {
                if (st == 0 && StartsWith(lines[j], "|||||||")) st = 1;
                else if (st <= 1 && StartsWith(lines[j], "=======")) st = 2;
                else if (st == 2 && StartsWith(lines[j], ">>>>>>>")) {
                    end = j;
                    break;
                } else if (st == 0) ours.push_back(lines[j]);
                else if (st == 1) base.push_back(lines[j]);
                else theirs.push_back(lines[j]);
            }
            if (end != std::string::npos) {
                flushCtx();
                ConflictSegment c;
                c.isConflict = true;
                c.conflictIndex = ++idx;
                c.oursLabel = oursLbl;
                c.theirsLabel = Trim(lines[end].substr(7));
                c.ours = std::move(ours);
                c.base = std::move(base);
                c.theirs = std::move(theirs);
                for (size_t k = start; k <= end; ++k) c.rawLines.push_back(lines[k]);
                segs.push_back(std::move(c));
                i = end + 1;
                continue;
            }
        }
        ctx.push_back(lines[i]);
        ++i;
    }
    flushCtx();
    return segs;
}

std::string RebuildResolvedConflictText(const std::vector<ConflictSegment>& segs) {
    std::string out;
    auto pushLines = [&](const std::vector<std::string>& lines) {
        for (const auto& l : lines) {
            out += l;
            out.push_back('\n');
        }
    };
    for (const auto& s : segs) {
        if (!s.isConflict) {
            pushLines(s.contextLines);
        } else if (s.choice == ConflictChoice::Ours) {
            pushLines(s.ours);
        } else if (s.choice == ConflictChoice::Theirs) {
            pushLines(s.theirs);
        } else if (s.choice == ConflictChoice::Both) {
            pushLines(s.ours);
            pushLines(s.theirs);
        } else if (s.choice == ConflictChoice::TheirsFirst) {
            pushLines(s.theirs);
            pushLines(s.ours);
        } else {
            pushLines(s.rawLines);
        }
    }
    return out;
}

}  // namespace

D2D1_COLOR_F Hex(uint32_t rgb, float a) {
    return D2D1::ColorF(((rgb >> 16) & 0xFF) / 255.0f,
                        ((rgb >> 8) & 0xFF) / 255.0f,
                        (rgb & 0xFF) / 255.0f, a);
}

bool ParseHexColor(const std::string& hex, uint32_t& outRgb) {
    std::string s = Trim(hex);
    if (s.size() == 7 && s[0] == '#') {
        outRgb = static_cast<uint32_t>(std::strtoul(s.c_str() + 1, nullptr, 16));
        return true;
    }
    return false;
}

bool PointInRect(const D2D1_RECT_F& r, float x, float y) {
    return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
}

D2D1_RECT_F ShrinkRect(const D2D1_RECT_F& r, float dx, float dy) {
    return D2D1::RectF(r.left + dx, r.top + dy,
                       std::max(r.left + dx, r.right - dx),
                       std::max(r.top + dy, r.bottom - dy));
}

float RectW(const D2D1_RECT_F& r) { return std::max(0.0f, r.right - r.left); }
float RectH(const D2D1_RECT_F& r) { return std::max(0.0f, r.bottom - r.top); }

std::string ToUpperAscii(std::string s) {
    for (char& ch : s) {
        if (ch >= 'a' && ch <= 'z') ch = static_cast<char>(ch - ('a' - 'A'));
    }
    return s;
}

std::string SanitizeBranchSlug(const std::string& raw) {
    std::string out;
    for (unsigned char ch : raw) {
        if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') ||
            (ch >= '0' && ch <= '9') || ch == '-' || ch == '_') {
            out.push_back(static_cast<char>(ch));
        } else if (ch == '/' || ch == '.' || ch == ' ') {
            out.push_back('-');
        }
    }
    while (!out.empty() && out.front() == '-') out.erase(out.begin());
    while (!out.empty() && out.back() == '-') out.pop_back();
    return out.empty() ? "patch" : out;
}

D2D1_COLOR_F LaneColor(int colorIdx, bool dark) {
    static const uint32_t kLight[] = {0x2563EB, 0x16A34A, 0xD97757, 0x9333EA, 0x0D9488, 0xDC2626};
    static const uint32_t kDark[] = {0x60A5FA, 0x34D399, 0xFB923C, 0xC084FC, 0x2DD4BF, 0xF87171};
    size_t idx = static_cast<size_t>(std::abs(colorIdx)) % 6;
    return Hex(dark ? kDark[idx] : kLight[idx]);
}

std::string PickFolderNative(HWND owner, const wchar_t* title) {
    std::string chosen;
    IFileOpenDialog* dlg = nullptr;
    if (SUCCEEDED(CoCreateInstance(CLSID_FileOpenDialog, nullptr, CLSCTX_INPROC_SERVER,
                                   __uuidof(IFileOpenDialog), reinterpret_cast<void**>(&dlg))) && dlg) {
        DWORD opts = 0;
        if (SUCCEEDED(dlg->GetOptions(&opts))) {
            dlg->SetOptions(opts | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST);
        }
        if (title) dlg->SetTitle(title);
        if (SUCCEEDED(dlg->Show(owner))) {
            IShellItem* item = nullptr;
            if (SUCCEEDED(dlg->GetResult(&item)) && item) {
                PWSTR pszPath = nullptr;
                if (SUCCEEDED(item->GetDisplayName(SIGDN_FILESYSPATH, &pszPath)) && pszPath) {
                    chosen = WideToUtf8(pszPath);
                    CoTaskMemFree(pszPath);
                }
                item->Release();
            }
        }
        dlg->Release();
    }
    return chosen;
}

std::string PickImageFileNative(HWND owner, const wchar_t* title) {
    std::string chosen;
    IFileOpenDialog* dlg = nullptr;
    if (SUCCEEDED(CoCreateInstance(CLSID_FileOpenDialog, nullptr, CLSCTX_INPROC_SERVER,
                                   __uuidof(IFileOpenDialog), reinterpret_cast<void**>(&dlg))) && dlg) {
        DWORD opts = 0;
        if (SUCCEEDED(dlg->GetOptions(&opts))) {
            dlg->SetOptions(opts | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST);
        }
        if (title) dlg->SetTitle(title);
        if (SUCCEEDED(dlg->Show(owner))) {
            IShellItem* item = nullptr;
            if (SUCCEEDED(dlg->GetResult(&item)) && item) {
                PWSTR pszPath = nullptr;
                if (SUCCEEDED(item->GetDisplayName(SIGDN_FILESYSPATH, &pszPath)) && pszPath) {
                    chosen = WideToUtf8(pszPath);
                    CoTaskMemFree(pszPath);
                }
                item->Release();
            }
        }
        dlg->Release();
    }
    return chosen;
}

DiffModel ParseDiffModel(const std::string& file, bool staged, const std::string& diffText) {
    DiffModel model;
    model.file = file;
    model.staged = staged;
    model.raw = diffText;

    std::vector<std::string> rawLines;
    {
        std::istringstream iss(diffText);
        std::string line;
        while (std::getline(iss, line)) {
            if (!line.empty() && line.back() == '\r') line.pop_back();
            rawLines.push_back(line);
        }
    }
    model.lineCount = static_cast<int>(rawLines.size());
    for (const auto& line : rawLines) {
        if (StartsWith(line, "Binary files ") || StartsWith(line, "GIT binary patch")) {
            model.binary = true;
            break;
        }
    }

    DiffSectionModel* curSec = nullptr;
    DiffHunkModel* curHunk = nullptr;
    std::vector<std::string> curHunkRawLines;

    auto flushHunk = [&]() {
        if (!curSec || !curHunk) return;
        std::string patch;
        for (const auto& h : curSec->headers) patch += h + "\n";
        patch += curHunk->header + "\n";
        for (const auto& l : curHunkRawLines) patch += l + "\n";
        curHunk->patchText = std::move(patch);

        auto [oldLine, newLine] = ParseHunkStart(curHunk->header);
        std::vector<DiffSplitCell> pendingDel;
        std::vector<DiffSplitCell> pendingAdd;
        auto flushPairs = [&]() {
            size_t n = std::max(pendingDel.size(), pendingAdd.size());
            for (size_t i = 0; i < n; ++i) {
                DiffSplitRow row;
                if (i < pendingDel.size()) row.left = pendingDel[i];
                if (i < pendingAdd.size()) row.right = pendingAdd[i];
                curHunk->split.push_back(std::move(row));
            }
            pendingDel.clear();
            pendingAdd.clear();
        };

        for (const auto& l : curHunkRawLines) {
            if (StartsWith(l, "\\")) {
                flushPairs();
                DiffUnifiedLine ul;
                ul.kind = '\\';
                ul.text = l;
                curHunk->unified.push_back(std::move(ul));
                DiffSplitRow sr;
                sr.isMeta = true;
                sr.metaText = l;
                curHunk->split.push_back(std::move(sr));
                continue;
            }
            char kind = (!l.empty() && (l[0] == '+' || l[0] == '-')) ? l[0] : ' ';
            DiffUnifiedLine ul;
            ul.kind = kind;
            ul.text = l;
            if (kind != '+') ul.oldNum = std::to_string(oldLine);
            if (kind != '-') ul.newNum = std::to_string(newLine);
            curHunk->unified.push_back(std::move(ul));

            if (kind == '-') {
                pendingDel.push_back(MakeSplitCell(true, '-', std::to_string(oldLine++), l.size() > 1 ? l.substr(1) : ""));
            } else if (kind == '+') {
                pendingAdd.push_back(MakeSplitCell(true, '+', std::to_string(newLine++), l.size() > 1 ? l.substr(1) : ""));
            } else {
                flushPairs();
                std::string body = l.size() > 1 ? l.substr(1) : "";
                DiffSplitRow sr;
                sr.left = MakeSplitCell(true, ' ', std::to_string(oldLine++), body);
                sr.right = MakeSplitCell(true, ' ', std::to_string(newLine++), body);
                curHunk->split.push_back(std::move(sr));
            }
        }
        flushPairs();
        curHunkRawLines.clear();
        curHunk = nullptr;
    };

    for (const auto& line : rawLines) {
        if (StartsWith(line, "diff --git ")) {
            flushHunk();
            model.sections.emplace_back();
            curSec = &model.sections.back();
            curSec->headers.push_back(line);
            continue;
        }
        if (!curSec) {
            model.sections.emplace_back();
            curSec = &model.sections.back();
        }
        if (StartsWith(line, "@@")) {
            flushHunk();
            curSec->hunks.emplace_back();
            curHunk = &curSec->hunks.back();
            curHunk->header = line;
            continue;
        }
        if (curHunk) curHunkRawLines.push_back(line);
        else curSec->headers.push_back(line);
    }
    flushHunk();

    for (const auto& sec : model.sections) {
        float secHdrH = static_cast<float>(sec.headers.size()) * 20.0f;
        model.totalSplitH += secHdrH;
        model.totalUnifiedH += secHdrH;
        for (const auto& h : sec.hunks) {
            model.totalSplitH += 28.0f + static_cast<float>(h.split.size()) * kDiffRowH;
            model.totalUnifiedH += 28.0f + static_cast<float>(h.unified.size()) * kDiffRowH;
            for (const auto& r : h.split) {
                model.maxCharsLeft = std::max(model.maxCharsLeft, static_cast<float>(r.left.text.size()));
                model.maxCharsRight = std::max(model.maxCharsRight, static_cast<float>(r.right.text.size()));
            }
        }
    }
    return model;
}

NativeApp::NativeApp() {
    configPath_ = Config::DefaultConfigPath();
}

NativeApp::~NativeApp() {
    CloseAllTerminalTabs();
    StopWatcherThread();
    DiscardDeviceResources();
    SafeRelease(fmtUi_);
    SafeRelease(fmtUiBold_);
    SafeRelease(fmtSmall_);
    SafeRelease(fmtSmallCenter_);
    SafeRelease(fmtTitle_);
    SafeRelease(fmtMono_);
    SafeRelease(fmtMonoRight_);
    SafeRelease(fmtTerm_);
    SafeRelease(dwriteFactory_);
    SafeRelease(d2dFactory_);
}

std::wstring NativeApp::T(const wchar_t* zh, const wchar_t* en) const {
    return IsEn() ? en : zh;
}

bool NativeApp::IsEn() const {
    return config_.settings.language == "en";
}

ThemeKind NativeApp::CurrentThemeKind() const {
    if (config_.settings.theme == "light") return ThemeKind::Light;
    if (config_.settings.theme == "sepia") return ThemeKind::Sepia;
    return ThemeKind::Dark;
}

void NativeApp::SetThemeKind(ThemeKind kind) {
    config_.settings.theme = (kind == ThemeKind::Light) ? "light"
                             : (kind == ThemeKind::Sepia ? "sepia" : "dark");
    config_.Save(configPath_);
    UpdateDwmTheme();
}

const json* NativeApp::CurrentRepo() const {
    if (selectedRepoIndex_ < 0 || selectedRepoIndex_ >= static_cast<int>(repos_.size())) return nullptr;
    return &repos_[static_cast<size_t>(selectedRepoIndex_)];
}

std::vector<const json*> NativeApp::VisibleHistoryRows() const {
    std::vector<const json*> out;
    if (historyFilter_ != "current") {
        for (const auto& r : historyRows_) out.push_back(&r);
        return out;
    }
    std::string curBr = status_.value("branch", "");
    for (const auto& r : historyRows_) {
        std::string dec = r.value("decorations", "");
        if (dec.find("HEAD") != std::string::npos ||
            (!curBr.empty() && dec.find(curBr) != std::string::npos) ||
            r.value("lane", 0) == 0) {
            out.push_back(&r);
        }
    }
    return out;
}

void NativeApp::LoadAccountToDraft(const Account& acc) {
    editingAccId_ = acc.id;
    accNameInput_ = Utf8ToWide(acc.name);
    accGithubInput_ = Utf8ToWide(acc.githubUser);
    accGitNameInput_ = Utf8ToWide(acc.gitName);
    accEmailInput_ = Utf8ToWide(acc.email);
    accHttpsUserInput_ = Utf8ToWide(acc.httpsUser);
    accSshHostInput_ = Utf8ToWide(acc.sshHost);
    accSshKeyInput_ = Utf8ToWide(acc.sshKey);
    accPrefixInput_ = Utf8ToWide(acc.branchPrefix);
    accWtRootInput_ = Utf8ToWide(acc.worktreeRoot);
    accProtoInput_ = (acc.authType == "ssh") ? "ssh" : "https";
    accQuickMode_ = (acc.quickMode == "fast") ? "fast" : "safe";
    accIsDefault_ = acc.isDefault;
}

void NativeApp::LoadNewAccountDraft() {
    editingAccId_.clear();
    accNameInput_.clear();
    accGithubInput_.clear();
    accGitNameInput_.clear();
    accEmailInput_.clear();
    accHttpsUserInput_.clear();
    accSshHostInput_ = L"github.com";
    accSshKeyInput_.clear();
    accPrefixInput_ = L"wt/";
    accWtRootInput_.clear();
    accProtoInput_ = "https";
    accQuickMode_ = "safe";
    accIsDefault_ = config_.accounts.empty();
}

bool NativeApp::EnsureDeviceIndependentResources() {
    if (!d2dFactory_) {
        if (FAILED(D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, &d2dFactory_))) return false;
    }
    if (!dwriteFactory_) {
        if (FAILED(DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED, __uuidof(IDWriteFactory),
                                       reinterpret_cast<IUnknown**>(&dwriteFactory_)))) {
            return false;
        }
    }
    auto mkFmt = [&](const wchar_t* face, float sz, DWRITE_FONT_WEIGHT weight,
                     DWRITE_TEXT_ALIGNMENT align, IDWriteTextFormat** out) -> bool {
        if (*out) return true;
        if (FAILED(dwriteFactory_->CreateTextFormat(face, nullptr, weight, DWRITE_FONT_STYLE_NORMAL,
                                                    DWRITE_FONT_STRETCH_NORMAL, sz, L"zh-CN", out))) {
            return false;
        }
        (*out)->SetTextAlignment(align);
        (*out)->SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_CENTER);
        (*out)->SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP);
        return true;
    };

    if (!mkFmt(L"Microsoft YaHei UI", 12.5f, DWRITE_FONT_WEIGHT_NORMAL, DWRITE_TEXT_ALIGNMENT_LEADING, &fmtUi_)) return false;
    if (!mkFmt(L"Microsoft YaHei UI", 12.5f, DWRITE_FONT_WEIGHT_SEMI_BOLD, DWRITE_TEXT_ALIGNMENT_LEADING, &fmtUiBold_)) return false;
    if (!mkFmt(L"Microsoft YaHei UI", 11.0f, DWRITE_FONT_WEIGHT_MEDIUM, DWRITE_TEXT_ALIGNMENT_LEADING, &fmtSmall_)) return false;
    if (!mkFmt(L"Microsoft YaHei UI", 11.0f, DWRITE_FONT_WEIGHT_SEMI_BOLD, DWRITE_TEXT_ALIGNMENT_CENTER, &fmtSmallCenter_)) return false;
    if (!mkFmt(L"Microsoft YaHei UI", 15.0f, DWRITE_FONT_WEIGHT_BOLD, DWRITE_TEXT_ALIGNMENT_LEADING, &fmtTitle_)) return false;
    if (!mkFmt(L"Cascadia Mono", 11.5f, DWRITE_FONT_WEIGHT_NORMAL, DWRITE_TEXT_ALIGNMENT_LEADING, &fmtMono_)) return false;
    if (!mkFmt(L"Cascadia Mono", 10.5f, DWRITE_FONT_WEIGHT_NORMAL, DWRITE_TEXT_ALIGNMENT_TRAILING, &fmtMonoRight_)) return false;
    if (!mkFmt(L"Cascadia Mono", 12.0f, DWRITE_FONT_WEIGHT_NORMAL, DWRITE_TEXT_ALIGNMENT_LEADING, &fmtTerm_)) return false;
    return true;
}

bool NativeApp::EnsureRenderTarget() {
    if (hwndTarget_) {
        activeTarget_ = hwndTarget_;
        return true;
    }
    if (!hwnd_ || !EnsureDeviceIndependentResources()) return false;
    RECT rc{};
    GetClientRect(hwnd_, &rc);
    D2D1_SIZE_U size = D2D1::SizeU(
        static_cast<UINT32>(std::max<LONG>(1, rc.right - rc.left)),
        static_cast<UINT32>(std::max<LONG>(1, rc.bottom - rc.top)));
    D2D1_RENDER_TARGET_PROPERTIES props = D2D1::RenderTargetProperties();
    props.dpiX = 96.0f * dpiScale_;
    props.dpiY = 96.0f * dpiScale_;
    if (FAILED(d2dFactory_->CreateHwndRenderTarget(
            props, D2D1::HwndRenderTargetProperties(hwnd_, size), &hwndTarget_))) {
        return false;
    }
    hwndTarget_->SetTextAntialiasMode(D2D1_TEXT_ANTIALIAS_MODE_CLEARTYPE);
    activeTarget_ = hwndTarget_;
    EnsureWallpaperLoaded();
    return true;
}

void NativeApp::DiscardDeviceResources() {
    SafeRelease(wallpaperBmp_);
    wallpaperLoadedPath_.clear();
    SafeRelease(solidBrush_);
    activeTarget_ = nullptr;
    SafeRelease(hwndTarget_);
}

void NativeApp::EnsureWallpaperLoaded() {
    std::string img = config_.settings.appearance.backgroundImage;
    if (img == wallpaperLoadedPath_) return;
    SafeRelease(wallpaperBmp_);
    wallpaperLoadedPath_ = img;
    if (img.empty() || !activeTarget_ || StartsWith(img, "http") || StartsWith(img, "preset:")) return;

    fs::path p = PathFromUtf8(img);
    if (!p.is_absolute()) p = PathFromUtf8(Config::DataDir()) / L"appearance" / p;
    std::error_code ec;
    if (!fs::exists(p, ec)) return;

    IWICImagingFactory* wic = nullptr;
    IWICBitmapDecoder* dec = nullptr;
    IWICBitmapFrameDecode* frame = nullptr;
    IWICFormatConverter* conv = nullptr;
    if (SUCCEEDED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER,
                                   __uuidof(IWICImagingFactory), reinterpret_cast<void**>(&wic))) &&
        SUCCEEDED(wic->CreateDecoderFromFilename(p.c_str(), nullptr, GENERIC_READ,
                                                 WICDecodeMetadataCacheOnLoad, &dec)) &&
        SUCCEEDED(dec->GetFrame(0, &frame)) &&
        SUCCEEDED(wic->CreateFormatConverter(&conv)) &&
        SUCCEEDED(conv->Initialize(frame, GUID_WICPixelFormat32bppPBGRA,
                                   WICBitmapDitherTypeNone, nullptr, 0.0, WICBitmapPaletteTypeCustom))) {
        activeTarget_->CreateBitmapFromWicBitmap(conv, nullptr, &wallpaperBmp_);
    }
    SafeRelease(conv);
    SafeRelease(frame);
    SafeRelease(dec);
    SafeRelease(wic);
}

void NativeApp::UpdateDwmTheme() {
    if (!hwnd_) return;
    BOOL dark = (CurrentThemeKind() == ThemeKind::Dark) ? TRUE : FALSE;
    DwmSetWindowAttribute(hwnd_, 20 /* DWMWA_USE_IMMERSIVE_DARK_MODE */, &dark, sizeof(dark));
}

void NativeApp::UpdateDpi(UINT dpi) {
    dpiScale_ = std::max(1.0f, static_cast<float>(dpi) / 96.0f);
    if (hwndTarget_) hwndTarget_->SetDpi(96.0f * dpiScale_, 96.0f * dpiScale_);
}

ColorPalette NativeApp::CurrentPalette() const {
    ThemeKind tk = CurrentThemeKind();
    float pAlpha = wallpaperBmp_ ? std::clamp(config_.settings.appearance.panelOpacity / 100.0f, 0.45f, 1.0f) : 1.0f;

    ColorPalette p{};
    if (tk == ThemeKind::Dark) {
        p = {
            Hex(0x0f1013), Hex(0x14161a, pAlpha), Hex(0x191b20, pAlpha), Hex(0x1c1e24),
            Hex(0x212329, pAlpha), Hex(0x272a32), Hex(0x131519),
            Hex(0xffffff, 0.09f), Hex(0xffffff, 0.16f),
            Hex(0xd4d7dd), Hex(0xf3f4f6), Hex(0x8b909a), Hex(0x636872),
            Hex(0x60a5fa), Hex(0x111214), Hex(0x60a5fa, 0.14f), Hex(0x60a5fa, 0.28f),
            Hex(0x34d399), Hex(0x34d399, 0.12f),
            Hex(0xf87171), Hex(0xf87171, 0.12f),
            Hex(0xfbbf24), Hex(0xfbbf24, 0.12f),
            Hex(0x2ea043, 0.16f), Hex(0xf85149, 0.16f), Hex(0xffffff, 0.05f), true
        };
    } else if (tk == ThemeKind::Light) {
        p = {
            Hex(0xf5f5f7), Hex(0xfbfbfc, pAlpha), Hex(0xffffff, pAlpha), Hex(0xffffff),
            Hex(0xf1f2f5, pAlpha), Hex(0xe7e9ee), Hex(0xffffff),
            Hex(0xe4e6eb), Hex(0xcfd3dc),
            Hex(0x2c3038), Hex(0x111318), Hex(0x646a76), Hex(0x8e95a2),
            Hex(0x18191c), Hex(0xfafafa), Hex(0x18191c, 0.07f), Hex(0x18191c, 0.20f),
            Hex(0x15803d), Hex(0x16a34a, 0.09f),
            Hex(0xdc2626), Hex(0xdc2626, 0.08f),
            Hex(0xb45309), Hex(0xd97706, 0.09f),
            Hex(0xe6ffec), Hex(0xffebe9), Hex(0xf4f6f9), false
        };
    } else {
        // Exact Sepia palette from index.css
        p = {
            Hex(0xf1ece1), Hex(0xebe4d5, pAlpha), Hex(0xf8f4ec, pAlpha), Hex(0xfaf7f0),
            Hex(0xede6d7, pAlpha), Hex(0xe4dccb), Hex(0xfcf9f3),
            Hex(0xddd4c1), Hex(0xc8bca4),
            Hex(0x383128), Hex(0x231e18), Hex(0x6c6254), Hex(0x928776),
            Hex(0x423528), Hex(0xfaf7f0), Hex(0x423528, 0.09f), Hex(0x423528, 0.24f),
            Hex(0x3e6b48), Hex(0x3e6b48, 0.10f),
            Hex(0xb5342b), Hex(0xb5342b, 0.09f),
            Hex(0x9e5610), Hex(0x9e5610, 0.10f),
            Hex(0x3e6b48, 0.14f), Hex(0xb5342b, 0.14f), Hex(0x423528, 0.06f), false
        };
    }

    uint32_t accRgb = 0;
    if (ParseHexColor(config_.settings.appearance.accentColor, accRgb)) {
        p.accent = Hex(accRgb, 1.0f);
        p.accentSoft = Hex(accRgb, tk == ThemeKind::Dark ? 0.16f : 0.11f);
        p.accentBorder = Hex(accRgb, 0.34f);
        p.accentFg = D2D1::ColorF(1.0f, 1.0f, 1.0f, 1.0f);
    }
    return p;
}

ID2D1SolidColorBrush* NativeApp::Brush(const D2D1_COLOR_F& color) {
    if (!solidBrush_ && activeTarget_) activeTarget_->CreateSolidColorBrush(color, &solidBrush_);
    else if (solidBrush_) solidBrush_->SetColor(color);
    return solidBrush_;
}

void NativeApp::FillRoundRect(const D2D1_RECT_F& r, float radius, const D2D1_COLOR_F& color) {
    if (activeTarget_) activeTarget_->FillRoundedRectangle(D2D1::RoundedRect(r, radius, radius), Brush(color));
}

void NativeApp::StrokeRoundRect(const D2D1_RECT_F& r, float radius, const D2D1_COLOR_F& color, float strokeWidth) {
    if (activeTarget_) activeTarget_->DrawRoundedRectangle(D2D1::RoundedRect(r, radius, radius), Brush(color), strokeWidth);
}

void NativeApp::DrawTextClipped(const std::wstring& text, const D2D1_RECT_F& r, IDWriteTextFormat* fmt,
                                const D2D1_COLOR_F& color, bool ellipsis) {
    if (!activeTarget_ || !dwriteFactory_ || !fmt || text.empty() || RectW(r) <= 1.0f || RectH(r) <= 1.0f) return;
    if (!ellipsis) {
        activeTarget_->DrawText(text.c_str(), static_cast<UINT32>(text.size()), fmt, r, Brush(color),
                                D2D1_DRAW_TEXT_OPTIONS_CLIP);
        return;
    }
    IDWriteTextLayout* layout = nullptr;
    if (SUCCEEDED(dwriteFactory_->CreateTextLayout(text.c_str(), static_cast<UINT32>(text.size()),
                                                   fmt, RectW(r), RectH(r), &layout))) {
        DWRITE_TRIMMING trim{DWRITE_TRIMMING_GRANULARITY_CHARACTER, 0, 0};
        IDWriteInlineObject* sign = nullptr;
        dwriteFactory_->CreateEllipsisTrimmingSign(fmt, &sign);
        layout->SetTrimming(&trim, sign);
        activeTarget_->DrawTextLayout(D2D1::Point2F(r.left, r.top), layout, Brush(color), D2D1_DRAW_TEXT_OPTIONS_CLIP);
        SafeRelease(sign);
        SafeRelease(layout);
    }
}

void NativeApp::DrawButton(const D2D1_RECT_F& r, const std::wstring& label, const std::string& action,
                           const std::string& arg, int index, bool primary, bool active,
                           bool danger, bool disabled) {
    const ColorPalette pal = CurrentPalette();
    bool hover = !disabled && PointInRect(r, mouseX_, mouseY_);

    D2D1_COLOR_F bg = pal.panelSolid;
    D2D1_COLOR_F border = pal.border;
    D2D1_COLOR_F fg = pal.textStrong;

    if (primary) {
        bg = pal.accent;
        border = pal.accent;
        fg = pal.accentFg;
    } else if (danger) {
        bg = hover ? pal.dangerSoft : pal.panel;
        border = pal.danger;
        fg = pal.danger;
    } else if (active) {
        bg = pal.accentSoft;
        border = pal.accentBorder;
        fg = pal.accent;
    } else if (hover) {
        bg = pal.panelHover;
        border = pal.borderStrong;
    }

    if (disabled) {
        bg.a *= 0.45f;
        fg.a *= 0.45f;
        border.a *= 0.45f;
    }
    FillRoundRect(r, 6.0f, bg);
    StrokeRoundRect(r, 6.0f, border, 1.0f);
    DrawTextClipped(label, ShrinkRect(r, 5.0f, 0.0f), fmtSmallCenter_, fg, true);
    if (!disabled && !action.empty()) hits_.push_back({r, action, arg, index});
}

void NativeApp::DrawBadge(const D2D1_RECT_F& r, const std::wstring& label, const D2D1_COLOR_F& bg,
                          const D2D1_COLOR_F& border, const D2D1_COLOR_F& fg) {
    FillRoundRect(r, 5.0f, bg);
    StrokeRoundRect(r, 5.0f, border, 1.0f);
    DrawTextClipped(label, ShrinkRect(r, 4.0f, 0.0f), fmtSmallCenter_, fg, true);
}

void NativeApp::DrawSwitch(const D2D1_RECT_F& r, bool on, const std::string& action, const std::string& arg, int index) {
    const ColorPalette pal = CurrentPalette();
    float rad = RectH(r) * 0.5f;
    FillRoundRect(r, rad, on ? pal.accent : pal.panelHover);
    StrokeRoundRect(r, rad, on ? pal.accent : pal.borderStrong, 1.0f);
    float knobR = rad - 2.5f;
    float kx = on ? (r.right - rad) : (r.left + rad);
    float ky = (r.top + r.bottom) * 0.5f;
    activeTarget_->FillEllipse(D2D1::Ellipse(D2D1::Point2F(kx, ky), knobR, knobR),
                               Brush(on ? pal.accentFg : pal.textStrong));
    if (!action.empty()) hits_.push_back({r, action, arg, index});
}

void NativeApp::DrawInputBox(const D2D1_RECT_F& r, const std::wstring& value, const std::wstring& placeholder,
                             const std::string& focusKey, bool focused, bool mono) {
    const ColorPalette pal = CurrentPalette();
    FillRoundRect(r, 6.0f, pal.inputBg);
    StrokeRoundRect(r, 6.0f, focused ? pal.accent : pal.borderStrong, focused ? 1.5f : 1.0f);
    std::wstring shown = focused ? (value + imeComp_ + L"|") : value;
    if (shown.empty()) {
        DrawTextClipped(placeholder, ShrinkRect(r, 8, 0), fmtSmall_, pal.faint);
    } else {
        DrawTextClipped(shown, ShrinkRect(r, 8, 0), mono ? fmtMono_ : fmtUi_, pal.textStrong);
    }
    hits_.push_back({r, "focus_input", focusKey, -1});
}

void NativeApp::DrawScrollbarV(const D2D1_RECT_F& area, float scrollY, float maxScrollY, float contentH) {
    if (maxScrollY <= 1.0f || contentH <= 1.0f) return;
    const ColorPalette pal = CurrentPalette();
    float barW = 4.0f;
    D2D1_RECT_F track = D2D1::RectF(area.right - barW - 1, area.top + 2, area.right - 1, area.bottom - 2);
    float ratio = std::clamp(RectH(area) / contentH, 0.08f, 1.0f);
    float th = std::max(24.0f, RectH(track) * ratio);
    float ty = track.top + (RectH(track) - th) * (scrollY / maxScrollY);
    FillRoundRect(D2D1::RectF(track.left, ty, track.right, ty + th), 2.0f, pal.borderStrong);
}

bool NativeApp::InitWindow(HINSTANCE hInstance, int nCmdShow, const std::string& initialRepo) {
    hInstance_ = hInstance;
    if (!EnsureDeviceIndependentResources()) return false;

    WNDCLASSEXW wc{};
    wc.cbSize = sizeof(wc);
    wc.style = CS_HREDRAW | CS_VREDRAW;
    wc.lpfnWndProc = NativeApp::WndProc;
    wc.hInstance = hInstance;
    wc.hIcon = LoadIconW(hInstance, MAKEINTRESOURCEW(1));
    wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    wc.lpszClassName = L"GitManagerNativeD2DWindow";
    RegisterClassExW(&wc);

    hwnd_ = CreateWindowExW(0, wc.lpszClassName, L"Git管理器", WS_OVERLAPPEDWINDOW,
                            CW_USEDEFAULT, CW_USEDEFAULT, 1460, 920,
                            nullptr, nullptr, hInstance, this);
    if (!hwnd_) return false;

    UpdateDpi(GetDpiForWindow(hwnd_));
    RECT rc{};
    GetClientRect(hwnd_, &rc);
    widthDip_ = std::max(320.0f, (rc.right - rc.left) / dpiScale_);
    heightDip_ = std::max(240.0f, (rc.bottom - rc.top) / dpiScale_);
    UpdateDwmTheme();
    ShowWindow(hwnd_, nCmdShow);
    UpdateWindow(hwnd_);
    BootstrapAsync(initialRepo);
    return true;
}

int NativeApp::RunMessageLoop() {
    MSG msg{};
    while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
    return static_cast<int>(msg.wParam);
}

LRESULT CALLBACK NativeApp::WndProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    NativeApp* self = nullptr;
    if (msg == WM_NCCREATE) {
        auto* cs = reinterpret_cast<CREATESTRUCTW*>(lParam);
        self = reinterpret_cast<NativeApp*>(cs->lpCreateParams);
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(self));
        self->hwnd_ = hwnd;
    } else {
        self = reinterpret_cast<NativeApp*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
    }
    if (self) return self->HandleMessage(msg, wParam, lParam);
    return DefWindowProcW(hwnd, msg, wParam, lParam);
}

LRESULT NativeApp::HandleMessage(UINT msg, WPARAM wParam, LPARAM lParam) {
    switch (msg) {
        case WM_DPICHANGED: {
            UpdateDpi(HIWORD(wParam));
            auto* prc = reinterpret_cast<RECT*>(lParam);
            if (prc) {
                SetWindowPos(hwnd_, nullptr, prc->left, prc->top, prc->right - prc->left,
                             prc->bottom - prc->top, SWP_NOZORDER | SWP_NOACTIVATE);
            }
            InvalidateRect(hwnd_, nullptr, FALSE);
            return 0;
        }
        case WM_SIZE: {
            UINT pxW = LOWORD(lParam);
            UINT pxH = HIWORD(lParam);
            widthDip_ = std::max(320.0f, static_cast<float>(pxW) / dpiScale_);
            heightDip_ = std::max(240.0f, static_cast<float>(pxH) / dpiScale_);
            if (hwndTarget_) hwndTarget_->Resize(D2D1::SizeU(std::max<UINT>(1, pxW), std::max<UINT>(1, pxH)));
            InvalidateRect(hwnd_, nullptr, FALSE);
            return 0;
        }
        case WM_ERASEBKGND:
            return 1;
        case WM_PAINT: {
            PAINTSTRUCT ps{};
            BeginPaint(hwnd_, &ps);
            if (EnsureRenderTarget()) {
                LARGE_INTEGER t0{}, t1{}, freq{};
                QueryPerformanceFrequency(&freq);
                QueryPerformanceCounter(&t0);
                hwndTarget_->BeginDraw();
                Paint();
                HRESULT hr = hwndTarget_->EndDraw();
                QueryPerformanceCounter(&t1);
                lastPaintMs_ = static_cast<double>(t1.QuadPart - t0.QuadPart) * 1000.0 /
                               static_cast<double>(std::max<LONGLONG>(1, freq.QuadPart));
                if (hr == D2DERR_RECREATE_TARGET) {
                    DiscardDeviceResources();
                    InvalidateRect(hwnd_, nullptr, FALSE);
                }
            }
            EndPaint(hwnd_, &ps);
            return 0;
        }
        case WM_MOUSEMOVE:
            HandleMouseMove(static_cast<float>(GET_X_LPARAM(lParam)) / dpiScale_,
                            static_cast<float>(GET_Y_LPARAM(lParam)) / dpiScale_);
            return 0;
        case WM_LBUTTONDOWN:
            HandleMouseDown(static_cast<float>(GET_X_LPARAM(lParam)) / dpiScale_,
                            static_cast<float>(GET_Y_LPARAM(lParam)) / dpiScale_);
            return 0;
        case WM_LBUTTONUP:
            HandleMouseUp(static_cast<float>(GET_X_LPARAM(lParam)) / dpiScale_,
                          static_cast<float>(GET_Y_LPARAM(lParam)) / dpiScale_);
            return 0;
        case WM_MOUSEWHEEL: {
            POINT pt{GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)};
            ScreenToClient(hwnd_, &pt);
            bool shift = (GET_KEYSTATE_WPARAM(wParam) & MK_SHIFT) != 0;
            HandleMouseWheel(static_cast<float>(pt.x) / dpiScale_,
                             static_cast<float>(pt.y) / dpiScale_,
                             GET_WHEEL_DELTA_WPARAM(wParam), shift, shift);
            return 0;
        }
        case WM_MOUSEHWHEEL: {
            POINT pt{GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)};
            ScreenToClient(hwnd_, &pt);
            HandleMouseWheel(static_cast<float>(pt.x) / dpiScale_,
                             static_cast<float>(pt.y) / dpiScale_,
                             GET_WHEEL_DELTA_WPARAM(wParam), true, false);
            return 0;
        }
        case WM_KEYDOWN:
            HandleKeyDown(wParam);
            return 0;
        case WM_CHAR:
            HandleCharInput(static_cast<wchar_t>(wParam));
            return 0;
        case WM_IME_COMPOSITION:
            HandleImeComposition(lParam);
            return DefWindowProcW(hwnd_, msg, wParam, lParam);
        case WM_APP_TASK_DONE:
            DrainCompletedTasks();
            InvalidateRect(hwnd_, nullptr, FALSE);
            return 0;
        case WM_APP_WATCHER_EVENT:
            RefreshSelectedRepo(wParam != 0, lParam != 0);
            return 0;
        case WM_APP_TERM_DATA:
            if (activePage_ == PageId::Terminal) InvalidateRect(hwnd_, nullptr, FALSE);
            return 0;
        case WM_DESTROY:
            CloseAllTerminalTabs();
            StopWatcherThread();
            PostQuitMessage(0);
            return 0;
    }
    return DefWindowProcW(hwnd_, msg, wParam, lParam);
}

void NativeApp::DispatchTask(std::function<std::function<void()>()> work) {
    std::thread([this, work = std::move(work)]() {
        std::function<void()> onUi;
        try {
            onUi = work();
        } catch (const std::exception& exc) {
            std::wstring msg = Utf8ToWide(exc.what());
            onUi = [this, msg]() {
                busy_ = false;
                ShowToast(msg, true);
            };
        }
        if (onUi) {
            std::lock_guard<std::mutex> lock(taskMutex_);
            completedTasks_.push_back(std::move(onUi));
        }
        if (hwnd_ && IsWindow(hwnd_)) PostMessageW(hwnd_, WM_APP_TASK_DONE, 0, 0);
    }).detach();
}

void NativeApp::DrainCompletedTasks() {
    std::deque<std::function<void()>> batch;
    {
        std::lock_guard<std::mutex> lock(taskMutex_);
        batch.swap(completedTasks_);
    }
    for (auto& fn : batch) {
        if (fn) fn();
    }
}

void NativeApp::ShowToast(const std::wstring& msg, bool isError) {
    toastMsg_ = msg;
    toastError_ = isError;
    toastExpireMs_ = GetTickCount64() + 4500;
    if (hwnd_) InvalidateRect(hwnd_, nullptr, FALSE);
}

void NativeApp::StopWatcherThread() {
    stopWatcherBridge_.store(true);
    if (watcher_) watcher_->WakeListeners();
    if (watcherBridge_.joinable()) watcherBridge_.join();
    if (watcher_) {
        RepoWatcherManager::Instance().Release(watcher_);
        watcher_.reset();
    }
}

void NativeApp::SwitchWatcherTo(const std::string& repoPath) {
    StopWatcherThread();
    if (repoPath.empty() || !hwnd_) return;
    std::string err;
    watcher_ = RepoWatcherManager::Instance().Acquire(repoPath, err);
    if (!watcher_) return;
    stopWatcherBridge_.store(false);
    watcherBridge_ = std::thread([this, w = watcher_]() {
        uint64_t seq = w->CurrentSeq();
        while (!stopWatcherBridge_.load()) {
            RepoChangeEvent ev{};
            if (w->WaitForEvent(seq, ev, 500)) {
                seq = ev.seq;
                if (hwnd_ && IsWindow(hwnd_)) {
                    const bool headChanged = ev.headChanged;
                    const bool statusOnly = !headChanged && ev.kind == "worktree";
                    PostMessageW(hwnd_, WM_APP_WATCHER_EVENT, headChanged ? 1 : 0, statusOnly ? 1 : 0);
                }
            }
        }
    });
}

void NativeApp::BootstrapAsync(const std::string& initialRepo) {
    busy_ = true;
    configPath_ = Config::DefaultConfigPath();
    std::string cfgPath = configPath_;

    DispatchTask([this, cfgPath, initialRepo]() -> std::function<void()> {
        Config cfg = Config::Load(cfgPath);
        std::vector<json> quickList;
        std::unordered_map<std::string, bool> seenKeys;
        auto tryAddRepo = [&](const std::string& p) {
            if (p.empty()) return;
            std::string key = NormalizeRepoKey(p);
            if (seenKeys[key]) return;
            std::error_code ec;
            if (!fs::exists(PathFromUtf8(p) / L".git", ec)) return;
            seenKeys[key] = true;
            try {
                quickList.push_back(RepoInfoJson(p, cfg, false));
            } catch (...) {}
        };
        tryAddRepo(initialRepo);
        for (const auto& [k, _] : cfg.repoAccountBindings) {
            tryAddRepo(k);
            if (quickList.size() >= 12) break;
        }

        // Stage 2: Background directory scan
        DispatchTask([this, cfg]() -> std::function<void()> {
            json scan = ScanRepos(cfg, cfg.scanRoots);
            std::vector<json> scanned;
            if (scan.contains("repos") && scan["repos"].is_array()) {
                for (const auto& r : scan["repos"]) scanned.push_back(r);
            }
            return [this, scanned = std::move(scanned)]() {
                std::unordered_map<std::string, bool> have;
                for (const auto& r : repos_) have[NormalizeRepoKey(r.value("path", ""))] = true;
                bool added = false;
                for (const auto& r : scanned) {
                    std::string key = NormalizeRepoKey(r.value("path", ""));
                    if (!key.empty() && !have[key]) {
                        have[key] = true;
                        repos_.push_back(r);
                        added = true;
                    }
                }
                if (added && selectedRepoIndex_ < 0 && !repos_.empty()) SelectRepoIndex(0);
            };
        });

        return [this, cfg, quickList, initialRepo]() {
            config_ = cfg;
            editorInput_ = Utf8ToWide(cfg.settings.editor);
            terminalInput_ = Utf8ToWide(cfg.settings.terminal);
            if (const Account* da = config_.DefaultAccount()) LoadAccountToDraft(*da);
            else LoadNewAccountDraft();
            EnsureWallpaperLoaded();
            UpdateDwmTheme();
            repos_ = quickList;
            busy_ = false;
            if (!repos_.empty()) {
                int targetIdx = 0;
                if (!initialRepo.empty()) {
                    std::string key = NormalizeRepoKey(initialRepo);
                    for (size_t i = 0; i < repos_.size(); ++i) {
                        if (NormalizeRepoKey(repos_[i].value("path", "")) == key) {
                            targetIdx = static_cast<int>(i);
                            break;
                        }
                    }
                }
                SelectRepoIndex(targetIdx);
            }
        };
    });
}

void NativeApp::SelectRepo(const std::string& repoPath) {
    std::string key = NormalizeRepoKey(repoPath);
    for (size_t i = 0; i < repos_.size(); ++i) {
        if (NormalizeRepoKey(repos_[i].value("path", "")) == key) {
            SelectRepoIndex(static_cast<int>(i));
            return;
        }
    }
}

void NativeApp::SelectRepoIndex(int index) {
    if (index < 0 || index >= static_cast<int>(repos_.size())) return;
    selectedRepoIndex_ = index;
    std::string repoPath = repos_[static_cast<size_t>(index)].value("path", "");
    std::string key = NormalizeRepoKey(repoPath);
    bool inTabs = false;
    for (const auto& op : openRepoPaths_) {
        if (NormalizeRepoKey(op) == key) {
            inTabs = true;
            break;
        }
    }
    if (!inTabs) openRepoPaths_.push_back(repoPath);

    selectedFileIndex_ = -1;
    unstagedScrollY_ = stagedScrollY_ = historyScrollY_ = diffScrollY_ = diffScrollXLeft_ = diffScrollXRight_ = 0.0f;
    accountPopupOpen_ = branchPopupOpen_ = repoPickerOpen_ = footerMenuOpen_ = false;
    diffCache_.clear();
    diffModel_ = DiffModel{};
    selectedCommitHash_.clear();
    commitDetails_ = json::object();
    commitFileDiff_ = DiffModel{};
    treeAllEntries_.clear();
    selectedTreeFile_.clear();
    treeFileContent_.clear();
    lastHistoryKey_.clear();
    SwitchWatcherTo(repoPath);
    RefreshSelectedRepo(true);
}

void NativeApp::CloseRepoTab(const std::string& repoPath) {
    std::string key = NormalizeRepoKey(repoPath);
    for (size_t i = 0; i < openRepoPaths_.size(); ++i) {
        if (NormalizeRepoKey(openRepoPaths_[i]) == key) {
            openRepoPaths_.erase(openRepoPaths_.begin() + static_cast<ptrdiff_t>(i));
            if (CurrentRepo() && NormalizeRepoKey(CurrentRepo()->value("path", "")) == key && !openRepoPaths_.empty()) {
                SelectRepo(openRepoPaths_.back());
            }
            InvalidateRect(hwnd_, nullptr, FALSE);
            return;
        }
    }
}

void NativeApp::ApplyWorkingTreeStatus(const json& st) {
    status_ = st;
    diffCache_.clear();
    files_.clear();
    if (st.contains("files") && st["files"].is_array()) {
        for (const auto& f : st["files"]) files_.push_back(f);
    }
    if (files_.empty()) {
        selectedFileIndex_ = -1;
        diffModel_ = DiffModel{};
        return;
    }
    if (selectedFileIndex_ < 0 || selectedFileIndex_ >= static_cast<int>(files_.size())) selectedFileIndex_ = 0;
    const auto& f = files_[static_cast<size_t>(selectedFileIndex_)];
    bool hasUnstaged = f.value("unstaged", false) || f.value("untracked", false);
    bool hasStaged = f.value("staged", false);
    if (diffModeStaged_ && !hasStaged && hasUnstaged) diffModeStaged_ = false;
    if (!diffModeStaged_ && !hasUnstaged && hasStaged) diffModeStaged_ = true;
    LoadDiffForSelectedFile();
}

void NativeApp::RefreshSelectedRepo(bool includeHistory, bool statusOnly) {
    if (selectedRepoIndex_ < 0 || selectedRepoIndex_ >= static_cast<int>(repos_.size())) return;
    std::string repoPath = repos_[static_cast<size_t>(selectedRepoIndex_)].value("path", "");

    if (statusOnly) {
        if (fullRefreshInFlight_) {
            statusRefreshQueued_ = true;
            return;
        }
        const uint64_t epoch = repoEpoch_.load();
        const uint64_t statusGen = ++statusEpoch_;
        DispatchTask([this, repoPath, epoch, statusGen]() -> std::function<void()> {
            try {
                auto t0 = std::chrono::steady_clock::now();
                json st = RepoStatusJson(repoPath);
                auto t1 = std::chrono::steady_clock::now();
                double syncMs = std::chrono::duration<double, std::milli>(t1 - t0).count();
                return [this, repoPath, epoch, statusGen, st = std::move(st), syncMs]() {
                    if (epoch != repoEpoch_.load() || statusGen != statusEpoch_) return;
                    if (!CurrentRepo() || CurrentRepo()->value("path", "") != repoPath) return;
                    lastSyncMs_ = syncMs;
                    ApplyWorkingTreeStatus(st);
                };
            } catch (const std::exception& exc) {
                std::wstring msg = Utf8ToWide(exc.what());
                return [this, msg]() { ShowToast(msg, true); };
            }
        });
        return;
    }

    Config cfg = config_;
    fullRefreshInFlight_ = true;
    statusRefreshQueued_ = false;
    uint64_t epoch = ++repoEpoch_;
    std::string prevHistoryKey = lastHistoryKey_;
    busy_ = true;

    DispatchTask([this, repoPath, cfg, includeHistory, epoch, prevHistoryKey]() -> std::function<void()> {
        try {
            auto t0 = std::chrono::steady_clock::now();
            auto fInfo = std::async(std::launch::async, [&]() { return RepoInfoJson(repoPath, cfg, false); });
            auto fStatus = std::async(std::launch::async, [&]() { return RepoStatusJson(repoPath); });
            auto fWts = std::async(std::launch::async, [&]() { return RepoWorktreesJson(repoPath); });
            auto fBranches = std::async(std::launch::async, [&]() { return RepoBranchesJson(repoPath); });
            auto fStashes = std::async(std::launch::async, [&]() { return RepoStashesJson(repoPath); });

            json info = fInfo.get();
            json st = fStatus.get();
            json wts = fWts.get();
            json br = fBranches.get();
            json sth = fStashes.get();
            auto t1 = std::chrono::steady_clock::now();
            double syncMs = std::chrono::duration<double, std::milli>(t1 - t0).count();

            std::string headKey = repoPath + "|" + info.value("lastCommitHash", "") + "|" + info.value("branch", "");
            if (includeHistory && headKey != prevHistoryKey) {
                DispatchTask([this, repoPath, epoch, headKey, lim = cfg.settings.historyLimit]() -> std::function<void()> {
                    json hist = RepoHistoryJson(repoPath, "all", std::min(lim, 250));
                    return [this, repoPath, epoch, headKey, hist = std::move(hist)]() {
                        if (epoch != repoEpoch_.load() || !CurrentRepo() || CurrentRepo()->value("path", "") != repoPath) return;
                        if (hist.contains("rows") && hist["rows"].is_array()) {
                            historyRows_.clear();
                            for (const auto& r : hist["rows"]) historyRows_.push_back(r);
                            lastHistoryKey_ = headKey;
                        }
                    };
                });
            }

            return [this, repoPath, epoch, info, st = std::move(st), wts = std::move(wts), br = std::move(br), sth = std::move(sth), syncMs]() {
                if (epoch != repoEpoch_.load()) return;
                fullRefreshInFlight_ = false;
                busy_ = false;
                if (!CurrentRepo() || CurrentRepo()->value("path", "") != repoPath) {
                    statusRefreshQueued_ = false;
                    return;
                }
                lastSyncMs_ = syncMs;
                repos_[static_cast<size_t>(selectedRepoIndex_)] = info;
                ApplyWorkingTreeStatus(st);
                worktrees_.clear();
                if (wts.contains("worktrees") && wts["worktrees"].is_array()) {
                    for (const auto& w : wts["worktrees"]) worktrees_.push_back(w);
                }
                branches_.clear();
                if (br.contains("branches") && br["branches"].is_array()) {
                    for (const auto& b : br["branches"]) branches_.push_back(b);
                }
                stashes_.clear();
                if (sth.contains("stashes") && sth["stashes"].is_array()) {
                    for (const auto& s : sth["stashes"]) stashes_.push_back(s);
                }
                const bool queued = statusRefreshQueued_;
                statusRefreshQueued_ = false;
                if (queued) RefreshSelectedRepo(false, true);
            };
        } catch (const std::exception& exc) {
            std::wstring msg = Utf8ToWide(exc.what());
            return [this, msg, epoch]() {
                if (epoch != repoEpoch_.load()) {
                    ShowToast(msg, true);
                    return;
                }
                fullRefreshInFlight_ = false;
                busy_ = false;
                const bool queued = statusRefreshQueued_;
                statusRefreshQueued_ = false;
                ShowToast(msg, true);
                if (queued) RefreshSelectedRepo(false, true);
            };
        }
    });
}

void NativeApp::LoadDiffForSelectedFile() {
    if (!CurrentRepo() || selectedFileIndex_ < 0 || selectedFileIndex_ >= static_cast<int>(files_.size())) return;
    std::string repoPath = CurrentRepo()->value("path", "");
    std::string file = files_[static_cast<size_t>(selectedFileIndex_)].value("path", "");
    bool staged = diffModeStaged_;
    std::string cacheKey = (staged ? std::string("1:") : std::string("0:")) + file;
    auto it = diffCache_.find(cacheKey);
    if (it != diffCache_.end()) {
        diffModel_ = it->second;
        diffScrollY_ = diffScrollXLeft_ = diffScrollXRight_ = 0.0f;
        if (hwnd_) InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }
    uint64_t epoch = ++diffEpoch_;
    DispatchTask([this, repoPath, file, staged, cacheKey, epoch]() -> std::function<void()> {
        json d = RepoDiffJson(repoPath, staged, file);
        DiffModel parsed = ParseDiffModel(file, staged, d.value("diff", ""));
        return [this, repoPath, cacheKey, epoch, parsed = std::move(parsed)]() mutable {
            if (epoch != diffEpoch_.load() || !CurrentRepo() || CurrentRepo()->value("path", "") != repoPath) return;
            diffCache_[cacheKey] = parsed;
            diffModel_ = std::move(parsed);
            diffScrollY_ = diffScrollXLeft_ = diffScrollXRight_ = 0.0f;
        };
    });
}

void NativeApp::LoadCommitDetails(const std::string& hash) {
    if (!CurrentRepo() || hash.empty()) return;
    std::string repoPath = CurrentRepo()->value("path", "");
    selectedCommitHash_ = hash;
    inspectorOpen_ = true;
    inspectorTab_ = InspectorTab::Commit;
    DispatchTask([this, repoPath, hash]() -> std::function<void()> {
        json det = RepoCommitDetailsJson(repoPath, hash);
        std::string firstFile;
        DiffModel firstDiff;
        if (det.contains("files") && det["files"].is_array() && !det["files"].empty()) {
            firstFile = det["files"][0].value("path", "");
            if (!firstFile.empty()) {
                json sh = RepoShowJson(repoPath, hash, firstFile);
                firstDiff = ParseDiffModel(firstFile, false, sh.value("diff", ""));
            }
        }
        return [this, repoPath, hash, det, firstFile, firstDiff = std::move(firstDiff)]() mutable {
            if (!CurrentRepo() || CurrentRepo()->value("path", "") != repoPath || selectedCommitHash_ != hash) return;
            commitDetails_ = det;
            commitSelectedFile_ = firstFile;
            commitFileDiff_ = std::move(firstDiff);
            diffScrollY_ = diffScrollXLeft_ = diffScrollXRight_ = 0.0f;
        };
    });
}

void NativeApp::LoadCommitFileDiff(const std::string& hash, const std::string& file) {
    if (!CurrentRepo() || hash.empty() || file.empty()) return;
    std::string repoPath = CurrentRepo()->value("path", "");
    commitSelectedFile_ = file;
    DispatchTask([this, repoPath, hash, file]() -> std::function<void()> {
        json sh = RepoShowJson(repoPath, hash, file);
        DiffModel parsed = ParseDiffModel(file, false, sh.value("diff", ""));
        return [this, repoPath, hash, file, parsed = std::move(parsed)]() mutable {
            if (!CurrentRepo() || CurrentRepo()->value("path", "") != repoPath || commitSelectedFile_ != file) return;
            commitFileDiff_ = std::move(parsed);
            diffScrollY_ = diffScrollXLeft_ = diffScrollXRight_ = 0.0f;
        };
    });
}

void NativeApp::LoadRepoTree() {
    if (!CurrentRepo()) return;
    std::string repoPath = CurrentRepo()->value("path", "");
    DispatchTask([this, repoPath]() -> std::function<void()> {
        json tr = RepoTreeJson(repoPath, "HEAD");
        std::vector<TreeEntryNode> entries;
        if (tr.contains("entries") && tr["entries"].is_array()) {
            for (const auto& e : tr["entries"]) {
                TreeEntryNode node;
                node.path = e.value("path", "");
                node.name = PathToUtf8(PathFromUtf8(node.path).filename());
                node.size = e.value("size", static_cast<size_t>(0));
                int d = 0;
                for (char ch : node.path) if (ch == '/') ++d;
                node.depth = d;
                entries.push_back(std::move(node));
            }
        }
        return [this, repoPath, entries = std::move(entries)]() mutable {
            if (!CurrentRepo() || CurrentRepo()->value("path", "") != repoPath) return;
            treeAllEntries_ = std::move(entries);
        };
    });
}

void NativeApp::LoadRepoTreeFile(const std::string& file) {
    if (!CurrentRepo() || file.empty()) return;
    std::string repoPath = CurrentRepo()->value("path", "");
    selectedTreeFile_ = file;
    DispatchTask([this, repoPath, file]() -> std::function<void()> {
        json res = RepoFileJson(repoPath, "HEAD", file);
        std::string content = res.value("content", "");
        return [this, repoPath, file, content]() {
            if (!CurrentRepo() || CurrentRepo()->value("path", "") != repoPath || selectedTreeFile_ != file) return;
            treeFileContent_ = content;
        };
    });
}

void NativeApp::LoadSettingsSecurityInfo() {
    DispatchTask([this]() -> std::function<void()> {
        json creds = CredentialsList();
        json ssh = SshList();
        json gp = GitProxyGet();
        json sp = SystemProxyGet();
        return [this, creds, ssh, gp, sp]() {
            credentials_ = creds;
            sshInfo_ = ssh;
            gitProxyInput_ = Utf8ToWide(gp.value("url", ""));
            sysProxyInput_ = Utf8ToWide(sp.value("server", ""));
        };
    });
}

void NativeApp::OpenConflictCompare(const std::string& file) {
    if (!CurrentRepo() || file.empty()) return;
    std::string repoPath = CurrentRepo()->value("path", "");
    DispatchTask([this, repoPath, file]() -> std::function<void()> {
        json insp = RepoConflictInspectJson(repoPath, file);
        std::string content = insp.value("content", "");
        if (content.empty()) content = ReadFileUtf8(PathFromUtf8(repoPath) / PathFromUtf8(file));
        auto segs = ParseConflictsFromText(content);
        return [this, file, content, segs = std::move(segs)]() mutable {
            conflictFile_ = file;
            conflictRawContent_ = content;
            conflictSegments_ = std::move(segs);
            conflictScrollY_ = 0.0f;
            modalKind_ = ModalKind::ConflictCompare;
        };
    });
}

std::wstring* NativeApp::ActiveInputPtr() {
    if (activeFocus_ == "commit") return &commitText_;
    if (activeFocus_ == "sidebar_search") return &sidebarQuery_;
    if (activeFocus_ == "repo_picker_search") return &repoPickerQuery_;
    if (activeFocus_ == "palette") return &paletteQuery_;
    if (activeFocus_ == "wt_branch") return &wtBranchInput_;
    if (activeFocus_ == "new_branch") return &newBranchInput_;
    if (activeFocus_ == "new_branch_base") return &newBranchBaseInput_;
    if (activeFocus_ == "stash_msg") return &stashMsgInput_;
    if (activeFocus_ == "repos_search") return &reposSearchInput_;
    if (activeFocus_ == "acc_name") return &accNameInput_;
    if (activeFocus_ == "acc_gh") return &accGithubInput_;
    if (activeFocus_ == "acc_gitname") return &accGitNameInput_;
    if (activeFocus_ == "acc_email") return &accEmailInput_;
    if (activeFocus_ == "acc_https") return &accHttpsUserInput_;
    if (activeFocus_ == "acc_sshhost") return &accSshHostInput_;
    if (activeFocus_ == "acc_sshkey") return &accSshKeyInput_;
    if (activeFocus_ == "acc_prefix") return &accPrefixInput_;
    if (activeFocus_ == "acc_wtroot") return &accWtRootInput_;
    if (activeFocus_ == "editor_cmd") return &editorInput_;
    if (activeFocus_ == "proxy_git") return &gitProxyInput_;
    if (activeFocus_ == "combo_name") return &themeComboNameInput_;
    return nullptr;
}

void NativeApp::AppendActiveInputText(const std::wstring& text) {
    if (text.empty()) return;
    if (activeFocus_ == "terminal" && activePage_ == PageId::Terminal) {
        SendTerminalInput(WideToUtf8(text));
        return;
    }
    if (std::wstring* p = ActiveInputPtr()) {
        *p += text;
        if (activeFocus_ == "palette") paletteActiveIdx_ = 0;
        InvalidateRect(hwnd_, nullptr, FALSE);
    }
}

void NativeApp::BackspaceActiveInput() {
    if (std::wstring* p = ActiveInputPtr()) {
        if (!p->empty()) {
            p->pop_back();
            InvalidateRect(hwnd_, nullptr, FALSE);
        }
    }
}

void NativeApp::CycleInputField(bool) {
    static const std::vector<std::string> accOrder = {
        "acc_name", "acc_gh", "acc_gitname", "acc_email", "acc_https", "acc_sshhost", "acc_prefix", "acc_wtroot", "acc_sshkey"
    };
    for (size_t i = 0; i < accOrder.size(); ++i) {
        if (activeFocus_ == accOrder[i]) {
            activeFocus_ = accOrder[(i + 1) % accOrder.size()];
            InvalidateRect(hwnd_, nullptr, FALSE);
            return;
        }
    }
}

void NativeApp::SubmitActiveInput() {
    if (modalKind_ == ModalKind::CreateWorktree) {
        ExecuteAction("confirm_create_wt", "", -1);
    } else if (modalKind_ == ModalKind::CreateBranch) {
        ExecuteAction("confirm_create_branch", "", -1);
    } else if (modalKind_ == ModalKind::CommandPalette) {
        // Execute first hit in palette_exec list
        for (const auto& h : hits_) {
            if (h.action == "palette_exec") {
                ExecuteAction(h.action, h.arg, -1);
                return;
            }
        }
    } else if (activeFocus_ == "commit") {
        ExecuteAction("commit", "", -1);
    }
}

void NativeApp::ExecuteAction(const std::string& action, const std::string& arg, int index) {
    if (action == "noop") return;
    if (HandleTerminalAction(action, arg, index)) return;
    if (HandlePageAction(action, arg, index)) return;

    if (action == "focus_input") {
        activeFocus_ = arg;
        InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }
    if (action == "quit_app") {
        PostMessageW(hwnd_, WM_CLOSE, 0, 0);
        return;
    }
    if (action == "toggle_sidebar") {
        sidebarCollapsed_ = !sidebarCollapsed_;
        InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }
    if (action == "toggle_sidebar_search") {
        sidebarSearchOpen_ = !sidebarSearchOpen_;
        if (sidebarSearchOpen_) activeFocus_ = "sidebar_search";
        InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }
    if (action == "clear_sidebar_search") {
        sidebarQuery_.clear();
        sidebarSearchOpen_ = false;
        InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }
    if (action == "toggle_drive") {
        collapsedDrives_[arg] = !collapsedDrives_[arg];
        InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }
    if (action == "set_drive_filter") {
        sidebarDriveFilter_ = arg;
        InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }
    if (action == "toggle_footer_menu") {
        footerMenuOpen_ = !footerMenuOpen_;
        InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }
    if (action == "toggle_repo_picker") {
        repoPickerOpen_ = !repoPickerOpen_;
        if (repoPickerOpen_) activeFocus_ = "repo_picker_search";
        InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }
    if (action == "nav_workspace" || action == "nav_repos" || action == "nav_accounts" ||
        action == "nav_terminal" || action == "nav_theme" || action == "nav_settings") {
        footerMenuOpen_ = accountPopupOpen_ = branchPopupOpen_ = repoPickerOpen_ = false;
        if (action == "nav_workspace") activePage_ = PageId::Workspace;
        else if (action == "nav_repos") activePage_ = PageId::Repos;
        else if (action == "nav_accounts") activePage_ = PageId::Accounts;
        else if (action == "nav_terminal") {
            activePage_ = PageId::Terminal;
            if (termTabs_.empty()) CreateTerminalTab(CurrentRepo() ? CurrentRepo()->value("path", "") : "");
        } else if (action == "nav_theme") activePage_ = PageId::Theme;
        else if (action == "nav_settings") {
            activePage_ = PageId::Settings;
            LoadSettingsSecurityInfo();
        }
        pageScrollY_ = 0.0f;
        InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }
    if (action == "cycle_theme") {
        ThemeKind tk = CurrentThemeKind();
        SetThemeKind(tk == ThemeKind::Dark ? ThemeKind::Light
                     : (tk == ThemeKind::Light ? ThemeKind::Sepia : ThemeKind::Dark));
        InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }
    if (action == "toggle_language") {
        config_.settings.language = IsEn() ? "zh-CN" : "en";
        config_.Save(configPath_);
        InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }
    if (action == "toggle_native_fullscreen") {
        nativeFullscreen_ = !nativeFullscreen_;
        DWORD style = static_cast<DWORD>(GetWindowLongPtrW(hwnd_, GWL_STYLE));
        if (nativeFullscreen_) {
            savedPlacement_.length = sizeof(savedPlacement_);
            GetWindowPlacement(hwnd_, &savedPlacement_);
            MONITORINFO mi{};
            mi.cbSize = sizeof(mi);
            GetMonitorInfoW(MonitorFromWindow(hwnd_, MONITOR_DEFAULTTONEAREST), &mi);
            SetWindowLongPtrW(hwnd_, GWL_STYLE, style & ~WS_OVERLAPPEDWINDOW);
            SetWindowPos(hwnd_, HWND_TOP, mi.rcMonitor.left, mi.rcMonitor.top,
                         mi.rcMonitor.right - mi.rcMonitor.left,
                         mi.rcMonitor.bottom - mi.rcMonitor.top, SWP_NOOWNERZORDER | SWP_FRAMECHANGED);
        } else {
            SetWindowLongPtrW(hwnd_, GWL_STYLE, style | WS_OVERLAPPEDWINDOW);
            SetWindowPlacement(hwnd_, &savedPlacement_);
            SetWindowPos(hwnd_, nullptr, 0, 0, 0, 0,
                         SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOOWNERZORDER | SWP_FRAMECHANGED);
        }
        InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }
    if (action == "open_palette") {
        modalKind_ = ModalKind::CommandPalette;
        paletteQuery_.clear();
        paletteActiveIdx_ = 0;
        activeFocus_ = "palette";
        InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }
    if (action == "palette_exec") {
        modalKind_ = ModalKind::None;
        activeFocus_.clear();
        size_t tab = arg.find('\t');
        std::string subAct = (tab == std::string::npos) ? arg : arg.substr(0, tab);
        std::string subArg = (tab == std::string::npos) ? "" : arg.substr(tab + 1);
        ExecuteAction(subAct, subArg, -1);
        return;
    }
    if (action == "close_modal") {
        modalKind_ = ModalKind::None;
        wtPendingPatch_.clear();
        imeComp_.clear();
        InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }
    if (action == "open_env_doctor") {
        modalKind_ = ModalKind::EnvDoctor;
        footerMenuOpen_ = false;
        DispatchTask([this]() -> std::function<void()> {
            json g = GitGlobalEnvStatus();
            return [this, g]() { envStatus_ = g; };
        });
        InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }
    if (action == "rescan") {
        busy_ = true;
        Config cfg = config_;
        DispatchTask([this, cfg]() -> std::function<void()> {
            json scan = ScanRepos(cfg, cfg.scanRoots);
            std::vector<json> list;
            if (scan.contains("repos") && scan["repos"].is_array()) {
                for (const auto& r : scan["repos"]) list.push_back(r);
            }
            return [this, list]() {
                busy_ = false;
                repos_ = list;
                if (selectedRepoIndex_ >= static_cast<int>(repos_.size())) selectedRepoIndex_ = -1;
                if (selectedRepoIndex_ < 0 && !repos_.empty()) SelectRepoIndex(0);
                ShowToast(T(L"扫描完成，发现 ", L"Scan complete: ") + std::to_wstring(repos_.size()));
            };
        });
        return;
    }
    if (action == "select_repo_path") {
        SelectRepo(arg);
        if (activePage_ != PageId::Workspace && activePage_ != PageId::Terminal) activePage_ = PageId::Workspace;
        InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }
    if (action == "close_repo_tab") {
        CloseRepoTab(arg);
        return;
    }
    if (action == "add_repo_folder" || action == "add_scan_root") {
        bool scanOnly = (action == "add_scan_root");
        std::string picked = PickFolderNative(hwnd_, scanOnly ? L"选择自动扫描根目录" : L"选择本地 Git 仓库目录");
        if (picked.empty()) return;
        if (scanOnly) {
            config_.scanRoots.push_back(picked);
            config_.Normalize();
            config_.Save(configPath_);
            ExecuteAction("rescan", "", -1);
            return;
        }
        std::error_code ec;
        if (!fs::exists(PathFromUtf8(picked) / L".git", ec)) {
            ShowToast(T(L"所选目录不是 Git 仓库（缺少 .git）", L"Not a Git repo"), true);
            return;
        }
        std::string parentDir = PathToUtf8(PathFromUtf8(picked).parent_path());
        if (!parentDir.empty()) {
            config_.scanRoots.push_back(parentDir);
            config_.Normalize();
            config_.Save(configPath_);
        }
        Config cfg = config_;
        DispatchTask([this, picked, cfg]() -> std::function<void()> {
            json info = RepoInfoJson(picked, cfg, false);
            return [this, info, picked]() {
                repos_.insert(repos_.begin(), info);
                SelectRepoIndex(0);
                activePage_ = PageId::Workspace;
                ShowToast(T(L"已打开仓库：", L"Opened: ") + Utf8ToWide(picked));
            };
        });
        return;
    }
    if (action == "set_default_account") {
        footerMenuOpen_ = false;
        for (auto& a : config_.accounts) a.isDefault = (a.id == arg);
        config_.Normalize();
        config_.Save(configPath_);
        ShowToast(T(L"已切换默认账号", L"Default account updated"));
        InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }
    if (action == "toggle_inspector") {
        inspectorOpen_ = !inspectorOpen_;
        if (inspectorOpen_ && inspectorTab_ == InspectorTab::Tree && treeAllEntries_.empty()) LoadRepoTree();
        InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }
    if (action == "inspector_tab_diff") {
        inspectorTab_ = InspectorTab::Diff;
        InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }
    if (action == "inspector_tab_commit") {
        inspectorTab_ = InspectorTab::Commit;
        InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }
    if (action == "inspector_tab_tree") {
        inspectorTab_ = InspectorTab::Tree;
        if (treeAllEntries_.empty()) LoadRepoTree();
        InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }
    if (action == "rail_branches") { leftRailTab_ = LeftRailTab::Branches; leftRailScrollY_ = 0; InvalidateRect(hwnd_, nullptr, FALSE); return; }
    if (action == "rail_worktrees") { leftRailTab_ = LeftRailTab::Worktrees; leftRailScrollY_ = 0; InvalidateRect(hwnd_, nullptr, FALSE); return; }
    if (action == "rail_stashes") { leftRailTab_ = LeftRailTab::Stashes; leftRailScrollY_ = 0; InvalidateRect(hwnd_, nullptr, FALSE); return; }
    if (action == "rail_account") { leftRailTab_ = LeftRailTab::Account; leftRailScrollY_ = 0; InvalidateRect(hwnd_, nullptr, FALSE); return; }
    if (action == "toggle_changes_collapse") { changesCollapsed_ = !changesCollapsed_; InvalidateRect(hwnd_, nullptr, FALSE); return; }
    if (action == "toggle_commit_push") { commitAndPush_ = !commitAndPush_; InvalidateRect(hwnd_, nullptr, FALSE); return; }
    if (action == "history_filter_all") { historyFilter_ = "all"; historyScrollY_ = 0; InvalidateRect(hwnd_, nullptr, FALSE); return; }
    if (action == "history_filter_cur") { historyFilter_ = "current"; historyScrollY_ = 0; InvalidateRect(hwnd_, nullptr, FALSE); return; }
    if (action == "toggle_account_popup") { accountPopupOpen_ = !accountPopupOpen_; branchPopupOpen_ = false; InvalidateRect(hwnd_, nullptr, FALSE); return; }
    if (action == "toggle_branch_popup") { branchPopupOpen_ = !branchPopupOpen_; accountPopupOpen_ = false; InvalidateRect(hwnd_, nullptr, FALSE); return; }
    if (action == "diff_mode_unstaged" || action == "diff_mode_staged") {
        diffModeStaged_ = (action == "diff_mode_staged");
        LoadDiffForSelectedFile();
        InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }
    if (action == "diff_layout_split" || action == "diff_layout_unified") { diffSplit_ = (action == "diff_layout_split"); InvalidateRect(hwnd_, nullptr, FALSE); return; }
    if (action == "diff_toggle_sync") { diffSyncScroll_ = !diffSyncScroll_; if (diffSyncScroll_) diffScrollXRight_ = diffScrollXLeft_; InvalidateRect(hwnd_, nullptr, FALSE); return; }
    if (action == "diff_toggle_fullscreen") { diffFullscreen_ = !diffFullscreen_; InvalidateRect(hwnd_, nullptr, FALSE); return; }

    if (!CurrentRepo()) return;
    std::string repoPath = CurrentRepo()->value("path", "");

    if (action == "refresh") { RefreshSelectedRepo(true); return; }
    if (action == "select_file_unstaged" || action == "select_file_staged") {
        if (index >= 0 && index < static_cast<int>(files_.size())) {
            selectedFileIndex_ = index;
            diffModeStaged_ = (action == "select_file_staged");
            inspectorOpen_ = true;
            inspectorTab_ = InspectorTab::Diff;
            LoadDiffForSelectedFile();
            InvalidateRect(hwnd_, nullptr, FALSE);
        }
        return;
    }
    if (action == "select_commit") { LoadCommitDetails(arg); return; }
    if (action == "select_commit_file") { LoadCommitFileDiff(selectedCommitHash_, arg); return; }
    if (action == "select_tree_file") { LoadRepoTreeFile(arg); return; }
    if (action == "open_vscode") {
        std::string ed = Trim(config_.settings.editor).empty() ? "code" : Trim(config_.settings.editor);
        ShellExecuteW(nullptr, L"open", Utf8ToWide(ed).c_str(), (L"\"" + Utf8ToWide(repoPath) + L"\"").c_str(),
                      Utf8ToWide(repoPath).c_str(), SW_SHOWNORMAL);
        return;
    }
    if (action == "fetch" || action == "pull" || action == "push") {
        busy_ = true;
        DispatchTask([this, repoPath, action]() -> std::function<void()> {
            std::vector<std::string> args = (action == "fetch") ? std::vector<std::string>{"fetch", "--all", "--prune"}
                                          : (action == "pull" ? std::vector<std::string>{"pull", "--ff-only"}
                                                              : std::vector<std::string>{"push"});
            auto r = RunGit(repoPath, args, true, 120000);
            if (!r.ok) throw std::runtime_error(r.Text());
            return [this, action]() {
                ShowToast(action == "fetch" ? T(L"抓取完成", L"Fetched")
                                            : (action == "pull" ? T(L"拉取完成", L"Pulled") : T(L"推送完成", L"Pushed")));
                RefreshSelectedRepo(true);
            };
        });
        return;
    }
    if (action == "switch_account" || action == "fix_identity_mismatch") {
        accountPopupOpen_ = false;
        std::string targetId = (action == "fix_identity_mismatch") ? CurrentRepo()->value("accountId", "") : arg;
        const Account* target = config_.FindAccount(targetId);
        if (!target) target = config_.DefaultAccount();
        if (!target) return;
        Account selected = *target;
        busy_ = true;
        DispatchTask([this, repoPath, selected]() -> std::function<void()> {
            SwitchRepoAccount(repoPath, selected, selected.authType);
            return [this, repoPath, selected]() {
                config_.repoAccountBindings[NormalizeRepoKey(repoPath)] = selected.id;
                config_.Save(configPath_);
                ShowToast(T(L"已切换绑定账号：", L"Account: ") + Utf8ToWide(selected.name));
                RefreshSelectedRepo(false);
            };
        });
        return;
    }
    if (action == "toggle_protocol") {
        const Account* target = config_.FindAccount(CurrentRepo()->value("accountId", ""));
        if (!target) target = config_.DefaultAccount();
        if (!target) return;
        Account selected = *target;
        std::string nextProto = (CurrentRepo()->value("protocol", "https") == "ssh") ? "https" : "ssh";
        DispatchTask([this, repoPath, selected, nextProto]() -> std::function<void()> {
            SwitchRepoAccount(repoPath, selected, nextProto);
            return [this, nextProto]() {
                ShowToast(T(L"协议已切换为 ", L"Protocol: ") + Utf8ToWide(ToUpperAscii(nextProto)));
                RefreshSelectedRepo(false);
            };
        });
        return;
    }
    if (action == "stage_all" || action == "unstage_all") {
        bool stg = (action == "stage_all");
        DispatchTask([this, repoPath, stg]() -> std::function<void()> {
            auto r = RunGit(repoPath, stg ? std::vector<std::string>{"add", "-A"} : std::vector<std::string>{"reset"}, false, 60000);
            if (!r.ok) throw std::runtime_error(r.Text());
            return [this]() { RefreshSelectedRepo(false); };
        });
        return;
    }
    if (action == "stage_file" || action == "unstage_file") {
        bool stg = (action == "stage_file");
        DispatchTask([this, repoPath, arg, stg]() -> std::function<void()> {
            std::vector<std::string> args = stg ? std::vector<std::string>{"add", "-A", "--", arg}
                                                : std::vector<std::string>{"reset", "--", arg};
            auto r = RunGit(repoPath, args, false, 30000);
            if (!r.ok) throw std::runtime_error(r.Text());
            return [this]() { RefreshSelectedRepo(false); };
        });
        return;
    }
    if (action == "commit") {
        std::string msg = Trim(WideToUtf8(commitText_));
        if (msg.empty()) {
            ShowToast(T(L"请先输入提交说明", L"Commit message required"), true);
            activeFocus_ = "commit";
            InvalidateRect(hwnd_, nullptr, FALSE);
            return;
        }
        bool andPush = commitAndPush_;
        busy_ = true;
        DispatchTask([this, repoPath, msg, andPush]() -> std::function<void()> {
            auto r = RunGit(repoPath, {"commit", "-m", msg}, false, 60000);
            if (!r.ok) throw std::runtime_error(r.Text());
            if (andPush) {
                auto p = RunGit(repoPath, {"push"}, true, 120000);
                if (!p.ok) throw std::runtime_error(p.Text());
            }
            return [this, andPush]() {
                commitText_.clear();
                imeComp_.clear();
                ShowToast(andPush ? T(L"提交并推送成功", L"Committed & pushed") : T(L"提交成功", L"Committed"));
                RefreshSelectedRepo(true);
            };
        });
        return;
    }
    if (action == "checkout_branch") {
        branchPopupOpen_ = false;
        DispatchTask([this, repoPath, arg]() -> std::function<void()> {
            auto r = RunGit(repoPath, {"checkout", arg}, false, 30000);
            if (!r.ok) throw std::runtime_error(r.Text());
            return [this, arg]() {
                ShowToast(T(L"已切换分支：", L"Switched: ") + Utf8ToWide(arg));
                RefreshSelectedRepo(true);
            };
        });
        return;
    }
    if (action == "open_create_branch" || action == "open_create_branch_commit") {
        newBranchInput_.clear();
        newBranchBaseInput_ = (action == "open_create_branch_commit") ? Utf8ToWide(arg) : L"";
        modalKind_ = ModalKind::CreateBranch;
        activeFocus_ = "new_branch";
        InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }
    if (action == "confirm_create_branch") {
        std::string nb = Trim(WideToUtf8(newBranchInput_));
        if (nb.empty()) return;
        std::string base = Trim(WideToUtf8(newBranchBaseInput_));
        modalKind_ = ModalKind::None;
        DispatchTask([this, repoPath, nb, base]() -> std::function<void()> {
            std::vector<std::string> args = {"checkout", "-b", nb};
            if (!base.empty()) args.push_back(base);
            auto r = RunGit(repoPath, args, false, 30000);
            if (!r.ok) throw std::runtime_error(r.Text());
            return [this, nb]() {
                ShowToast(T(L"已创建并切至分支：", L"Created branch: ") + Utf8ToWide(nb));
                RefreshSelectedRepo(true);
            };
        });
        return;
    }
    if (action == "cherry_pick_commit") {
        DispatchTask([this, repoPath, arg]() -> std::function<void()> {
            auto r = RunGit(repoPath, {"cherry-pick", arg}, false, 60000);
            if (!r.ok) throw std::runtime_error(r.Text());
            return [this]() {
                ShowToast(L"Cherry-pick 完成");
                RefreshSelectedRepo(true);
            };
        });
        return;
    }
    if (action == "stash_push" || action == "stash_apply" || action == "stash_pop" || action == "stash_drop") {
        std::string sm = Trim(WideToUtf8(stashMsgInput_));
        DispatchTask([this, repoPath, action, sm, index]() -> std::function<void()> {
            std::vector<std::string> args;
            if (action == "stash_push") {
                args = {"stash", "push", "-u"};
                if (!sm.empty()) { args.push_back("-m"); args.push_back(sm); }
            } else {
                std::string ref = "stash@{" + std::to_string(std::max(0, index)) + "}";
                args = {"stash", action == "stash_apply" ? "apply" : (action == "stash_pop" ? "pop" : "drop"), ref};
            }
            auto r = RunGit(repoPath, args, false, 30000);
            if (!r.ok) throw std::runtime_error(r.Text());
            return [this, action]() {
                if (action == "stash_push") stashMsgInput_.clear();
                RefreshSelectedRepo(true);
            };
        });
        return;
    }
    if (action == "stage_hunk" || action == "unstage_hunk" || action == "discard_hunk") {
        size_t sIdx = static_cast<size_t>((index >> 16) & 0xFFFF);
        size_t hIdx = static_cast<size_t>(index & 0xFFFF);
        if (sIdx >= diffModel_.sections.size() || hIdx >= diffModel_.sections[sIdx].hunks.size()) return;
        std::string patch = diffModel_.sections[sIdx].hunks[hIdx].patchText;
        bool cached = (action != "discard_hunk");
        bool reverse = (action != "stage_hunk");
        DispatchTask([this, repoPath, patch, cached, reverse]() -> std::function<void()> {
            ApplyPatchJson(repoPath, patch, cached, reverse);
            return [this]() { RefreshSelectedRepo(false); };
        });
        return;
    }
    if (action == "open_create_wt" || action == "split_hunk_to_wt") {
        std::string patch;
        bool srcStaged = diffModeStaged_;
        if (action == "split_hunk_to_wt") {
            size_t sIdx = static_cast<size_t>((index >> 16) & 0xFFFF);
            size_t hIdx = static_cast<size_t>(index & 0xFFFF);
            if (sIdx >= diffModel_.sections.size() || hIdx >= diffModel_.sections[sIdx].hunks.size()) return;
            patch = diffModel_.sections[sIdx].hunks[hIdx].patchText;
        }
        std::string acctId = CurrentRepo()->value("accountId", "");
        if (acctId.empty() && config_.DefaultAccount()) acctId = config_.DefaultAccount()->id;
        const Account* acc = config_.FindAccount(acctId);
        std::string prefix = (acc && !Trim(acc->branchPrefix).empty()) ? Trim(acc->branchPrefix) : "wt/";
        if (prefix.back() != '/' && prefix.back() != '-') prefix.push_back('/');
        wtAccountId_ = acctId;
        wtBranchInput_ = Utf8ToWide(prefix + SanitizeBranchSlug(CurrentRepo()->value("branch", "main")) + "-" +
                                    std::to_string(GetTickCount64() % 1000));
        wtPendingPatch_ = patch;
        wtSourceStaged_ = srcStaged;
        modalKind_ = ModalKind::CreateWorktree;
        activeFocus_ = "wt_branch";
        InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }
    if (action == "modal_pick_wt_acct") {
        wtAccountId_ = arg;
        if (const Account* acc = config_.FindAccount(arg)) {
            std::string prefix = !Trim(acc->branchPrefix).empty() ? Trim(acc->branchPrefix) : "wt/";
            if (prefix.back() != '/' && prefix.back() != '-') prefix.push_back('/');
            wtBranchInput_ = Utf8ToWide(prefix + SanitizeBranchSlug(CurrentRepo()->value("branch", "main")) + "-" +
                                        std::to_string(GetTickCount64() % 1000));
        }
        InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }
    if (action == "confirm_create_wt") {
        std::string nb = Trim(WideToUtf8(wtBranchInput_));
        if (nb.empty()) return;
        std::string acctId = wtAccountId_;
        std::string patch = wtPendingPatch_;
        bool srcStg = wtSourceStaged_;
        Config cfg = config_;
        modalKind_ = ModalKind::None;
        wtPendingPatch_.clear();
        busy_ = true;
        DispatchTask([this, repoPath, nb, acctId, patch, srcStg, cfg]() -> std::function<void()> {
            json params{{"branch", nb}, {"createBranch", true}, {"accountId", acctId}};
            json res;
            if (!patch.empty()) {
                params["patch"] = patch;
                params["sourceStaged"] = srcStg;
                params["removeFromSource"] = true;
                res = SplitPatchToWorktreeJson(repoPath, params, cfg);
            } else {
                res = WorktreeAddJson(repoPath, params, cfg);
            }
            std::string cp = res.value("path", "");
            json ci = !cp.empty() ? RepoInfoJson(cp, cfg, false) : json::object();
            return [this, cp, ci, acctId, nb, patch]() {
                busy_ = false;
                if (!cp.empty() && !acctId.empty()) {
                    config_.repoAccountBindings[NormalizeRepoKey(cp)] = acctId;
                    config_.Save(configPath_);
                }
                if (ci.is_object() && !cp.empty()) {
                    repos_.push_back(ci);
                    SelectRepoIndex(static_cast<int>(repos_.size()) - 1);
                } else {
                    RefreshSelectedRepo(false);
                }
                ShowToast(patch.empty() ? T(L"已创建 Worktree", L"Worktree created")
                                        : T(L"已提取代码块至新 Worktree", L"Chunk split to Worktree"));
            };
        });
        return;
    }
    if (action == "open_wt") {
        SelectRepo(arg);
        return;
    }
    if (action == "remove_wt") {
        DispatchTask([this, repoPath, arg]() -> std::function<void()> {
            WorktreeRemoveJson(repoPath, arg, true, false, "");
            return [this, arg]() {
                config_.repoAccountBindings.erase(NormalizeRepoKey(arg));
                config_.Save(configPath_);
                RefreshSelectedRepo(false);
                ShowToast(T(L"已移除 Worktree", L"Worktree removed"));
            };
        });
        return;
    }
    if (action == "prune_wt") {
        DispatchTask([this, repoPath]() -> std::function<void()> {
            WorktreePruneJson(repoPath);
            return [this]() { RefreshSelectedRepo(false); };
        });
        return;
    }
    if (action == "open_first_conflict" || action == "open_conflict") {
        std::string target = arg;
        if (target.empty()) {
            for (const auto& f : files_) {
                if (f.value("conflicted", false)) {
                    target = f.value("path", "");
                    break;
                }
            }
        }
        OpenConflictCompare(target);
        return;
    }
    if (action == "pick_conflict" && index >= 0 && index < static_cast<int>(conflictSegments_.size())) {
        auto& seg = conflictSegments_[static_cast<size_t>(index)];
        seg.choice = (arg == "ours") ? ConflictChoice::Ours
                   : (arg == "theirs" ? ConflictChoice::Theirs : ConflictChoice::Both);
        InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }
    if (action == "save_conflict") {
        std::string resolved = RebuildResolvedConflictText(conflictSegments_);
        std::string file = conflictFile_;
        std::string prev = conflictRawContent_;
        modalKind_ = ModalKind::None;
        DispatchTask([this, repoPath, file, resolved, prev]() -> std::function<void()> {
            SaveConflictResolutionJson(repoPath, file, resolved);
            return [this, repoPath, file, prev]() {
                conflictUndoStack_.push_back({repoPath, file, prev});
                ShowToast(T(L"冲突已保存并标记解决", L"Conflict resolved"));
                RefreshSelectedRepo(false);
            };
        });
        return;
    }
    if (action == "undo_conflict" && !conflictUndoStack_.empty()) {
        auto entry = conflictUndoStack_.back();
        conflictUndoStack_.pop_back();
        modalKind_ = ModalKind::None;
        DispatchTask([this, entry]() -> std::function<void()> {
            WriteFileUtf8(PathFromUtf8(entry.repoPath) / PathFromUtf8(entry.file), entry.previousContent);
            RunGit(entry.repoPath, {"reset", "--", entry.file}, false, 15000);
            return [this, entry]() {
                ShowToast(T(L"已撤回冲突解决", L"Reverted conflict resolution"));
                RefreshSelectedRepo(false);
            };
        });
        return;
    }
}

void NativeApp::HandleMouseMove(float x, float y) {
    mouseX_ = x;
    mouseY_ = y;
    if (dragMode_ == DragMode::ChangesDivider) {
        changesHeight_ = std::clamp(dragStartVal_ + (y - dragStartPos_), 150.0f, 520.0f);
        InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }
    if (dragMode_ == DragMode::DiffLeftBar || dragMode_ == DragMode::DiffRightBar) {
        D2D1_RECT_F track = (dragMode_ == DragMode::DiffLeftBar) ? diffLeftTrackRect_ : diffRightTrackRect_;
        D2D1_RECT_F thumb = (dragMode_ == DragMode::DiffLeftBar) ? diffLeftThumbRect_ : diffRightThumbRect_;
        float maxScroll = (dragMode_ == DragMode::DiffLeftBar) ? diffMaxScrollXLeft_ : diffMaxScrollXRight_;
        float avail = std::max(1.0f, RectW(track) - RectW(thumb));
        float next = std::clamp(dragStartVal_ + ((x - dragStartPos_) / avail) * maxScroll, 0.0f, maxScroll);
        if (dragMode_ == DragMode::DiffLeftBar) {
            diffScrollXLeft_ = next;
            if (diffSyncScroll_) diffScrollXRight_ = std::clamp(next, 0.0f, diffMaxScrollXRight_);
        } else {
            diffScrollXRight_ = next;
            if (diffSyncScroll_) diffScrollXLeft_ = std::clamp(next, 0.0f, diffMaxScrollXLeft_);
        }
        InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }
    std::string nextHover = HoverSignatureFor(hits_, x, y);
    if (nextHover != hoverKey_) {
        hoverKey_ = std::move(nextHover);
        InvalidateRect(hwnd_, nullptr, FALSE);
    }
}

void NativeApp::HandleMouseDown(float x, float y) {
    SetCapture(hwnd_);
    mouseX_ = x;
    mouseY_ = y;

    if (modalKind_ == ModalKind::None && activePage_ == PageId::Workspace) {
        if (!changesCollapsed_ && PointInRect(changesDividerRect_, x, y)) {
            dragMode_ = DragMode::ChangesDivider;
            dragStartPos_ = y;
            dragStartVal_ = changesHeight_;
            return;
        }
        if (diffSplit_) {
            if (PointInRect(diffLeftThumbRect_, x, y)) {
                dragMode_ = DragMode::DiffLeftBar;
                dragStartPos_ = x;
                dragStartVal_ = diffScrollXLeft_;
                return;
            }
            if (PointInRect(diffRightThumbRect_, x, y)) {
                dragMode_ = DragMode::DiffRightBar;
                dragStartPos_ = x;
                dragStartVal_ = diffScrollXRight_;
                return;
            }
        }
    }

    activeFocus_.clear();
    for (auto it = hits_.rbegin(); it != hits_.rend(); ++it) {
        if (PointInRect(it->rect, x, y)) {
            ExecuteAction(it->action, it->arg, it->index);
            return;
        }
    }
    if (accountPopupOpen_ || branchPopupOpen_ || footerMenuOpen_ || repoPickerOpen_) {
        accountPopupOpen_ = branchPopupOpen_ = footerMenuOpen_ = repoPickerOpen_ = false;
    }
    InvalidateRect(hwnd_, nullptr, FALSE);
}

void NativeApp::HandleMouseUp(float, float) {
    dragMode_ = DragMode::None;
    ReleaseCapture();
}

void NativeApp::HandleMouseWheel(float x, float y, int delta, bool horizontal, bool) {
    float step = -static_cast<float>(delta) / 120.0f * 48.0f;
    if (modalKind_ == ModalKind::ConflictCompare) {
        conflictScrollY_ = std::clamp(conflictScrollY_ + step, 0.0f, conflictMaxScrollY_);
        InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }
    if (modalKind_ != ModalKind::None) return;

    if (horizontal && PointInRect(diffPaneRect_, x, y) && diffSplit_) {
        float midX = (diffPaneRect_.left + diffPaneRect_.right) * 0.5f;
        if (x < midX) {
            diffScrollXLeft_ = std::clamp(diffScrollXLeft_ + step, 0.0f, diffMaxScrollXLeft_);
            if (diffSyncScroll_) diffScrollXRight_ = std::clamp(diffScrollXLeft_, 0.0f, diffMaxScrollXRight_);
        } else {
            diffScrollXRight_ = std::clamp(diffScrollXRight_ + step, 0.0f, diffMaxScrollXRight_);
            if (diffSyncScroll_) diffScrollXLeft_ = std::clamp(diffScrollXRight_, 0.0f, diffMaxScrollXLeft_);
        }
        InvalidateRect(hwnd_, nullptr, FALSE);
        return;
    }

    if (PointInRect(sidebarRect_, x, y)) {
        sidebarScrollY_ = std::clamp(sidebarScrollY_ + step, 0.0f, sidebarMaxScrollY_);
    } else if (activePage_ == PageId::Repos) {
        pageScrollY_ = std::clamp(pageScrollY_ + step, 0.0f, pageMaxScrollY_);
    } else if (activePage_ == PageId::Terminal && PointInRect(termBodyRect_, x, y)) {
        for (const auto& t : termTabs_) {
            if (t->id == activeTermTabId_) {
                std::lock_guard<std::mutex> lk(t->gridMutex);
                int maxOff = std::max(0, static_cast<int>(t->lines.size()) - t->rows);
                t->scrollOffset = std::clamp(t->scrollOffset + (delta > 0 ? 3 : -3), 0, maxOff);
                break;
            }
        }
    } else if (PointInRect(diffPaneRect_, x, y)) {
        diffScrollY_ = std::clamp(diffScrollY_ + step, 0.0f, diffMaxScrollY_);
    } else if (PointInRect(treePaneRect_, x, y)) {
        treeScrollY_ = std::clamp(treeScrollY_ + step, 0.0f, treeMaxScrollY_);
    } else if (PointInRect(leftRailRect_, x, y)) {
        leftRailScrollY_ = std::clamp(leftRailScrollY_ + step, 0.0f, leftRailMaxScrollY_);
    } else if (PointInRect(unstagedListRect_, x, y)) {
        unstagedScrollY_ = std::clamp(unstagedScrollY_ + step, 0.0f, unstagedMaxScrollY_);
    } else if (PointInRect(stagedListRect_, x, y)) {
        stagedScrollY_ = std::clamp(stagedScrollY_ + step, 0.0f, stagedMaxScrollY_);
    } else if (PointInRect(historyPaneRect_, x, y)) {
        historyScrollY_ = std::clamp(historyScrollY_ + step, 0.0f, historyMaxScrollY_);
    }
    InvalidateRect(hwnd_, nullptr, FALSE);
}

void NativeApp::HandleKeyDown(WPARAM vk) {
    bool ctrl = (GetKeyState(VK_CONTROL) & 0x8000) != 0;
    bool shift = (GetKeyState(VK_SHIFT) & 0x8000) != 0;

    if (ctrl && vk == 'K') { ExecuteAction("open_palette", "", -1); return; }
    if (ctrl && shift && vk == 'B') { ExecuteAction("toggle_inspector", "", -1); return; }
    if (ctrl && !shift && vk == 'B') { ExecuteAction("toggle_sidebar", "", -1); return; }
    if (vk == VK_F11) { ExecuteAction("toggle_native_fullscreen", "", -1); return; }
    if (vk == VK_ESCAPE) {
        if (modalKind_ != ModalKind::None) { ExecuteAction("close_modal", "", -1); return; }
        if (accountPopupOpen_ || branchPopupOpen_ || footerMenuOpen_ || repoPickerOpen_) {
            accountPopupOpen_ = branchPopupOpen_ = footerMenuOpen_ = repoPickerOpen_ = false;
            InvalidateRect(hwnd_, nullptr, FALSE);
            return;
        }
        if (diffFullscreen_) { diffFullscreen_ = false; InvalidateRect(hwnd_, nullptr, FALSE); return; }
    }

    if (activeFocus_ == "terminal" && activePage_ == PageId::Terminal) {
        if (ctrl && vk == 'C') { SendTerminalInput("\x03"); return; }
        if (ctrl && vk == 'V' && OpenClipboard(hwnd_)) {
            if (HANDLE hData = GetClipboardData(CF_UNICODETEXT)) {
                if (const wchar_t* psz = static_cast<const wchar_t*>(GlobalLock(hData))) {
                    SendTerminalInput(WideToUtf8(psz));
                    GlobalUnlock(hData);
                }
            }
            CloseClipboard();
            return;
        }
        SendTerminalKey(vk);
        return;
    }

    if (vk == VK_TAB) { CycleInputField(shift); return; }
    if (vk == VK_BACK) { BackspaceActiveInput(); return; }
    if (vk == VK_RETURN && (ctrl || modalKind_ != ModalKind::None)) { SubmitActiveInput(); return; }
    if (ctrl && vk == 'V' && OpenClipboard(hwnd_)) {
        if (HANDLE hData = GetClipboardData(CF_UNICODETEXT)) {
            if (const wchar_t* psz = static_cast<const wchar_t*>(GlobalLock(hData))) {
                AppendActiveInputText(psz);
                GlobalUnlock(hData);
            }
        }
        CloseClipboard();
    }
}

void NativeApp::HandleCharInput(wchar_t ch) {
    if (ch < 32) return;
    AppendActiveInputText(std::wstring(1, ch));
}

void NativeApp::HandleImeComposition(LPARAM lParam) {
    if (activeFocus_.empty()) return;
    HIMC himc = ImmGetContext(hwnd_);
    if (!himc) return;
    if (lParam & GCS_COMPSTR) {
        LONG bytes = ImmGetCompositionStringW(himc, GCS_COMPSTR, nullptr, 0);
        if (bytes > 0) {
            std::wstring buf(static_cast<size_t>(bytes) / sizeof(wchar_t), L'\0');
            ImmGetCompositionStringW(himc, GCS_COMPSTR, buf.data(), bytes);
            imeComp_ = buf;
        } else {
            imeComp_.clear();
        }
        InvalidateRect(hwnd_, nullptr, FALSE);
    }
    if (lParam & GCS_RESULTSTR) imeComp_.clear();
    ImmReleaseContext(hwnd_, himc);
}

void NativeApp::PaintBackgroundWallpaper(const ColorPalette& pal, float w, float h) {
    activeTarget_->Clear(pal.bg);
    if (!wallpaperBmp_) return;
    D2D1_SIZE_F bmpSz = wallpaperBmp_->GetSize();
    if (bmpSz.width <= 1.0f || bmpSz.height <= 1.0f) return;
    float scale = std::max(w / bmpSz.width, h / bmpSz.height);
    float dw = bmpSz.width * scale;
    float dh = bmpSz.height * scale;
    D2D1_RECT_F dst = D2D1::RectF((w - dw) * 0.5f, (h - dh) * 0.5f, (w + dw) * 0.5f, (h + dh) * 0.5f);
    float op = std::clamp(config_.settings.appearance.backgroundOpacity / 100.0f, 0.0f, 1.0f);
    activeTarget_->DrawBitmap(wallpaperBmp_, dst, op);
    float ov = std::clamp(config_.settings.appearance.backgroundOverlayOpacity / 100.0f, 0.0f, 0.9f);
    if (ov > 0.01f) {
        activeTarget_->FillRectangle(D2D1::RectF(0, 0, w, h),
                                     Brush(D2D1::ColorF(pal.bg.r, pal.bg.g, pal.bg.b, ov)));
    }
}

void NativeApp::Paint() {
    hits_.clear();
    const ColorPalette pal = CurrentPalette();
    PaintBackgroundWallpaper(pal, widthDip_, heightDip_);

    PaintTitleBar(pal, widthDip_);
    float sbW = sidebarCollapsed_ ? 56.0f : 246.0f;
    float bodyTop = kTitleBarH;
    float bodyBottom = heightDip_ - kStatusBarH;
    sidebarRect_ = D2D1::RectF(0, bodyTop, sbW, bodyBottom);
    PaintSidebar(pal, sidebarRect_);

    float contentX = sbW;
    if (activePage_ == PageId::Workspace || activePage_ == PageId::Terminal) {
        repoBarRect_ = D2D1::RectF(contentX, bodyTop, widthDip_, bodyTop + kRepoBarH);
        PaintRepoBar(pal, repoBarRect_);
        pageBodyRect_ = D2D1::RectF(contentX, bodyTop + kRepoBarH, widthDip_, bodyBottom);
    } else {
        repoBarRect_ = {};
        pageBodyRect_ = D2D1::RectF(contentX, bodyTop, widthDip_, bodyBottom);
    }

    if (activePage_ == PageId::Workspace) PaintWorkspacePage(pal, pageBodyRect_);
    else if (activePage_ == PageId::Repos) PaintReposPage(pal, pageBodyRect_);
    else if (activePage_ == PageId::Accounts) PaintAccountsPage(pal, pageBodyRect_);
    else if (activePage_ == PageId::Terminal) PaintTerminalPage(pal, pageBodyRect_);
    else if (activePage_ == PageId::Theme) PaintThemePage(pal, pageBodyRect_);
    else PaintSettingsPage(pal, pageBodyRect_);

    PaintStatusBar(pal, widthDip_, heightDip_);
    PaintPopupsAndModals(pal);
}

void NativeApp::PaintStatusBar(const ColorPalette& pal, float w, float h) {
    D2D1_RECT_F bar = D2D1::RectF(0, h - kStatusBarH, w, h);
    activeTarget_->FillRectangle(bar, Brush(pal.bgElevated));
    activeTarget_->DrawLine(D2D1::Point2F(0, bar.top), D2D1::Point2F(w, bar.top), Brush(pal.border), 1.0f);
    wchar_t metrics[180]{};
    std::swprintf(metrics, 180, L"纯 C++17 Direct2D 原生界面（零浏览器内核） · 重绘 %.2f ms · 同步 %.0f ms%ls",
                  lastPaintMs_, lastSyncMs_, busy_ ? L" · 同步中…" : L" · 就绪");
    DrawTextClipped(metrics, D2D1::RectF(12, bar.top, w * 0.62f, h), fmtSmall_, pal.faint);
    if (!toastMsg_.empty() && GetTickCount64() < toastExpireMs_) {
        DrawTextClipped(toastMsg_, D2D1::RectF(w * 0.62f, bar.top, w - 12, h), fmtSmall_,
                        toastError_ ? pal.danger : pal.success);
    }
}

void NativeApp::PaintPopupsAndModals(const ColorPalette& pal) {
    if (footerMenuOpen_) PaintSidebarFooterMenu(pal);
    if (repoPickerOpen_) PaintRepoPickerPopup(pal);
    if (accountPopupOpen_) PaintAccountPopup(pal);
    if (branchPopupOpen_) PaintBranchPopup(pal);
    if (modalKind_ == ModalKind::ConflictCompare) PaintConflictDialog(pal);
    else if (modalKind_ == ModalKind::CommandPalette) PaintCommandPalette(pal);
    else if (modalKind_ != ModalKind::None) PaintModalOverlay(pal);
}

void NativeApp::PaintAccountPopup(const ColorPalette& pal) {
    float w = 264.0f;
    float rowH = 38.0f;
    float h = std::max(60.0f, static_cast<float>(config_.accounts.size()) * rowH + 48.0f);
    D2D1_RECT_F pop = D2D1::RectF(accountBtnRect_.left, accountBtnRect_.bottom + 6,
                                  accountBtnRect_.left + w, accountBtnRect_.bottom + 6 + h);
    FillRoundRect(pop, 8.0f, pal.panelSolid);
    StrokeRoundRect(pop, 8.0f, pal.borderStrong, 1.2f);
    hits_.push_back({pop, "noop", "", -1});
    float y = pop.top + 8.0f;
    for (const auto& acc : config_.accounts) {
        D2D1_RECT_F rr = D2D1::RectF(pop.left + 8, y, pop.right - 8, y + rowH - 4);
        if (PointInRect(rr, mouseX_, mouseY_)) FillRoundRect(rr, 6.0f, pal.accentSoft);
        DrawTextClipped(Utf8ToWide(acc.name + " · " + ToUpperAscii(acc.authType)),
                        D2D1::RectF(rr.left + 8, rr.top + 2, rr.right - 8, rr.top + 19), fmtUiBold_, pal.textStrong);
        DrawTextClipped(Utf8ToWide(acc.email), D2D1::RectF(rr.left + 8, rr.top + 18, rr.right - 8, rr.top + 33),
                        fmtSmall_, pal.faint);
        hits_.push_back({rr, "switch_account", acc.id, -1});
        y += rowH;
    }
    DrawButton(D2D1::RectF(pop.left + 8, pop.bottom - 34, pop.right - 8, pop.bottom - 8),
               T(L"打开账号管理页…", L"Manage Accounts…"), "nav_accounts", "", -1, true);
}

void NativeApp::PaintBranchPopup(const ColorPalette& pal) {
    float w = 250.0f;
    float rowH = 30.0f;
    std::vector<const json*> localBranches;
    for (const auto& b : branches_) {
        if (b.value("type", "local") == "local") localBranches.push_back(&b);
        if (localBranches.size() >= 14) break;
    }
    float h = std::max(54.0f, static_cast<float>(localBranches.size()) * rowH + 16.0f);
    D2D1_RECT_F pop = D2D1::RectF(branchBtnRect_.left, branchBtnRect_.bottom + 6,
                                  branchBtnRect_.left + w, branchBtnRect_.bottom + 6 + h);
    FillRoundRect(pop, 8.0f, pal.panelSolid);
    StrokeRoundRect(pop, 8.0f, pal.borderStrong, 1.2f);
    hits_.push_back({pop, "noop", "", -1});
    float y = pop.top + 8.0f;
    for (const json* bp : localBranches) {
        std::string bn = bp->value("shortName", "");
        bool cur = bp->value("isCurrent", false);
        D2D1_RECT_F rr = D2D1::RectF(pop.left + 8, y, pop.right - 8, y + rowH - 2);
        if (cur) FillRoundRect(rr, 6.0f, pal.accentSoft);
        else if (PointInRect(rr, mouseX_, mouseY_)) FillRoundRect(rr, 6.0f, pal.panelHover);
        DrawTextClipped((cur ? L"✓ " : L"⑂ ") + Utf8ToWide(bn), ShrinkRect(rr, 8, 0),
                        cur ? fmtUiBold_ : fmtUi_, cur ? pal.accent : pal.textStrong);
        hits_.push_back({rr, "checkout_branch", bn, -1});
        y += rowH;
    }
}

void NativeApp::PaintModalOverlay(const ColorPalette& pal) {
    D2D1_RECT_F screen = D2D1::RectF(0, 0, widthDip_, heightDip_);
    activeTarget_->FillRectangle(screen, Brush(Hex(0x000000, pal.isDark ? 0.56f : 0.36f)));
    hits_.push_back({screen, "close_modal", "", -1});

    float mw = 480.0f;
    float mh = (modalKind_ == ModalKind::EnvDoctor) ? 310.0f : 276.0f;
    D2D1_RECT_F box = D2D1::RectF((widthDip_ - mw) * 0.5f, (heightDip_ - mh) * 0.5f,
                                  (widthDip_ + mw) * 0.5f, (heightDip_ + mh) * 0.5f);
    FillRoundRect(box, 10.0f, pal.panelSolid);
    StrokeRoundRect(box, 10.0f, pal.borderStrong, 1.3f);
    hits_.push_back({box, "noop", "", -1});

    if (modalKind_ == ModalKind::CreateWorktree) {
        DrawTextClipped(wtPendingPatch_.empty() ? T(L"新建隔离 Worktree", L"Create Worktree")
                                                : T(L"提取代码块到 Worktree", L"Split Chunk to Worktree"),
                        D2D1::RectF(box.left + 20, box.top + 14, box.right - 48, box.top + 40),
                        fmtTitle_, pal.textStrong);
        DrawButton(D2D1::RectF(box.right - 40, box.top + 14, box.right - 16, box.top + 38), L"×", "close_modal");
        float px = box.left + 20;
        float py = box.top + 56;
        for (const auto& acc : config_.accounts) {
            float bw = std::clamp(static_cast<float>(acc.name.size()) * 11.0f + 22.0f, 70.0f, 140.0f);
            if (px + bw > box.right - 20) { px = box.left + 20; py += 30; }
            DrawButton(D2D1::RectF(px, py, px + bw, py + 26), Utf8ToWide(acc.name),
                       "modal_pick_wt_acct", acc.id, -1, false, acc.id == wtAccountId_);
            px += bw + 6;
        }
        DrawTextClipped(T(L"新分支名称（自动带账号前缀）", L"New Branch Name"),
                        D2D1::RectF(box.left + 20, py + 38, box.right - 20, py + 56), fmtSmall_, pal.muted);
        DrawInputBox(D2D1::RectF(box.left + 20, py + 58, box.right - 20, py + 90),
                     wtBranchInput_, L"wt/feature", "wt_branch", activeFocus_ == "wt_branch");
        DrawButton(D2D1::RectF(box.right - 184, box.bottom - 46, box.right - 110, box.bottom - 14),
                   T(L"取消", L"Cancel"), "close_modal");
        DrawButton(D2D1::RectF(box.right - 102, box.bottom - 46, box.right - 20, box.bottom - 14),
                   wtPendingPatch_.empty() ? T(L"创建", L"Create") : T(L"提取并创建", L"Extract"),
                   "confirm_create_wt", "", -1, true);
    } else if (modalKind_ == ModalKind::CreateBranch) {
        DrawTextClipped(T(L"新建并切换分支", L"Create Branch"),
                        D2D1::RectF(box.left + 20, box.top + 14, box.right - 48, box.top + 40),
                        fmtTitle_, pal.textStrong);
        DrawButton(D2D1::RectF(box.right - 40, box.top + 14, box.right - 16, box.top + 38), L"×", "close_modal");
        DrawTextClipped(T(L"新分支名称", L"Branch Name"),
                        D2D1::RectF(box.left + 20, box.top + 54, box.right - 20, box.top + 72), fmtSmall_, pal.muted);
        DrawInputBox(D2D1::RectF(box.left + 20, box.top + 74, box.right - 20, box.top + 106),
                     newBranchInput_, L"feat/my-branch", "new_branch", activeFocus_ == "new_branch");
        DrawTextClipped(T(L"起点提交 / 分支（留空为当前 HEAD）", L"Base Ref (optional)"),
                        D2D1::RectF(box.left + 20, box.top + 120, box.right - 20, box.top + 138), fmtSmall_, pal.muted);
        DrawInputBox(D2D1::RectF(box.left + 20, box.top + 140, box.right - 20, box.top + 172),
                     newBranchBaseInput_, L"HEAD", "new_branch_base", activeFocus_ == "new_branch_base");
        DrawButton(D2D1::RectF(box.right - 184, box.bottom - 46, box.right - 110, box.bottom - 14),
                   T(L"取消", L"Cancel"), "close_modal");
        DrawButton(D2D1::RectF(box.right - 102, box.bottom - 46, box.right - 20, box.bottom - 14),
                   T(L"创建切换", L"Create"), "confirm_create_branch", "", -1, true);
    } else if (modalKind_ == ModalKind::EnvDoctor) {
        DrawTextClipped(T(L"Git 环境检测诊断", L"Environment Doctor"),
                        D2D1::RectF(box.left + 20, box.top + 14, box.right - 48, box.top + 40),
                        fmtTitle_, pal.textStrong);
        DrawButton(D2D1::RectF(box.right - 40, box.top + 14, box.right - 16, box.top + 38), L"×", "close_modal");
        float y = box.top + 58.0f;
        DrawTextClipped(L"Git Global user.name: " + Utf8ToWide(envStatus_.value("userName", "-")),
                        D2D1::RectF(box.left + 20, y, box.right - 20, y + 24), fmtUi_, pal.textStrong);
        y += 28;
        DrawTextClipped(L"Git Global user.email: " + Utf8ToWide(envStatus_.value("userEmail", "-")),
                        D2D1::RectF(box.left + 20, y, box.right - 20, y + 24), fmtUi_, pal.textStrong);
        y += 28;
        DrawTextClipped(L"Credential Helper: " + Utf8ToWide(envStatus_.value("credentialHelper", "-")),
                        D2D1::RectF(box.left + 20, y, box.right - 20, y + 24), fmtUi_, pal.textStrong);
        DrawButton(D2D1::RectF(box.right - 102, box.bottom - 46, box.right - 20, box.bottom - 14),
                   T(L"关闭", L"Close"), "close_modal", "", -1, true);
    }
}

bool NativeApp::RunSmokeRender(const std::string& repoPath, const std::string& outPngPath,
                               const std::string& pageName) {
    if (!EnsureDeviceIndependentResources()) return false;
    std::string envCfg = GetEnvUtf8("GIT_SWITCHER_V2_CONFIG");
    config_ = envCfg.empty() ? Config{} : Config::Load(envCfg);
    config_.settings.theme = "sepia";
    Account demoAcc;
    demoAcc.id = "demo-1";
    demoAcc.name = "Demo Dev";
    demoAcc.githubUser = "demo-dev";
    demoAcc.gitName = "Demo Dev";
    demoAcc.email = "demo@example.com";
    demoAcc.authType = "https";
    demoAcc.isDefault = true;
    demoAcc.branchPrefix = "wt/";
    if (config_.accounts.empty()) config_.accounts.push_back(demoAcc);
    LoadAccountToDraft(config_.accounts.front());

    repos_.push_back(RepoInfoJson(repoPath, config_, true));
    selectedRepoIndex_ = 0;
    openRepoPaths_.push_back(repoPath);
    status_ = RepoStatusJson(repoPath);
    files_.clear();
    if (status_.contains("files") && status_["files"].is_array()) {
        for (const auto& f : status_["files"]) files_.push_back(f);
    }
    json wts = RepoWorktreesJson(repoPath);
    if (wts.contains("worktrees") && wts["worktrees"].is_array()) {
        for (const auto& w : wts["worktrees"]) worktrees_.push_back(w);
    }
    json br = RepoBranchesJson(repoPath);
    if (br.contains("branches") && br["branches"].is_array()) {
        for (const auto& b : br["branches"]) branches_.push_back(b);
    }
    json hist = RepoHistoryJson(repoPath, "all", 120);
    if (hist.contains("rows") && hist["rows"].is_array()) {
        for (const auto& r : hist["rows"]) historyRows_.push_back(r);
    }
    if (!files_.empty()) {
        selectedFileIndex_ = 0;
        std::string f = files_[0].value("path", "");
        json d = RepoDiffJson(repoPath, false, f);
        diffModel_ = ParseDiffModel(f, false, d.value("diff", ""));
    }

    if (pageName == "accounts") activePage_ = PageId::Accounts;
    else if (pageName == "repos") activePage_ = PageId::Repos;
    else if (pageName == "theme") activePage_ = PageId::Theme;
    else if (pageName == "settings") activePage_ = PageId::Settings;
    else if (pageName == "terminal") activePage_ = PageId::Terminal;
    else activePage_ = PageId::Workspace;

    widthDip_ = 1460.0f;
    heightDip_ = 900.0f;
    IWICImagingFactory* wic = nullptr;
    IWICBitmap* bitmap = nullptr;
    ID2D1RenderTarget* wicTarget = nullptr;
    IWICStream* stream = nullptr;
    IWICBitmapEncoder* encoder = nullptr;
    IWICBitmapFrameEncode* frame = nullptr;
    bool ok = false;

    if (SUCCEEDED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER,
                                   __uuidof(IWICImagingFactory), reinterpret_cast<void**>(&wic))) &&
        SUCCEEDED(wic->CreateBitmap(1460, 900, GUID_WICPixelFormat32bppPBGRA,
                                    WICBitmapCacheOnLoad, &bitmap)) &&
        SUCCEEDED(d2dFactory_->CreateWicBitmapRenderTarget(bitmap, D2D1::RenderTargetProperties(), &wicTarget))) {
        wicTarget->SetTextAntialiasMode(D2D1_TEXT_ANTIALIAS_MODE_CLEARTYPE);
        activeTarget_ = wicTarget;
        wicTarget->BeginDraw();
        Paint();
        HRESULT hr = wicTarget->EndDraw();
        activeTarget_ = nullptr;
        SafeRelease(solidBrush_);

        std::wstring outW = Utf8ToWide(outPngPath);
        if (SUCCEEDED(hr) &&
            SUCCEEDED(wic->CreateStream(&stream)) &&
            SUCCEEDED(stream->InitializeFromFilename(outW.c_str(), GENERIC_WRITE)) &&
            SUCCEEDED(wic->CreateEncoder(GUID_ContainerFormatPng, nullptr, &encoder)) &&
            SUCCEEDED(encoder->Initialize(stream, WICBitmapEncoderNoCache)) &&
            SUCCEEDED(encoder->CreateNewFrame(&frame, nullptr)) &&
            SUCCEEDED(frame->Initialize(nullptr)) &&
            SUCCEEDED(frame->SetSize(1460, 900))) {
            WICPixelFormatGUID fmt = GUID_WICPixelFormat32bppPBGRA;
            frame->SetPixelFormat(&fmt);
            frame->WriteSource(bitmap, nullptr);
            frame->Commit();
            encoder->Commit();
            ok = true;
        }
    }

    SafeRelease(frame);
    SafeRelease(encoder);
    SafeRelease(stream);
    SafeRelease(wicTarget);
    SafeRelease(bitmap);
    SafeRelease(wic);
    return ok;
}

}  // namespace gs::native
