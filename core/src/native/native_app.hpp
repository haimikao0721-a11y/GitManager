#pragma once

#include "../common.hpp"
#include "../config.hpp"
#include "../git.hpp"
#include "../platform.hpp"
#include "../terminal.hpp"
#include "../watcher.hpp"

#include <d2d1.h>
#include <dwrite.h>
#include <dwmapi.h>
#include <imm.h>
#include <wincodec.h>

#include <atomic>
#include <deque>
#include <functional>
#include <future>
#include <memory>
#include <mutex>
#include <set>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

namespace gs::native {

constexpr UINT WM_APP_TASK_DONE = WM_APP + 101;
constexpr UINT WM_APP_WATCHER_EVENT = WM_APP + 102;
constexpr UINT WM_APP_TERM_DATA = WM_APP + 103;

enum class PageId { Workspace, Repos, Accounts, Terminal, Theme, Settings };
enum class ThemeKind { Dark, Light, Sepia };
enum class LeftRailTab { Branches, Worktrees, Stashes, Account };
enum class InspectorTab { Diff, Commit, Tree };
enum class ConflictChoice { Unresolved, Ours, Theirs, Both, TheirsFirst };

struct ColorPalette {
    D2D1_COLOR_F bg;
    D2D1_COLOR_F bgElevated;
    D2D1_COLOR_F panel;
    D2D1_COLOR_F panelSolid;
    D2D1_COLOR_F panelSoft;
    D2D1_COLOR_F panelHover;
    D2D1_COLOR_F inputBg;
    D2D1_COLOR_F border;
    D2D1_COLOR_F borderStrong;
    D2D1_COLOR_F text;
    D2D1_COLOR_F textStrong;
    D2D1_COLOR_F muted;
    D2D1_COLOR_F faint;
    D2D1_COLOR_F accent;
    D2D1_COLOR_F accentFg;
    D2D1_COLOR_F accentSoft;
    D2D1_COLOR_F accentBorder;
    D2D1_COLOR_F success;
    D2D1_COLOR_F successSoft;
    D2D1_COLOR_F danger;
    D2D1_COLOR_F dangerSoft;
    D2D1_COLOR_F warning;
    D2D1_COLOR_F warningSoft;
    D2D1_COLOR_F diffAddBg;
    D2D1_COLOR_F diffDelBg;
    D2D1_COLOR_F diffHunkBg;
    bool isDark = false;
};

struct HitTarget {
    D2D1_RECT_F rect{};
    std::string action;
    std::string arg;
    int index = -1;
};

struct DiffUnifiedLine {
    char kind = ' ';  // ' ', '+', '-', '\\'
    std::string oldNum;
    std::string newNum;
    std::string text;
};

struct DiffSplitCell {
    bool present = false;
    char kind = ' ';  // ' ', '+', '-'
    std::string num;
    std::string text;
};

struct DiffSplitRow {
    bool isMeta = false;
    std::string metaText;
    DiffSplitCell left;
    DiffSplitCell right;
};

struct DiffHunkModel {
    std::string header;
    std::string patchText;
    std::vector<DiffUnifiedLine> unified;
    std::vector<DiffSplitRow> split;
};

struct DiffSectionModel {
    std::vector<std::string> headers;
    std::vector<DiffHunkModel> hunks;
};

struct DiffModel {
    std::string file;
    bool staged = false;
    bool binary = false;
    std::string raw;
    std::vector<DiffSectionModel> sections;
    int lineCount = 0;
    float totalSplitH = 0.0f;
    float totalUnifiedH = 0.0f;
    float maxCharsLeft = 20.0f;
    float maxCharsRight = 20.0f;
};

struct ConflictSegment {
    bool isConflict = false;
    int conflictIndex = 0;
    std::string oursLabel;
    std::string theirsLabel;
    std::vector<std::string> contextLines;
    std::vector<std::string> ours;
    std::vector<std::string> base;
    std::vector<std::string> theirs;
    std::vector<std::string> rawLines;
    ConflictChoice choice = ConflictChoice::Unresolved;
};

struct ConflictUndoEntry {
    std::string repoPath;
    std::string file;
    std::string previousContent;
};

struct TreeEntryNode {
    std::string name;
    std::string path;
    bool isDir = false;
    size_t size = 0;
    int depth = 0;
};

struct TermCell {
    wchar_t ch = L' ';
    int fgIdx = 7;   // 0..15 ANSI palette, -1 default
    int bgIdx = -1;  // -1 default
    bool bold = false;
};

struct NativeTerminalTab {
    std::string id;
    std::string title;
    std::string repoPath;
    std::string cwd;
    std::string shell = "auto";
    std::shared_ptr<TerminalSession> session;
    int cols = 110;
    int rows = 30;
    int curCol = 0;
    int curRow = 0;
    int scrollOffset = 0;
    int curFg = -1;
    int curBg = -1;
    bool curBold = false;
    int escState = 0;  // 0=normal, 1=ESC, 2=CSI, 3=OSC
    std::string escBuf;
    std::vector<std::vector<TermCell>> lines;  // scrollback + active screen
    std::thread readerThread;
    std::atomic<bool> stopReader{false};
    std::mutex gridMutex;
    bool exited = false;
};

// Shared utility helpers (defined in native_app.cpp)
constexpr float kDiffRowH = 20.0f;
constexpr float kDiffGutterW = 42.0f;

template <typename T>
inline void SafeRelease(T*& ptr) {
    if (ptr) {
        ptr->Release();
        ptr = nullptr;
    }
}

D2D1_COLOR_F Hex(uint32_t rgb, float a = 1.0f);
bool ParseHexColor(const std::string& hex, uint32_t& outRgb);
bool PointInRect(const D2D1_RECT_F& r, float x, float y);
D2D1_RECT_F ShrinkRect(const D2D1_RECT_F& r, float dx, float dy);
float RectW(const D2D1_RECT_F& r);
float RectH(const D2D1_RECT_F& r);
std::string ToUpperAscii(std::string s);
std::string SanitizeBranchSlug(const std::string& raw);
D2D1_COLOR_F LaneColor(int colorIdx, bool dark);
DiffModel ParseDiffModel(const std::string& file, bool staged, const std::string& diffText);
std::string PickFolderNative(HWND owner, const wchar_t* title);
std::string PickImageFileNative(HWND owner, const wchar_t* title);

class NativeApp {
public:
    NativeApp();
    ~NativeApp();

