#include "webview2_host.hpp"
#include "../acp.hpp"
#include "../version.hpp"
#include "../window_route.hpp"

#include <shellapi.h>
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <vector>

namespace gs::native {

namespace {

template <typename T>
void SafeRel(T*& ptr) {
    if (ptr) {
        ptr->Release();
        ptr = nullptr;
    }
}

D2D1_COLOR_F ClrHex(uint32_t rgb, float a = 1.0f) {
    return D2D1::ColorF(((rgb >> 16) & 0xFF) / 255.0f,
                        ((rgb >> 8) & 0xFF) / 255.0f,
                        (rgb & 0xFF) / 255.0f, a);
}

std::string Base64Encode(const std::string& bytes) {
    static const char kB64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    out.reserve(((bytes.size() + 2) / 3) * 4);
    size_t i = 0;
    while (i < bytes.size()) {
        uint32_t a = static_cast<unsigned char>(bytes[i++]);
        bool hasB = i < bytes.size();
        uint32_t b = hasB ? static_cast<unsigned char>(bytes[i++]) : 0;
        bool hasC = i < bytes.size();
        uint32_t c = hasC ? static_cast<unsigned char>(bytes[i++]) : 0;
        uint32_t triple = (a << 16) | (b << 8) | c;
        out.push_back(kB64[(triple >> 18) & 0x3F]);
        out.push_back(kB64[(triple >> 12) & 0x3F]);
        out.push_back(hasB ? kB64[(triple >> 6) & 0x3F] : '=');
        out.push_back(hasC ? kB64[triple & 0x3F] : '=');
    }
    return out;
}

std::string Base64Decode(const std::string& in) {
    static int kDec[256];
    static bool init = false;
    if (!init) {
        std::fill(std::begin(kDec), std::end(kDec), -1);
        for (int i = 'A'; i <= 'Z'; ++i) kDec[i] = i - 'A';
        for (int i = 'a'; i <= 'z'; ++i) kDec[i] = i - 'a' + 26;
        for (int i = '0'; i <= '9'; ++i) kDec[i] = i - '0' + 52;
        kDec[static_cast<unsigned char>('+')] = 62;
        kDec[static_cast<unsigned char>('/')] = 63;
        init = true;
    }
    std::string out;
    int val = 0;
    int valb = -8;
    for (unsigned char c : in) {
        if (kDec[c] == -1) continue;
        val = (val << 6) + kDec[c];
        valb += 6;
        if (valb >= 0) {
            out.push_back(static_cast<char>((val >> valb) & 0xFF));
            valb -= 8;
        }
    }
    return out;
}

// Generic COM Callback Wrapper matching single-method ICoreWebView2*Handler
template <typename Arg1, typename Arg2>
struct ComCallback {
    struct Vtbl {
        HRESULT(STDMETHODCALLTYPE* QueryInterface)(void*, REFIID, void**);
        ULONG(STDMETHODCALLTYPE* AddRef)(void*);
        ULONG(STDMETHODCALLTYPE* Release)(void*);
        HRESULT(STDMETHODCALLTYPE* Invoke)(void*, Arg1, Arg2);
    };
    Vtbl* lpVtbl;
    std::atomic<ULONG> refCount{1};
    GUID iid;
    std::function<HRESULT(Arg1, Arg2)> fn;

