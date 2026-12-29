#pragma once

#include "../rpc_engine.hpp"
#include "../thread_pool.hpp"
#include "webview2_min.hpp"

#include <d2d1.h>
#include <dwrite.h>
#include <dwmapi.h>
#include <shellapi.h>
#include <wincodec.h>
#include <winreg.h>

#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <unordered_map>

namespace gs::native {

constexpr UINT WM_APP_WV_POST_JSON = WM_APP + 201;
constexpr UINT WM_APP_TRAY = WM_APP + 202;
constexpr UINT WM_APP_WV_POST_JSON_DIRECT = WM_APP + 203;
constexpr UINT WM_APP_OPEN_WINDOW = WM_APP + 204;

class WebView2Host {
public:
    explicit WebView2Host(bool secondary = false, std::string profileSuffix = {});
    ~WebView2Host();

    static bool IsRuntimeAvailable();
    static void OpenNewWindow(HINSTANCE hInstance, const std::string& initialRepo = {},
                               const std::string& route = {});
    bool InitAndShow(HINSTANCE hInstance, int nCmdShow, const std::string& initialRepo = {},
                      const std::string& route = {});
    int RunMessageLoop();
    bool RenderSplashSmoke(const std::string& outPngPath);

    // Called from COM handlers
    void OnEnvironmentCreated(HRESULT hr, wv2::ICoreWebView2Environment* env);
    void OnControllerCreated(HRESULT hr, wv2::ICoreWebView2Controller* ctrl);
    void OnNavigationCompleted();
    void OnWebMessageReceived(wv2::ICoreWebView2WebMessageReceivedEventArgs* args);
    void OnNewWindowRequested(wv2::ICoreWebView2NewWindowRequestedEventArgs* args);

private:
    static LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam);
    LRESULT HandleMessage(UINT msg, WPARAM wParam, LPARAM lParam);

    bool EnsureD2D();
    void DiscardD2D();
    void PaintSplash();
    void UpdateDwmTheme();
    void UpdateDpi(UINT dpi);
    void SyncWebViewBounds();
    void RevealWebView();

    fs::path ResolveWebRoot() const;
    HMODULE LoadWebView2Loader() const;
    void StartWebView2Init();

    void PostJsonToJs(const json& payload);
    void EnqueueOutboundJson(std::string text);
    void FlushOutboundJson();
    void HandleIncomingJson(const json& msg);
    void SubmitHostJob(std::function<void()> job);

    void SubscribeWatcher(const std::string& repoPath);
    void UnsubscribeWatcher();
    void StartTerminalStream(const std::string& id);
    void StopTerminalStream(const std::string& id);
    void ReapFinishedTerminalStreams();
    void StopAllTerminalStreams();
    void EnqueueTerminalOp(std::function<void()> op);
    void TerminalOpLoop();

    void ToggleFullscreen();
    void ApplyThemeHeader(const std::string& theme);
    void AddTrayIcon();
    void RemoveTrayIcon();
    void ShowTrayMenu(POINT point);

    HINSTANCE hInstance_ = nullptr;
    HWND hwnd_ = nullptr;
    bool secondary_ = false;
    std::string profileSuffix_;
    std::uint64_t eventSinkId_ = 0;
    NOTIFYICONDATAW trayData_{};
    bool trayAdded_ = false;
    float dpiScale_ = 1.0f;
    float widthDip_ = 1440.0f;
    float heightDip_ = 900.0f;
    bool fullscreen_ = false;
    WINDOWPLACEMENT savedPlacement_{};
    std::string theme_ = "dark";
    std::string accentHex_;
    std::string initialRepo_;
    std::string initialRoute_;

    // Direct2D 60fps Animated Splash resources
    ID2D1Factory* d2dFactory_ = nullptr;
    IDWriteFactory* dwriteFactory_ = nullptr;
    ID2D1HwndRenderTarget* hwndTarget_ = nullptr;
    ID2D1RenderTarget* activeTarget_ = nullptr;
    ID2D1SolidColorBrush* solidBrush_ = nullptr;
    IDWriteTextFormat* fmtTitle_ = nullptr;
    IDWriteTextFormat* fmtSub_ = nullptr;
    IDWriteTextFormat* fmtBadge_ = nullptr;

    UINT_PTR splashTimerId_ = 1;
    ULONGLONG splashStartTick_ = 0;
    bool splashActive_ = true;
    std::wstring splashStatusText_ = L"正在初始化原生工作区…";

    // WebView2 COM objects
    HMODULE loaderMod_ = nullptr;
    wv2::ICoreWebView2Environment* env_ = nullptr;
    wv2::ICoreWebView2Controller* controller_ = nullptr;
    wv2::ICoreWebView2* webview_ = nullptr;
    bool webReadySignaled_ = false;
    bool navCompleted_ = false;

    // Outbound message queue (worker threads -> UI thread -> PostWebMessageAsJson)
    std::mutex outMutex_;
    std::deque<std::string> outQueue_;
    std::atomic<bool> outPostPending_{false};

    // Watcher stream
    std::shared_ptr<RepoWatcher> watcher_;
    std::string watchedRepoPath_;
    std::thread watcherThread_;
    std::atomic<bool> stopWatcher_{false};

    // Terminal stream threads keyed by terminal id
    struct TermReader {
        std::atomic<bool> stop{false};
        std::atomic<bool> finished{false};
        std::thread thread;
    };
    std::mutex termMutex_;
    std::unordered_map<std::string, std::unique_ptr<TermReader>> termReaders_;

    // Serialized worker for blocking terminal operations (start/write/resize/
    // close/list). Running these on the WebView2 UI thread froze the host
    // whenever ConPTY was busy or a process was being torn down.
    std::mutex termOpMutex_;
    std::condition_variable termOpCv_;
    std::deque<std::function<void()>> termOps_;
    std::thread termOpThread_;
    std::atomic<bool> termOpStop_{false};

    // Bounded RPC/upload workers. Declared last so implicit destruction joins
    // them first if the destructor body is skipped; the destructor still shuts
    // the pool down explicitly while the rest of the host is alive.
    ThreadPool rpcPool_{8};
};

}  // namespace gs::native