    bool InitWindow(HINSTANCE hInstance, int nCmdShow, const std::string& initialRepo = {});
    int RunMessageLoop();
    bool RunSmokeRender(const std::string& repoPath, const std::string& outPngPath,
                        const std::string& pageName = "workspace");

    // Rendering primitives used across modular UI files
    ColorPalette CurrentPalette() const;
    ID2D1SolidColorBrush* Brush(const D2D1_COLOR_F& color);
    void FillRoundRect(const D2D1_RECT_F& r, float radius, const D2D1_COLOR_F& color);
    void StrokeRoundRect(const D2D1_RECT_F& r, float radius, const D2D1_COLOR_F& color, float strokeWidth = 1.0f);
    void DrawTextClipped(const std::wstring& text, const D2D1_RECT_F& r, IDWriteTextFormat* fmt,
                         const D2D1_COLOR_F& color, bool ellipsis = true);
    void DrawButton(const D2D1_RECT_F& r, const std::wstring& label, const std::string& action,
                    const std::string& arg = {}, int index = -1, bool primary = false,
                    bool active = false, bool danger = false, bool disabled = false);
    void DrawBadge(const D2D1_RECT_F& r, const std::wstring& label, const D2D1_COLOR_F& bg,
                   const D2D1_COLOR_F& border, const D2D1_COLOR_F& fg);
    void DrawSwitch(const D2D1_RECT_F& r, bool on, const std::string& action, const std::string& arg = {},
                    int index = -1);
    void DrawInputBox(const D2D1_RECT_F& r, const std::wstring& value, const std::wstring& placeholder,
                      const std::string& focusKey, bool focused, bool mono = false);
    void DrawScrollbarV(const D2D1_RECT_F& area, float scrollY, float maxScrollY, float contentH);

private:
    static LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam);
    LRESULT HandleMessage(UINT msg, WPARAM wParam, LPARAM lParam);

    bool EnsureDeviceIndependentResources();
    bool EnsureRenderTarget();
    void DiscardDeviceResources();
    void UpdateDwmTheme();
    void UpdateDpi(UINT dpi);
    void EnsureWallpaperLoaded();