    static HRESULT STDMETHODCALLTYPE QI(void* self, REFIID riid, void** ppv) {
        auto* p = static_cast<ComCallback*>(self);
        if (!ppv) return E_POINTER;
        if (IsEqualIID(riid, IID_IUnknown) || IsEqualIID(riid, p->iid)) {
            *ppv = p;
            p->refCount.fetch_add(1);
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    static ULONG STDMETHODCALLTYPE AddRefFn(void* self) {
        return static_cast<ComCallback*>(self)->refCount.fetch_add(1) + 1;
    }
    static ULONG STDMETHODCALLTYPE ReleaseFn(void* self) {
        auto* p = static_cast<ComCallback*>(self);
        ULONG c = p->refCount.fetch_sub(1) - 1;
        if (c == 0) delete p;
        return c;
    }
    static HRESULT STDMETHODCALLTYPE InvokeFn(void* self, Arg1 a1, Arg2 a2) {
        auto* p = static_cast<ComCallback*>(self);
        return p->fn ? p->fn(a1, a2) : S_OK;
    }
    static Vtbl* SharedVtbl() {
        static Vtbl vt{QI, AddRefFn, ReleaseFn, InvokeFn};
        return &vt;
    }
    static ComCallback* Create(const GUID& id, std::function<HRESULT(Arg1, Arg2)> cb) {
        auto* obj = new ComCallback{};
        obj->lpVtbl = SharedVtbl();
        obj->iid = id;
        obj->fn = std::move(cb);
        return obj;
    }
};

std::mutex g_windowsMutex;
std::vector<HWND> g_windows;
std::atomic<int> g_windowCount{0};

void RegisterWindow(HWND hwnd) {
    std::lock_guard<std::mutex> lock(g_windowsMutex);
    g_windows.push_back(hwnd);
}

void UnregisterWindow(HWND hwnd) {
    std::lock_guard<std::mutex> lock(g_windowsMutex);
    g_windows.erase(std::remove(g_windows.begin(), g_windows.end(), hwnd), g_windows.end());
}

void RequestAppQuit() {
    g_shuttingDown.store(true);
    std::lock_guard<std::mutex> lock(g_windowsMutex);
    for (HWND hwnd : g_windows) {
        PostMessageW(hwnd, WM_CLOSE, 0, 0);
    }
}

void PostJsonToWindow(HWND hwnd, const json& payload) {
    if (!hwnd || !IsWindow(hwnd)) return;
    auto* text = new std::string(JsonDump(payload));
    if (!PostMessageW(hwnd, WM_APP_WV_POST_JSON_DIRECT, 0, reinterpret_cast<LPARAM>(text))) {
        delete text;
    }
}

}  // namespace

WebView2Host::WebView2Host(bool secondary, std::string profileSuffix)
    : secondary_(secondary), profileSuffix_(std::move(profileSuffix)) {
    g_windowCount.fetch_add(1);
    if (!secondary_) InitBackendState({}, "native-desktop");
    theme_ = g_config.settings.theme;
    accentHex_ = g_config.settings.appearance.accentColor;
    termOpThread_ = std::thread([this]() { TerminalOpLoop(); });
}

WebView2Host::~WebView2Host() {
    // Drain RPC/upload jobs while hwnd, COM objects, and queues are still alive.
    // Workers call PostJsonToJs and Dispatch; joining later would be a use-after-free.
    rpcPool_.Shutdown();
    RemoveTrayIcon();
    AgentTaskManager::Instance().RemoveEventSink(eventSinkId_);
    if (g_windowCount.fetch_sub(1) == 1) {
        AgentTaskManager::Instance().CancelAll();
    }
    UnsubscribeWatcher();
    {
        {
            std::lock_guard<std::mutex> lock(termOpMutex_);
            termOpStop_.store(true);
            termOps_.clear();
        }
        termOpCv_.notify_all();
        if (termOpThread_.joinable()) termOpThread_.join();
    }
    StopAllTerminalStreams();
    if (controller_) {
        controller_->lpVtbl->Close(controller_);
        controller_->lpVtbl->Release(controller_);
        controller_ = nullptr;
    }
    if (webview_) {
        webview_->lpVtbl->Release(webview_);
        webview_ = nullptr;
    }
    if (env_) {
        env_->lpVtbl->Release(env_);
        env_ = nullptr;
    }
    if (loaderMod_) {
        FreeLibrary(loaderMod_);
        loaderMod_ = nullptr;
    }
    DiscardD2D();
    SafeRel(fmtTitle_);
    SafeRel(fmtSub_);
    SafeRel(fmtBadge_);
    SafeRel(dwriteFactory_);
    SafeRel(d2dFactory_);
}

void WebView2Host::OpenNewWindow(HINSTANCE hInstance, const std::string& initialRepo,
                                  const std::string& route) {
    static std::atomic<int> counter{1};
    const int index = counter.fetch_add(1);
    std::thread([hInstance, initialRepo, route, index]() {
        CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
        WebView2Host host(true, "-window-" + std::to_string(index));
        if (host.InitAndShow(hInstance, SW_SHOWNORMAL, initialRepo, route)) {
            host.RunMessageLoop();
        }
        CoUninitialize();
    }).detach();
}

fs::path WebView2Host::ResolveWebRoot() const {
    wchar_t buf[MAX_PATH]{};
    DWORD len = GetModuleFileNameW(nullptr, buf, MAX_PATH);
    fs::path exeDir = (len > 0) ? fs::path(buf).parent_path() : fs::current_path();
    std::vector<fs::path> candidates{
        exeDir / L"web",
        exeDir / L".." / L"web",
        exeDir / L".." / L".." / L"app" / L"out" / L"renderer",
        exeDir / L".." / L".." / L"dist" / L"web",
        fs::current_path() / L"app" / L"out" / L"renderer",
        fs::current_path() / L"dist" / L"web",
    };
    for (const auto& c : candidates) {
        std::error_code ec;
        if (fs::exists(c / L"index.html", ec)) {
            fs::path canon = fs::weakly_canonical(c, ec);
            return ec ? c : canon;
        }
    }
    return {};
}

HMODULE WebView2Host::LoadWebView2Loader() const {
    wchar_t buf[MAX_PATH]{};
    DWORD len = GetModuleFileNameW(nullptr, buf, MAX_PATH);
    fs::path exeDir = (len > 0) ? fs::path(buf).parent_path() : fs::current_path();
    std::vector<fs::path> candidates{
        exeDir / L"WebView2Loader.dll",
        exeDir / L".." / L".." / L"core" / L"third_party" / L"webview2" / L"WebView2Loader.dll",
        fs::current_path() / L"core" / L"third_party" / L"webview2" / L"WebView2Loader.dll",
    };
    for (const auto& c : candidates) {
        std::error_code ec;
        if (fs::exists(c, ec)) {
            if (HMODULE m = LoadLibraryW(c.c_str())) return m;
        }
    }
    return LoadLibraryW(L"WebView2Loader.dll");
}

bool WebView2Host::IsRuntimeAvailable() {
    HKEY k = nullptr;
    const wchar_t* sub = L"SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
    if (RegOpenKeyExW(HKEY_LOCAL_MACHINE, sub, 0, KEY_READ, &k) == ERROR_SUCCESS) {
        RegCloseKey(k);
        return true;
    }
    const wchar_t* userSub = L"SOFTWARE\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
    if (RegOpenKeyExW(HKEY_CURRENT_USER, userSub, 0, KEY_READ, &k) == ERROR_SUCCESS) {
        RegCloseKey(k);
        return true;
    }
    return false;
}

bool WebView2Host::EnsureD2D() {
    if (!d2dFactory_) {
        if (FAILED(D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, &d2dFactory_))) return false;
    }
    if (!dwriteFactory_) {
        if (FAILED(DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED, __uuidof(IDWriteFactory),
                                       reinterpret_cast<IUnknown**>(&dwriteFactory_)))) return false;
    }
    if (!fmtTitle_) {
        dwriteFactory_->CreateTextFormat(L"Microsoft YaHei UI", nullptr, DWRITE_FONT_WEIGHT_BOLD,
                                         DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_STRETCH_NORMAL,
                                         22.0f, L"zh-CN", &fmtTitle_);
        if (fmtTitle_) {
            fmtTitle_->SetTextAlignment(DWRITE_TEXT_ALIGNMENT_CENTER);
            fmtTitle_->SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_CENTER);
        }
    }
    if (!fmtSub_) {
        dwriteFactory_->CreateTextFormat(L"Microsoft YaHei UI", nullptr, DWRITE_FONT_WEIGHT_NORMAL,
                                         DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_STRETCH_NORMAL,
                                         13.0f, L"zh-CN", &fmtSub_);
        if (fmtSub_) {
            fmtSub_->SetTextAlignment(DWRITE_TEXT_ALIGNMENT_CENTER);
            fmtSub_->SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_CENTER);
        }
    }
    if (!fmtBadge_) {
        dwriteFactory_->CreateTextFormat(L"Cascadia Mono", nullptr, DWRITE_FONT_WEIGHT_SEMI_BOLD,
                                         DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_STRETCH_NORMAL,
                                         11.0f, L"en-US", &fmtBadge_);
        if (fmtBadge_) {
            fmtBadge_->SetTextAlignment(DWRITE_TEXT_ALIGNMENT_CENTER);
            fmtBadge_->SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_CENTER);
        }
    }
    if (!d2dFactory_ || !dwriteFactory_) return false;
    if (hwnd_ && !hwndTarget_) {
        RECT rc{};
        GetClientRect(hwnd_, &rc);
        D2D1_SIZE_U sz = D2D1::SizeU(std::max<LONG>(1, rc.right - rc.left),
                                     std::max<LONG>(1, rc.bottom - rc.top));
        D2D1_RENDER_TARGET_PROPERTIES props = D2D1::RenderTargetProperties();
        props.dpiX = 96.0f * dpiScale_;
        props.dpiY = 96.0f * dpiScale_;
        if (SUCCEEDED(d2dFactory_->CreateHwndRenderTarget(
                props, D2D1::HwndRenderTargetProperties(hwnd_, sz), &hwndTarget_))) {
            hwndTarget_->SetTextAntialiasMode(D2D1_TEXT_ANTIALIAS_MODE_CLEARTYPE);
            activeTarget_ = hwndTarget_;
        }
    }
    return hwnd_ ? (activeTarget_ != nullptr) : true;
}

void WebView2Host::DiscardD2D() {
    SafeRel(solidBrush_);
    activeTarget_ = nullptr;
    SafeRel(hwndTarget_);
}

void WebView2Host::UpdateDwmTheme() {
    if (!hwnd_) return;
    BOOL dark = (theme_ == "dark") ? TRUE : FALSE;
    DwmSetWindowAttribute(hwnd_, 20, &dark, sizeof(dark));
}

void WebView2Host::UpdateDpi(UINT dpi) {
    dpiScale_ = std::max(1.0f, static_cast<float>(dpi) / 96.0f);
    if (hwndTarget_) hwndTarget_->SetDpi(96.0f * dpiScale_, 96.0f * dpiScale_);
}