    void Paint();
    void PaintBackgroundWallpaper(const ColorPalette& pal, float w, float h);
    void PaintTitleBar(const ColorPalette& pal, float w);
    void PaintSidebar(const ColorPalette& pal, const D2D1_RECT_F& bounds);
    void PaintSidebarFooterMenu(const ColorPalette& pal);
    void PaintRepoBar(const ColorPalette& pal, const D2D1_RECT_F& bounds);
    void PaintRepoPickerPopup(const ColorPalette& pal);
    void PaintWorkspacePage(const ColorPalette& pal, const D2D1_RECT_F& bounds);
    void PaintSideInspector(const ColorPalette& pal, const D2D1_RECT_F& bounds);
    void PaintDiffContent(const ColorPalette& pal, const D2D1_RECT_F& bounds, const DiffModel& model,
                          bool allowHunkActions);
    void PaintReposPage(const ColorPalette& pal, const D2D1_RECT_F& bounds);
    void PaintAccountsPage(const ColorPalette& pal, const D2D1_RECT_F& bounds);
    void PaintThemePage(const ColorPalette& pal, const D2D1_RECT_F& bounds);
    void PaintSettingsPage(const ColorPalette& pal, const D2D1_RECT_F& bounds);
    void PaintTerminalPage(const ColorPalette& pal, const D2D1_RECT_F& bounds);
    void PaintStatusBar(const ColorPalette& pal, float w, float h);
    void PaintPopupsAndModals(const ColorPalette& pal);
    void PaintAccountPopup(const ColorPalette& pal);
    void PaintBranchPopup(const ColorPalette& pal);
    void PaintModalOverlay(const ColorPalette& pal);
    void PaintConflictDialog(const ColorPalette& pal);
    void PaintCommandPalette(const ColorPalette& pal);

    void DispatchTask(std::function<std::function<void()>()> work);
    void DrainCompletedTasks();

    void BootstrapAsync(const std::string& initialRepo);
    void SelectRepo(const std::string& repoPath);
    void SelectRepoIndex(int index);
    void CloseRepoTab(const std::string& repoPath);
    void RefreshSelectedRepo(bool includeHistory = true, bool statusOnly = false);
    void ApplyWorkingTreeStatus(const json& status);
    void LoadDiffForSelectedFile();
    void LoadCommitDetails(const std::string& hash);
    void LoadCommitFileDiff(const std::string& hash, const std::string& file);
    void LoadRepoTree();
    void LoadRepoTreeFile(const std::string& file);
    void LoadSettingsSecurityInfo();
    void OpenConflictCompare(const std::string& file);
    void SwitchWatcherTo(const std::string& repoPath);
    void StopWatcherThread();
    void ExecuteAction(const std::string& action, const std::string& arg, int index);
    bool HandleTerminalAction(const std::string& action, const std::string& arg, int index);
    bool HandlePageAction(const std::string& action, const std::string& arg, int index);
    void ShowToast(const std::wstring& msg, bool isError = false);

    // ConPTY embedded terminal methods (native_terminal.cpp)
    void CreateTerminalTab(const std::string& repoPath, const std::string& shell = "auto");
    void CloseTerminalTab(const std::string& id);
    void CloseAllTerminalTabs();
    void ProcessTerminalOutput(const std::string& tabId, const std::string& bytes);
    void SendTerminalInput(const std::string& utf8);
    void SendTerminalKey(WPARAM vk);
    void ResizeActiveTerminal(int cols, int rows);

    // Input & editing
    std::wstring* ActiveInputPtr();
    void AppendActiveInputText(const std::wstring& text);
    void BackspaceActiveInput();
    void SubmitActiveInput();
    void CycleInputField(bool reverse);

    void HandleMouseMove(float x, float y);
    void HandleMouseDown(float x, float y);
    void HandleMouseUp(float x, float y);
    void HandleMouseWheel(float x, float y, int delta, bool horizontal, bool shiftDown);
    void HandleKeyDown(WPARAM vk);
    void HandleCharInput(wchar_t ch);
    void HandleImeComposition(LPARAM lParam);

    // Helpers
    std::wstring T(const wchar_t* zh, const wchar_t* en) const;
    bool IsEn() const;
    ThemeKind CurrentThemeKind() const;
    void SetThemeKind(ThemeKind kind);
    void LoadAccountToDraft(const Account& acc);
    void LoadNewAccountDraft();
    std::vector<const json*> VisibleHistoryRows() const;
    const json* CurrentRepo() const;

    HINSTANCE hInstance_ = nullptr;
    HWND hwnd_ = nullptr;
    float dpiScale_ = 1.0f;
    float widthDip_ = 1440.0f;
    float heightDip_ = 900.0f;
    bool nativeFullscreen_ = false;
    WINDOWPLACEMENT savedPlacement_{};

    ID2D1Factory* d2dFactory_ = nullptr;
    IDWriteFactory* dwriteFactory_ = nullptr;
    ID2D1HwndRenderTarget* hwndTarget_ = nullptr;
    ID2D1RenderTarget* activeTarget_ = nullptr;
    ID2D1SolidColorBrush* solidBrush_ = nullptr;
    ID2D1Bitmap* wallpaperBmp_ = nullptr;
    std::string wallpaperLoadedPath_;