void WebView2Host::PaintSplash() {
    if (!activeTarget_ || !d2dFactory_) return;
    uint32_t bgRgb = (theme_ == "light") ? 0xF5F5F7 : (theme_ == "sepia" ? 0xF1ECE1 : 0x0F1013);
    uint32_t panelRgb = (theme_ == "light") ? 0xFFFFFF : (theme_ == "sepia" ? 0xF8F4EC : 0x191B20);
    uint32_t borderRgb = (theme_ == "light") ? 0xE4E6EB : (theme_ == "sepia" ? 0xDDD4C1 : 0x2C2F37);
    uint32_t textRgb = (theme_ == "light") ? 0x111318 : (theme_ == "sepia" ? 0x231E18 : 0xF3F4F6);
    uint32_t mutedRgb = (theme_ == "light") ? 0x646A76 : (theme_ == "sepia" ? 0x6C6254 : 0x8B909A);
    uint32_t accentRgb = (theme_ == "light") ? 0x18191C : (theme_ == "sepia" ? 0xD97757 : 0x60A5FA);
    if (accentHex_.size() == 7 && accentHex_[0] == '#') {
        accentRgb = static_cast<uint32_t>(std::strtoul(accentHex_.c_str() + 1, nullptr, 16));
    }

    auto mkBrush = [&](D2D1_COLOR_F c) -> ID2D1SolidColorBrush* {
        if (!solidBrush_) activeTarget_->CreateSolidColorBrush(c, &solidBrush_);
        else solidBrush_->SetColor(c);
        return solidBrush_;
    };

    activeTarget_->Clear(ClrHex(bgRgb));
    float cx = widthDip_ * 0.5f;
    float cy = heightDip_ * 0.5f - 24.0f;

    // Center elevated card
    D2D1_RECT_F card = D2D1::RectF(cx - 190, cy - 110, cx + 190, cy + 125);
    activeTarget_->FillRoundedRectangle(D2D1::RoundedRect(card, 14, 14), mkBrush(ClrHex(panelRgb)));
    activeTarget_->DrawRoundedRectangle(D2D1::RoundedRect(card, 14, 14), mkBrush(ClrHex(borderRgb)), 1.2f);

    double tSec = static_cast<double>(GetTickCount64() - splashStartTick_) / 1000.0;
    float angleRad = static_cast<float>(tSec * 4.2);

    // Subtle track circle
    float ringY = cy - 42.0f;
    activeTarget_->DrawEllipse(D2D1::Ellipse(D2D1::Point2F(cx, ringY), 24.0f, 24.0f),
                               mkBrush(ClrHex(borderRgb)), 3.0f);

    // Smooth rotating dual arc spinner via PathGeometry
    auto drawArc = [&](float startRad, float sweepRad, D2D1_COLOR_F col, float width) {
        ID2D1PathGeometry* geo = nullptr;
        ID2D1GeometrySink* sink = nullptr;
        if (SUCCEEDED(d2dFactory_->CreatePathGeometry(&geo)) && SUCCEEDED(geo->Open(&sink))) {
            float r = 24.0f;
            D2D1_POINT_2F p0 = D2D1::Point2F(cx + r * std::cos(startRad), ringY + r * std::sin(startRad));
            D2D1_POINT_2F p1 = D2D1::Point2F(cx + r * std::cos(startRad + sweepRad), ringY + r * std::sin(startRad + sweepRad));
            sink->BeginFigure(p0, D2D1_FIGURE_BEGIN_HOLLOW);
            sink->AddArc(D2D1::ArcSegment(p1, D2D1::SizeF(r, r), 0.0f,
                                          D2D1_SWEEP_DIRECTION_CLOCKWISE, D2D1_ARC_SIZE_SMALL));
            sink->EndFigure(D2D1_FIGURE_END_OPEN);
            sink->Close();
            activeTarget_->DrawGeometry(geo, mkBrush(col), width);
        }
        SafeRel(sink);
        SafeRel(geo);
    };
    drawArc(angleRad, 2.2f, ClrHex(accentRgb, 0.95f), 3.4f);
    drawArc(angleRad + 3.14159f, 1.3f, ClrHex(accentRgb, 0.40f), 2.4f);

    if (fmtTitle_) {
        const wchar_t* titleTxt = L"Git管理器";
        activeTarget_->DrawText(titleTxt, static_cast<UINT32>(std::wcslen(titleTxt)), fmtTitle_,
                                D2D1::RectF(card.left + 20, cy - 2, card.right - 20, cy + 32),
                                mkBrush(ClrHex(textRgb)));
    }
    if (fmtBadge_) {
        D2D1_RECT_F badge = D2D1::RectF(cx - 86, cy + 36, cx + 86, cy + 56);
        activeTarget_->FillRoundedRectangle(D2D1::RoundedRect(badge, 5, 5), mkBrush(ClrHex(accentRgb, 0.14f)));
        activeTarget_->DrawText(L"NATIVE HOST · ZERO HTTP", 23, fmtBadge_, badge, mkBrush(ClrHex(accentRgb)));
    }

    // Animated indeterminate shimmer bar
    D2D1_RECT_F barBg = D2D1::RectF(card.left + 44, cy + 72, card.right - 44, cy + 77);
    activeTarget_->FillRoundedRectangle(D2D1::RoundedRect(barBg, 2.5f, 2.5f), mkBrush(ClrHex(borderRgb)));
    float barW = barBg.right - barBg.left;
    float pillW = barW * 0.34f;
    float phase = static_cast<float>(std::fmod(tSec * 0.85, 1.0));
    float px = barBg.left + (barW - pillW) * (0.5f - 0.5f * std::cos(phase * 6.28318f));
    activeTarget_->FillRoundedRectangle(D2D1::RoundedRect(D2D1::RectF(px, barBg.top, px + pillW, barBg.bottom), 2.5f, 2.5f),
                                        mkBrush(ClrHex(accentRgb)));

    if (fmtSub_) {
        activeTarget_->DrawText(splashStatusText_.c_str(), static_cast<UINT32>(splashStatusText_.size()),
                                fmtSub_, D2D1::RectF(card.left + 20, cy + 86, card.right - 20, cy + 112),
                                mkBrush(ClrHex(mutedRgb)));
    }
}

bool WebView2Host::RenderSplashSmoke(const std::string& outPngPath) {
    if (!EnsureD2D()) return false;
    widthDip_ = 1440.0f;
    heightDip_ = 900.0f;
    splashStartTick_ = GetTickCount64() - 320;
    IWICImagingFactory* wic = nullptr;
    IWICBitmap* bitmap = nullptr;
    ID2D1RenderTarget* wicTarget = nullptr;
    IWICStream* stream = nullptr;
    IWICBitmapEncoder* encoder = nullptr;
    IWICBitmapFrameEncode* frame = nullptr;
    bool ok = false;

    if (SUCCEEDED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER,
                                   __uuidof(IWICImagingFactory), reinterpret_cast<void**>(&wic))) &&
        SUCCEEDED(wic->CreateBitmap(1440, 900, GUID_WICPixelFormat32bppPBGRA,
                                    WICBitmapCacheOnLoad, &bitmap)) &&
        SUCCEEDED(d2dFactory_->CreateWicBitmapRenderTarget(bitmap, D2D1::RenderTargetProperties(), &wicTarget))) {
        wicTarget->SetTextAntialiasMode(D2D1_TEXT_ANTIALIAS_MODE_CLEARTYPE);
        activeTarget_ = wicTarget;
        wicTarget->BeginDraw();
        PaintSplash();
        HRESULT hr = wicTarget->EndDraw();
        activeTarget_ = nullptr;
        SafeRel(solidBrush_);

        std::wstring outW = Utf8ToWide(outPngPath);
        if (SUCCEEDED(hr) &&
            SUCCEEDED(wic->CreateStream(&stream)) &&
            SUCCEEDED(stream->InitializeFromFilename(outW.c_str(), GENERIC_WRITE)) &&
            SUCCEEDED(wic->CreateEncoder(GUID_ContainerFormatPng, nullptr, &encoder)) &&
            SUCCEEDED(encoder->Initialize(stream, WICBitmapEncoderNoCache)) &&
            SUCCEEDED(encoder->CreateNewFrame(&frame, nullptr)) &&
            SUCCEEDED(frame->Initialize(nullptr)) &&
            SUCCEEDED(frame->SetSize(1440, 900))) {
            WICPixelFormatGUID fmt = GUID_WICPixelFormat32bppPBGRA;
            frame->SetPixelFormat(&fmt);
            frame->WriteSource(bitmap, nullptr);
            frame->Commit();
            encoder->Commit();
            ok = true;
        }
    }
    SafeRel(frame);
    SafeRel(encoder);
    SafeRel(stream);
    SafeRel(wicTarget);
    SafeRel(bitmap);
    SafeRel(wic);
    return ok;
}