    IDWriteTextFormat* fmtUi_ = nullptr;
    IDWriteTextFormat* fmtUiBold_ = nullptr;
    IDWriteTextFormat* fmtSmall_ = nullptr;
    IDWriteTextFormat* fmtSmallCenter_ = nullptr;
    IDWriteTextFormat* fmtTitle_ = nullptr;
    IDWriteTextFormat* fmtMono_ = nullptr;
    IDWriteTextFormat* fmtMonoRight_ = nullptr;
    IDWriteTextFormat* fmtTerm_ = nullptr;

    // Navigation & Shell
    PageId activePage_ = PageId::Workspace;
    bool sidebarCollapsed_ = false;
    bool sidebarSearchOpen_ = false;
    std::wstring sidebarQuery_;
    std::string sidebarDriveFilter_ = "all";
    std::unordered_map<std::string, bool> collapsedDrives_;
    bool footerMenuOpen_ = false;
    bool repoPickerOpen_ = false;
    std::wstring repoPickerQuery_;
    bool accountPopupOpen_ = false;
    bool branchPopupOpen_ = false;
    bool diffFullscreen_ = false;
    bool busy_ = false;
    double lastPaintMs_ = 0.0;
    double lastSyncMs_ = 0.0;

    // Open repository tabs (RepoBar)
    std::vector<std::string> openRepoPaths_;
    float repoBarScrollX_ = 0.0f;

    // Active Input Focus Key ("", "commit", "sidebar_search", "palette", "wt_branch",
    // "acc_name", "acc_gh", "acc_gitname", "acc_email", "acc_https", "acc_sshhost",
    // "acc_sshkey", "acc_prefix", "acc_wtroot", "stash_msg", "new_branch",
    // "repos_search", "proxy_git", "editor_cmd", "term_cmd", "new_repo_name",
    // "combo_name", "bg_url", etc.)
    std::string activeFocus_;
    std::wstring imeComp_;

    // Modals & Overlays
    enum class ModalKind { None, CreateWorktree, CreateBranch, ConflictCompare, CommandPalette, EnvDoctor, NewRepo };
    ModalKind modalKind_ = ModalKind::None;
    std::wstring wtBranchInput_;
    std::string wtAccountId_;
    std::string wtPendingPatch_;
    bool wtSourceStaged_ = false;

    std::wstring newBranchInput_;
    std::wstring newBranchBaseInput_;
    bool newBranchSwitch_ = true;

    std::wstring paletteQuery_;
    int paletteActiveIdx_ = 0;

    // Workspace 3-col + Inspector
    LeftRailTab leftRailTab_ = LeftRailTab::Branches;
    bool changesCollapsed_ = false;
    float changesHeight_ = 256.0f;
    bool inspectorOpen_ = true;
    float inspectorRatio_ = 0.46f;
    InspectorTab inspectorTab_ = InspectorTab::Diff;
    std::string historyFilter_ = "all";  // "all" or "current"

    std::wstring commitText_;
    bool commitAndPush_ = false;
    std::wstring stashMsgInput_;
    std::set<std::string> selectedUnstaged_;
    std::set<std::string> selectedStaged_;

    // Diff & Inspector state
    bool diffSplit_ = true;
    bool diffSyncScroll_ = true;
    bool diffModeStaged_ = false;
    DiffModel diffModel_;
    std::unordered_map<std::string, DiffModel> diffCache_;
    std::string selectedCommitHash_;
    json commitDetails_ = json::object();
    std::string commitSelectedFile_;
    DiffModel commitFileDiff_;
    std::vector<TreeEntryNode> treeAllEntries_;
    std::set<std::string> treeExpandedDirs_;
    std::string selectedTreeFile_;
    std::string treeFileContent_;

    // Conflict Compare state
    std::string conflictFile_;
    std::string conflictRawContent_;
    std::vector<ConflictSegment> conflictSegments_;
    std::vector<ConflictUndoEntry> conflictUndoStack_;
    float conflictScrollY_ = 0.0f;
    float conflictMaxScrollY_ = 0.0f;

    // Config & Backend Repo Data
    std::string configPath_;
    Config config_;
    std::vector<json> repos_;
    int selectedRepoIndex_ = -1;
    std::vector<json> worktrees_;
    std::vector<json> branches_;
    std::vector<json> stashes_;
    json status_ = json::object();
    std::vector<json> files_;
    int selectedFileIndex_ = -1;
    std::vector<json> historyRows_;
    std::string lastHistoryKey_;
    std::atomic<uint64_t> repoEpoch_{0};
    bool fullRefreshInFlight_ = false;
    bool statusRefreshQueued_ = false;
    uint64_t statusEpoch_ = 0;
    std::atomic<uint64_t> diffEpoch_{0};