bool WebView2Host::InitAndShow(HINSTANCE hInstance, int nCmdShow,
                                const std::string& initialRepo, const std::string& route) {
    hInstance_ = hInstance;
    initialRepo_ = initialRepo;
    initialRoute_ = route;
    loaderMod_ = LoadWebView2Loader();
    if (!loaderMod_ || ResolveWebRoot().empty()) return false;

    WNDCLASSEXW wc{};
    wc.cbSize = sizeof(wc);
    wc.style = CS_HREDRAW | CS_VREDRAW;
    wc.lpfnWndProc = WebView2Host::WndProc;
    wc.hInstance = hInstance;
    wc.hIcon = LoadIconW(hInstance, MAKEINTRESOURCEW(1));
    wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    wc.lpszClassName = L"GitManagerNativeD2DWindow";
    RegisterClassExW(&wc);

    hwnd_ = CreateWindowExW(0, wc.lpszClassName, L"Git管理器", WS_OVERLAPPEDWINDOW,
                            CW_USEDEFAULT, CW_USEDEFAULT, 1460, 920,
                            nullptr, nullptr, hInstance, this);
    if (!hwnd_) return false;
    RegisterWindow(hwnd_);
    eventSinkId_ =
        AgentTaskManager::Instance().AddEventSink([hwnd = hwnd_](const json& ev) {
            PostJsonToWindow(hwnd, ev);
        });
    if (!secondary_) {
        AddTrayIcon();
        RegisterHotKey(hwnd_, 1, MOD_CONTROL | MOD_ALT, 'G');
    }

    UpdateDpi(GetDpiForWindow(hwnd_));
    RECT rc{};
    GetClientRect(hwnd_, &rc);
    widthDip_ = std::max(320.0f, (rc.right - rc.left) / dpiScale_);
    heightDip_ = std::max(240.0f, (rc.bottom - rc.top) / dpiScale_);
    UpdateDwmTheme();

    splashStartTick_ = GetTickCount64();
    splashActive_ = true;
    SetTimer(hwnd_, splashTimerId_, 16, nullptr);

    ShowWindow(hwnd_, nCmdShow);
    UpdateWindow(hwnd_);

    StartWebView2Init();
    return true;
}

int WebView2Host::RunMessageLoop() {
    MSG msg{};
    while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
    return static_cast<int>(msg.wParam);
}

void WebView2Host::StartWebView2Init() {
    auto fnCreate = reinterpret_cast<wv2::PFNCreateCoreWebView2EnvironmentWithOptions>(
        reinterpret_cast<void*>(GetProcAddress(loaderMod_, "CreateCoreWebView2EnvironmentWithOptions")));
    if (!fnCreate) {
        PostMessageW(hwnd_, WM_CLOSE, 0, 0);
        return;
    }

    fs::path profileDir =
        PathFromUtf8(g_dataDir) / (L"webview2-profile" + Utf8ToWide(profileSuffix_));
    EnsureDirectory(profileDir);

    auto* handler = ComCallback<HRESULT, void*>::Create(
        wv2::IID_ICoreWebView2EnvCompletedHandler,
        [this](HRESULT hr, void* rawEnv) -> HRESULT {
            OnEnvironmentCreated(hr, reinterpret_cast<wv2::ICoreWebView2Environment*>(rawEnv));
            return S_OK;
        });

    splashStatusText_ = L"正在启动 WebView2 原生引擎…";
    HRESULT hr = fnCreate(nullptr, profileDir.c_str(), nullptr, handler);
    handler->lpVtbl->Release(handler);
    if (FAILED(hr)) {
        splashStatusText_ = L"初始化 WebView2 环境失败";
    }
}

void WebView2Host::OnEnvironmentCreated(HRESULT hr, wv2::ICoreWebView2Environment* env) {
    if (FAILED(hr) || !env || !hwnd_) return;
    env_ = env;
    env_->lpVtbl->AddRef(env_);

    splashStatusText_ = L"正在装载工作区界面…";
    auto* handler = ComCallback<HRESULT, void*>::Create(
        wv2::IID_ICoreWebView2CtrlCompletedHandler,
        [this](HRESULT hr2, void* rawCtrl) -> HRESULT {
            OnControllerCreated(hr2, reinterpret_cast<wv2::ICoreWebView2Controller*>(rawCtrl));
            return S_OK;
        });
    env_->lpVtbl->CreateCoreWebView2Controller(env_, hwnd_, handler);
    handler->lpVtbl->Release(handler);
}

void WebView2Host::OnControllerCreated(HRESULT hr, wv2::ICoreWebView2Controller* ctrl) {
    if (FAILED(hr) || !ctrl || !hwnd_) return;
    controller_ = ctrl;
    controller_->lpVtbl->AddRef(controller_);
    controller_->lpVtbl->put_IsVisible(controller_, FALSE);
    SyncWebViewBounds();

    if (FAILED(controller_->lpVtbl->get_CoreWebView2(controller_, &webview_)) || !webview_) return;

    // Configure WebView2 settings
    wv2::ICoreWebView2Settings* settings = nullptr;
    if (SUCCEEDED(webview_->lpVtbl->get_Settings(webview_, &settings)) && settings) {
        settings->lpVtbl->put_IsStatusBarEnabled(settings, FALSE);
        settings->lpVtbl->put_IsZoomControlEnabled(settings, FALSE);
        settings->lpVtbl->put_AreDefaultContextMenusEnabled(settings, TRUE);
        settings->lpVtbl->put_AreDevToolsEnabled(settings, TRUE);
        settings->lpVtbl->Release(settings);
    }

    // Virtual host mappings: https://app.local/ -> webRoot, https://media.local/ -> dataDir/appearance
    wv2::ICoreWebView2_3* wv3 = nullptr;
    if (SUCCEEDED(webview_->lpVtbl->QueryInterface(webview_, wv2::IID_ICoreWebView2_3,
                                                 reinterpret_cast<void**>(&wv3))) && wv3) {
        fs::path webRoot = ResolveWebRoot();
        fs::path mediaRoot = PathFromUtf8(g_dataDir) / L"appearance";
        EnsureDirectory(mediaRoot);
        wv3->lpVtbl->SetVirtualHostNameToFolderMapping(
            wv3, L"app.local", webRoot.c_str(), wv2::COREWEBVIEW2_HOST_RESOURCE_ACCESS_KIND_ALLOW);
        wv3->lpVtbl->SetVirtualHostNameToFolderMapping(
            wv3, L"media.local", mediaRoot.c_str(), wv2::COREWEBVIEW2_HOST_RESOURCE_ACCESS_KIND_ALLOW);
        wv3->lpVtbl->base2.base.Release(wv3);
    }

    // Inject native flag before document scripts execute
    webview_->lpVtbl->AddScriptToExecuteOnDocumentCreated(
        webview_, L"window.__GIT_NATIVE_WEBVIEW2__ = true; window.__GIT_NATIVE_VERSION__ = '" GITMANAGER_VERSION_W L"';", nullptr);

    // Wire WebMessageReceived
    int64_t tok = 0;
    auto* msgHandler = ComCallback<void*, void*>::Create(
        wv2::IID_ICoreWebView2WebMessageReceivedHandler,
        [this](void*, void* rawArgs) -> HRESULT {
            OnWebMessageReceived(reinterpret_cast<wv2::ICoreWebView2WebMessageReceivedEventArgs*>(rawArgs));
            return S_OK;
        });
    webview_->lpVtbl->add_WebMessageReceived(webview_, msgHandler, &tok);
    msgHandler->lpVtbl->Release(msgHandler);

    // Wire NavigationCompleted
    auto* navHandler = ComCallback<void*, void*>::Create(
        wv2::IID_ICoreWebView2NavCompletedHandler,
        [this](void*, void*) -> HRESULT {
            OnNavigationCompleted();
            return S_OK;
        });
    webview_->lpVtbl->add_NavigationCompleted(webview_, navHandler, &tok);
    navHandler->lpVtbl->Release(navHandler);

    // Wire NewWindowRequested -> open external URLs in default browser
    auto* nwHandler = ComCallback<void*, void*>::Create(
        wv2::IID_ICoreWebView2NewWindowHandler,
        [this](void*, void* rawArgs) -> HRESULT {
            OnNewWindowRequested(reinterpret_cast<wv2::ICoreWebView2NewWindowRequestedEventArgs*>(rawArgs));
            return S_OK;
        });
    webview_->lpVtbl->add_NewWindowRequested(webview_, nwHandler, &tok);
    nwHandler->lpVtbl->Release(nwHandler);

    std::wstring appUrl =
        L"https://app.local/index.html?v=" + std::to_wstring(GetTickCount64());
    if (!initialRoute_.empty()) {
        appUrl += Utf8ToWide(initialRoute_);
    }
    webview_->lpVtbl->Navigate(webview_, appUrl.c_str());
}

void WebView2Host::OnNavigationCompleted() {
    navCompleted_ = true;
    splashStatusText_ = L"即将就绪…";
    // Wait for JS bootstrap + first painted page via app.ready (safety fallback = 1600ms)
    SetTimer(hwnd_, 2, 1600, nullptr);
}

void WebView2Host::RevealWebView() {
    if (!splashActive_) return;
    splashActive_ = false;
    KillTimer(hwnd_, splashTimerId_);
    KillTimer(hwnd_, 2);
    if (controller_) {
        SyncWebViewBounds();
        controller_->lpVtbl->put_IsVisible(controller_, TRUE);
        controller_->lpVtbl->MoveFocus(controller_, wv2::COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
    }
    InvalidateRect(hwnd_, nullptr, FALSE);
}

void WebView2Host::SyncWebViewBounds() {
    if (!controller_ || !hwnd_) return;
    RECT rc{};
    GetClientRect(hwnd_, &rc);
    controller_->lpVtbl->put_Bounds(controller_, rc);
}

void WebView2Host::OnNewWindowRequested(wv2::ICoreWebView2NewWindowRequestedEventArgs* args) {
    if (!args) return;
    LPWSTR uri = nullptr;
    if (SUCCEEDED(args->lpVtbl->get_Uri(args, &uri)) && uri) {
        std::string u = WideToUtf8(uri);
        CoTaskMemFree(uri);
        if (StartsWith(ToLower(u), "http://") || StartsWith(ToLower(u), "https://")) {
            ShellOpenExternalHttpUrl(u);
        }
    }
    args->lpVtbl->put_Handled(args, TRUE);
}

void WebView2Host::OnWebMessageReceived(wv2::ICoreWebView2WebMessageReceivedEventArgs* args) {
    if (!args) return;
    LPWSTR rawJson = nullptr;
    if (FAILED(args->lpVtbl->get_WebMessageAsJson(args, &rawJson)) || !rawJson) return;
    std::string utf8 = WideToUtf8(rawJson);
    CoTaskMemFree(rawJson);
    try {
        json msg = json::parse(utf8);
        if (msg.is_object()) HandleIncomingJson(msg);
    } catch (...) {
    }
}

void WebView2Host::PostJsonToJs(const json& payload) {
    EnqueueOutboundJson(JsonDump(payload));
}

void WebView2Host::EnqueueOutboundJson(std::string text) {
    {
        std::lock_guard<std::mutex> lock(outMutex_);
        outQueue_.push_back(std::move(text));
    }
    if (!hwnd_ || !IsWindow(hwnd_)) return;
    if (!outPostPending_.exchange(true)) {
        if (!PostMessageW(hwnd_, WM_APP_WV_POST_JSON, 0, 0)) {
            outPostPending_.store(false);
        }
    }
}

void WebView2Host::FlushOutboundJson() {
    outPostPending_.store(false);
    std::deque<std::string> batch;
    {
        std::lock_guard<std::mutex> lock(outMutex_);
        batch.swap(outQueue_);
    }
    if (!webview_) return;
    for (const auto& s : batch) {
        std::wstring w = Utf8ToWide(s);
        webview_->lpVtbl->PostWebMessageAsJson(webview_, w.c_str());
    }
}

void WebView2Host::SubmitHostJob(std::function<void()> job) {
    rpcPool_.Submit(std::move(job));
}

void WebView2Host::HandleIncomingJson(const json& msg) {
    std::string kind = msg.value("type", "");
    json id = msg.contains("reqId") ? msg["reqId"] : (msg.contains("id") ? msg["id"] : json(nullptr));

    auto strField = [&](const char* key, const char* fallbackKey = nullptr) -> std::string {
        if (msg.contains(key) && msg[key].is_string()) return msg[key].get<std::string>();
        if (fallbackKey && msg.contains(fallbackKey) && msg[fallbackKey].is_string()) {
            return msg[fallbackKey].get<std::string>();
        }
        return {};
    };

    if (kind == "app.ready") {
        webReadySignaled_ = true;
        RevealWebView();
        return;
    }

    auto replyOk = [&](const json& res) {
        PostJsonToJs(json{{"type", "rpc-reply"}, {"reqId", id}, {"id", id}, {"ok", true}, {"result", res}});
    };

    if (kind == "rpc") {
        std::string method = msg.value("method", "");
        json params = msg.value("params", json::object());
        try {
            SubmitHostJob([this, id, method, params]() {
                try {
                    json result = Dispatch(method, params);
                    PostJsonToJs(json{{"type", "rpc-reply"}, {"reqId", id}, {"id", id}, {"ok", true}, {"result", result}});
                } catch (const RpcError& exc) {
                    PostJsonToJs(json{{"type", "rpc-reply"}, {"reqId", id}, {"id", id}, {"ok", false},
                                      {"error", json{{"code", exc.Code()}, {"message", exc.what()}}}});
                } catch (const std::exception& exc) {
                    PostJsonToJs(json{{"type", "rpc-reply"}, {"reqId", id}, {"id", id}, {"ok", false},
                                      {"error", json{{"code", "error"}, {"message", exc.what()}}}});
                }
            });
        } catch (const std::exception& exc) {
            PostJsonToJs(json{{"type", "rpc-reply"}, {"reqId", id}, {"id", id}, {"ok", false},
                              {"error", json{{"code", "error"}, {"message", exc.what()}}}});
        }
        return;
    }

    if (kind == "dialog.folder") {
        replyOk(json{{"path", PickPath(true, false)}});
        return;
    }
    if (kind == "dialog.file") {
        bool imageOnly = msg.value("imageOnly", false);
        replyOk(json{{"path", PickPath(false, imageOnly)}});
        return;
    }
    if (kind == "dialog.files") {
        bool imageOnly = msg.value("imageOnly", false);
        replyOk(json{{"paths", PickPaths(imageOnly)}});
        return;
    }
    if (kind == "app.uploadBackground" || kind == "app.uploadTerminalBackground") {
        bool isTerm = (kind == "app.uploadTerminalBackground");
        std::string b64 = msg.value("base64", "");
        std::string ext = msg.value("ext", ".png");
        try {
            SubmitHostJob([this, id, b64, ext, isTerm]() {
                try {
                    json res = SaveAppearanceAsset(Base64Decode(b64), ext, isTerm);
                    PostJsonToJs(json{{"type", "rpc-reply"}, {"reqId", id}, {"id", id}, {"ok", true}, {"result", res}});
                } catch (const std::exception& exc) {
                    PostJsonToJs(json{{"type", "rpc-reply"}, {"reqId", id}, {"id", id}, {"ok", false},
                                      {"error", json{{"message", exc.what()}}}});
                }
            });
        } catch (const std::exception& exc) {
            PostJsonToJs(json{{"type", "rpc-reply"}, {"reqId", id}, {"id", id}, {"ok", false},
                              {"error", json{{"message", exc.what()}}}});
        }
        return;
    }
    if (kind == "app.openPath") {
        replyOk(json{{"ok", ShellOpenLocalPathSafe(msg.value("target", ""))}});
        return;
    }
    if (kind == "app.showInFolder") {
        replyOk(json{{"ok", ShowInFolderSafe(msg.value("target", ""))}});
        return;
    }
    if (kind == "app.openExternal") {
        replyOk(json{{"ok", ShellOpenExternalHttpUrl(msg.value("url", ""))}});
        return;
    }
    if (kind == "app.openTerminal") {
        replyOk(json{{"ok", OpenTerminalSafe(msg.value("target", g_dataDir))}});
        return;
    }
    if (kind == "app.openEditor") {
        replyOk(json{{"ok", OpenEditorSafe(msg.value("target", ""), msg.value("editor", "code"))}});
        return;
    }
    if (kind == "app.getVersion") {
        replyOk(json{{"version", GITMANAGER_VERSION}});
        return;
    }
    if (kind == "app.newWindow") {
        const std::string route = SanitizeWindowRoute(msg.value("hash", ""));
        OpenNewWindow(hInstance_, {}, route);
        replyOk(json{{"ok", true}});
        return;
    }
    if (kind == "app.setTheme") {
        ApplyThemeHeader(msg.value("theme", "dark"));
        replyOk(json{{"ok", true}});
        return;
    }
    if (kind == "app.minimize") {
        ShowWindow(hwnd_, SW_MINIMIZE);
        return;
    }
    if (kind == "app.maximize") {
        ShowWindow(hwnd_, IsZoomed(hwnd_) ? SW_RESTORE : SW_MAXIMIZE);
        return;
    }
    if (kind == "app.toggleFullscreen") {
        ToggleFullscreen();
        replyOk(json{{"fullscreen", fullscreen_}});
        return;
    }
    if (kind == "app.isFullscreen") {
        replyOk(json{{"fullscreen", fullscreen_}});
        return;
    }
    if (kind == "app.quit") {
        RequestAppQuit();
        return;
    }
    if (kind == "repo.subscribe") {
        SubscribeWatcher(msg.value("path", ""));
        return;
    }
    if (kind == "repo.unsubscribe") {
        UnsubscribeWatcher();
        return;
    }
    if (kind == "terminal.start") {
        TerminalLaunchOptions opts;
        opts.cwd = msg.value("cwd", g_dataDir);
        opts.shell = msg.value("shell", "auto");
        opts.cols = msg.value("cols", 120);
        opts.rows = msg.value("rows", 32);
        EnqueueTerminalOp([this, id, opts]() {
            std::string err;
            auto sess = TerminalManager::Instance().Start(opts, err);
            if (!sess) {
                PostJsonToJs(json{{"type", "rpc-reply"}, {"reqId", id}, {"id", id}, {"ok", false},
                                  {"error", json{{"message", err.empty() ? "Failed to start terminal" : err}}}});
                return;
            }
            TerminalInfo info = sess->Info();
            StartTerminalStream(info.id);
            PostJsonToJs(json{
                {"type", "rpc-reply"}, {"reqId", id}, {"id", id}, {"ok", true},
                {"result", json{
                    {"ok", true},
                    {"terminal", json{
                        {"id", info.id},
                        {"shell", info.shell},
                        {"cwd", info.cwd},
                        {"cols", info.cols},
                        {"rows", info.rows},
                        {"running", info.running},
                        {"busy", info.busy},
                        {"passthrough", info.passthrough},
                        {"foregroundProcess", info.foregroundProcess},
                    }}
                }}
            });
        });
        return;
    }
    if (kind == "terminal.write") {
        std::string termId = strField("terminalId", "id");
        std::string data = strField("data");
        EnqueueTerminalOp([this, id, termId, data]() {
            auto s = TerminalManager::Instance().Find(termId);
            if (!s) {
                PostJsonToJs(json{{"type", "rpc-reply"}, {"reqId", id}, {"id", id}, {"ok", false},
                                  {"error", json{{"message", "Terminal not found"}}}});
                return;
            }
            PostJsonToJs(json{{"type", "rpc-reply"}, {"reqId", id}, {"id", id}, {"ok", true},
                              {"result", json{{"ok", s->Write(data)}}}});
        });
        return;
    }
    if (kind == "terminal.resize") {
        std::string termId = strField("terminalId", "id");
        int cols = msg.contains("cols") && msg["cols"].is_number_integer() ? msg["cols"].get<int>() : 120;
        int rows = msg.contains("rows") && msg["rows"].is_number_integer() ? msg["rows"].get<int>() : 32;
        EnqueueTerminalOp([this, id, termId, cols, rows]() {
            auto s = TerminalManager::Instance().Find(termId);
            if (!s) {
                PostJsonToJs(json{{"type", "rpc-reply"}, {"reqId", id}, {"id", id}, {"ok", false},
                                  {"error", json{{"message", "Terminal not found"}}}});
                return;
            }
            PostJsonToJs(json{{"type", "rpc-reply"}, {"reqId", id}, {"id", id}, {"ok", true},
                              {"result", json{{"ok", s->Resize(cols, rows)}}}});
        });
        return;
    }
    if (kind == "terminal.close") {
        std::string termId = strField("terminalId", "id");
        EnqueueTerminalOp([this, id, termId]() {
            StopTerminalStream(termId);
            TerminalManager::Instance().Close(termId);
            PostJsonToJs(json{{"type", "rpc-reply"}, {"reqId", id}, {"id", id}, {"ok", true},
                              {"result", json{{"ok", true}}}});
        });
        return;
    }
    if (kind == "terminal.list") {
        EnqueueTerminalOp([this, id]() {
            ReapFinishedTerminalStreams();
            json list = json::array();
            for (const auto& info : TerminalManager::Instance().List()) {
                list.push_back(json{
                    {"id", info.id},
                    {"shell", info.shell},
                    {"cwd", info.cwd},
                    {"cols", info.cols},
                    {"rows", info.rows},
                    {"running", info.running},
                    {"busy", info.busy},
                    {"passthrough", info.passthrough},
                    {"foregroundProcess", info.foregroundProcess},
                });
            }
            PostJsonToJs(json{{"type", "rpc-reply"}, {"reqId", id}, {"id", id}, {"ok", true},
                              {"result", json{{"terminals", list}}}});
        });
        return;
    }
}

void WebView2Host::SubscribeWatcher(const std::string& repoPath) {
    UnsubscribeWatcher();
    if (repoPath.empty()) return;
    std::string err;
    watcher_ = RepoWatcherManager::Instance().Acquire(repoPath, err);
    if (!watcher_) return;
    watchedRepoPath_ = repoPath;
    stopWatcher_.store(false);
    watcherThread_ = std::thread([this, w = watcher_, rp = repoPath]() {
        uint64_t seq = w->CurrentSeq();
        while (!stopWatcher_.load() && !g_shuttingDown.load()) {
            RepoChangeEvent ev{};
            if (w->WaitForEvent(seq, ev, 500)) {
                seq = ev.seq;
                PostJsonToJs(json{
                    {"type", "repo-changed"},
                    {"repoPath", rp},
                    {"event", json{
                        {"path", ev.path.empty() ? rp : ev.path},
                        {"seq", ev.seq},
                        {"kind", ev.kind},
                        {"headChanged", ev.headChanged},
                    }}
                });
            }
        }
    });
}

void WebView2Host::UnsubscribeWatcher() {
    stopWatcher_.store(true);
    if (watcher_) watcher_->WakeListeners();
    if (watcherThread_.joinable()) watcherThread_.join();
    if (watcher_) {
        RepoWatcherManager::Instance().Release(watcher_);
        watcher_.reset();
    }
    watchedRepoPath_.clear();
}

void WebView2Host::ReapFinishedTerminalStreams() {
    std::vector<std::unique_ptr<TermReader>> finishedReaders;
    {
        std::lock_guard<std::mutex> lock(termMutex_);
        for (auto it = termReaders_.begin(); it != termReaders_.end();) {
            if (it->second && it->second->finished.load()) {
                finishedReaders.push_back(std::move(it->second));
                it = termReaders_.erase(it);
            } else {
                ++it;
            }
        }
    }
    for (auto& reader : finishedReaders) {
        if (reader && reader->thread.joinable()) reader->thread.join();
    }
}

void WebView2Host::StopTerminalStream(const std::string& id) {
    std::unique_ptr<TermReader> reader;
    {
        std::lock_guard<std::mutex> lock(termMutex_);
        auto it = termReaders_.find(id);
        if (it != termReaders_.end()) {
            reader = std::move(it->second);
            termReaders_.erase(it);
        }
    }
    if (reader) {
        reader->stop.store(true);
        TerminalManager::Instance().Close(id);
        if (reader->thread.joinable()) reader->thread.join();
    }
}

void WebView2Host::StartTerminalStream(const std::string& id) {
    auto session = TerminalManager::Instance().Find(id);
    if (!session) return;
    ReapFinishedTerminalStreams();
    auto reader = std::make_unique<TermReader>();
    auto* rawPtr = reader.get();
    {
        std::lock_guard<std::mutex> lock(termMutex_);
        if (termReaders_.count(id)) {
            // Already attached (for example restored session). Keep the
            // existing reader instead of destroying a joinable thread.
            return;
        }
        termReaders_[id] = std::move(reader);
    }
    rawPtr->thread = std::thread([this, id, session, rawPtr]() {
        std::string pending;
        auto lastFlush = std::chrono::steady_clock::now();
        auto flush = [&]() {
            if (pending.empty()) return;
            PostJsonToJs(json{
                {"type", "term-data"},
                {"id", id},
                {"data", Base64Encode(pending)},
                {"closed", false}
            });
            pending.clear();
            lastFlush = std::chrono::steady_clock::now();
        };

        while (!rawPtr->stop.load() && !g_shuttingDown.load()) {
            std::string chunk;
            const int waitMs = pending.empty() ? 120 : 4;
            bool open = session->Read(chunk, waitMs);
            if (!chunk.empty()) {
                pending += chunk;
                // Bound one message even if a command dumps megabytes at once.
                while (pending.size() >= 256 * 1024) {
                    std::string part = pending.substr(0, 64 * 1024);
                    pending.erase(0, 64 * 1024);
                    PostJsonToJs(json{
                        {"type", "term-data"},
                        {"id", id},
                        {"data", Base64Encode(part)},
                        {"closed", false}
                    });
                    lastFlush = std::chrono::steady_clock::now();
                }
            }
            const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
                std::chrono::steady_clock::now() - lastFlush);
            if (!pending.empty() && (pending.size() >= 32 * 1024 || elapsed.count() >= 12)) {
                flush();
            }
            if (!open && chunk.empty()) {
                flush();
                break;
            }
        }
        flush();
        PostJsonToJs(json{
            {"type", "term-data"},
            {"id", id},
            {"data", ""},
            {"closed", true}
        });
        rawPtr->finished.store(true);
    });
}