    // Accounts / Repos / Settings / Env / Theme Page Draft State
    std::string editingAccId_;
    std::wstring accNameInput_;
    std::wstring accGithubInput_;
    std::wstring accGitNameInput_;
    std::wstring accEmailInput_;
    std::wstring accHttpsUserInput_;
    std::wstring accSshHostInput_;
    std::wstring accSshKeyInput_;
    std::wstring accPrefixInput_;
    std::wstring accWtRootInput_;
    std::string accProtoInput_ = "https";
    std::string accQuickMode_ = "safe";
    bool accIsDefault_ = false;

    std::wstring reposSearchInput_;
    std::string reposAccountFilter_ = "all";
    std::wstring newRepoNameInput_;
    std::wstring newRepoDescInput_;
    bool newRepoPrivate_ = true;

    std::wstring editorInput_;
    std::wstring terminalInput_;
    std::wstring gitProxyInput_;
    std::wstring sysProxyInput_;
    json credentials_ = json::array();
    json sshInfo_ = json::object();
    json envStatus_ = json::object();

    std::wstring themeComboNameInput_;
    std::wstring themeBgUrlInput_;

    // Embedded ConPTY Terminals
    std::vector<std::shared_ptr<NativeTerminalTab>> termTabs_;
    std::string activeTermTabId_;
    std::string preferredShell_ = "auto";

    // Scroll Offsets & Bounds
    float sidebarScrollY_ = 0.0f, sidebarMaxScrollY_ = 0.0f;
    float leftRailScrollY_ = 0.0f, leftRailMaxScrollY_ = 0.0f;
    float unstagedScrollY_ = 0.0f, unstagedMaxScrollY_ = 0.0f;
    float stagedScrollY_ = 0.0f, stagedMaxScrollY_ = 0.0f;
    float historyScrollY_ = 0.0f, historyMaxScrollY_ = 0.0f;
    float diffScrollY_ = 0.0f, diffMaxScrollY_ = 0.0f;
    float diffScrollXLeft_ = 0.0f, diffMaxScrollXLeft_ = 0.0f;
    float diffScrollXRight_ = 0.0f, diffMaxScrollXRight_ = 0.0f;
    float treeScrollY_ = 0.0f, treeMaxScrollY_ = 0.0f;
    float pageScrollY_ = 0.0f, pageMaxScrollY_ = 0.0f;

    // Layout Hit Rects
    D2D1_RECT_F sidebarRect_{};
    D2D1_RECT_F repoBarRect_{};
    D2D1_RECT_F pageBodyRect_{};
    D2D1_RECT_F leftRailRect_{};
    D2D1_RECT_F unstagedListRect_{};
    D2D1_RECT_F stagedListRect_{};
    D2D1_RECT_F changesDividerRect_{};
    D2D1_RECT_F historyPaneRect_{};
    D2D1_RECT_F inspectorRect_{};
    D2D1_RECT_F diffPaneRect_{};
    D2D1_RECT_F treePaneRect_{};
    D2D1_RECT_F termBodyRect_{};
    D2D1_RECT_F diffLeftTrackRect_{};
    D2D1_RECT_F diffRightTrackRect_{};
    D2D1_RECT_F diffLeftThumbRect_{};
    D2D1_RECT_F diffRightThumbRect_{};
    D2D1_RECT_F accountBtnRect_{};
    D2D1_RECT_F branchBtnRect_{};
    D2D1_RECT_F footerMenuBtnRect_{};
    D2D1_RECT_F repoPickerBtnRect_{};

    enum class DragMode { None, DiffLeftBar, DiffRightBar, ChangesDivider };
    DragMode dragMode_ = DragMode::None;
    float dragStartPos_ = 0.0f;
    float dragStartVal_ = 0.0f;

    float mouseX_ = -1.0f;
    float mouseY_ = -1.0f;
    std::string hoverKey_;
    std::vector<HitTarget> hits_;

    std::wstring toastMsg_;
    bool toastError_ = false;
    ULONGLONG toastExpireMs_ = 0;

    std::mutex taskMutex_;
    std::deque<std::function<void()>> completedTasks_;

    std::shared_ptr<RepoWatcher> watcher_;
    std::thread watcherBridge_;
    std::atomic<bool> stopWatcherBridge_{false};
};

}  // namespace gs::native