void WebView2Host::EnqueueTerminalOp(std::function<void()> op) {
    {
        std::lock_guard<std::mutex> lock(termOpMutex_);
        if (termOpStop_.load()) return;
        termOps_.push_back(std::move(op));
    }
    termOpCv_.notify_one();
}

void WebView2Host::TerminalOpLoop() {
    for (;;) {
        std::function<void()> op;
        {
            std::unique_lock<std::mutex> lock(termOpMutex_);
            termOpCv_.wait(lock, [this]() { return termOpStop_.load() || !termOps_.empty(); });
            if (termOpStop_.load() && termOps_.empty()) return;
            op = std::move(termOps_.front());
            termOps_.pop_front();
        }
        try {
            if (op) op();
        } catch (...) {
        }
    }
}

void WebView2Host::StopAllTerminalStreams() {
    std::unordered_map<std::string, std::unique_ptr<TermReader>> copy;
    {
        std::lock_guard<std::mutex> lock(termMutex_);
        copy.swap(termReaders_);
    }
    for (auto& [_, r] : copy) {
        r->stop.store(true);
    }
    TerminalManager::Instance().CloseAll();
    for (auto& [_, r] : copy) {
        if (r->thread.joinable()) r->thread.join();
    }
}

void WebView2Host::ToggleFullscreen() {
    fullscreen_ = !fullscreen_;
    DWORD style = static_cast<DWORD>(GetWindowLongPtrW(hwnd_, GWL_STYLE));
    if (fullscreen_) {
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
    SyncWebViewBounds();
    PostJsonToJs(json{{"type", "fullscreen-changed"}, {"fullscreen", fullscreen_}});
}

void WebView2Host::ApplyThemeHeader(const std::string& theme) {
    if (theme == "dark" || theme == "light" || theme == "sepia") {
        theme_ = theme;
        UpdateDwmTheme();
    }
}

void WebView2Host::AddTrayIcon() {
    if (!hwnd_ || trayAdded_) return;
    ZeroMemory(&trayData_, sizeof(trayData_));
    trayData_.cbSize = sizeof(trayData_);
    trayData_.hWnd = hwnd_;
    trayData_.uID = 1;
    trayData_.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
    trayData_.uCallbackMessage = WM_APP_TRAY;
    trayData_.hIcon = LoadIconW(hInstance_, MAKEINTRESOURCEW(1));
    wcscpy_s(trayData_.szTip, L"Git管理器");
    trayAdded_ = Shell_NotifyIconW(NIM_ADD, &trayData_) != FALSE;
}

void WebView2Host::RemoveTrayIcon() {
    if (!trayAdded_) return;
    Shell_NotifyIconW(NIM_DELETE, &trayData_);
    trayAdded_ = false;
}

namespace {
constexpr wchar_t kRunKey[] = L"Software\\Microsoft\\Windows\\CurrentVersion\\Run";
constexpr wchar_t kRunValue[] = L"GitManager";

std::wstring ExecutablePath() {
    wchar_t buffer[MAX_PATH * 2]{};
    const DWORD len = GetModuleFileNameW(nullptr, buffer, static_cast<DWORD>(MAX_PATH * 2));
    return std::wstring(buffer, len);
}

bool IsAutostartEnabled() {
    HKEY key = nullptr;
    if (RegOpenKeyExW(HKEY_CURRENT_USER, kRunKey, 0, KEY_READ, &key) != ERROR_SUCCESS) {
        return false;
    }
    wchar_t value[MAX_PATH * 2]{};
    DWORD size = sizeof(value);
    DWORD type = 0;
    const LSTATUS status =
        RegQueryValueExW(key, kRunValue, nullptr, &type, reinterpret_cast<LPBYTE>(value), &size);
    RegCloseKey(key);
    return status == ERROR_SUCCESS && type == REG_SZ;
}

void SetAutostartEnabled(bool enabled) {
    HKEY key = nullptr;
    if (RegOpenKeyExW(HKEY_CURRENT_USER, kRunKey, 0, KEY_SET_VALUE, &key) != ERROR_SUCCESS) {
        return;
    }
    if (enabled) {
        const std::wstring command = L"\"" + ExecutablePath() + L"\"";
        RegSetValueExW(key, kRunValue, 0, REG_SZ, reinterpret_cast<const BYTE*>(command.c_str()),
                       static_cast<DWORD>((command.size() + 1) * sizeof(wchar_t)));
    } else {
        RegDeleteValueW(key, kRunValue);
    }
    RegCloseKey(key);
}
}  // namespace

void WebView2Host::ShowTrayMenu(POINT point) {
    HMENU menu = CreatePopupMenu();
    if (!menu) return;
    const bool autostart = IsAutostartEnabled();
    AppendMenuW(menu, MF_STRING, 1, L"显示窗口 / Show");
    AppendMenuW(menu, MF_STRING, 4, L"新窗口 / New Window");
    AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
    AppendMenuW(menu, MF_STRING | (autostart ? MF_CHECKED : MF_UNCHECKED), 3,
                L"开机自启 / Start with Windows");
    AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
    AppendMenuW(menu, MF_STRING, 2, L"退出 / Quit");
    SetForegroundWindow(hwnd_);
    const int command = TrackPopupMenu(
        menu, TPM_RIGHTBUTTON | TPM_RETURNCMD | TPM_NONOTIFY, point.x, point.y, 0, hwnd_,
        nullptr);
    DestroyMenu(menu);
    if (command == 1) {
        ShowWindow(hwnd_, SW_RESTORE);
        SetForegroundWindow(hwnd_);
    } else if (command == 2) {
        RequestAppQuit();
    } else if (command == 3) {
        SetAutostartEnabled(!autostart);
    } else if (command == 4) {
        OpenNewWindow(hInstance_, {});
    }
}

LRESULT CALLBACK WebView2Host::WndProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    WebView2Host* self = nullptr;
    if (msg == WM_NCCREATE) {
        auto* cs = reinterpret_cast<CREATESTRUCTW*>(lParam);
        self = reinterpret_cast<WebView2Host*>(cs->lpCreateParams);
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(self));
        self->hwnd_ = hwnd;
    } else {
        self = reinterpret_cast<WebView2Host*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
    }
    if (self) return self->HandleMessage(msg, wParam, lParam);
    return DefWindowProcW(hwnd, msg, wParam, lParam);
}

LRESULT WebView2Host::HandleMessage(UINT msg, WPARAM wParam, LPARAM lParam) {
    switch (msg) {
        case WM_DPICHANGED: {
            UpdateDpi(HIWORD(wParam));
            auto* prc = reinterpret_cast<RECT*>(lParam);
            if (prc) {
                SetWindowPos(hwnd_, nullptr, prc->left, prc->top, prc->right - prc->left,
                             prc->bottom - prc->top, SWP_NOZORDER | SWP_NOACTIVATE);
            }
            SyncWebViewBounds();
            return 0;
        }
        case WM_SIZE: {
            UINT pxW = LOWORD(lParam);
            UINT pxH = HIWORD(lParam);
            widthDip_ = std::max(320.0f, static_cast<float>(pxW) / dpiScale_);
            heightDip_ = std::max(240.0f, static_cast<float>(pxH) / dpiScale_);
            if (hwndTarget_) hwndTarget_->Resize(D2D1::SizeU(std::max<UINT>(1, pxW), std::max<UINT>(1, pxH)));
            SyncWebViewBounds();
            return 0;
        }
        case WM_TIMER:
            if (wParam == splashTimerId_ && splashActive_) {
                InvalidateRect(hwnd_, nullptr, FALSE);
            } else if (wParam == 2) {
                RevealWebView();
            }
            return 0;
        case WM_ERASEBKGND:
            return 1;
        case WM_PAINT: {
            PAINTSTRUCT ps{};
            BeginPaint(hwnd_, &ps);
            if (splashActive_ && EnsureD2D()) {
                hwndTarget_->BeginDraw();
                PaintSplash();
                HRESULT hr = hwndTarget_->EndDraw();
                if (hr == D2DERR_RECREATE_TARGET) DiscardD2D();
            }
            EndPaint(hwnd_, &ps);
            return 0;
        }
        case WM_SETFOCUS:
            if (controller_ && !splashActive_) {
                controller_->lpVtbl->MoveFocus(controller_, wv2::COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
            }
            return 0;
        case WM_APP_WV_POST_JSON:
            FlushOutboundJson();
            return 0;
        case WM_APP_WV_POST_JSON_DIRECT: {
            std::unique_ptr<std::string> text(reinterpret_cast<std::string*>(lParam));
            if (text) EnqueueOutboundJson(std::move(*text));
            return 0;
        }
        case WM_APP_OPEN_WINDOW:
            OpenNewWindow(hInstance_, {});
            return 0;
        case WM_HOTKEY:
            if (wParam == 1) {
                ShowWindow(hwnd_, SW_RESTORE);
                SetForegroundWindow(hwnd_);
            }
            return 0;
        case WM_APP_TRAY:
            if (lParam == WM_LBUTTONDBLCLK) {
                ShowWindow(hwnd_, SW_RESTORE);
                SetForegroundWindow(hwnd_);
            } else if (lParam == WM_RBUTTONUP) {
                POINT point{};
                GetCursorPos(&point);
                ShowTrayMenu(point);
            }
            return 0;
        case WM_CLOSE:
            if (trayAdded_ && !g_shuttingDown.load()) {
                ShowWindow(hwnd_, SW_HIDE);
                return 0;
            }
            break;
        case WM_DESTROY:
            UnregisterWindow(hwnd_);
            UnregisterHotKey(hwnd_, 1);
            RemoveTrayIcon();
            KillTimer(hwnd_, splashTimerId_);
            KillTimer(hwnd_, 2);
            UnsubscribeWatcher();
            StopAllTerminalStreams();
            PostQuitMessage(0);
            return 0;
    }
    return DefWindowProcW(hwnd_, msg, wParam, lParam);
}

}  // namespace gs::native
